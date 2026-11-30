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
  /** Changed on both sides (from the last report): never uploaded automatically, only when the user chooses. */
  inConflict?(fileId: string): boolean;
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
    void this.cancelOrphans().finally(() => this.pump());
  }

  /** Cancels executor tasks for jobs no file refers to any more (e.g. cancelled or deleted while tasks kept running). */
  async cancelOrphans() {
    const jobs = new Set((await this.deps.files.live()).map((f) => f.uploadJobId).filter((id): id is string => !!id));
    const orphaned = new Set((await this.deps.executor.getTasks()).map((t) => t.jobId).filter((id) => !jobs.has(id)));
    for (const jobId of orphaned) await this.deps.executor.cancelJob(jobId);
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
      if (!file || !isUploadEligible(file, this.deps.getSettings().syncMode, this.deps.getSettings().syncDirection) || (a.jobId && !stillValid)) {
        await this.cancelActive();
      } else if (blocked) {
        // Connectivity alone: a background executor waits for the network itself (WorkManager constraints /
        // URLSession), and cancelled tasks couldn't be re-queued while the app is frozen. Only step back.
        await this.pauseActive();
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
      .filter((f) => isUploadEligible(f, settings.syncMode, settings.syncDirection))
      .filter((f) => !(f.localStatus === "failed" && this.failedThisSession.has(f.id)))
      .filter((f) => f.uploadRequested || !this.deps.inConflict?.(f.id))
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
      // Aborted or expired on the server: its remaining parts are useless, so cancel them and forget the job;
      // the next attempt creates a new one.
      await this.deps.executor.cancelJob(a.jobId);
      await this.deps.files.update(a.file.id, { uploadJobId: null, uploadedBytes: 0 });
      return this.recordFailure(a, rec.job.lastError ?? `Upload job ${rec.job.status}`);
    }
    if (rec.missingPartNumbers.length === 0) return this.complete(a);
    await this.enqueue(a, rec.missingPartNumbers);
  }

  /**
   * Enqueues parts with the executor. Parts the executor already has queued or running (e.g. native tasks that
   * continued while the app was closed) are re-attached rather than re-enqueued, unless `force` (fresh URL).
   */
  private async enqueue(a: ActiveUpload, partNumbers: number[], force = false) {
    a.phase = "uploading";
    for (const n of partNumbers) a.remaining.add(n);
    this.deps.onChange();
    const inFlight = force ? new Set<number>() : await this.inFlightParts(a.jobId);
    const toSend = partNumbers.filter((n) => !inFlight.has(n));
    if (this.active !== a) return;
    await this.sendParts({ jobId: a.jobId, partSize: a.partSize, file: a.file }, toSend, () => this.active === a);
  }

  private async inFlightParts(jobId: string): Promise<Set<number>> {
    return new Set((await this.deps.executor.getTasks()).filter((t) => t.jobId === jobId).map((t) => t.partNumber));
  }

  private async sendParts(job: { jobId: string; partSize: number; file: LocalFile }, partNumbers: number[], stillWanted: () => boolean) {
    const fileUri = this.deps.fileUri(job.file.relativePath);
    const allowCellular = this.deps.getSettings().connectivityPolicy === "wifi-and-cellular";
    for (let i = 0; i < partNumbers.length; i += URL_BATCH) {
      const { parts, completionToken } = await this.deps.api.partUrls(job.jobId, partNumbers.slice(i, i + URL_BATCH));
      if (!stillWanted()) return;
      const completion = completionToken
        ? { url: `${this.deps.getSettings().apiBaseUrl.replace(/\/+$/, "")}/api/uploads/${encodeURIComponent(job.jobId)}/complete-with-token`, token: completionToken }
        : undefined;
      for (const p of parts) {
        const offset = (p.partNumber - 1) * job.partSize;
        await this.deps.executor.enqueuePart({
          jobId: job.jobId,
          partNumber: p.partNumber,
          url: p.url,
          fileUri,
          offset,
          length: Math.max(0, Math.min(job.partSize, job.file.sizeBytes - offset)),
          allowCellular,
          completion,
        });
      }
    }
  }

  // ---- Native executor support (Phase 4) ----

  /**
   * Re-derives the active upload's state from S3 and the executor. Native executors keep running while JS is
   * suspended, so completion events can be missed; called when the app returns to the foreground and periodically.
   */
  async resync() {
    const a = this.active;
    if (!a || a.phase !== "uploading" || !a.jobId) return;
    try {
      const rec = await this.deps.api.reconcileUpload(a.jobId);
      if (this.active !== a) return;
      if (rec.job.status !== "uploading") return this.continueFrom(a, rec);
      await this.saveProgress(a, rec.job.uploadedBytes);
      a.remaining = new Set(rec.missingPartNumbers);
      if (a.remaining.size === 0) return this.complete(a);
      const inFlight = await this.inFlightParts(a.jobId);
      const lost = rec.missingPartNumbers.filter((n) => !inFlight.has(n));
      if (lost.length > 0) await this.enqueue(a, lost, true);
    } catch (e) {
      await this.handleError(a, e);
    }
  }

  /**
   * Called when the app comes to the foreground: parts the background executor queued while the app was in the
   * background (e.g. retries) may be stuck as deferrable jobs. Re-enqueue the not-yet-started ones now, while the OS
   * allows promoting them (Android: foreground service). Running parts keep going and promote themselves.
   */
  async takeOver() {
    if (!this.deps.executor.cancelQueued) return;
    if (!this.active) await this.pump();
    const a = this.active;
    if (!a || !a.jobId || a.phase !== "uploading") return;
    try {
      const parts = await this.deps.executor.cancelQueued(a.jobId);
      if (parts.length > 0 && this.active === a) await this.enqueue(a, parts, true);
    } catch (e) {
      await this.handleError(a, e);
    }
  }

  /** The Wi-Fi only setting changed: native tasks carry the old network constraint, so re-enqueue everything. */
  async policyChanged() {
    await this.cancelActive();
    for (const f of await this.deps.files.live()) {
      if (f.uploadJobId) await this.deps.executor.cancelJob(f.uploadJobId);
    }
    this.clearRetry();
    await this.pump();
  }

  /**
   * Headless pass for the background task: completes uploads whose parts have all arrived and, for eligible files,
   * hands missing parts to the (native) executor without waiting for them. Unlike the foreground flow it does not
   * track an active upload; the next foreground session or background run picks up the results from S3.
   */
  async backgroundSweep(deadline: number, now: () => number = Date.now): Promise<{ completed: number; enqueued: number }> {
    const summary = { completed: 0, enqueued: 0 };
    const settings = this.deps.getSettings();
    if (transferBlock(settings.connectivityPolicy, this.deps.getNetwork()) !== null) return summary;
    const files = (await this.deps.files.live())
      .filter((f) => isUploadEligible(f, settings.syncMode, settings.syncDirection) && f.localStatus !== "failed")
      .filter((f) => f.uploadRequested || !this.deps.inConflict?.(f.id))
      .sort((x, y) => Number(y.uploadJobId !== null) - Number(x.uploadJobId !== null) || x.createdAt - y.createdAt);

    for (const file of files) {
      if (now() > deadline) break;
      try {
        let job = await this.deps.api.createUpload({
          deviceId: settings.deviceId,
          fileId: file.id,
          filename: file.filename,
          sizeBytes: file.sizeBytes,
          mimeType: file.mimeType,
        });
        if (job.status === "queued") {
          const started = await this.deps.api.startUpload(job.jobId);
          job = { ...job, status: "uploading", partSizeBytes: started.partSizeBytes, partCount: started.partCount };
        }
        await this.deps.files.update(file.id, { uploadJobId: job.jobId, localStatus: "uploading" });
        const rec = await this.deps.api.reconcileUpload(job.jobId);
        await this.deps.files.update(file.id, { uploadedBytes: rec.job.uploadedBytes });
        if (rec.job.status === "completed" || (rec.job.status === "uploading" && rec.missingPartNumbers.length === 0)) {
          const done = rec.job.status === "completed" ? rec.job : await this.deps.api.completeUpload(job.jobId);
          if (done.status === "completed") {
            await this.deps.executor.cancelJob(job.jobId);
            await this.deps.files.update(file.id, { localStatus: "completed", uploadedBytes: file.sizeBytes, uploadRequested: false, lastError: null });
            summary.completed++;
          }
          continue;
        }
        if (rec.job.status !== "uploading") {
          await this.deps.files.update(file.id, { uploadJobId: null });
          continue;
        }
        const inFlight = await this.inFlightParts(job.jobId);
        const toSend = rec.missingPartNumbers.filter((n) => !inFlight.has(n));
        await this.sendParts({ jobId: job.jobId, partSize: job.partSizeBytes ?? 0, file }, toSend, () => true);
        summary.enqueued += toSend.length;
      } catch (e) {
        if (e instanceof AuthLostError) throw e;
        // Leave the file for the next run; network problems are expected in the background.
      }
    }
    this.deps.onChange();
    return summary;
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
        this.failures.delete(a.file.id);
        await this.saveProgress(a, rec.job.uploadedBytes);
        // S3 is authoritative: complete when it has every part, even if some executor events were missed.
        a.remaining = new Set(rec.missingPartNumbers);
        if (a.remaining.size === 0) return this.complete(a);
        // Parts S3 lacks that the executor no longer has (e.g. reported done but not accepted) must be re-sent.
        const inFlight = await this.inFlightParts(jobId);
        const lost = rec.missingPartNumbers.filter((n) => !inFlight.has(n));
        if (lost.length > 0 && this.active === a) await this.enqueue(a, lost, true);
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
              await this.enqueue(a, [partNumber], true);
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
      await this.pauseActive();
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
    await this.pauseActive();
    this.scheduleRetry(this.deps.getNetwork() === "none" ? 15_000 : 5_000);
  }

  private async recordFailure(a: ActiveUpload, message: string) {
    if (this.active !== a) return;
    const attempts = (this.failures.get(a.file.id) ?? 0) + 1;
    this.failures.set(a.file.id, attempts);
    const giveUp = attempts >= (this.deps.maxAttempts ?? 5);
    // Giving up stops the file's transfers; a retry later just steps back and re-derives state from S3.
    if (giveUp) await this.cancelActive();
    else await this.pauseActive();
    if (giveUp) {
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
    // Detach first so events from the cancelled leftovers below are ignored, then drop leftover tasks
    // (e.g. duplicates re-enqueued after a missed event); S3 already has every part.
    this.active = null;
    await this.deps.executor.cancelJob(a.jobId);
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

  /**
   * Steps back from the active upload after a transient problem (API unreachable, an error to retry later). A
   * background executor's tasks are left running, since they handle connectivity themselves and their progress lands
   * in S3 regardless; only the foreground stand-in's tasks are cancelled, since nothing would observe them.
   */
  private async pauseActive() {
    if (this.deps.executor.runsInBackground) {
      if (this.active) {
        this.active = null;
        this.deps.onChange();
      }
      return;
    }
    await this.cancelActive();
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
