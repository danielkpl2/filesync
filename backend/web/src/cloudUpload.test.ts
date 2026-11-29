import { describe, expect, it, vi } from "vitest";
import { uploadToCloud } from "./cloudUpload";
import { mockFetch } from "./test/mockApi";

const created = {
  id: "cu_1",
  deviceId: "device-1",
  fileId: "web-1",
  objectKey: "device-sync/device-1/web-1/a.bin",
  filename: "a.bin",
  sizeBytes: 10,
  partSizeBytes: 4,
  partCount: 3,
  status: "uploading",
  parts: [1, 2, 3].map((n) => ({ partNumber: n, url: `https://s3/part${n}` })),
};

describe("uploadToCloud", () => {
  it("PUTs each byte range to its part URL, reports progress, then completes", async () => {
    const calls = mockFetch({
      "POST /api/devices/device-1/cloud-uploads": { body: created },
      "POST /api/cloud-uploads/cu_1/complete": { body: { ...created, status: "completed" } },
    });
    const put = vi.fn(async (_url: string, _body: Blob) => new Response(null, { status: 200 }));
    const progress: number[] = [];
    const file = new File([new Uint8Array(10)], "a.bin");

    const result = await uploadToCloud("device-1", file, (p) => progress.push(p), put);

    expect(result.status).toBe("completed");
    expect(put.mock.calls.map(([url, body]) => [url, (body as Blob).size]).sort()).toEqual([
      ["https://s3/part1", 4],
      ["https://s3/part2", 4],
      ["https://s3/part3", 2],
    ]);
    expect(progress.at(-1)).toBe(1);
    expect(calls[0].body).toEqual({ filename: "a.bin", sizeBytes: 10, mimeType: "application/octet-stream" });
  });

  it("aborts the upload and explains CORS when S3 can't be reached", async () => {
    const calls = mockFetch({
      "POST /api/devices/device-1/cloud-uploads": { body: created },
      "POST /api/cloud-uploads/cu_1/abort": { body: { ...created, status: "aborted" } },
    });
    const put = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(uploadToCloud("device-1", new File([new Uint8Array(10)], "a.bin"), () => {}, put)).rejects.toThrow(/CORS/);
    expect(calls.some((c) => c.url.endsWith("/abort"))).toBe(true);
  });
});
