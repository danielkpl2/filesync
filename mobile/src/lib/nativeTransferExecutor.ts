import type { EventSubscription } from "expo-modules-core";
import type { NativePartEvent } from "../../modules/background-uploader";
import type { PartFailureKind, PartTransfer, TransferExecutor, TransferListener, TransferTaskInfo } from "./transfer";

/** Minimal surface of the native module, so this adapter can be unit tested with a fake. */
export interface BackgroundUploaderPort {
  executorName: string;
  enqueuePart(part: PartTransfer): Promise<string>;
  cancelJob(jobId: string): Promise<void>;
  cancelQueued(jobId: string): Promise<number[]>;
  getTasks(): Promise<TransferTaskInfo[]>;
  drainResults(): Promise<(NativePartEvent & { ok: boolean })[]>;
  addListener(event: "onPartCompleted" | "onPartFailed", listener: (e: NativePartEvent) => void): EventSubscription;
}

const FAILURE_KINDS: PartFailureKind[] = ["url-rejected", "network", "http", "file"];

/**
 * Adapts the native background uploader (Android WorkManager / iOS background URLSession) to the TransferExecutor
 * interface. Parts keep uploading while the app is backgrounded or killed; results that arrived while no listener
 * was attached are replayed when one attaches. S3 remains authoritative, so a missed result only delays progress.
 */
export class NativeTransferExecutor implements TransferExecutor {
  readonly name: string;
  readonly runsInBackground = true;
  private subscriptions: EventSubscription[] = [];

  constructor(private readonly native: BackgroundUploaderPort) {
    this.name = native.executorName;
  }

  enqueuePart = async (part: PartTransfer) => ({ taskId: await this.native.enqueuePart(part) });
  cancelJob = (jobId: string) => this.native.cancelJob(jobId);
  cancelQueued = (jobId: string) => this.native.cancelQueued(jobId);
  getTasks = () => this.native.getTasks();

  setListener(listener: TransferListener | null) {
    for (const s of this.subscriptions) s.remove();
    this.subscriptions = [];
    if (!listener) return;

    const emit = (e: NativePartEvent, ok: boolean) => {
      if (ok) {
        listener.onPartCompleted({ jobId: e.jobId, partNumber: e.partNumber, etag: e.etag ?? null });
      } else {
        const kind = FAILURE_KINDS.includes(e.error?.kind as PartFailureKind) ? (e.error!.kind as PartFailureKind) : "http";
        listener.onPartFailed({ jobId: e.jobId, partNumber: e.partNumber, error: { kind, status: e.error?.status, message: e.error?.message ?? "Upload failed" } });
      }
    };
    this.subscriptions = [
      this.native.addListener("onPartCompleted", (e) => emit(e, true)),
      this.native.addListener("onPartFailed", (e) => emit(e, false)),
    ];
    void this.native.drainResults().then((results) => results.forEach((r) => emit(r, r.ok)));
  }
}
