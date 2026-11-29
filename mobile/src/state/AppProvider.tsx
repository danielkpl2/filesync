import * as Crypto from "expo-crypto";
import { fetch as expoFetch } from "expo/fetch";
import * as Network from "expo-network";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { ApiClient, ApiError, AuthLostError, NetworkError } from "@/lib/api";
import { appVersion, defaultApiUrl, defaultDeviceName, platform } from "@/lib/config";
import { FileRepo, openDb, SettingsRepo } from "@/lib/db";
import { deleteFile as runDelete, type DeleteTarget } from "@/lib/deletion";
import {
  availableDiskSpace,
  deleteManagedFile,
  generateTestFile,
  importFiles,
  managedFileUri,
  readFileRange,
  scanManagedFiles,
} from "@/lib/fileStore";
import { JsTransferExecutor } from "@/lib/jsTransferExecutor";
import { secureCredentialStore } from "@/lib/secureCredentials";
import { normalizeApiUrl } from "@/lib/settings";
import { SyncEngine, type ReportResult } from "@/lib/syncEngine";
import { networkKind, type NetworkKind } from "@/lib/syncPolicy";
import { formatBytes, type TestFileKind } from "@/lib/testFiles";
import type { ConnectivityPolicy, LocalFile, Settings, SyncMode } from "@/lib/types";
import { UploadCoordinator, type UploadStatus } from "@/lib/uploadCoordinator";

/** Periodic inventory report while the app is in the foreground. */
const REPORT_INTERVAL_MS = 60_000;
/** Upload progress refreshes the file list at most this often. */
const UI_REFRESH_MS = 300;
const NETWORK_RECHECK_MS = 2_000;
const NETWORK_POLL_MS = 15_000;

type AuthStatus = "loading" | "signed-out" | "signed-in";

interface Services {
  api: ApiClient;
  engine: SyncEngine;
  files: FileRepo;
  settingsRepo: SettingsRepo;
  uploads: UploadCoordinator;
}

interface AppContextValue {
  status: AuthStatus;
  settings: Settings | null;
  files: LocalFile[];
  network: NetworkKind;
  upload: UploadStatus | null;
  lastReport: ReportResult | null;
  generating: { name: string; progress: number } | null;
  signIn(apiUrl: string, password: string): Promise<void>;
  signOut(): Promise<void>;
  setSyncMode(mode: SyncMode): Promise<void>;
  setConnectivityPolicy(policy: ConnectivityPolicy): Promise<void>;
  generate(kind: TestFileKind): Promise<void>;
  importFromDevice(): Promise<number>;
  refresh(): Promise<void>;
  uploadFiles(fileIds: string[]): Promise<void>;
  deleteFile(fileId: string, target: DeleteTarget): Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside AppProvider");
  return ctx;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [network, setNetwork] = useState<NetworkKind>("none");
  const [upload, setUpload] = useState<UploadStatus | null>(null);
  const [lastReport, setLastReport] = useState<ReportResult | null>(null);
  const [generating, setGenerating] = useState<{ name: string; progress: number } | null>(null);
  const settingsRef = useRef<Settings | null>(null);
  const networkRef = useRef<NetworkKind>("none");
  const services = useRef<Services | null>(null);
  const uiTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const applySettings = useCallback((next: Settings) => {
    settingsRef.current = next;
    setSettings(next);
  }, []);

  const updateSetting = useCallback(
    async <K extends keyof Settings>(key: K, value: Settings[K]) => {
      await services.current!.settingsRepo.set(key, value);
      applySettings({ ...settingsRef.current!, [key]: value });
    },
    [applySettings],
  );

  const reloadFiles = useCallback(async () => {
    const s = services.current;
    if (!s) return;
    setFiles(await s.files.live());
    setUpload(s.uploads.status());
  }, []);

  /** Coalesces frequent change notifications (upload progress) into one UI refresh. */
  const scheduleReload = useCallback(() => {
    if (uiTimer.current) return;
    uiTimer.current = setTimeout(() => {
      uiTimer.current = null;
      void reloadFiles();
    }, UI_REFRESH_MS);
  }, [reloadFiles]);

  /** Runs a sync operation, handling sign-out if the device token was revoked. */
  const guarded = useCallback(
    async (op: (s: Services) => Promise<ReportResult | void>, isManifest = false) => {
      const s = services.current;
      if (!s) return;
      try {
        const result = await op(s);
        if (result) {
          setLastReport(result);
          if (isManifest && result.ok && settingsRef.current) applySettings({ ...settingsRef.current, lastManifestSync: result.at });
        }
      } catch (e) {
        if (!(e instanceof AuthLostError)) throw e;
      } finally {
        await reloadFiles();
      }
    },
    [applySettings, reloadFiles],
  );

  const refresh = useCallback(
    () =>
      guarded(async (s) => {
        const result = await s.engine.scanAndReport();
        // The inventory or backend state may have changed what should be uploading.
        await s.uploads.conditionsChanged();
        return result;
      }, true),
    [guarded],
  );

  // One-time initialisation: database, settings, services, network monitoring, existing credentials.
  useEffect(() => {
    let cancelled = false;
    let networkSub: { remove(): void } | null = null;
    let networkPoll: ReturnType<typeof setInterval> | null = null;
    (async () => {
      const db = await openDb();
      const settingsRepo = new SettingsRepo(db);
      const fileRepo = new FileRepo(db);
      const loaded = await settingsRepo.load({ deviceId: Crypto.randomUUID(), deviceName: defaultDeviceName(), apiBaseUrl: defaultApiUrl() });
      applySettings(loaded);

      const api = new ApiClient({
        baseUrl: () => settingsRef.current!.apiBaseUrl,
        credentials: secureCredentialStore,
        onAuthLost: () => setStatus("signed-out"),
      });
      const engine = new SyncEngine({
        api,
        files: fileRepo,
        settings: settingsRepo,
        getSettings: () => settingsRef.current!,
        scan: scanManagedFiles,
        newId: Crypto.randomUUID,
        appVersion,
      });
      // Phase 3 stand-in executor; Phase 4 swaps in native background executors with the same interface.
      const executor = new JsTransferExecutor({
        readRange: readFileRange,
        put: async (url, body, signal) => {
          // expo/fetch sends typed arrays as raw bytes (normalizeBodyInitAsync), though its BodyInit typing omits them.
          const res = await expoFetch(url, { method: "PUT", body: body as unknown as BodyInit, signal });
          return { status: res.status, etag: res.headers.get("etag") };
        },
      });
      const uploads = new UploadCoordinator({
        api,
        files: fileRepo,
        executor,
        getSettings: () => settingsRef.current!,
        getNetwork: () => networkRef.current,
        fileUri: managedFileUri,
        requestReport: () => engine.scanAndReport(),
        onChange: scheduleReload,
        onAuthLost: () => setStatus("signed-out"),
      });
      services.current = { api, engine, files: fileRepo, settingsRepo, uploads };

      const applyNetwork = (state: Network.NetworkState) => {
        const kind = networkKind(state);
        if (kind === networkRef.current) return;
        networkRef.current = kind;
        setNetwork(kind);
        void uploads.conditionsChanged();
      };
      const recheckNetwork = () => Network.getNetworkStateAsync().then(applyNetwork, () => undefined);
      await recheckNetwork();
      // Change events can report a transient state (e.g. "none" while Wi-Fi hands over to mobile data) without a
      // follow-up event, so re-query shortly after each event and poll as a safety net.
      networkSub = Network.addNetworkStateListener((state) => {
        applyNetwork(state);
        setTimeout(recheckNetwork, NETWORK_RECHECK_MS);
      });
      networkPoll = setInterval(recheckNetwork, NETWORK_POLL_MS);

      await engine.rescan();
      if (cancelled) return;
      await reloadFiles();
      setStatus((await api.hasCredentials()) ? "signed-in" : "signed-out");
    })();
    return () => {
      cancelled = true;
      networkSub?.remove();
      if (networkPoll) clearInterval(networkPoll);
    };
  }, [applySettings, reloadFiles, scheduleReload]);

  // While signed in: uploads run, and the inventory is reported now, periodically and on foregrounding.
  useEffect(() => {
    if (status !== "signed-in") return;
    services.current?.uploads.start();
    void refresh();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void refresh();
    }, REPORT_INTERVAL_MS);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh();
    });
    return () => {
      clearInterval(timer);
      sub.remove();
      void services.current?.uploads.stop();
    };
  }, [status, refresh]);

  const signIn = useCallback(
    async (apiUrlInput: string, password: string) => {
      const apiUrl = normalizeApiUrl(apiUrlInput);
      if (!apiUrl) throw new Error("Enter a valid server URL, e.g. http://10.0.2.2:5080");
      await updateSetting("apiBaseUrl", apiUrl);
      const s = settingsRef.current!;
      try {
        await services.current!.api.deviceLogin({ password, deviceId: s.deviceId, deviceName: s.deviceName, platform, appVersion });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) throw new Error("Invalid password");
        if (e instanceof ApiError && e.status === 429) throw new Error("Too many attempts. Please wait a minute.");
        if (e instanceof NetworkError) throw new Error(`Cannot reach the server at ${apiUrl}`);
        throw e;
      }
      setStatus("signed-in");
    },
    [updateSetting],
  );

  const signOut = useCallback(async () => {
    await services.current?.uploads.stop();
    await services.current?.api.deviceLogout();
    setLastReport(null);
    setStatus("signed-out");
  }, []);

  const changeSetting = useCallback(
    async <K extends "syncMode" | "connectivityPolicy">(key: K, value: Settings[K]) => {
      await updateSetting(key, value);
      await services.current?.uploads.conditionsChanged();
      await guarded((s) => s.engine.heartbeat());
    },
    [updateSetting, guarded],
  );

  const setSyncMode = useCallback((mode: SyncMode) => changeSetting("syncMode", mode), [changeSetting]);
  const setConnectivityPolicy = useCallback((policy: ConnectivityPolicy) => changeSetting("connectivityPolicy", policy), [changeSetting]);

  const generate = useCallback(
    async (kind: TestFileKind) => {
      // Keep a safety margin so test data never fills the device.
      const free = availableDiskSpace();
      if (free < kind.sizeBytes + 200 * 1024 * 1024) {
        throw new Error(`Not enough free space: ${formatBytes(free)} available, ${formatBytes(kind.sizeBytes)} needed plus a 200 MB margin.`);
      }
      setGenerating({ name: kind.label, progress: 0 });
      let lastPercent = 0;
      try {
        await generateTestFile(kind, (progress) => {
          // Re-render only when the whole-percent value changes.
          const percent = Math.floor(progress * 100);
          if (percent === lastPercent) return;
          lastPercent = percent;
          setGenerating({ name: kind.label, progress });
        });
      } finally {
        setGenerating(null);
      }
      await refresh();
    },
    [refresh],
  );

  const importFromDevice = useCallback(async () => {
    const imported = await importFiles();
    if (imported.length > 0) await refresh();
    return imported.length;
  }, [refresh]);

  const uploadFiles = useCallback(
    async (fileIds: string[]) => {
      await services.current?.uploads.requestUpload(fileIds);
      await reloadFiles();
    },
    [reloadFiles],
  );

  const deleteFile = useCallback(
    async (fileId: string, target: DeleteTarget) => {
      const s = services.current;
      if (!s) return;
      try {
        await runDelete(
          {
            api: s.api,
            files: s.files,
            deviceId: () => settingsRef.current!.deviceId,
            cancelUpload: (id) => s.uploads.cancelFile(id),
            deleteLocalFile: deleteManagedFile,
          },
          fileId,
          target,
        );
      } finally {
        await reloadFiles();
        void s.uploads.conditionsChanged();
      }
    },
    [reloadFiles],
  );

  const value = useMemo<AppContextValue>(
    () => ({
      status,
      settings,
      files,
      network,
      upload,
      lastReport,
      generating,
      signIn,
      signOut,
      setSyncMode,
      setConnectivityPolicy,
      generate,
      importFromDevice,
      refresh,
      uploadFiles,
      deleteFile,
    }),
    [status, settings, files, network, upload, lastReport, generating, signIn, signOut, setSyncMode, setConnectivityPolicy, generate, importFromDevice, refresh, uploadFiles, deleteFile],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
