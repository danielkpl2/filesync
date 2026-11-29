import { buildManifestBatches } from "../manifest";
import type { LocalFile } from "../types";

const settings = { syncMode: "auto" as const, connectivityPolicy: "wifi-only" as const };

function files(n: number, overrides: Partial<LocalFile> = {}): LocalFile[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `f${i}`,
    relativePath: `test-files/f${i}.bin`,
    filename: `f${i}.bin`,
    sizeBytes: 10,
    mimeType: "application/octet-stream",
    modifiedAt: Date.UTC(2026, 10, 28),
    checksumSha256: null,
    isPresentLocally: true,
    localStatus: "queued",
    uploadedBytes: 0,
    uploadJobId: null,
    lastError: null,
    excludeFromAutoUpload: false,
    uploadRequested: false,
    deletedAt: null,
    deletionReported: true,
    downloadPending: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }));
}

describe("buildManifestBatches", () => {
  it("sends an empty inventory as a single final batch", () => {
    const batches = buildManifestBatches([], settings, "scan-1");
    expect(batches).toEqual([{ scanId: "scan-1", isFinalBatch: true, syncMode: "auto", connectivityPolicy: "wifi-only", files: [] }]);
  });

  it("splits large inventories and marks only the last batch final", () => {
    const batches = buildManifestBatches(files(1201), settings, "scan-1", 500);
    expect(batches.map((b) => b.files.length)).toEqual([500, 500, 201]);
    expect(batches.map((b) => b.isFinalBatch)).toEqual([false, false, true]);
    expect(new Set(batches.map((b) => b.scanId))).toEqual(new Set(["scan-1"]));
  });

  it("marks the batch final when the count is an exact multiple of the batch size", () => {
    expect(buildManifestBatches(files(1000), settings, "s", 500).map((b) => b.isFinalBatch)).toEqual([false, true]);
  });

  it("excludes tombstoned files and maps fields for the backend", () => {
    const [batch] = buildManifestBatches([...files(1), ...files(1, { id: "gone", deletedAt: 5 })], settings, "s");
    expect(batch.files).toEqual([
      {
        id: "f0",
        filename: "f0.bin",
        relativePath: "test-files/f0.bin",
        sizeBytes: 10,
        mimeType: "application/octet-stream",
        modifiedAt: "2026-11-28T00:00:00.000Z",
        checksumSha256: null,
        status: "queued",
        isPresentLocally: true,
      },
    ]);
  });
});
