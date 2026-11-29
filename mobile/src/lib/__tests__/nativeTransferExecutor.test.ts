import type { NativePartEvent } from "../../../modules/background-uploader";
import { NativeTransferExecutor, type BackgroundUploaderPort } from "../nativeTransferExecutor";

function fakeNative(stored: (NativePartEvent & { ok: boolean })[] = []) {
  const listeners: Record<string, ((e: NativePartEvent) => void)[]> = { onPartCompleted: [], onPartFailed: [] };
  const native: BackgroundUploaderPort = {
    executorName: "WorkManager",
    enqueuePart: jest.fn(async () => "task-1"),
    cancelJob: jest.fn(async () => undefined),
    cancelQueued: jest.fn(async () => []),
    getTasks: jest.fn(async () => []),
    drainResults: jest.fn(async () => stored.splice(0)),
    addListener: (event, l) => {
      listeners[event].push(l);
      return { remove: () => (listeners[event] = listeners[event].filter((x) => x !== l)) };
    },
  };
  return { native, emit: (event: string, e: NativePartEvent) => listeners[event].forEach((l) => l(e)), listeners };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("NativeTransferExecutor", () => {
  it("forwards native events to the listener", () => {
    const { native, emit } = fakeNative();
    const executor = new NativeTransferExecutor(native);
    const completed: number[] = [];
    const failed: string[] = [];
    executor.setListener({ onPartCompleted: (e) => completed.push(e.partNumber), onPartFailed: (e) => failed.push(e.error.kind) });

    emit("onPartCompleted", { jobId: "j", partNumber: 2, etag: '"e"' });
    emit("onPartFailed", { jobId: "j", partNumber: 3, error: { kind: "url-rejected", status: 403, message: "expired" } });
    emit("onPartFailed", { jobId: "j", partNumber: 4, error: { kind: "weird", message: "?" } });

    expect(completed).toEqual([2]);
    expect(failed).toEqual(["url-rejected", "http"]);
    expect(executor.name).toBe("WorkManager");
    expect(executor.runsInBackground).toBe(true);
  });

  it("replays results stored while no listener was attached", async () => {
    const { native } = fakeNative([
      { jobId: "j", partNumber: 1, ok: true, etag: '"a"' },
      { jobId: "j", partNumber: 2, ok: false, error: { kind: "http", status: 500, message: "boom" } },
    ]);
    const executor = new NativeTransferExecutor(native);
    const seen: string[] = [];
    executor.setListener({ onPartCompleted: (e) => seen.push(`ok:${e.partNumber}`), onPartFailed: (e) => seen.push(`fail:${e.partNumber}`) });
    await flush();
    expect(seen).toEqual(["ok:1", "fail:2"]);
  });

  it("detaches listeners", () => {
    const { native, listeners } = fakeNative();
    const executor = new NativeTransferExecutor(native);
    executor.setListener({ onPartCompleted: () => undefined, onPartFailed: () => undefined });
    executor.setListener(null);
    expect(listeners.onPartCompleted).toHaveLength(0);
  });

  it("delegates enqueue, cancel and task listing", async () => {
    const { native } = fakeNative();
    const executor = new NativeTransferExecutor(native);
    const part = { jobId: "j", partNumber: 1, url: "u", fileUri: "f", offset: 0, length: 1, allowCellular: false };
    expect(await executor.enqueuePart(part)).toEqual({ taskId: "task-1" });
    expect(native.enqueuePart).toHaveBeenCalledWith(part);
    await executor.cancelJob("j");
    expect(native.cancelJob).toHaveBeenCalledWith("j");
  });
});
