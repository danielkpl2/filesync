import { ApiError, NetworkError, type ApiClient } from "./api";
import type { LocalFile } from "./types";

export interface DeletionDeps {
  api: Pick<ApiClient, "reportDeletedLocally" | "deleteFromCloud">;
  files: {
    get(id: string): Promise<LocalFile | null>;
    update(id: string, patch: Partial<Omit<LocalFile, "id">>): Promise<void>;
  };
  deviceId(): string;
  /** Stops any upload of the file before it is deleted. */
  cancelUpload(fileId: string): Promise<void>;
  /** Deletes the physical file from the managed directory (no-op if already gone). */
  deleteLocalFile(relativePath: string): void;
  now?: () => number;
}

export type DeleteTarget = "device" | "cloud" | "everywhere";

/**
 * Explicit user deletion (design spec section 17).
 * - Device: delete the file, keep a tombstone, report the deletion (queued if offline).
 * - Cloud: the backend deletes the S3 object; the local copy is kept and excluded from Auto re-upload.
 * - Everywhere: cloud first (needs the server), then device.
 */
export async function deleteFile(deps: DeletionDeps, fileId: string, target: DeleteTarget): Promise<void> {
  const file = await deps.files.get(fileId);
  if (!file || file.deletedAt !== null) return;
  await deps.cancelUpload(fileId);

  if (target === "cloud" || target === "everywhere") {
    try {
      await deps.api.deleteFromCloud(deps.deviceId(), fileId);
    } catch (e) {
      // A file the backend has never seen has no cloud copy.
      if (!(e instanceof ApiError && e.status === 404)) {
        throw e instanceof NetworkError ? new Error("Cannot reach the server; deleting from the cloud needs a connection.") : e;
      }
    }
    if (target === "cloud") {
      await deps.files.update(fileId, {
        localStatus: "queued",
        uploadedBytes: 0,
        uploadJobId: null,
        excludeFromAutoUpload: true,
        uploadRequested: false,
        lastError: null,
      });
      return;
    }
  }

  deps.deleteLocalFile(file.relativePath);
  const now = (deps.now ?? Date.now)();
  await deps.files.update(fileId, {
    deletedAt: now,
    isPresentLocally: false,
    uploadRequested: false,
    deletionReported: false,
    updatedAt: now,
  });
  try {
    await deps.api.reportDeletedLocally(deps.deviceId(), fileId);
    await deps.files.update(fileId, { deletionReported: true });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) await deps.files.update(fileId, { deletionReported: true });
    // Otherwise (offline) the sync engine reports it with the next manifest.
  }
}
