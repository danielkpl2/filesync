import { describe, expect, it } from "vitest";
import { formatBytes, formatRelative } from "./format";

describe("formatBytes", () => {
  it.each([
    [0, "0 B"],
    [1023, "1023 B"],
    [1_200_000, "1.1 MB"],
    [200 * 1024 * 1024, "200 MB"],
    [5 * 1024 ** 3, "5.0 GB"],
  ])("%d -> %s", (bytes, expected) => expect(formatBytes(bytes)).toBe(expected));
});

describe("formatRelative", () => {
  const now = new Date("2026-11-28T12:00:00Z");
  it.each([
    [null, "never"],
    ["2026-11-28T11:59:55Z", "just now"],
    ["2026-11-28T11:58:00Z", "2 minutes ago"],
    ["2026-11-28T11:00:00Z", "1 hour ago"],
    ["2026-11-25T12:00:00Z", "3 days ago"],
  ])("%s -> %s", (iso, expected) => expect(formatRelative(iso, now)).toBe(expected));
});
