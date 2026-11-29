export type SyncMode = "auto" | "manual";
export type ConnectivityPolicy = "wifi-only" | "wifi-and-cellular";
/** Which way this device syncs with its own cloud area (design spec 20.0). */
export type SyncDirection = "upload-only" | "download-only" | "two-way";
/** What to do when a file changed on both the device and in the cloud since the last sync (spec 20.0). */
export type ConflictPolicy = "ask" | "keep-both" | "newest";
export type ConflictChoice = "keep-device" | "keep-cloud" | "keep-both";

/** Local sync state of a file, also reported to the backend in the manifest. */
export type LocalStatus = "queued" | "uploading" | "completed" | "failed";

export interface LocalFile {
  id: string;
  relativePath: string;
  filename: string;
  sizeBytes: number;
  mimeType: string;
  /** Milliseconds since epoch, or null if unknown. */
  modifiedAt: number | null;
  checksumSha256: string | null;
  isPresentLocally: boolean;
  localStatus: LocalStatus;
  uploadedBytes: number;
  uploadJobId: string | null;
  lastError: string | null;
  /** Set after a cloud deletion so Auto mode does not re-upload (section 17). */
  excludeFromAutoUpload: boolean;
  /** The user explicitly asked to upload this file (Manual mode, retry, or re-upload after cloud deletion). */
  uploadRequested: boolean;
  /** Tombstone: deleted on the device by the user. */
  deletedAt: number | null;
  /** For tombstones: whether the backend has been told about the deletion. */
  deletionReported: boolean;
  /**
   * A download from the cloud is in progress (or queued with the OS). The row carries the cloud file's ID and
   * path, so when the file appears the scan adopts it as already synced, even if it finished while the app was closed.
   */
  downloadPending: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Settings {
  deviceId: string;
  deviceName: string;
  apiBaseUrl: string;
  syncMode: SyncMode;
  connectivityPolicy: ConnectivityPolicy;
  syncDirection: SyncDirection;
  conflictPolicy: ConflictPolicy;
  /** Milliseconds since epoch of the last successful complete manifest report. */
  lastManifestSync: number | null;
}

export const SYNC_MODES: readonly SyncMode[] = ["auto", "manual"];
export const CONNECTIVITY_POLICIES: readonly ConnectivityPolicy[] = ["wifi-only", "wifi-and-cellular"];
export const SYNC_DIRECTIONS: readonly SyncDirection[] = ["upload-only", "download-only", "two-way"];
export const CONFLICT_POLICIES: readonly ConflictPolicy[] = ["ask", "keep-both", "newest"];
