import { NetworkError, type BackendFileState } from "../api";
import { DOWNLOAD_SPACE_MARGIN, DownloadCoordinator, type DownloadCoordinatorDeps } from "../downloads";
import type { DownloadExecutor, DownloadListener, DownloadTransfer } from "../transfer";
import type { LocalFile, Settings } from "../types";

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

const remote = (id: string, overrides: Partial<BackendFileState> = {}): BackendFileState => ({
  id,
  filename: `${id}.pdf`,
  syncStatus: "synced",
  sizeBytes: 100,
  jobId: null,
  uploadedBytes: 100,
  cloudVerifiedAt: "x",
  cloudDeletedAt: null,
  location: "cloud",
  ...overrides,
});

class FakeExecutor implements DownloadExecutor {
  readonly runsInBackground = true;
  queued: DownloadTransfer[] = [];
  replaced: string[] = [];
  listener: DownloadListener | null = null;
  async enqueueDownload(d: DownloadTransfer, replace = false) {
    if (replace) this.replaced.push(d.fileId);
    this.queued = [...this.queued.filter((q) => q.fileId !== d.fileId), d];
  }
  async cancelDownload(fileId: string) {
    this.queued = this.queued.filter((q) => q.fileId !== fileId);
  }
  async getDownloads() {
    return this.queued.map((q) => ({ fileId: q.fileId, state: "queued" as const }));
  }
  setDownloadListener(l: DownloadListener | null) {
    this.listener = l;
  }
}

function setup(opts: { remote?: BackendFileState[]; local?: LocalFile[]; settings?: Partial<Settings>; free?: number } = {}) {
  const rows = new Map((opts.local ?? []).map((f) => [f.id, f]));
  const executor = new FakeExecutor();
  const settings: Settings = {
    deviceId: "dev",
    deviceName: "d",
    apiBaseUrl: "x",
    syncMode: "auto",
    connectivityPolicy: "wifi-only",
    syncDirection: "two-way",
    conflictPolicy: "ask",
    lastManifestSync: null,
    ...opts.settings,
  };
  const refresh = jest.fn(async () => undefined);
  const deps: DownloadCoordinatorDeps = {
    api: {
      downloadUrl: jest.fn(async (_d: string, id: string) => ({
        fileId: id,
        url: `https://s3/${id}?v=${Math.random()}`,
        expiresAt: "",
        sizeBytes: 100,
        etag: null,
        filename: `${id}.pdf`,
        relativePath: `cloud/${id}.pdf`,
      })),
      keepBoth: jest.fn(async (_d: string, id: string) => ({ copyFileId: `${id}-copy`, copyFilename: `${id} (cloud copy).pdf` })),
    },
    files: {
      all: async () => [...rows.values()],
      get: async (id) => rows.get(id) ?? null,
      save: async (f) => void rows.set(f.id, f),
      remove: async (id) => void rows.delete(id),
    },
    executor,
    getSettings: () => settings,
    getNetwork: () => "wifi",
    freeSpace: () => opts.free ?? 10 * DOWNLOAD_SPACE_MARGIN,
    fileUri: (p) => `file:///sync/${p}`,
    remoteFiles: () => opts.remote ?? [],
    requestRefresh: refresh,
    onChange: () => undefined,
    requestUpload: jest.fn(async () => undefined),
    now: () => 1,
  };
  const coordinator = new DownloadCoordinator(deps);
  coordinator.start();
  return { coordinator, executor, rows, deps, settings, refresh };
}

describe("DownloadCoordinator", () => {
  it("writes a pending row under the cloud ID before handing the download to the executor", async () => {
    const { coordinator, executor, rows } = setup({ remote: [remote("web-1")] });
    expect(await coordinator.request(["web-1"])).toEqual([]);
    expect(rows.get("web-1")).toMatchObject({ downloadPending: true, isPresentLocally: false, localStatus: "completed", relativePath: "cloud/web-1.pdf" });
    expect(executor.queued[0]).toMatchObject({ fileId: "web-1", destUri: "file:///sync/cloud/web-1.pdf", expectedSize: 100, allowCellular: false });
  });

  it("auto-downloads cloud-only files in Auto + two-way, but not files deleted on this device", async () => {
    const tombstone = { id: "gone", deletedAt: 5, relativePath: "x", downloadPending: false } as LocalFile;
    const { coordinator, executor } = setup({ remote: [remote("web-1"), remote("gone"), remote("both", { location: "both" })], local: [tombstone] });
    expect(await coordinator.sweep()).toBe(1);
    expect(executor.queued.map((q) => q.fileId)).toEqual(["web-1"]);
  });

  it("does not auto-download in Manual, upload-only, or when the network is blocked", async () => {
    for (const settings of [{ syncMode: "manual" as const }, { syncDirection: "upload-only" as const }]) {
      const { coordinator, executor } = setup({ remote: [remote("web-1")], settings });
      expect(await coordinator.sweep()).toBe(0);
      expect(executor.queued).toHaveLength(0);
    }
    const blocked = setup({ remote: [remote("web-1")] });
    blocked.deps.getNetwork = () => "cellular";
    expect(await blocked.coordinator.sweep()).toBe(0);
  });

  it("checks free space including downloads already pending", async () => {
    const { coordinator } = setup({ remote: [remote("a"), remote("b")], free: DOWNLOAD_SPACE_MARGIN + 150 });
    expect(await coordinator.request(["a"])).toEqual([]);
    expect(await coordinator.request(["b"])).toEqual([expect.stringMatching(/Not enough space/)]);
  });

  it("never overwrites a different local file at the same path", async () => {
    const other = { id: "local-9", relativePath: "cloud/web-1.pdf", deletedAt: null } as LocalFile;
    const { coordinator, executor } = setup({ remote: [remote("web-1")], local: [other] });
    expect(await coordinator.request(["web-1"])).toEqual([expect.stringMatching(/different file already exists/)]);
    expect(executor.queued).toHaveLength(0);
  });

  it("refreshes on completion so the scan adopts the file", async () => {
    const { coordinator, executor, refresh } = setup({ remote: [remote("web-1")] });
    await coordinator.request(["web-1"]);
    executor.listener!.onDownloadCompleted({ fileId: "web-1", sizeBytes: 100 });
    expect(refresh).toHaveBeenCalled();
  });

  it("retries with a fresh URL when S3 rejects it, otherwise drops the pending row and records the error", async () => {
    const { coordinator, executor, rows } = setup({ remote: [remote("web-1")] });
    await coordinator.request(["web-1"]);
    const firstUrl = executor.queued[0].url;
    executor.listener!.onDownloadFailed({ fileId: "web-1", error: { kind: "url-rejected", message: "expired" } });
    await flush();
    expect(executor.queued[0].url).not.toBe(firstUrl);

    executor.listener!.onDownloadFailed({ fileId: "web-1", error: { kind: "http", status: 500, message: "S3 returned HTTP 500" } });
    await flush();
    expect(rows.has("web-1")).toBe(false);
    expect(coordinator.errors.get("web-1")).toBe("S3 returned HTTP 500");
    // Not retried automatically this session.
    executor.queued = [];
    expect(await coordinator.sweep()).toBe(0);
  });

  it("drops pending rows the executor no longer knows about on startup", async () => {
    const pending = { id: "web-1", downloadPending: true, deletedAt: null } as LocalFile;
    const { coordinator, rows } = setup({ local: [pending] });
    await coordinator.reconcile();
    expect(rows.has("web-1")).toBe(false);
  });

  it("re-enqueues queued downloads on foreground takeover", async () => {
    const { coordinator, executor } = setup({ remote: [remote("web-1")] });
    await coordinator.request(["web-1"]);
    await coordinator.takeOver();
    expect(executor.replaced).toEqual(["web-1"]);
  });

  it("explains when the server is unreachable", async () => {
    const { coordinator, deps } = setup({ remote: [remote("web-1")] });
    deps.api.downloadUrl = jest.fn(async () => Promise.reject(new NetworkError("offline")));
    expect(await coordinator.request(["web-1"])).toEqual(["Cannot reach the server."]);
  });

  it("updates a local file that changed in the cloud only, keeping the old version in place until done", async () => {
    const local = { id: "f1", relativePath: "cloud/f1.pdf", deletedAt: null, isPresentLocally: true, downloadPending: false, sizeBytes: 50, modifiedAt: 7, createdAt: 1 } as LocalFile;
    const { coordinator, executor, rows } = setup({ remote: [remote("f1", { location: "both", cloudChanged: true })], local: [local] });
    expect(await coordinator.sweep()).toBe(1);
    expect(executor.queued[0].fileId).toBe("f1");
    expect(rows.get("f1")).toMatchObject({ downloadPending: true, isPresentLocally: true, sizeBytes: 50, modifiedAt: 7, uploadedBytes: 100 });
  });

  it("leaves conflicts alone under the Ask policy", async () => {
    const local = { id: "f1", relativePath: "cloud/f1.pdf", deletedAt: null, isPresentLocally: true, downloadPending: false } as LocalFile;
    const { coordinator, executor, deps } = setup({ remote: [remote("f1", { location: "both", cloudChanged: true, localChanged: true, conflict: true })], local: [local] });
    expect(await coordinator.sweep()).toBe(0);
    expect(executor.queued).toHaveLength(0);
    expect(deps.requestUpload).not.toHaveBeenCalled();
  });

  it("resolves keep-both: downloads the cloud copy as a new file and uploads the local version", async () => {
    const local = { id: "f1", relativePath: "cloud/f1.pdf", deletedAt: null, isPresentLocally: true, downloadPending: false } as LocalFile;
    const { coordinator, executor, deps } = setup({ remote: [remote("f1", { location: "both", conflict: true })], local: [local] });
    await coordinator.resolve("f1", "keep-both");
    expect(deps.api.keepBoth).toHaveBeenCalledWith("dev", "f1");
    expect(executor.queued.map((q) => q.fileId)).toEqual(["f1-copy"]);
    expect(deps.requestUpload).toHaveBeenCalledWith(["f1"]);
  });

  it("applies Newest wins automatically", async () => {
    const local = { id: "f1", relativePath: "cloud/f1.pdf", deletedAt: null, isPresentLocally: true, downloadPending: false, modifiedAt: 1000 } as LocalFile;
    const r = remote("f1", { location: "both", conflict: true, cloudChanged: true, localChanged: true, cloudModifiedAt: new Date(5000).toISOString() });
    const { coordinator, executor } = setup({ remote: [r], local: [local], settings: { conflictPolicy: "newest" } });
    await coordinator.sweep();
    // Cloud is newer: its version is downloaded over the local one.
    expect(executor.queued.map((q) => q.fileId)).toEqual(["f1"]);
  });

  it("cancelling a new download keeps it cloud-only and stops Auto from fetching it again", async () => {
    const { coordinator, executor, rows } = setup({ remote: [remote("web-1")] });
    await coordinator.request(["web-1"]);
    await coordinator.cancel("web-1");
    expect(executor.queued).toHaveLength(0);
    expect(rows.get("web-1")).toMatchObject({ downloadPending: false });
    expect(rows.get("web-1")!.deletedAt).not.toBeNull();
    expect(await coordinator.sweep()).toBe(0);
    // A manual download still works.
    expect(await coordinator.request(["web-1"])).toEqual([]);
    expect(rows.get("web-1")).toMatchObject({ downloadPending: true, deletedAt: null });
  });

  it("cancelling an update keeps the current local version", async () => {
    const local = { id: "f1", relativePath: "cloud/f1.pdf", deletedAt: null, isPresentLocally: true, downloadPending: false, sizeBytes: 50, modifiedAt: 7 } as LocalFile;
    const { coordinator, rows } = setup({ remote: [remote("f1", { location: "both", cloudChanged: true })], local: [local] });
    await coordinator.sweep();
    await coordinator.cancel("f1");
    expect(rows.get("f1")).toMatchObject({ downloadPending: false, isPresentLocally: true, deletedAt: null, sizeBytes: 50 });
  });
});
