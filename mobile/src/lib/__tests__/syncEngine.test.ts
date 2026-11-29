import { ApiClient, NetworkError } from "../api";
import type { InventoryChanges, ScannedFile } from "../inventory";
import type { ManifestRequest } from "../manifest";
import { SyncEngine } from "../syncEngine";
import type { LocalFile, Settings } from "../types";

class MemoryFiles {
  files: LocalFile[] = [];
  all = async () => [...this.files];
  applyInventory = async (c: InventoryChanges) => {
    for (const f of [...c.inserted, ...c.changed, ...c.restored, ...c.missing]) {
      this.files = [...this.files.filter((x) => x.id !== f.id), f];
    }
  };
  update = async (id: string, patch: Partial<LocalFile>) => {
    this.files = this.files.map((f) => (f.id === id ? { ...f, ...patch } : f));
  };
}

function setup(
  scan: ScannedFile[],
  putManifest: (m: ManifestRequest) => Promise<unknown>,
  remote: Record<string, unknown>[] = [],
  reportDeletedLocally: (id: string) => Promise<unknown> = async () => ({}),
) {
  const files = new MemoryFiles();
  const stored: Partial<Settings> = {};
  const settings: Settings = {
    deviceId: "dev-1",
    deviceName: "Pixel",
    apiBaseUrl: "http://api",
    syncMode: "manual",
    connectivityPolicy: "wifi-only", syncDirection: "upload-only",
    conflictPolicy: "ask",
    lastManifestSync: null,
  };
  const api = {
    putManifest: jest.fn((_id: string, m: ManifestRequest) => putManifest(m)),
    heartbeat: jest.fn(async () => ({})),
    syncState: jest.fn(async () => ({ files: remote })),
    reportDeletedLocally: jest.fn((_d: string, id: string) => reportDeletedLocally(id)),
  };
  let n = 0;
  const engine = new SyncEngine({
    api: api as unknown as ApiClient,
    files,
    settings: { set: async (k, v) => void (stored[k] = v as never) },
    getSettings: () => settings,
    scan: () => scan,
    newId: () => `id-${++n}`,
    appVersion: "1.0",
    now: () => 42,
  });
  return { engine, files, api, stored };
}

const scanned = (name: string): ScannedFile => ({ relativePath: `test-files/${name}`, filename: name, sizeBytes: 10, modifiedAt: 1 });

describe("SyncEngine", () => {
  it("scans the directory, stores new files and reports a complete manifest", async () => {
    const sent: ManifestRequest[] = [];
    const { engine, files, stored } = setup([scanned("a.bin"), scanned("b.bin")], async (m) => sent.push(m));

    const result = await engine.scanAndReport();

    expect(result).toEqual({ ok: true, at: 42 });
    expect(files.files.map((f) => f.filename).sort()).toEqual(["a.bin", "b.bin"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ isFinalBatch: true, syncMode: "manual", connectivityPolicy: "wifi-only" });
    expect(sent[0].files).toHaveLength(2);
    expect(stored.lastManifestSync).toBe(42);
  });

  it("keeps the local inventory and does not record a sync when the server is unreachable", async () => {
    const { engine, files, stored } = setup([scanned("a.bin")], async () => {
      throw new NetworkError("Server unreachable");
    });
    const result = await engine.scanAndReport();
    expect(result).toMatchObject({ ok: false, error: "Server unreachable" });
    expect(files.files).toHaveLength(1);
    expect(stored.lastManifestSync).toBeUndefined();
  });

  it("serialises overlapping calls", async () => {
    let active = 0;
    let maxActive = 0;
    const { engine } = setup([scanned("a.bin")], async () => {
      maxActive = Math.max(maxActive, ++active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    });
    await Promise.all([engine.scanAndReport(), engine.scanAndReport(), engine.scanAndReport()]);
    expect(maxActive).toBe(1);
  });

  it("reports pending local deletions before the manifest", async () => {
    const order: string[] = [];
    const { engine, files } = setup(
      [],
      async () => void order.push("manifest"),
      [],
      async (id) => void order.push(`deleted:${id}`),
    );
    await engine.rescan();
    files.files = [{ ...tombstone("gone"), deletionReported: false }, { ...tombstone("old"), deletionReported: true }];
    await engine.scanAndReport();
    expect(order).toEqual(["deleted:gone", "manifest"]);
    expect(files.files.find((f) => f.id === "gone")!.deletionReported).toBe(true);
  });

  it("adopts backend-verified sync and cloud deletions", async () => {
    const { engine, files } = setup([scanned("a.bin"), scanned("b.bin"), scanned("c.bin")], async () => undefined);
    await engine.rescan();
    const [a, b, c] = [...files.files].sort((x, y) => x.filename.localeCompare(y.filename));
    await files.update(a.id, { localStatus: "uploading" });
    await files.update(b.id, { localStatus: "completed" });
    await files.update(c.id, { localStatus: "uploading" });
    const remote = [
      { id: a.id, syncStatus: "synced", sizeBytes: 10, cloudDeletedAt: null },
      { id: b.id, syncStatus: "waiting", sizeBytes: 10, cloudDeletedAt: "2026-11-29T00:00:00Z" },
      // Backend still verified an older version with a different size: don't adopt.
      { id: c.id, syncStatus: "synced", sizeBytes: 999, cloudDeletedAt: null },
    ];
    const second = setup([scanned("a.bin"), scanned("b.bin"), scanned("c.bin")], async () => undefined, remote);
    second.files.files = files.files;
    await second.engine.scanAndReport();
    const byId = new Map(second.files.files.map((f) => [f.id, f]));
    expect(byId.get(a.id)).toMatchObject({ localStatus: "completed", uploadedBytes: 10 });
    expect(byId.get(b.id)).toMatchObject({ localStatus: "queued", excludeFromAutoUpload: true });
    expect(byId.get(c.id)!.localStatus).toBe("uploading");
  });
});

describe("SyncEngine device commands", () => {
  it("deletes files the dashboard asked this device to delete", async () => {
    const deleted: string[] = [];
    const { engine, files } = setup([scanned("a.bin"), scanned("b.bin")], async () => undefined);
    await engine.rescan();
    const a = files.files.find((f) => f.filename === "a.bin")!;
    const remote = [{ id: a.id, syncStatus: "synced", sizeBytes: 10, cloudDeletedAt: null, deleteOnDeviceRequestedAt: "2026-11-29T09:00:00Z" }];
    const second = setup([scanned("a.bin"), scanned("b.bin")], async () => undefined, remote);
    second.files.files = files.files;
    (second.engine as unknown as { deps: { deleteLocal: (id: string) => Promise<void> } }).deps.deleteLocal = async (id) => void deleted.push(id);
    await second.engine.scanAndReport();
    expect(deleted).toEqual([a.id]);
  });
});

function tombstone(id: string): LocalFile {
  return {
    id,
    relativePath: `test-files/${id}.bin`,
    filename: `${id}.bin`,
    sizeBytes: 1,
    mimeType: "application/octet-stream",
    modifiedAt: 1,
    checksumSha256: null,
    isPresentLocally: false,
    localStatus: "queued",
    uploadedBytes: 0,
    uploadJobId: null,
    lastError: null,
    excludeFromAutoUpload: false,
    uploadRequested: false,
    deletedAt: 5,
    deletionReported: false,
    downloadPending: false,
    createdAt: 1,
    updatedAt: 1,
  };
}
