import { ApiError, NetworkError } from "../api";
import { deleteFile, type DeletionDeps } from "../deletion";
import type { LocalFile } from "../types";

function setup(overrides: { cloud?: () => Promise<unknown>; local?: () => Promise<unknown>; file?: Partial<LocalFile> } = {}) {
  const file = { id: "f", relativePath: "test-files/f.bin", localStatus: "completed", deletedAt: null, uploadJobId: "job", ...overrides.file } as LocalFile;
  const state = { file };
  const calls: string[] = [];
  const deps: DeletionDeps = {
    api: {
      deleteFromCloud: jest.fn(async () => {
        calls.push("cloud");
        return overrides.cloud?.();
      }),
      reportDeletedLocally: jest.fn(async () => {
        calls.push("report");
        return overrides.local?.();
      }),
    },
    files: {
      get: async () => state.file,
      update: async (_id, patch) => void (state.file = { ...state.file, ...patch }),
    },
    deviceId: () => "dev",
    cancelUpload: async () => void calls.push("cancel"),
    deleteLocalFile: () => void calls.push("rm"),
    now: () => 1000,
  };
  return { deps, state, calls };
}

describe("deleteFile", () => {
  it("device: cancels the upload, removes the file, tombstones and reports it", async () => {
    const { deps, state, calls } = setup();
    await deleteFile(deps, "f", "device");
    expect(calls).toEqual(["cancel", "rm", "report"]);
    expect(state.file).toMatchObject({ deletedAt: 1000, isPresentLocally: false, deletionReported: true });
  });

  it("device while offline: deletes locally and leaves the report pending", async () => {
    const { deps, state } = setup({ local: async () => Promise.reject(new NetworkError("offline")) });
    await deleteFile(deps, "f", "device");
    expect(state.file).toMatchObject({ deletedAt: 1000, deletionReported: false });
  });

  it("cloud: keeps the local file and excludes it from Auto re-upload", async () => {
    const { deps, state, calls } = setup();
    await deleteFile(deps, "f", "cloud");
    expect(calls).toEqual(["cancel", "cloud"]);
    expect(state.file).toMatchObject({ deletedAt: null, localStatus: "queued", excludeFromAutoUpload: true, uploadJobId: null, uploadedBytes: 0 });
  });

  it("cloud requires a connection", async () => {
    const { deps, state } = setup({ cloud: async () => Promise.reject(new NetworkError("offline")) });
    await expect(deleteFile(deps, "f", "cloud")).rejects.toThrow("Cannot reach the server");
    expect(state.file.localStatus).toBe("completed");
  });

  it("everywhere: deletes from the cloud first, then the device", async () => {
    const { deps, state, calls } = setup();
    await deleteFile(deps, "f", "everywhere");
    expect(calls).toEqual(["cancel", "cloud", "rm", "report"]);
    expect(state.file.deletedAt).toBe(1000);
  });

  it("treats files unknown to the backend as having no cloud copy", async () => {
    const { deps, state } = setup({ cloud: async () => Promise.reject(new ApiError(404, "File not found")), local: async () => Promise.reject(new ApiError(404, "File not found")) });
    await deleteFile(deps, "f", "everywhere");
    expect(state.file).toMatchObject({ deletedAt: 1000, deletionReported: true });
  });

  it("ignores already deleted files", async () => {
    const { deps, calls } = setup({ file: { deletedAt: 5 } });
    await deleteFile(deps, "f", "device");
    expect(calls).toEqual([]);
  });
});
