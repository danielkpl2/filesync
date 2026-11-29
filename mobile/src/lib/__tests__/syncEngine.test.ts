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
}

function setup(scan: ScannedFile[], putManifest: (m: ManifestRequest) => Promise<unknown>) {
  const files = new MemoryFiles();
  const stored: Partial<Settings> = {};
  const settings: Settings = {
    deviceId: "dev-1",
    deviceName: "Pixel",
    apiBaseUrl: "http://api",
    syncMode: "manual",
    connectivityPolicy: "wifi-only",
    lastManifestSync: null,
  };
  const api = { putManifest: jest.fn((_id: string, m: ManifestRequest) => putManifest(m)), heartbeat: jest.fn(async () => ({})) };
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
});
