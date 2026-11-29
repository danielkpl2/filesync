import { ApiClient, AuthLostError, NetworkError } from "./api";
import { diffInventory, hasChanges, type InventoryChanges, type ScannedFile } from "./inventory";
import { buildManifestBatches } from "./manifest";
import type { LocalFile, Settings } from "./types";

export interface FileStorePort {
  all(): Promise<LocalFile[]>;
  applyInventory(changes: InventoryChanges): Promise<void>;
}

export interface SettingsPort {
  set<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void>;
}

export interface SyncEngineDeps {
  api: ApiClient;
  files: FileStorePort;
  settings: SettingsPort;
  getSettings: () => Settings;
  scan: () => ScannedFile[];
  newId: () => string;
  appVersion: string;
  now?: () => number;
}

export interface ReportResult {
  ok: boolean;
  /** Set when the backend could not be reached or rejected the report. */
  error?: string;
  at: number;
}

/**
 * Orchestrates local inventory and reporting. All calls are serialised, so overlapping triggers
 * (timer, foregrounding, user action) never interleave scans or manifests.
 */
export class SyncEngine {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SyncEngineDeps) {}

  private get now() {
    return (this.deps.now ?? Date.now)();
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Reconciles the database with the filesystem. Returns true if anything changed. */
  rescan(): Promise<boolean> {
    return this.serial(() => this.rescanUnsafe());
  }

  /** Full scan followed by a complete manifest report. */
  scanAndReport(): Promise<ReportResult> {
    return this.serial(async () => {
      await this.rescanUnsafe();
      return this.reportUnsafe();
    });
  }

  heartbeat(): Promise<ReportResult> {
    return this.serial(async () => {
      const s = this.deps.getSettings();
      return this.attempt(() =>
        this.deps.api.heartbeat(s.deviceId, { syncMode: s.syncMode, connectivityPolicy: s.connectivityPolicy, appVersion: this.deps.appVersion }),
      );
    });
  }

  private async rescanUnsafe(): Promise<boolean> {
    const changes = diffInventory(await this.deps.files.all(), this.deps.scan(), this.now, this.deps.newId);
    if (!hasChanges(changes)) return false;
    await this.deps.files.applyInventory(changes);
    return true;
  }

  private async reportUnsafe(): Promise<ReportResult> {
    const settings = this.deps.getSettings();
    const batches = buildManifestBatches(await this.deps.files.all(), settings, this.deps.newId());
    const result = await this.attempt(async () => {
      for (const batch of batches) await this.deps.api.putManifest(settings.deviceId, batch);
    });
    if (result.ok) await this.deps.settings.set("lastManifestSync", result.at);
    return result;
  }

  private async attempt(fn: () => Promise<unknown>): Promise<ReportResult> {
    try {
      await fn();
      return { ok: true, at: this.now };
    } catch (e) {
      if (e instanceof AuthLostError) throw e;
      const error = e instanceof NetworkError ? "Server unreachable" : e instanceof Error ? e.message : String(e);
      return { ok: false, error, at: this.now };
    }
  }
}
