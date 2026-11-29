/**
 * The transfer executor moves the bytes of individual multipart parts to S3 (design spec sections 13 and 13.1).
 * Orchestration enqueues parts and reacts to events; it never assumes the executor runs in the JS process.
 * Phase 3 ships a JavaScript stand-in; Phase 4 adds native iOS (background URLSession) and Android (WorkManager)
 * executors that implement the same interface and keep running when the app is backgrounded or killed.
 */

export interface PartTransfer {
  jobId: string;
  partNumber: number;
  /** Presigned S3 PUT URL for this part. */
  url: string;
  /** Source file and the byte range of this part. */
  fileUri: string;
  offset: number;
  length: number;
  /** False under the Wi-Fi only policy: native executors then only run on unmetered networks. */
  allowCellular: boolean;
  /**
   * Lets a native executor complete the upload itself right after its last part finishes (the app may be frozen or
   * not running then). Job-scoped capability, like the presigned URLs; orchestration still completes as a fallback.
   */
  completion?: { url: string; token: string };
}

export type PartFailureKind =
  /** Presigned URL expired or was rejected (HTTP 403): request a fresh URL and retry. */
  | "url-rejected"
  /** Could not reach S3: retry when the network is available. */
  | "network"
  /** Other HTTP error from S3: retry with backoff. */
  | "http"
  /** The source file could not be read (deleted or changed). */
  | "file";

export interface PartFailure {
  kind: PartFailureKind;
  status?: number;
  message: string;
}

export interface TransferListener {
  onPartCompleted(event: { jobId: string; partNumber: number; etag: string | null }): void;
  onPartFailed(event: { jobId: string; partNumber: number; error: PartFailure }): void;
}

export interface TransferTaskInfo {
  taskId: string;
  jobId: string;
  partNumber: number;
  state: "queued" | "running";
  /** In-flight bytes, if the executor reports them (best effort, not durable). */
  bytesSent?: number;
}

export interface TransferExecutor {
  /** "JavaScript (foreground only)", "WorkManager" or "URLSession". */
  readonly name: string;
  /** Whether transfers continue while the app is backgrounded or not running. */
  readonly runsInBackground: boolean;
  /** Queues a part; the result is reported through the listener. Re-enqueuing a part replaces any queued copy. */
  enqueuePart(part: PartTransfer): Promise<{ taskId: string }>;
  /** Cancels all queued and running parts of a job. No events are emitted for cancelled parts. */
  cancelJob(jobId: string): Promise<void>;
  /**
   * Optional: cancels only parts that haven't started, returning their numbers, so they can be re-enqueued while
   * the app is in the foreground (Android then runs them as a foreground service instead of deferrable jobs).
   */
  cancelQueued?(jobId: string): Promise<number[]>;
  /** Outstanding tasks, so a relaunched app can re-attach instead of re-enqueuing. */
  getTasks(): Promise<TransferTaskInfo[]>;
  setListener(listener: TransferListener | null): void;
}

// ---- Downloads (design spec 20.0, phase 2c) ----

export interface DownloadTransfer {
  fileId: string;
  /** Presigned S3 GET URL. */
  url: string;
  /** Final location in the sync folder; the file only appears there once complete. */
  destUri: string;
  expectedSize: number;
  allowCellular: boolean;
}

export interface DownloadListener {
  onDownloadCompleted(event: { fileId: string; sizeBytes: number }): void;
  onDownloadFailed(event: { fileId: string; error: PartFailure }): void;
}

export interface DownloadTaskInfo {
  fileId: string;
  state: "queued" | "running";
  bytesWritten?: number;
}

export interface DownloadExecutor {
  readonly runsInBackground: boolean;
  /** Queues a download. An existing one for the file is kept unless `replace` (fresh URL / foreground takeover). */
  enqueueDownload(download: DownloadTransfer, replace?: boolean): Promise<void>;
  cancelDownload(fileId: string): Promise<void>;
  getDownloads(): Promise<DownloadTaskInfo[]>;
  setDownloadListener(listener: DownloadListener | null): void;
}
