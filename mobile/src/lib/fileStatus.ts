import { transferBlock, type NetworkKind } from "./syncPolicy";
import type { ConnectivityPolicy, LocalFile } from "./types";

export type DisplayStatus = "synced" | "uploading" | "waiting" | "failed" | "missing";

export interface FileStatusView {
  status: DisplayStatus;
  /** Icon + text, so status never relies on colour alone. */
  label: string;
  progress?: number;
}

/** What to show for a file on the sync screen, including why a waiting file is not moving. */
export function describeFile(file: LocalFile, policy: ConnectivityPolicy, network: NetworkKind): FileStatusView {
  if (!file.isPresentLocally) return { status: "missing", label: "⚠ Missing on device" };
  switch (file.localStatus) {
    case "completed":
      return { status: "synced", label: "✓ Synced" };
    case "uploading": {
      const progress = file.sizeBytes > 0 ? Math.min(1, file.uploadedBytes / file.sizeBytes) : 0;
      return { status: "uploading", label: `↑ Uploading ${Math.round(progress * 100)}%`, progress };
    }
    case "failed":
      return { status: "failed", label: "! Failed" };
    default: {
      const block = transferBlock(policy, network);
      const label = block === "waiting-for-wifi" ? "… Waiting for Wi-Fi" : block === "waiting-for-network" ? "… Waiting for network" : "… Waiting to upload";
      return { status: "waiting", label };
    }
  }
}

export function countByStatus(views: FileStatusView[]): Record<DisplayStatus, number> {
  const counts: Record<DisplayStatus, number> = { synced: 0, uploading: 0, waiting: 0, failed: 0, missing: 0 };
  for (const v of views) counts[v.status]++;
  return counts;
}
