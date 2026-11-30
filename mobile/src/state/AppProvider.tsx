import * as Network from "expo-network";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, PermissionsAndroid, Platform } from "react-native";
import { registerBackgroundSync, unregisterBackgroundSync } from "@/background/syncTask";
import { ApiError, AuthLostError, NetworkError, type BackendFileState } from "@/lib/api";
import { appVersion, platform } from "@/lib/config";
import { deleteFile as runDelete, type DeleteTarget } from "@/lib/deletion";
import { availableDiskSpace, deleteManagedFile, generateTestFile, importFiles } from "@/lib/fileStore";
import { createServices, type Services } from "@/lib/services";
import { normalizeApiUrl } from "@/lib/settings";
import type { ReportResult } from "@/lib/syncEngine";
import { networkKind, type NetworkKind } from "@/lib/syncPolicy";
import { formatBytes, type TestFileKind } from "@/lib/testFiles";
import type { ConflictChoice, ConflictPolicy, ConnectivityPolicy, LocalFile, Settings, SyncDirection, SyncMode } from "@/lib/types";
import type { UploadStatus } from "@/lib/uploadCoordinator";

/** Periodic inventory report while the app is in the foreground. */
const REPORT_INTERVAL_MS = 60_000;
/** Upload progress refreshes the file list at most this often. */
const UI_REFRESH_MS = 300;
const NETWORK_RECHECK_MS = 2_000;
const NETWORK_POLL_MS = 15_000;
/** While uploading in the foreground, re-check S3 this often in case executor events were missed. */
const UPLOAD_RESYNC_MS = 15_000;

type AuthStatus = "loading" | "signed-out" | "signed-in";

interface AppContextValue {
  status: AuthStatus;
  settings: Settings | null;
  files: LocalFile[];
  /** Files in this device's cloud area that are not on the device (from the last report). */
  cloudOnly: BackendFileState[];
  network: NetworkKind;
  upload: UploadStatus | null;
  /** Transfer executor in use and whether it keeps running in the background. */
  executor: { name: string; runsInBackground: boolean } | null;
  lastReport: ReportResult | null;
  generating: { name: string; progress: number } | null;
  signIn(apiUrl: string, password: string): Promise<void>;
  signOut(): Promise<void>;
  setSyncMode(mode: SyncMode): Promise<void>;
  setConnectivityPolicy(policy: ConnectivityPolicy): Promise<void>;
  setSyncDirection(direction: SyncDirection): Promise<void>;
  setConflictPolicy(policy: ConflictPolicy): Promise<void>;
  /** IDs of files changed on both sides since the last sync. */
  conflicts: ReadonlySet<string>;
  resolveConflict(fileId: string, choice: ConflictChoice): Promise<void>;
  /** Cancels an upload or download in progress; it isn't restarted automatically. */
  cancelTransfer(fileId: string): Promise<void>;
  /** IDs of cloud-only files currently downloading. */
  downloading: ReadonlySet<string>;
  /** Downloads cloud-only files one after another; returns error messages for any that failed. */
  downloadFiles(fileIds: string[]): Promise<string[]>;
  deleteCloudOnly(fileId: string): Promise<void>;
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
  const [cloudOnly, setCloudOnly] = useState<BackendFileState[]>([]);
  const [conflicts, setConflicts] = useState<ReadonlySet<string>>(new Set());
  const [network, setNetwork] = useState<NetworkKind>("none");
  const [upload, setUpload] = useState<UploadStatus | null>(null);
  const [executor, setExecutor] = useState<{ name: string; runsInBackground: boolean } | null>(null);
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
    const live = await s.files.live();
    setFiles(live);
    const liveIds = new Set(live.map((f) => f.id));
    setCloudOnly(s.engine.remoteFiles().filter((r) => r.location === "cloud" && !liveIds.has(r.id)));
    setConflicts(new Set(s.engine.remoteFiles().filter((r) => r.conflict).map((r) => r.id)));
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
        // The inventory or backend state may have changed what should be uploading or downloading.
        await s.uploads.conditionsChanged();
        await s.downloads.sweep();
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
      const created = await createServices({
        getSettings: () => settingsRef.current!,
        getNetwork: () => networkRef.current,
        onChange: scheduleReload,
        onAuthLost: () => setStatus("signed-out"),
      });
      applySettings(created.initialSettings);
      services.current = created;
      setExecutor({ name: created.executor.name, runsInBackground: created.executor.runsInBackground });
      const { api, engine, uploads } = created;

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
    services.current?.downloads.start();
    void services.current?.downloads.reconcile();
    void registerBackgroundSync().catch((e) => console.warn("Background sync registration failed", e));
    // Android 13+: the foreground-service upload notification needs permission to be visible (uploads run either way).
    if (Platform.OS === "android" && Number(Platform.Version) >= 33) {
      void PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(() => undefined);
    }
    void refresh();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void refresh();
    }, REPORT_INTERVAL_MS);
    // Native transfers keep going while JS is suspended; re-derive progress from S3 so nothing is missed.
    const resyncTimer = setInterval(() => {
      if (AppState.currentState === "active") void services.current?.uploads.resync();
    }, UPLOAD_RESYNC_MS);
    const sub = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      void services.current?.uploads.resync().then(() => services.current?.uploads.takeOver());
      void services.current?.downloads.takeOver();
      void refresh();
    });
    return () => {
      clearInterval(timer);
      clearInterval(resyncTimer);
      sub.remove();
      // Detach only; native tasks keep running. Sign-out cancels them explicitly.
      services.current?.executor.setListener(null);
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
    const s = services.current;
    await s?.uploads.stop();
    // Signed out devices must not keep uploading in the background.
    for (const f of (await s?.files.live()) ?? []) if (f.uploadJobId) await s?.executor.cancelJob(f.uploadJobId);
    await unregisterBackgroundSync().catch(() => undefined);
    await s?.api.deviceLogout();
    setLastReport(null);
    setStatus("signed-out");
  }, []);

  const changeSetting = useCallback(
    async <K extends "syncMode" | "connectivityPolicy" | "syncDirection">(key: K, value: Settings[K]) => {
      await updateSetting(key, value);
      if (key === "connectivityPolicy") await services.current?.uploads.policyChanged();
      else await services.current?.uploads.conditionsChanged();
      await guarded((s) => s.engine.heartbeat());
    },
    [updateSetting, guarded],
  );

  const setSyncMode = useCallback((mode: SyncMode) => changeSetting("syncMode", mode), [changeSetting]);
  const setConnectivityPolicy = useCallback((policy: ConnectivityPolicy) => changeSetting("connectivityPolicy", policy), [changeSetting]);
  const setSyncDirection = useCallback((direction: SyncDirection) => changeSetting("syncDirection", direction), [changeSetting]);
  const setConflictPolicy = useCallback(
    async (policy: ConflictPolicy) => {
      await updateSetting("conflictPolicy", policy);
      await refresh();
    },
    [updateSetting, refresh],
  );
  const cancelTransfer = useCallback(
    async (fileId: string) => {
      const s = services.current;
      if (!s) return;
      const file = await s.files.get(fileId);
      if (file?.downloadPending) {
        await s.downloads.cancel(fileId);
      } else if (file) {
        await s.uploads.cancelFile(fileId);
        if (file.uploadJobId) {
          // The native tasks may be running without the coordinator tracking them (e.g. after it stepped back
          // during a network outage), so always cancel them by job.
          await s.executor.cancelJob(file.uploadJobId);
          // Discard the S3 parts; best effort (offline: the bucket's lifecycle rule cleans up).
          await s.api.abortUpload(file.uploadJobId).catch(() => undefined);
        }
        await s.files.update(fileId, {
          uploadRequested: false,
          excludeFromAutoUpload: true,
          uploadJobId: null,
          uploadedBytes: 0,
          localStatus: "queued",
          lastError: "Upload cancelled",
        });
      }
      await reloadFiles();
    },
    [reloadFiles],
  );

  const resolveConflict = useCallback(
    async (fileId: string, choice: ConflictChoice) => {
      await services.current?.downloads.resolve(fileId, choice);
      await refresh();
    },
    [refresh],
  );

  const downloadFiles = useCallback(
    async (fileIds: string[]) => {
      const s = services.current;
      if (!s) return [];
      const errors = await s.downloads.request(fileIds);
      await reloadFiles();
      return errors;
    },
    [reloadFiles],
  );

  const downloading = useMemo<ReadonlySet<string>>(() => new Set(files.filter((f) => f.downloadPending).map((f) => f.id)), [files]);

  /** Deletes a file that exists only in this device's cloud area. */
  const deleteCloudOnly = useCallback(
    async (fileId: string) => {
      const s = services.current;
      if (!s) return;
      try {
        await s.api.deleteFromCloud(settingsRef.current!.deviceId, fileId);
      } catch (e) {
        if (e instanceof NetworkError) throw new Error("Cannot reach the server; deleting from the cloud needs a connection.");
        throw e;
      }
      await refresh();
    },
    [refresh],
  );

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
      // Re-sync so the list shows where everything is now (e.g. a file deleted on the device only becomes cloud-only).
      await refresh();
    },
    [reloadFiles, refresh],
  );

  const value = useMemo<AppContextValue>(
    () => ({
      status,
      settings,
      files,
      cloudOnly,
      network,
      upload,
      executor,
      lastReport,
      generating,
      signIn,
      signOut,
      setSyncMode,
      setConnectivityPolicy,
      setSyncDirection,
      setConflictPolicy,
      conflicts,
      resolveConflict,
      cancelTransfer,
      downloading,
      downloadFiles,
      deleteCloudOnly,
      generate,
      importFromDevice,
      refresh,
      uploadFiles,
      deleteFile,
    }),
    [status, settings, files, cloudOnly, network, upload, executor, lastReport, generating, signIn, signOut, setSyncMode, setConnectivityPolicy, setSyncDirection, setConflictPolicy, conflicts, resolveConflict, cancelTransfer, downloading, downloadFiles, deleteCloudOnly, generate, importFromDevice, refresh, uploadFiles, deleteFile],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
