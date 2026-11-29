import type { ConnectivityPolicy, LocalFile, SyncDirection, SyncMode } from "./types";

export type NetworkKind = "wifi" | "cellular" | "other" | "none";

/** Minimal shape of expo-network's NetworkState, so this module stays free of native imports. */
export interface NetworkLike {
  type?: string;
  isConnected?: boolean;
  isInternetReachable?: boolean;
}

/** Classifies the network. Wi-Fi and Ethernet are treated as unmetered. */
export function networkKind(state: NetworkLike | null | undefined): NetworkKind {
  if (!state?.isConnected || state.isInternetReachable === false) return "none";
  switch (state.type) {
    case "WIFI":
    case "ETHERNET":
      return "wifi";
    case "CELLULAR":
      return "cellular";
    default:
      return "other";
  }
}

export type TransferBlock = "waiting-for-network" | "waiting-for-wifi";

/**
 * Whether the connectivity policy allows a transfer right now. Under Wi-Fi only, anything that is not
 * known to be Wi-Fi/Ethernet (cellular, VPN, unknown) is treated as metered and blocked.
 */
export function transferBlock(policy: ConnectivityPolicy, network: NetworkKind): TransferBlock | null {
  if (network === "none") return "waiting-for-network";
  if (policy === "wifi-only" && network !== "wifi") return "waiting-for-wifi";
  return null;
}

/** Auto mode starts uploads by itself; Manual only on explicit user action. */
export function shouldAutoUpload(mode: SyncMode, file: { excludeFromAutoUpload: boolean }, direction: SyncDirection = "upload-only"): boolean {
  // Download only: local files are never uploaded automatically (they can still be uploaded manually).
  return mode === "auto" && direction !== "download-only" && !file.excludeFromAutoUpload;
}

/**
 * Whether a file should be uploading now (ignoring connectivity): it must be live, present and not yet synced,
 * and either explicitly requested by the user or picked up by Auto mode. In Manual mode an upload that was
 * started automatically pauses after its in-flight parts finish.
 */
export function isUploadEligible(file: LocalFile, mode: SyncMode, direction: SyncDirection = "upload-only"): boolean {
  if (file.deletedAt !== null || !file.isPresentLocally || file.localStatus === "completed") return false;
  return file.uploadRequested || shouldAutoUpload(mode, file, direction);
}

export const networkLabel: Record<NetworkKind, string> = {
  wifi: "Wi-Fi",
  cellular: "Mobile data",
  other: "Connected (other network)",
  none: "No network",
};

export const syncModeLabel: Record<SyncMode, string> = { auto: "Auto", manual: "Manual" };

export const connectivityLabel: Record<ConnectivityPolicy, string> = {
  "wifi-only": "Wi-Fi only",
  "wifi-and-cellular": "Wi-Fi and mobile data",
};
