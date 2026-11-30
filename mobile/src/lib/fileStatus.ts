import { isUploadEligible, transferBlock, type NetworkKind } from "./syncPolicy";
import type { ConnectivityPolicy, LocalFile, SyncDirection, SyncMode } from "./types";

export type DisplayStatus = "synced" | "uploading" | "downloading" | "waiting" | "failed" | "missing";

export interface FileStatusView {
  status: DisplayStatus;
  /** Icon + text, so status never relies on colour alone. */
  label: string;
  progress?: number;
  /** Whether the user can start (or resume/retry) this upload manually. */
  canUpload: boolean;
  /** Needs a conflict resolution choice. */
  conflict?: boolean;
}

export interface StatusContext {
  policy: ConnectivityPolicy;
  network: NetworkKind;
  mode: SyncMode;
  direction?: SyncDirection;
  /** File currently transferring, if any. */
  activeFileId: string | null;
  /** Files changed on both the device and in the cloud since the last sync. */
  conflicts?: ReadonlySet<string>;
}

const percent = (f: LocalFile) => (f.sizeBytes > 0 ? Math.min(1, f.uploadedBytes / f.sizeBytes) : 0);

/** What to show for a file on the sync screen, including why a non-moving file is waiting. */
export function describeFile(file: LocalFile, ctx: StatusContext): FileStatusView {
  if (file.downloadPending) return { status: "downloading", label: "↓ Downloading", canUpload: false };
  if (!file.isPresentLocally) return { status: "missing", label: "⚠ Missing on device", canUpload: false };
  if (ctx.conflicts?.has(file.id)) {
    return { status: "failed", label: "⚠ Conflict: changed on this device and in the cloud", canUpload: false, conflict: true };
  }
  if (file.localStatus === "completed") return { status: "synced", label: "✓ Synced", canUpload: false };
  if (file.localStatus === "failed") {
    return { status: "failed", label: `! Failed${file.lastError ? `: ${file.lastError}` : ""}`, canUpload: true };
  }

  const progress = percent(file);
  const pct = `${Math.round(progress * 100)}%`;
  if (ctx.activeFileId === file.id) return { status: "uploading", label: `↑ Uploading ${pct}`, progress, canUpload: false };

  const block = transferBlock(ctx.policy, ctx.network);
  const eligible = isUploadEligible(file, ctx.mode, ctx.direction);
  const reason = block === "waiting-for-wifi" ? "waiting for Wi-Fi" : block === "waiting-for-network" ? "waiting for network" : null;
  const retrying = file.lastError ? ` (retrying: ${file.lastError})` : "";

  if (file.localStatus === "uploading" || file.uploadedBytes > 0) {
    if (!eligible) return { status: "uploading", label: `‖ Paused ${pct}`, progress, canUpload: true };
    return { status: "uploading", label: `‖ Paused ${pct} — ${reason ?? `resuming soon${retrying}`}`, progress, canUpload: false };
  }
  if (file.excludeFromAutoUpload && !file.uploadRequested) {
    return { status: "waiting", label: file.lastError === "Upload cancelled" ? "‖ Upload cancelled" : "Device only (removed from cloud)", canUpload: true };
  }
  if (!eligible) return { status: "waiting", label: "… Waiting to upload", canUpload: true };
  return { status: "waiting", label: reason ? `… Waiting for ${reason.replace("waiting for ", "")}` : `… Queued for upload${retrying}`, canUpload: false };
}

export function countByStatus(views: FileStatusView[]): Record<DisplayStatus, number> {
  const counts: Record<DisplayStatus, number> = { synced: 0, uploading: 0, downloading: 0, waiting: 0, failed: 0, missing: 0 };
  for (const v of views) counts[v.status]++;
  return counts;
}
