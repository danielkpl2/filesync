import { NetworkError } from "../api";
import { DOWNLOAD_SPACE_MARGIN, DownloadError, downloadCloudFile, type DownloadDeps } from "../downloads";
import type { LocalFile } from "../types";

function setup(overrides: Partial<DownloadDeps> = {}, live: LocalFile[] = []) {
  const saved: LocalFile[] = [];
  const deps: DownloadDeps = {
    api: {
      downloadUrl: jest.fn(async () => ({
        fileId: "web-1",
        url: "https://s3/x",
        expiresAt: "",
        sizeBytes: 100,
        etag: null,
        filename: "notes.pdf",
        relativePath: "cloud/notes.pdf",
      })),
    },
    files: { live: async () => live, get: async () => null, save: async (f) => void saved.push(f) },
    deviceId: () => "dev",
    freeSpace: () => 10 * DOWNLOAD_SPACE_MARGIN,
    fetchToFile: jest.fn(async () => ({ sizeBytes: 100, modifiedAt: 5 })),
    now: () => 42,
    ...overrides,
  };
  return { deps, saved };
}

describe("downloadCloudFile", () => {
  it("downloads into the backend's path and records the file as already synced under the cloud ID", async () => {
    const { deps, saved } = setup();
    await downloadCloudFile(deps, { id: "web-1", sizeBytes: 100, filename: "notes.pdf" });
    expect(deps.fetchToFile).toHaveBeenCalledWith("https://s3/x", "cloud/notes.pdf");
    expect(saved[0]).toMatchObject({
      id: "web-1",
      relativePath: "cloud/notes.pdf",
      mimeType: "application/pdf",
      localStatus: "completed",
      uploadedBytes: 100,
      isPresentLocally: true,
      deletedAt: null,
    });
  });

  it("refuses when there isn't enough free space", async () => {
    const { deps } = setup({ freeSpace: () => 50 });
    await expect(downloadCloudFile(deps, { id: "web-1", sizeBytes: 100 })).rejects.toThrow(DownloadError);
    expect(deps.api.downloadUrl).not.toHaveBeenCalled();
  });

  it("never overwrites a different local file at the same path", async () => {
    const other = { id: "local-9", relativePath: "cloud/notes.pdf" } as LocalFile;
    const { deps } = setup({}, [other]);
    await expect(downloadCloudFile(deps, { id: "web-1", sizeBytes: 100 })).rejects.toThrow(/different file already exists/);
    expect(deps.fetchToFile).not.toHaveBeenCalled();
  });

  it("rejects an incomplete download", async () => {
    const { deps, saved } = setup({ fetchToFile: jest.fn(async () => ({ sizeBytes: 60, modifiedAt: null })) });
    await expect(downloadCloudFile(deps, { id: "web-1", sizeBytes: 100 })).rejects.toThrow(/60 of 100/);
    expect(saved).toHaveLength(0);
  });

  it("explains when the server is unreachable", async () => {
    const { deps } = setup({ api: { downloadUrl: jest.fn(async () => Promise.reject(new NetworkError("offline"))) } });
    await expect(downloadCloudFile(deps, { id: "web-1", sizeBytes: 100 })).rejects.toThrow("Cannot reach the server.");
  });
});
