import * as Crypto from "expo-crypto";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { ApiClient, ApiError, AuthLostError, NetworkError } from "@/lib/api";
import { appVersion, defaultApiUrl, defaultDeviceName, platform } from "@/lib/config";
import { FileRepo, openDb, SettingsRepo } from "@/lib/db";
import { availableDiskSpace, generateTestFile, importFiles, scanManagedFiles } from "@/lib/fileStore";
import { secureCredentialStore } from "@/lib/secureCredentials";
import { normalizeApiUrl } from "@/lib/settings";
import { SyncEngine, type ReportResult } from "@/lib/syncEngine";
import { formatBytes, type TestFileKind } from "@/lib/testFiles";
import type { ConnectivityPolicy, LocalFile, Settings, SyncMode } from "@/lib/types";

/** Periodic inventory report while the app is in the foreground. */
const REPORT_INTERVAL_MS = 60_000;

type AuthStatus = "loading" | "signed-out" | "signed-in";

interface Services {
  api: ApiClient;
  engine: SyncEngine;
  files: FileRepo;
  settingsRepo: SettingsRepo;
}

interface AppContextValue {
  status: AuthStatus;
  settings: Settings | null;
  files: LocalFile[];
  lastReport: ReportResult | null;
  generating: { name: string; progress: number } | null;
  signIn(apiUrl: string, password: string): Promise<void>;
  signOut(): Promise<void>;
  setSyncMode(mode: SyncMode): Promise<void>;
  setConnectivityPolicy(policy: ConnectivityPolicy): Promise<void>;
  generate(kind: TestFileKind): Promise<void>;
  importFromDevice(): Promise<number>;
  refresh(): Promise<void>;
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
  const [lastReport, setLastReport] = useState<ReportResult | null>(null);
  const [generating, setGenerating] = useState<{ name: string; progress: number } | null>(null);
  const settingsRef = useRef<Settings | null>(null);
  const services = useRef<Services | null>(null);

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

  const reloadFiles = useCallback(async () => setFiles(await services.current!.files.live()), []);

  /** Runs a sync operation, handling sign-out if the device token was revoked. */
  const guarded = useCallback(async (op: (s: Services) => Promise<ReportResult | void>, isManifest = false) => {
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
  }, [applySettings, reloadFiles]);

  const refresh = useCallback(() => guarded((s) => s.engine.scanAndReport(), true), [guarded]);

  // One-time initialisation: database, settings, services, existing credentials.
  useEffect(() => {
    let cancelled = false;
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
      services.current = { api, engine, files: fileRepo, settingsRepo };

      await engine.rescan();
      if (cancelled) return;
      await reloadFiles();
      setStatus((await api.hasCredentials()) ? "signed-in" : "signed-out");
    })();
    return () => {
      cancelled = true;
    };
  }, [applySettings, reloadFiles]);

  // While signed in: report now, periodically, and whenever the app returns to the foreground.
  useEffect(() => {
    if (status !== "signed-in") return;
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
    await services.current?.api.deviceLogout();
    setLastReport(null);
    setStatus("signed-out");
  }, []);

  const setSyncMode = useCallback(
    async (mode: SyncMode) => {
      await updateSetting("syncMode", mode);
      await guarded((s) => s.engine.heartbeat());
    },
    [updateSetting, guarded],
  );

  const setConnectivityPolicy = useCallback(
    async (policy: ConnectivityPolicy) => {
      await updateSetting("connectivityPolicy", policy);
      await guarded((s) => s.engine.heartbeat());
    },
    [updateSetting, guarded],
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

  const value = useMemo<AppContextValue>(
    () => ({ status, settings, files, lastReport, generating, signIn, signOut, setSyncMode, setConnectivityPolicy, generate, importFromDevice, refresh }),
    [status, settings, files, lastReport, generating, signIn, signOut, setSyncMode, setConnectivityPolicy, generate, importFromDevice, refresh],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
