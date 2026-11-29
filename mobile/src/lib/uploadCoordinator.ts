import { ApiError, AuthLostError, NetworkError, type ApiClient, type ReconcileDto, type UploadJobDto } from "./api";
import { isUploadEligible, transferBlock, type NetworkKind } from "./syncPolicy";
import type { PartFailure, TransferExecutor, TransferListener } from "./transfer";
import type { LocalFile, Settings } from "./types";

export type UploadApiPort = Pick<
  ApiClient,
  "createUpload" | "startUpload" | "partUrls" | "ackPart" | "reconcileUpload" | "completeUpload"
>;

export interface UploadFilesPort {
  live(): Promise<LocalFile[]>;
  get(id: string): Promise<LocalFile | null>;
  update(id: string, patch: Partial<Omit<LocalFile, "id">>): Promise<void>;
}

export interface UploadCoordinatorDeps {
  api: UploadApiPort;
  files: UploadFilesPort;
  executor: TransferExecutor;
  getSettings(): Settings;
  getNetwork(): NetworkKind;
  fileUri(relativePath: string): string;
  /** Runs a scan + manifest report (used when the backend doesn't know a file yet). */
  requestReport(): Promise<unknown>;
  /** Called whenever upload state changes, so the UI can refresh. */
  onChange(): void;
  onAuthLost?(): void;
  /** Consecutive failures before a file is marked failed. */
  maxAttempts?: number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export type UploadPhase = "preparing" | "uploading" | "completing";

export interface UploadStatus {
  fileId: string;
  phase: UploadPhase;
}

interface ActiveUpload {
  file: LocalFile;
  jobId: string;
  partSize: number;
  partCount: number;
  remaining: Set<number>;
  phase: UploadPhase;
  urlRefreshes: Map<number, number>;
}

const MAX_URL_REFRESHES = 3;
const URL_BATCH = 100;

/**
 * Orchestrates S3 multipart uploads (design spec sections 11-14 and 13.1). One file uploads at a time; its parts
 * are all enqueued with the executor, which reports results through events. All durable state is in SQLite, the
 * backend and S3, so the coordinator can be recreated at any time (e.g. after a restart) and resume from
 * `ListParts` without re-sending parts S3 already has.
 */
export class UploadCoordinator implements TransferListener {
  private active: ActiveUpload | null = null;
  private pumping = false;
  private pumpAgain = false;
  private retryTimer: unknown = null;
  private stopped = true;
  private readonly failures = new Map<string, number>();
  /** Files that exhausted their retries; Auto mode skips them until the user retries or the app restarts. */
  private readonly failedThisSession = new Set<string>();

  constructor(private readonly deps: UploadCoordinatorDeps) {}

  status(): UploadStatus | null {
    return this.active ? { fileId: this.active.file.id, phase: this.active.phase } : null;
  }

  start() {
    this.stopped = false;
    this.deps.executor.setListener(this);
    void this.pump();
  }

  async stop() {
    this.stopped = true;
    this.clearRetry();
    await this.cancelActive();
    this.deps.executor.setListener(null);
  }

  /** User asked to upload (Manual mode Upload/Upload all, Retry, or re-upload after a cloud deletion). */
  async requestUpload(fileIds: string[]) {
    for (const id of fileIds) {
      const file = await this.deps.files.get(id);
      if (!file || file.deletedAt !== null || file.localStatus === "completed") continue;
      this.failedThisSession.delete(id);
      this.failures.delete(id);
      await this.deps.files.update(id, {
        uploadRequested: true,
        excludeFromAutoUpload: false,
        ...(file.localStatus === "failed" ? { localStatus: file.uploadJobId ? "uploading" : "queued", lastError: null } : {}),
      });
    }
    this.clearRetry();
    this.deps.onChange();
    await this.pump();
  }

  /** Stops uploading a file (e.g. before deleting it). In-flight parts are cancelled. */
  async cancelFile(fileId: string) {
    if (this.active?.file.id === fileId) await this.cancelActive();
    this.failures.delete(fileId);
  }

  /** Network, settings or inventory changed: pause the active upload if it no longer qualifies, then reschedule. */
  async conditionsChanged() {
    const a = this.active;
    if (a) {
      const file = await this.deps.files.get(a.file.id);
      const blocked = transferBlock(this.deps.getSettings().connectivityPolicy, this.deps.getNetwork()) !== null;
      const stillValid = file && a.jobId && file.uploadJobId === a.jobId && file.sizeBytes === a.file.sizeBytes;
      if (blocked || !file || !isUploadEligible(file, this.deps.getSettings().syncMode) || (a.jobId && !stillValid)) {
        await this.cancelActive();
      }
    }
    this.clearRetry();
    await this.pump();
  }

  // ---- Scheduling ----

  async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        await this.pumpOnce();
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  private async pumpOnce() {
    if (this.stopped || this.active || this.retryTimer) return;
    const settings = this.deps.getSettings();
    if (transferBlock(settings.connectivityPolicy, this.deps.getNetwork()) !== null) return;

    const candidates = (await this.deps.files.live())
      .filter((f) => isUploadEligible(f, settings.syncMode))
      .filter((f) => !(f.localStatus === "failed" && this.failedThisSession.has(f.id)))
      // Explicit requests first, then resume partially uploaded files, then oldest first.
      .sort((a, b) => Number(b.uploadRequested) - Number(a.uploadRequested) || Number(b.uploadJobId !== null) - Number(a.uploadJobId !== null) || a.createdAt - b.createdAt);
    const next = candidates[0];
    if (next) await this.begin(next);
  }

  private async begin(file: LocalFile) {
    const a: ActiveUpload = { file, jobId: "", partSize: 0, partCount: 0, remaining: new Set(), phase: "preparing", urlRefreshes: new Map() };
    this.active = a;
    this.deps.onChange();
    try {
      const s = this.deps.getSettings();
      let job: UploadJobDto = await this.deps.api.createUpload({
        deviceId: s.deviceId,
        fileId: file.id,
        filename: file.filename,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
      });
      if (job.status === "queued") {
        const started = await this.deps.api.startUpload(job.jobId);
        job = { ...job, status: "uploading", partSizeBytes: started.partSizeBytes, partCount: started.partCount };
      }
      if (this.active !== a) return;
      a.jobId = job.jobId;
      a.partSize = job.partSizeBytes ?? 0;
      a.partCount = job.partCount ?? 0;
      await this.deps.files.update(file.id, { uploadJobId: job.jobId, localStatus: "uploading" });

      const rec = await this.deps.api.reconcileUpload(job.jobId);
      if (this.active !== a) return;
      await this.continueFrom(a, rec);
    } catch (e) {
      await this.handleError(a, e);
    }
  }

  /** Decides the next step from S3's view of the upload. */
  private async continueFrom(a: ActiveUpload, rec: ReconcileDto): Promise<void> {
    await this.saveProgress(a, rec.job.uploadedBytes);
    if (rec.job.status === "completed") return this.markCompleted(a);
    if (rec.job.status !== "uploading") {
      // Aborted or expired on the server: forget the job; the next attempt creates a new one.
      await this.deps.files.update(a.file.id, { uploadJobId: null, uploadedBytes: 0 });
      return this.recordFailure(a, rec.job.lastError ?? `Upload job ${rec.job.status}`);
    }
    if (rec.missingPartNumbers.length === 0) return this.complete(a);
    await this.enqueue(a, rec.missingPartNumbers);
  }

  private async enqueue(a: ActiveUpload, partNumbers: number[]) {
    a.phase = "uploading";
    for (const n of partNumbers) a.remaining.add(n);
    this.deps.onChange();
    const fileUri = this.deps.fileUri(a.file.relativePath);
    for (let i = 0; i < partNumbers.length; i += URL_BATCH) {
      const { parts } = await this.deps.api.partUrls(a.jobId, partNumbers.slice(i, i + URL_BATCH));
      if (this.active !== a) return;
      for (const p of parts) {
        const offset = (p.partNumber - 1) * a.partSize;
        await this.deps.executor.enqueuePart({
          jobId: a.jobId,
          partNumber: p.partNumber,
          url: p.url,
          fileUri,
          offset,
          length: Math.max(0, Math.min(a.partSize, a.file.sizeBytes - offset)),
        });
      }
    }
  }

  private async complete(a: ActiveUpload): Promise<void> {
    if (a.phase === "completing") return;
    a.phase = "completing";
    this.deps.onChange();
    try {
      const job = await this.deps.api.completeUpload(a.jobId);
      if (this.active !== a) return;
      if (job.status === "completed") return this.markCompleted(a);
      await this.continueFrom(a, await this.deps.api.reconcileUpload(a.jobId));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && this.active === a) {
        // Parts missing or the job ended; S3 is authoritative, so re-derive the next step from ListParts.
        a.phase = "uploading";
        try {
          const rec = await this.deps.api.reconcileUpload(a.jobId);
          if (this.active !== a) return;
          if (rec.job.status === "uploading" && rec.missingPartNumbers.length > 0) {
            const attempts = (this.failures.get(a.file.id) ?? 0) + 1;
            this.failures.set(a.file.id, attempts);
            if (attempts >= (this.deps.maxAttempts ?? 5)) return this.recordFailure(a, e.message);
          }
          return this.continueFrom(a, rec);
        } catch (inner) {
          return this.handleError(a, inner);
        }
      }
      await this.handleError(a, e);
    }
  }

  // ---- Executor events ----

  onPartCompleted({ jobId, partNumber, etag }: { jobId: string; partNumber: number; etag: string | null }) {
    const a = this.active;
    if (!a || a.jobId !== jobId) return;
    void (async () => {
      try {
        const rec = await this.deps.api.ackPart(jobId, partNumber, etag);
        if (this.active !== a) return;
        // The job ended server-side (completed elsewhere, aborted, expired): act on it rather than keep sending parts.
        if (rec.job.status !== "uploading") return this.continueFrom(a, rec);
        a.remaining.delete(partNumber);
        this.failures.delete(a.file.id);
        await this.saveProgress(a, rec.job.uploadedBytes);
        if (a.remaining.size === 0) await this.complete(a);
      } catch (e) {
        // The part is in S3 even if the ack failed; the next attempt reconciles via ListParts.
        await this.handleError(a, e);
      }
    })();
  }

  onPartFailed({ jobId, partNumber, error }: { jobId: string; partNumber: number; error: PartFailure }) {
    const a = this.active;
    if (!a || a.jobId !== jobId) return;
    void (async () => {
      switch (error.kind) {
        case "url-rejected": {
          const refreshes = (a.urlRefreshes.get(partNumber) ?? 0) + 1;
          a.urlRefreshes.set(partNumber, refreshes);
          if (refreshes <= MAX_URL_REFRESHES) {
            try {
              await this.enqueue(a, [partNumber]);
            } catch (e) {
              await this.handleError(a, e);
            }
            return;
          }
          return this.recordFailure(a, error.message);
        }
        case "file":
          await this.cancelActive();
          await this.deps.files.update(a.file.id, { localStatus: "failed", lastError: `Cannot read file: ${error.message}` });
          this.failedThisSession.add(a.file.id);
          this.deps.onChange();
          return this.pump();
        case "network":
          return this.waitForNetwork(a);
        default:
          return this.recordFailure(a, error.message);
      }
    })();
  }

  // ---- Failure handling ----

  private async handleError(a: ActiveUpload, e: unknown) {
    if (this.active !== a) return;
    if (e instanceof AuthLostError) {
      await this.cancelActive();
      this.deps.onAuthLost?.();
      return;
    }
    if (e instanceof NetworkError) return this.waitForNetwork(a);
    if (e instanceof ApiError && e.status === 404 && /not been reported/i.test(e.message)) {
      await this.cancelActive();
      await this.deps.requestReport().catch(() => undefined);
      return this.scheduleRetry(1_000);
    }
    if (e instanceof ApiError && e.status === 409) {
      await this.deps.files.update(a.file.id, { uploadJobId: null });
    }
    await this.recordFailure(a, e instanceof Error ? e.message : String(e));
  }

  /** Connectivity problems are not the file's fault: pause and retry without counting a failure. */
  private async waitForNetwork(a: ActiveUpload) {
    if (this.active !== a) return;
    await this.cancelActive();
    this.scheduleRetry(this.deps.getNetwork() === "none" ? 15_000 : 5_000);
  }

  private async recordFailure(a: ActiveUpload, message: string) {
    if (this.active !== a) return;
    await this.cancelActive();
    const attempts = (this.failures.get(a.file.id) ?? 0) + 1;
    this.failures.set(a.file.id, attempts);
    if (attempts >= (this.deps.maxAttempts ?? 5)) {
      await this.deps.files.update(a.file.id, { localStatus: "failed", lastError: message });
      this.failedThisSession.add(a.file.id);
      this.failures.delete(a.file.id);
      this.deps.onChange();
      return this.pump();
    }
    await this.deps.files.update(a.file.id, { lastError: message });
    this.deps.onChange();
    this.scheduleRetry(Math.min(60_000, 2_000 * 2 ** (attempts - 1)));
  }

  private async markCompleted(a: ActiveUpload) {
    if (this.active !== a) return;
    await this.deps.files.update(a.file.id, {
      localStatus: "completed",
      uploadedBytes: a.file.sizeBytes,
      uploadRequested: false,
      lastError: null,
    });
    this.failures.delete(a.file.id);
    this.active = null;
    this.deps.onChange();
    void this.pump();
  }

  private async saveProgress(a: ActiveUpload, uploadedBytes: number) {
    await this.deps.files.update(a.file.id, { uploadedBytes });
    this.deps.onChange();
  }

  private async cancelActive() {
    const a = this.active;
    this.active = null;
    if (a?.jobId) await this.deps.executor.cancelJob(a.jobId);
    if (a) this.deps.onChange();
  }

  private scheduleRetry(ms: number) {
    if (this.stopped || this.retryTimer) return;
    const set = this.deps.setTimer ?? ((fn, t) => setTimeout(fn, t));
    this.retryTimer = set(() => {
      this.retryTimer = null;
      void this.pump();
    }, ms);
  }

  private clearRetry() {
    if (!this.retryTimer) return;
    (this.deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.retryTimer);
    this.retryTimer = null;
  }
}
