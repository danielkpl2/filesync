import { NetworkError, type ApiClient, type BackendFileState } from "./api";
import { mimeTypeFor } from "./mime";
import { transferBlock, type NetworkKind } from "./syncPolicy";
import type { DownloadExecutor, DownloadListener, PartFailure } from "./transfer";
import type { ConflictChoice, LocalFile, Settings } from "./types";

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
  api: Pick<ApiClient, "downloadUrl" | "keepBoth">;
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
  /** Forces an upload of local files (conflict resolution "keep device"). */
  requestUpload?(fileIds: string[]): Promise<void>;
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
    const remote = this.deps.remoteFiles();
    // Conflicts are resolved automatically only when the policy says so.
    if (s.conflictPolicy !== "ask") {
      for (const r of remote.filter((r) => r.conflict && local.get(r.id)?.downloadPending === false)) {
        await this.resolve(r.id, s.conflictPolicy === "keep-both" ? "keep-both" : this.newest(r, local.get(r.id)!)).catch(
          (e) => void this.errors.set(r.id, e instanceof Error ? e.message : String(e)),
        );
      }
    }
    const isNew = (r: BackendFileState) => r.location === "cloud" && !local.has(r.id);
    // Changed in the cloud only (e.g. replaced from the dashboard) and unchanged here: update the local copy.
    const isUpdate = (r: BackendFileState) => {
      const f = local.get(r.id);
      return !!r.cloudChanged && !r.localChanged && !r.conflict && !!f && f.deletedAt === null && f.isPresentLocally && !f.downloadPending;
    };
    const candidates = remote.filter((r) => (isNew(r) || isUpdate(r)) && !this.errors.has(r.id));
    let started = 0;
    for (const ref of candidates) {
      try {
        await this.enqueue(ref, false, isUpdate(ref));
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

  /**
   * Resolves a conflict (changed on both sides):
   * - keep-device: upload the local version over the cloud one;
   * - keep-cloud: download the cloud version over the local one;
   * - keep-both: the backend copies the cloud version to "name (cloud copy).ext", which is downloaded as a new file,
   *   and the local version is uploaded over the original.
   */
  async resolve(fileId: string, choice: ConflictChoice) {
    const ref = this.deps.remoteFiles().find((r) => r.id === fileId);
    if (!ref) throw new DownloadError("File not found in the cloud");
    if (choice === "keep-cloud") {
      await this.enqueue(ref, true, true);
    } else {
      if (choice === "keep-both") {
        const copy = await this.deps.api.keepBoth(this.deps.getSettings().deviceId, fileId);
        await this.enqueue({ ...ref, id: copy.copyFileId, filename: copy.copyFilename, location: "cloud", cloudChanged: false, conflict: false });
      }
      await this.deps.requestUpload?.([fileId]);
    }
    this.deps.onChange();
  }

  /** "Newest wins": compares the local modification time with the cloud object's. */
  private newest(r: BackendFileState, local: LocalFile): ConflictChoice {
    const cloud = r.cloudModifiedAt ? Date.parse(r.cloudModifiedAt) : 0;
    return (local.modifiedAt ?? 0) >= cloud ? "keep-device" : "keep-cloud";
  }

  /**
   * User cancelled a download. Updating an existing file keeps the current local version; a new file stays
   * cloud-only and is remembered (local tombstone) so Auto mode doesn't download it again. Download still works.
   */
  async cancel(fileId: string) {
    await this.deps.executor.cancelDownload(fileId);
    const row = await this.deps.files.get(fileId);
    if (row?.downloadPending) {
      const now = (this.deps.now ?? Date.now)();
      await this.deps.files.save(
        row.isPresentLocally
          ? { ...row, downloadPending: false, uploadedBytes: row.sizeBytes, updatedAt: now }
          : { ...row, downloadPending: false, deletedAt: now, deletionReported: true, updatedAt: now },
      );
    }
    this.errors.set(fileId, "Download cancelled");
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

  /** @param update Replace the existing local copy with the cloud version (it stays in place until done). */
  private async enqueue(ref: BackendFileState, replace = false, update = false) {
    const existing = await this.deps.files.get(ref.id);
    if (existing?.downloadPending && !replace) return;
    if (!update && existing && existing.deletedAt === null && existing.isPresentLocally) return; // already on the device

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
    const present = update && !!existing?.isPresentLocally;
    await this.deps.files.save({
      id: ref.id,
      relativePath: info.relativePath,
      filename: info.filename,
      // While updating, size/mtime describe the old version still on disk, so the scan notices when it's replaced.
      sizeBytes: present ? existing!.sizeBytes : info.sizeBytes,
      mimeType: mimeTypeFor(info.filename),
      modifiedAt: present ? existing!.modifiedAt : null,
      checksumSha256: null,
      isPresentLocally: present,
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
