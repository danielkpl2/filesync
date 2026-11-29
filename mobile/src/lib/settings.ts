import {
  CONFLICT_POLICIES,
  CONNECTIVITY_POLICIES,
  SYNC_DIRECTIONS,
  SYNC_MODES,
  type ConflictPolicy,
  type ConnectivityPolicy,
  type Settings,
  type SyncDirection,
  type SyncMode,
} from "./types";

export type SettingsKey = keyof Settings;

/**
 * Builds settings from stored key/value rows, falling back to defaults for missing or invalid values.
 * New installs default to Manual + Wi-Fi only, so nothing transfers until the user opts in.
 */
export function parseSettings(rows: { key: string; value: string }[], defaults: Pick<Settings, "deviceId" | "deviceName" | "apiBaseUrl">): Settings {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const lastSync = Number(map.get("lastManifestSync"));
  return {
    deviceId: map.get("deviceId") || defaults.deviceId,
    deviceName: map.get("deviceName") || defaults.deviceName,
    apiBaseUrl: map.get("apiBaseUrl") || defaults.apiBaseUrl,
    syncMode: oneOf(map.get("syncMode"), SYNC_MODES, "manual" as SyncMode),
    connectivityPolicy: oneOf(map.get("connectivityPolicy"), CONNECTIVITY_POLICIES, "wifi-only" as ConnectivityPolicy),
    // Upload only until the user opts into downloads, so existing behaviour is unchanged.
    syncDirection: oneOf(map.get("syncDirection"), SYNC_DIRECTIONS, "upload-only" as SyncDirection),
    conflictPolicy: oneOf(map.get("conflictPolicy"), CONFLICT_POLICIES, "ask" as ConflictPolicy),
    lastManifestSync: Number.isFinite(lastSync) && lastSync > 0 ? lastSync : null,
  };
}

export function serializeSetting<K extends SettingsKey>(key: K, value: Settings[K]): string {
  return value === null ? "" : String(value);
}

/** Normalises a user-entered server URL: trims, adds http:// if no scheme, strips trailing slashes. */
export function normalizeApiUrl(input: string): string | null {
  let url = input.trim();
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  url = url.replace(/\/+$/, "");
  return /^https?:\/\/[^/\s]+(\/[^\s]*)?$/i.test(url) ? url : null;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}
