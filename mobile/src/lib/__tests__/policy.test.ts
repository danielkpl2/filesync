import { describeFile } from "../fileStatus";
import { normalizeApiUrl, parseSettings } from "../settings";
import { networkKind, shouldAutoUpload, transferBlock } from "../syncPolicy";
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

  it("defaults to Manual + Wi-Fi only on a fresh install", () => {
    expect(parseSettings([], defaults)).toEqual({ ...defaults, syncMode: "manual", connectivityPolicy: "wifi-only", lastManifestSync: null });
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
  const base = { isPresentLocally: true, localStatus: "queued", sizeBytes: 100, uploadedBytes: 0 } as LocalFile;

  it("explains why a waiting file is not moving", () => {
    expect(describeFile(base, "wifi-only", "cellular").label).toBe("… Waiting for Wi-Fi");
    expect(describeFile(base, "wifi-only", "none").label).toBe("… Waiting for network");
    expect(describeFile(base, "wifi-only", "wifi").label).toBe("… Waiting to upload");
  });

  it("shows progress, synced and missing states", () => {
    expect(describeFile({ ...base, localStatus: "uploading", uploadedBytes: 65 }, "wifi-only", "wifi")).toMatchObject({ label: "↑ Uploading 65%", progress: 0.65 });
    expect(describeFile({ ...base, localStatus: "completed" }, "wifi-only", "wifi").label).toBe("✓ Synced");
    expect(describeFile({ ...base, isPresentLocally: false }, "wifi-only", "wifi").status).toBe("missing");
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
