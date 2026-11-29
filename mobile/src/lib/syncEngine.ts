import { ApiClient, ApiError, AuthLostError, NetworkError, type BackendFileState } from "./api";
import { diffInventory, hasChanges, type InventoryChanges, type ScannedFile } from "./inventory";
import { buildManifestBatches } from "./manifest";
import type { LocalFile, Settings } from "./types";

export interface FileStorePort {
  all(): Promise<LocalFile[]>;
  applyInventory(changes: InventoryChanges): Promise<void>;
  update(id: string, patch: Partial<Omit<LocalFile, "id">>): Promise<void>;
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
  /** Deletes a file locally when the dashboard requested it (device command). */
  deleteLocal?: (fileId: string) => Promise<void>;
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
  /** Backend view of this device's files from the last successful report (includes cloud-only files). */
  private remote: BackendFileState[] = [];

  remoteFiles(): readonly BackendFileState[] {
    return this.remote;
  }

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
        this.deps.api.heartbeat(s.deviceId, {
          syncMode: s.syncMode,
          connectivityPolicy: s.connectivityPolicy,
          syncDirection: s.syncDirection,
          appVersion: this.deps.appVersion,
        }),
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
    const result = await this.attempt(async () => {
      await this.flushDeletionReports(settings.deviceId);
      const batches = buildManifestBatches(await this.deps.files.all(), settings, this.deps.newId());
      for (const batch of batches) await this.deps.api.putManifest(settings.deviceId, batch);
      await this.adoptBackendState(settings.deviceId);
    });
    if (result.ok) await this.deps.settings.set("lastManifestSync", result.at);
    return result;
  }

  /** Local deletions made while offline are reported as explicit events, never inferred from manifests. */
  private async flushDeletionReports(deviceId: string) {
    for (const f of await this.deps.files.all()) {
      if (f.deletedAt === null || f.deletionReported) continue;
      try {
        await this.deps.api.reportDeletedLocally(deviceId, f.id);
      } catch (e) {
        // The backend never saw this file (e.g. deleted before the first report): nothing to report.
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      }
      await this.deps.files.update(f.id, { deletionReported: true });
    }
  }

  /**
   * Applies backend-verified cloud state: files verified in S3 become synced locally (e.g. a completion whose
   * response was lost), and files deleted from the cloud elsewhere are excluded from Auto re-upload.
   */
  private async adoptBackendState(deviceId: string) {
    const { files: remote } = await this.deps.api.syncState(deviceId);
    this.remote = remote;
    const byId = new Map(remote.map((r) => [r.id, r]));
    for (const f of await this.deps.files.all()) {
      const r = byId.get(f.id);
      if (!r || f.deletedAt !== null) continue;
      // Device command from the dashboard: delete the local copy (tombstoned and reported like a user deletion).
      if (r.deleteOnDeviceRequestedAt && this.deps.deleteLocal) {
        await this.deps.deleteLocal(f.id);
        continue;
      }
      if (r.syncStatus === "synced" && f.localStatus !== "completed" && r.sizeBytes === f.sizeBytes) {
        await this.deps.files.update(f.id, { localStatus: "completed", uploadedBytes: f.sizeBytes, uploadRequested: false, lastError: null });
      } else if (r.cloudDeletedAt && f.localStatus === "completed") {
        await this.deps.files.update(f.id, { localStatus: "queued", uploadedBytes: 0, uploadJobId: null, excludeFromAutoUpload: true, uploadRequested: false });
      }
    }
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
