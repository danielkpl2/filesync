import { diffInventory, hasChanges, type ScannedFile } from "../inventory";
import type { LocalFile } from "../types";

const NOW = 1_800_000_000_000;
let ids = 0;
const newId = () => `id-${++ids}`;

function file(overrides: Partial<LocalFile> = {}): LocalFile {
  return {
    id: "f1",
    relativePath: "test-files/a.bin",
    filename: "a.bin",
    sizeBytes: 100,
    mimeType: "application/octet-stream",
    modifiedAt: 1000,
    checksumSha256: null,
    isPresentLocally: true,
    localStatus: "completed",
    uploadedBytes: 100,
    uploadJobId: "job-1",
    lastError: null,
    excludeFromAutoUpload: false,
    uploadRequested: false,
    deletedAt: null,
    deletionReported: true,
    downloadPending: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const scanned = (overrides: Partial<ScannedFile> = {}): ScannedFile => ({
  relativePath: "test-files/a.bin",
  filename: "a.bin",
  sizeBytes: 100,
  modifiedAt: 1000,
  ...overrides,
});

beforeEach(() => (ids = 0));

describe("diffInventory", () => {
  it("inserts new files as queued with a new stable id and mime type", () => {
    const c = diffInventory([], [scanned({ relativePath: "test-files/clip.mp4", filename: "clip.mp4" })], NOW, newId);
    expect(c.inserted).toHaveLength(1);
    expect(c.inserted[0]).toMatchObject({ id: "id-1", localStatus: "queued", isPresentLocally: true, mimeType: "video/mp4", createdAt: NOW });
  });

  it("reports no changes for an unchanged file", () => {
    expect(hasChanges(diffInventory([file()], [scanned()], NOW, newId))).toBe(false);
  });

  it("re-queues a file whose content changed, keeping its id", () => {
    const c = diffInventory([file()], [scanned({ sizeBytes: 200, modifiedAt: 2000 })], NOW, newId);
    expect(c.changed).toHaveLength(1);
    expect(c.changed[0]).toMatchObject({ id: "f1", sizeBytes: 200, localStatus: "queued", uploadedBytes: 0, uploadJobId: null });
  });

  it("marks files missing from disk as not present but keeps the record and status", () => {
    const c = diffInventory([file()], [], NOW, newId);
    expect(c.missing).toEqual([expect.objectContaining({ id: "f1", isPresentLocally: false, localStatus: "completed" })]);
  });

  it("does not re-report already missing files", () => {
    expect(hasChanges(diffInventory([file({ isPresentLocally: false })], [], NOW, newId))).toBe(false);
  });

  it("restores a file that reappears unchanged", () => {
    const c = diffInventory([file({ isPresentLocally: false })], [scanned()], NOW, newId);
    expect(c.restored).toEqual([expect.objectContaining({ id: "f1", isPresentLocally: true })]);
  });

  it("gives a new identity to a file at the path of a tombstoned record", () => {
    const c = diffInventory([file({ deletedAt: 5 })], [scanned()], NOW, newId);
    expect(c.inserted).toEqual([expect.objectContaining({ id: "id-1" })]);
    expect(c.missing).toHaveLength(0);
  });

  it("adopts a finished download as synced under the cloud ID", () => {
    const pending = file({ id: "web-1", downloadPending: true, isPresentLocally: false, modifiedAt: null, localStatus: "completed" });
    const c = diffInventory([pending], [scanned({ modifiedAt: 99 })], NOW, newId);
    expect(c.inserted).toHaveLength(0);
    expect(c.changed[0]).toMatchObject({ id: "web-1", downloadPending: false, isPresentLocally: true, localStatus: "completed", modifiedAt: 99 });
  });

  it("does not report a pending download as missing", () => {
    const pending = file({ downloadPending: true, isPresentLocally: false });
    expect(hasChanges(diffInventory([pending], [], NOW, newId))).toBe(false);
  });

  it("ignores a missing modification time when comparing", () => {
    expect(hasChanges(diffInventory([file()], [scanned({ modifiedAt: null })], NOW, newId))).toBe(false);
  });
});
