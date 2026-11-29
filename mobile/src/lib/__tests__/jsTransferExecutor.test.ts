import { JsTransferExecutor } from "../jsTransferExecutor";
import type { PartTransfer } from "../transfer";

const part = (n: number, overrides: Partial<PartTransfer> = {}): PartTransfer => ({
  jobId: "job",
  partNumber: n,
  url: `https://s3/${n}`,
  fileUri: "file:///f",
  offset: (n - 1) * 4,
  length: 4,
  allowCellular: true,
  ...overrides,
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(put: (url: string, body: Uint8Array, signal: AbortSignal) => Promise<{ status: number; etag: string | null }>, concurrency = 2) {
  const reads: [number, number][] = [];
  const executor = new JsTransferExecutor({
    readRange: (_uri, offset, length) => {
      reads.push([offset, length]);
      return new Uint8Array(length).fill(offset);
    },
    put,
    concurrency,
  });
  const completed: number[] = [];
  const failed: [number, string][] = [];
  executor.setListener({
    onPartCompleted: (e) => completed.push(e.partNumber),
    onPartFailed: (e) => failed.push([e.partNumber, e.error.kind]),
  });
  return { executor, reads, completed, failed };
}

describe("JsTransferExecutor", () => {
  it("uploads the right byte range and reports completion with the ETag", async () => {
    const bodies: Uint8Array[] = [];
    const { executor, reads, completed } = setup(async (_url, body) => {
      bodies.push(body);
      return { status: 200, etag: '"abc"' };
    });
    await executor.enqueuePart(part(2));
    await flush();
    expect(reads).toEqual([[4, 4]]);
    expect(bodies[0]).toEqual(new Uint8Array([4, 4, 4, 4]));
    expect(completed).toEqual([2]);
    expect(await executor.getTasks()).toEqual([]);
  });

  it("limits concurrency", async () => {
    let running = 0;
    let max = 0;
    const { executor, completed } = setup(async () => {
      max = Math.max(max, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return { status: 200, etag: null };
    }, 2);
    for (let n = 1; n <= 5; n++) await executor.enqueuePart(part(n));
    await new Promise((r) => setTimeout(r, 50));
    expect(max).toBe(2);
    expect(completed.sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("classifies failures", async () => {
    const responses: Record<string, () => Promise<{ status: number; etag: null }>> = {
      "https://s3/1": async () => ({ status: 403, etag: null }),
      "https://s3/2": async () => ({ status: 500, etag: null }),
      "https://s3/3": async () => {
        throw new TypeError("Network request failed");
      },
    };
    const { executor, failed } = setup((url) => responses[url](), 5);
    for (let n = 1; n <= 3; n++) await executor.enqueuePart(part(n));
    await flush();
    expect(failed.sort()).toEqual([
      [1, "url-rejected"],
      [2, "http"],
      [3, "network"],
    ]);
  });

  it("reports unreadable files", async () => {
    const executor = new JsTransferExecutor({
      readRange: () => {
        throw new Error("No such file");
      },
      put: async () => ({ status: 200, etag: null }),
    });
    const failed: string[] = [];
    executor.setListener({ onPartCompleted: () => undefined, onPartFailed: (e) => failed.push(e.error.kind) });
    await executor.enqueuePart(part(1));
    await flush();
    expect(failed).toEqual(["file"]);
  });

  it("cancels a job without emitting events", async () => {
    const { executor, completed, failed } = setup(
      (_url, _body, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      1,
    );
    await executor.enqueuePart(part(1));
    await executor.enqueuePart(part(2));
    await flush();
    await executor.cancelJob("job");
    await flush();
    expect(completed).toEqual([]);
    expect(failed).toEqual([]);
    expect(await executor.getTasks()).toEqual([]);
  });
});
