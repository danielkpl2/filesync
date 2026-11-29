export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

export function formatRelative(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "never";
  const seconds = Math.round((now.getTime() - new Date(iso).getTime()) / 1000);
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds} seconds ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} days ago`;
}

export function formatDateTime(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : "—";
}

export const directionLabel = (direction: string | undefined) =>
  direction === "download-only" ? "To device" : direction === "two-way" ? "Two-way" : "To cloud";

export const syncModeLabel = (mode: string) => (mode === "auto" ? "Auto" : mode === "manual" ? "Manual" : mode);

export const connectivityLabel = (policy: string) =>
  policy === "wifi-only" ? "Wi-Fi only" : policy === "wifi-and-cellular" ? "Wi-Fi and mobile data" : policy;

export const platformLabel = (platform: string) =>
  platform === "ios" ? "iOS" : platform === "android" ? "Android" : platform;
