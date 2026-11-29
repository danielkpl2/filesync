import type { PartFailure, PartTransfer, TransferExecutor, TransferListener, TransferTaskInfo } from "./transfer";

export interface JsExecutorDeps {
  /** Reads `length` bytes at `offset` from the file. */
  readRange(fileUri: string, offset: number, length: number): Uint8Array;
  /** PUTs the body to the URL and returns status + ETag header. Throws on network failure. */
  put(url: string, body: Uint8Array, signal: AbortSignal): Promise<{ status: number; etag: string | null }>;
  concurrency?: number;
}

interface Task extends PartTransfer {
  taskId: string;
  state: "queued" | "running";
  controller?: AbortController;
}

/**
 * Phase 3 stand-in executor: uploads parts with fetch from the JS process, so transfers only progress while the
 * app is running. Same interface and event semantics as the Phase 4 native executors.
 */
export class JsTransferExecutor implements TransferExecutor {
  readonly name = "JavaScript (foreground only)";
  readonly runsInBackground = false;
  private tasks: Task[] = [];
  private listener: TransferListener | null = null;
  private seq = 0;

  constructor(private readonly deps: JsExecutorDeps) {}

  setListener(listener: TransferListener | null) {
    this.listener = listener;
  }

  async enqueuePart(part: PartTransfer) {
    this.removeQueued(part.jobId, part.partNumber);
    const task: Task = { ...part, taskId: `js-${++this.seq}`, state: "queued" };
    this.tasks.push(task);
    this.drain();
    return { taskId: task.taskId };
  }

  async cancelJob(jobId: string) {
    for (const t of this.tasks.filter((t) => t.jobId === jobId)) t.controller?.abort();
    this.tasks = this.tasks.filter((t) => t.jobId !== jobId);
  }

  async getTasks(): Promise<TransferTaskInfo[]> {
    return this.tasks.map(({ taskId, jobId, partNumber, state }) => ({ taskId, jobId, partNumber, state }));
  }

  private removeQueued(jobId: string, partNumber: number) {
    this.tasks = this.tasks.filter((t) => !(t.jobId === jobId && t.partNumber === partNumber && t.state === "queued"));
  }

  private drain() {
    const limit = this.deps.concurrency ?? 3;
    while (this.tasks.filter((t) => t.state === "running").length < limit) {
      const next = this.tasks.find((t) => t.state === "queued");
      if (!next) return;
      next.state = "running";
      next.controller = new AbortController();
      void this.run(next);
    }
  }

  private async run(task: Task) {
    const signal = task.controller!.signal;
    let result: { ok: true; etag: string | null } | { ok: false; error: PartFailure };
    try {
      let body: Uint8Array;
      try {
        body = this.deps.readRange(task.fileUri, task.offset, task.length);
        if (body.byteLength !== task.length) throw new Error(`Read ${body.byteLength} of ${task.length} bytes`);
      } catch (e) {
        throw { kind: "file", message: e instanceof Error ? e.message : String(e) } satisfies PartFailure;
      }
      let response: { status: number; etag: string | null };
      try {
        response = await this.deps.put(task.url, body, signal);
      } catch (e) {
        if (signal.aborted) return;
        throw { kind: "network", message: e instanceof Error ? e.message : String(e) } satisfies PartFailure;
      }
      if (response.status >= 200 && response.status < 300) result = { ok: true, etag: response.etag };
      else if (response.status === 403) result = { ok: false, error: { kind: "url-rejected", status: 403, message: "S3 rejected the presigned URL (expired?)" } };
      else result = { ok: false, error: { kind: "http", status: response.status, message: `S3 returned HTTP ${response.status}` } };
    } catch (e) {
      result = { ok: false, error: e as PartFailure };
    } finally {
      this.tasks = this.tasks.filter((t) => t !== task);
      this.drain();
    }
    if (signal.aborted) return;
    if (result.ok) this.listener?.onPartCompleted({ jobId: task.jobId, partNumber: task.partNumber, etag: result.etag });
    else this.listener?.onPartFailed({ jobId: task.jobId, partNumber: task.partNumber, error: result.error });
  }
}
