import { describeFile } from "../fileStatus";
import { normalizeApiUrl, parseSettings } from "../settings";
import { isUploadEligible, networkKind, shouldAutoUpload, transferBlock } from "../syncPolicy";
import { fillPseudoRandom, nextTestFileName } from "../testFiles";
import type { LocalFile } from "../types";

describe("networkKind", () => {
  it.each([
    [{ type: "WIFI", isConnected: true }, "wifi"],
    [{ type: "ETHERNET", isConnected: true }, "wifi"],
    [{ type: "CELLULAR", isConnected: true }, "cellular"],
    [{ type: "VPN", isConnected: true }, "other"],
    [{ type: "WIFI", isConnected: false }, "none"],
    [{ type: "WIFI", isConnected: true, isInternetReachable: false }, "none"],
    [null, "none"],
  ])("%j -> %s", (state, expected) => expect(networkKind(state)).toBe(expected));
});

describe("transferBlock", () => {
  it("allows Wi-Fi under both policies", () => {
    expect(transferBlock("wifi-only", "wifi")).toBeNull();
    expect(transferBlock("wifi-and-cellular", "wifi")).toBeNull();
  });
  it("blocks mobile data and unknown networks under Wi-Fi only", () => {
    expect(transferBlock("wifi-only", "cellular")).toBe("waiting-for-wifi");
    expect(transferBlock("wifi-only", "other")).toBe("waiting-for-wifi");
  });
  it("allows mobile data when permitted", () => expect(transferBlock("wifi-and-cellular", "cellular")).toBeNull());
  it("waits for any network when offline", () => expect(transferBlock("wifi-and-cellular", "none")).toBe("waiting-for-network"));
});

describe("shouldAutoUpload", () => {
  it("only in auto mode and not for files excluded after a cloud deletion", () => {
    expect(shouldAutoUpload("auto", { excludeFromAutoUpload: false })).toBe(true);
    expect(shouldAutoUpload("manual", { excludeFromAutoUpload: false })).toBe(false);
    expect(shouldAutoUpload("auto", { excludeFromAutoUpload: true })).toBe(false);
  });
});

describe("parseSettings", () => {
  const defaults = { deviceId: "new-id", deviceName: "Pixel", apiBaseUrl: "http://10.0.2.2:5080" };

  it("defaults to Manual + Wi-Fi only + upload only on a fresh install", () => {
    expect(parseSettings([], defaults)).toEqual({
      ...defaults,
      syncMode: "manual",
      connectivityPolicy: "wifi-only",
      syncDirection: "upload-only",
      conflictPolicy: "ask",
      lastManifestSync: null,
    });
  });

  it("reads the sync direction and rejects unknown values", () => {
    expect(parseSettings([{ key: "syncDirection", value: "two-way" }], defaults).syncDirection).toBe("two-way");
    expect(parseSettings([{ key: "syncDirection", value: "sideways" }], defaults).syncDirection).toBe("upload-only");
  });

  it("reads stored values and ignores invalid ones", () => {
    const s = parseSettings(
      [
        { key: "deviceId", value: "stored-id" },
        { key: "syncMode", value: "auto" },
        { key: "connectivityPolicy", value: "bogus" },
        { key: "lastManifestSync", value: "1700000000000" },
      ],
      defaults,
    );
    expect(s).toMatchObject({ deviceId: "stored-id", syncMode: "auto", connectivityPolicy: "wifi-only", lastManifestSync: 1700000000000 });
  });
});

describe("normalizeApiUrl", () => {
  it.each([
    ["http://10.0.2.2:5080/", "http://10.0.2.2:5080"],
    ["  192.168.1.20:5080 ", "http://192.168.1.20:5080"],
    ["https://1.2.3.4", "https://1.2.3.4"],
    ["", null],
    ["http://", null],
    ["not a url", null],
  ])("%j -> %j", (input, expected) => expect(normalizeApiUrl(input)).toBe(expected));
});

describe("describeFile", () => {
  const base = {
    id: "f",
    isPresentLocally: true,
    localStatus: "queued",
    sizeBytes: 100,
    uploadedBytes: 0,
    deletedAt: null,
    uploadRequested: false,
    excludeFromAutoUpload: false,
    uploadJobId: null,
    lastError: null,
  } as unknown as LocalFile;
  const ctx = { policy: "wifi-only" as const, network: "wifi" as const, mode: "auto" as const, activeFileId: null };

  it("explains why a queued file is not moving", () => {
    expect(describeFile(base, { ...ctx, network: "cellular" }).label).toBe("… Waiting for Wi-Fi");
    expect(describeFile(base, { ...ctx, network: "none" }).label).toBe("… Waiting for network");
    expect(describeFile(base, ctx).label).toBe("… Queued for upload");
  });

  it("offers Upload in Manual mode", () => {
    expect(describeFile(base, { ...ctx, mode: "manual" })).toMatchObject({ label: "… Waiting to upload", canUpload: true });
    expect(describeFile({ ...base, uploadRequested: true }, { ...ctx, mode: "manual" }).canUpload).toBe(false);
  });

  it("distinguishes the active upload from a paused one", () => {
    const partial = { ...base, localStatus: "uploading" as const, uploadedBytes: 65 };
    expect(describeFile(partial, { ...ctx, activeFileId: "f" })).toMatchObject({ label: "↑ Uploading 65%", progress: 0.65, canUpload: false });
    expect(describeFile(partial, { ...ctx, mode: "manual" })).toMatchObject({ label: "‖ Paused 65%", canUpload: true });
    expect(describeFile(partial, { ...ctx, network: "cellular" }).label).toBe("‖ Paused 65% — waiting for Wi-Fi");
  });

  it("shows device-only files after a cloud deletion", () => {
    expect(describeFile({ ...base, excludeFromAutoUpload: true }, ctx)).toMatchObject({ label: "Device only (removed from cloud)", canUpload: true });
  });

  it("shows synced, failed and missing states", () => {
    expect(describeFile({ ...base, localStatus: "completed" }, ctx).label).toBe("✓ Synced");
    expect(describeFile({ ...base, localStatus: "failed", lastError: "boom" }, ctx)).toMatchObject({ label: "! Failed: boom", canUpload: true });
    expect(describeFile({ ...base, isPresentLocally: false }, ctx).status).toBe("missing");
  });
});

describe("isUploadEligible", () => {
  const f = { deletedAt: null, isPresentLocally: true, localStatus: "queued", uploadRequested: false, excludeFromAutoUpload: false } as unknown as LocalFile;
  it("follows Auto/Manual, requests and exclusions", () => {
    expect(isUploadEligible(f, "auto")).toBe(true);
    expect(isUploadEligible(f, "manual")).toBe(false);
    expect(isUploadEligible({ ...f, uploadRequested: true }, "manual")).toBe(true);
    expect(isUploadEligible({ ...f, excludeFromAutoUpload: true }, "auto")).toBe(false);
    expect(isUploadEligible({ ...f, localStatus: "completed" }, "auto")).toBe(false);
    expect(isUploadEligible({ ...f, isPresentLocally: false }, "auto")).toBe(false);
    expect(isUploadEligible({ ...f, deletedAt: 1 }, "auto")).toBe(false);
  });

  it("never uploads automatically in download-only mode, but honours explicit requests", () => {
    expect(isUploadEligible(f, "auto", "download-only")).toBe(false);
    expect(isUploadEligible(f, "auto", "two-way")).toBe(true);
    expect(isUploadEligible({ ...f, uploadRequested: true }, "auto", "download-only")).toBe(true);
  });
});

describe("test files", () => {
  it("picks the next free numbered name", () => {
    const kind = { stem: "clip-large", extension: "mp4" };
    expect(nextTestFileName(kind, [])).toBe("clip-large-01.mp4");
    expect(nextTestFileName(kind, ["clip-large-01.mp4", "clip-large-03.mp4"])).toBe("clip-large-02.mp4");
  });

  it("fills buffers with varying pseudo-random data", () => {
    const a = new Uint8Array(1027);
    const b = new Uint8Array(1027);
    const state = fillPseudoRandom(a, 42);
    fillPseudoRandom(b, state);
    expect(a.some((x) => x !== 0)).toBe(true);
    expect(a.every((x, i) => x === b[i])).toBe(false);
  });
});
