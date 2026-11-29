import { NetworkError, type ApiClient, type BackendFileState } from "./api";
import { mimeTypeFor } from "./mime";
import { transferBlock, type NetworkKind } from "./syncPolicy";
import type { DownloadExecutor, DownloadListener, PartFailure } from "./transfer";
import type { LocalFile, Settings } from "./types";

/** Free space kept in reserve when downloading (same margin as test-file generation). */
export const DOWNLOAD_SPACE_MARGIN = 200 * 1024 * 1024;
const MAX_URL_RETRIES = 2;

export interface DownloadFilesPort {
  all(): Promise<LocalFile[]>;
  get(id: string): Promise<LocalFile | null>;
  save(file: LocalFile): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface DownloadCoordinatorDeps {
  api: Pick<ApiClient, "downloadUrl">;
  files: DownloadFilesPort;
  executor: DownloadExecutor;
  getSettings(): Settings;
  getNetwork(): NetworkKind;
  freeSpace(): number;
  fileUri(relativePath: string): string;
  /** Backend view of this device's files from the last report (includes cloud-only files). */
  remoteFiles(): readonly BackendFileState[];
  /** Rescan + report: picks up finished downloads (the scan adopts them under the cloud ID). */
  requestRefresh(): Promise<unknown>;
  onChange(): void;
  now?: () => number;
}

export class DownloadError extends Error {}

/**
 * Downloads files from this device's cloud area (design spec 20.0, phases 2b–2c).
 *
 * Before handing a download to the (native, background) executor, a *pending* local row is written with the cloud
 * file's ID and path. When the file appears in the sync folder (possibly after the app was closed), the next scan
 * adopts it as already synced, so it is never re-uploaded. Events only speed things up; the scan is the record.
 */
export class DownloadCoordinator implements DownloadListener {
  /** Last error per file, for display; files that failed are not retried automatically until the next launch. */
  readonly errors = new Map<string, string>();
  private readonly urlRetries = new Map<string, number>();

  constructor(private readonly deps: DownloadCoordinatorDeps) {}

  start() {
    this.deps.executor.setDownloadListener(this);
  }

  stop() {
    this.deps.executor.setDownloadListener(null);
  }

  /**
   * Startup reconciliation: pending rows whose download is no longer known to the executor (e.g. cancelled by the
   * OS or lost after a crash) are dropped, so the file shows as cloud-only again and can be re-downloaded. Files
   * that finished in the meantime have already been adopted by the scan, so they are no longer pending.
   */
  async reconcile() {
    const tasks = new Set((await this.deps.executor.getDownloads()).map((t) => t.fileId));
    for (const f of await this.deps.files.all()) {
      if (f.downloadPending && !tasks.has(f.id)) await this.deps.files.remove(f.id);
    }
    this.deps.onChange();
  }

  /** User asked to download these cloud files (works in any direction). Returns error messages. */
  async request(fileIds: string[]): Promise<string[]> {
    const errors: string[] = [];
    for (const id of fileIds) {
      this.errors.delete(id);
      const ref = this.deps.remoteFiles().find((r) => r.id === id);
      if (!ref) continue;
      try {
        await this.enqueue(ref);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        this.errors.set(id, message);
        errors.push(message);
      }
    }
    this.deps.onChange();
    return errors;
  }

  /**
   * Auto mode with download only / two-way: downloads every cloud-only file, except files the user deleted on
   * this device (local tombstones: deleting from the device only must not bring the file back) and files that
   * already failed this session.
   */
  async sweep(): Promise<number> {
    const s = this.deps.getSettings();
    if (s.syncMode !== "auto" || s.syncDirection === "upload-only") return 0;
    if (transferBlock(s.connectivityPolicy, this.deps.getNetwork()) !== null) return 0;
    const local = new Map((await this.deps.files.all()).map((f) => [f.id, f]));
    const candidates = this.deps.remoteFiles().filter((r) => r.location === "cloud" && !local.has(r.id) && !this.errors.has(r.id));
    let started = 0;
    for (const ref of candidates) {
      try {
        await this.enqueue(ref);
        started++;
      } catch (e) {
        this.errors.set(ref.id, e instanceof Error ? e.message : String(e));
        if (e instanceof DownloadError && /space/i.test(e.message)) break;
      }
    }
    if (candidates.length > 0) this.deps.onChange();
    return started;
  }

  /** App came to the foreground: re-enqueue downloads still waiting, so Android can run them as a foreground service. */
  async takeOver() {
    const queued = (await this.deps.executor.getDownloads()).filter((t) => t.state === "queued");
    for (const t of queued) {
      const ref = this.deps.remoteFiles().find((r) => r.id === t.fileId);
      if (ref) await this.enqueue(ref, true).catch(() => undefined);
    }
  }

  async cancel(fileId: string) {
    await this.deps.executor.cancelDownload(fileId);
    const row = await this.deps.files.get(fileId);
    if (row?.downloadPending) await this.deps.files.remove(fileId);
    this.deps.onChange();
  }

  // ---- Executor events ----

  onDownloadCompleted() {
    void this.deps.requestRefresh();
  }

  onDownloadFailed({ fileId, error }: { fileId: string; error: PartFailure }) {
    void (async () => {
      const retries = this.urlRetries.get(fileId) ?? 0;
      if (error.kind === "url-rejected" && retries < MAX_URL_RETRIES) {
        this.urlRetries.set(fileId, retries + 1);
        const ref = this.deps.remoteFiles().find((r) => r.id === fileId);
        if (ref) {
          await this.enqueue(ref, true).catch((e) => this.errors.set(fileId, String(e)));
          return;
        }
      }
      const row = await this.deps.files.get(fileId);
      if (row?.downloadPending) await this.deps.files.remove(fileId);
      this.errors.set(fileId, error.message);
      this.deps.onChange();
    })();
  }

  // ---- Internals ----

  private async pendingBytes(): Promise<number> {
    return (await this.deps.files.all()).filter((f) => f.downloadPending).reduce((sum, f) => sum + f.sizeBytes, 0);
  }

  private async enqueue(ref: BackendFileState, replace = false) {
    const existing = await this.deps.files.get(ref.id);
    if (existing?.downloadPending && !replace) return;
    if (existing && existing.deletedAt === null && existing.isPresentLocally) return; // already on the device

    const needed = ref.sizeBytes + DOWNLOAD_SPACE_MARGIN + (replace ? 0 : await this.pendingBytes());
    if (this.deps.freeSpace() < needed) throw new DownloadError(`Not enough space to download ${ref.filename ?? "this file"}.`);

    let info;
    try {
      info = await this.deps.api.downloadUrl(this.deps.getSettings().deviceId, ref.id);
    } catch (e) {
      throw e instanceof NetworkError ? new DownloadError("Cannot reach the server.") : e;
    }

    // Never overwrite a different local file that happens to have the same path.
    const clash = (await this.deps.files.all()).find(
      (f) => f.relativePath === info.relativePath && f.id !== ref.id && f.deletedAt === null,
    );
    if (clash) throw new DownloadError(`A different file already exists at ${info.relativePath}.`);

    const now = (this.deps.now ?? Date.now)();
    await this.deps.files.save({
      id: ref.id,
      relativePath: info.relativePath,
      filename: info.filename,
      sizeBytes: info.sizeBytes,
      mimeType: mimeTypeFor(info.filename),
      modifiedAt: null,
      checksumSha256: null,
      isPresentLocally: false,
      localStatus: "completed",
      uploadedBytes: info.sizeBytes,
      uploadJobId: null,
      lastError: null,
      excludeFromAutoUpload: false,
      uploadRequested: false,
      deletedAt: null,
      deletionReported: true,
      downloadPending: true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    const s = this.deps.getSettings();
    await this.deps.executor.enqueueDownload(
      {
        fileId: ref.id,
        url: info.url,
        destUri: this.deps.fileUri(info.relativePath),
        expectedSize: info.sizeBytes,
        allowCellular: s.connectivityPolicy === "wifi-and-cellular",
      },
      replace,
    );
  }
}
