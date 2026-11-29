import { vi } from "vitest";
import type { DeviceFile, DeviceSummary } from "../api";

type Route = { status?: number; body?: unknown };

/** Stubs global fetch with a "METHOD /url" -> response map and records calls. */
export function mockFetch(routes: Record<string, Route | ((body: unknown) => Route)>) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const entry = routes[`${method} ${url}`];
    if (!entry) return new Response(JSON.stringify({ title: "Not mocked" }), { status: 404 });
    const { status = 200, body: responseBody } = typeof entry === "function" ? entry(body) : entry;
    return new Response(responseBody === undefined ? null : JSON.stringify(responseBody), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

const now = new Date().toISOString();

export function device(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    id: "device-1",
    name: "Samsung Galaxy A52",
    platform: "android",
    appVersion: "1.0.0",
    syncMode: "auto",
    connectivityPolicy: "wifi-only",
    createdAt: now,
    lastSeenAt: now,
    lastManifestAt: now,
    isStale: false,
    isRevoked: false,
    files: { waiting: 15, uploading: 2, synced: 12, failed: 1, total: 30 },
    ...overrides,
  };
}

export function file(overrides: Partial<DeviceFile> = {}): DeviceFile {
  return {
    id: "file-1",
    filename: "holiday.jpg",
    relativePath: "test-files/holiday.jpg",
    sizeBytes: 1_200_000,
    mimeType: "image/jpeg",
    modifiedAt: now,
    isPresentOnDevice: true,
    deviceStatus: "queued",
    syncStatus: "waiting",
    jobId: null,
    uploadedBytes: 0,
    progress: 0,
    cloudObjectKey: null,
    cloudVerifiedAt: null,
    cloudDeletedAt: null,
    lastReportedAt: now,
    lastError: null,
    ...overrides,
  };
}
