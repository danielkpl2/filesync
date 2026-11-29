import { mimeTypeFor } from "./mime";
import type { LocalFile } from "./types";

/** A file found on disk in the managed directory. */
export interface ScannedFile {
  relativePath: string;
  filename: string;
  sizeBytes: number;
  modifiedAt: number | null;
}

export interface InventoryChanges {
  inserted: LocalFile[];
  /** Existing files whose content changed (size or modification time) and must be uploaded again. */
  changed: LocalFile[];
  /** Files that reappeared on disk. */
  restored: LocalFile[];
  /** Files no longer found on disk. Records are kept; the database is not proof of presence. */
  missing: LocalFile[];
}

export const hasChanges = (c: InventoryChanges) =>
  c.inserted.length + c.changed.length + c.restored.length + c.missing.length > 0;

/**
 * Reconciles the database inventory with a complete filesystem scan. Files are matched by relative path.
 * Tombstoned (deleted) records are ignored, so a deleted file that reappears gets a new identity.
 */
export function diffInventory(
  existing: LocalFile[],
  scanned: ScannedFile[],
  now: number,
  newId: () => string,
): InventoryChanges {
  const byPath = new Map(existing.filter((f) => f.deletedAt === null).map((f) => [f.relativePath, f]));
  const seen = new Set<string>();
  const changes: InventoryChanges = { inserted: [], changed: [], restored: [], missing: [] };

  for (const s of scanned) {
    seen.add(s.relativePath);
    const file = byPath.get(s.relativePath);
    if (!file) {
      changes.inserted.push({
        id: newId(),
        relativePath: s.relativePath,
        filename: s.filename,
        sizeBytes: s.sizeBytes,
        mimeType: mimeTypeFor(s.filename),
        modifiedAt: s.modifiedAt,
        checksumSha256: null,
        isPresentLocally: true,
        localStatus: "queued",
        uploadedBytes: 0,
        uploadJobId: null,
        lastError: null,
        excludeFromAutoUpload: false,
        uploadRequested: false,
        deletedAt: null,
        deletionReported: true,
        downloadPending: false,
        createdAt: now,
        updatedAt: now,
      });
    } else if (file.downloadPending && (!file.isPresentLocally || file.modifiedAt !== s.modifiedAt)) {
      // A download finished (possibly while the app wasn't running): adopt the file as synced under the cloud ID.
      // For downloads, uploadedBytes holds the expected size of the incoming version.
      const complete = file.uploadedBytes === s.sizeBytes;
      changes.changed.push({
        ...file,
        sizeBytes: s.sizeBytes,
        modifiedAt: s.modifiedAt,
        isPresentLocally: true,
        downloadPending: false,
        localStatus: complete ? "completed" : "queued",
        uploadedBytes: complete ? s.sizeBytes : 0,
        lastError: null,
        updatedAt: now,
      });
    } else if (file.downloadPending) {
      // Updating an existing file from the cloud: the old version is still in place until the download finishes.
    } else if (file.sizeBytes !== s.sizeBytes || (s.modifiedAt !== null && file.modifiedAt !== s.modifiedAt)) {
      changes.changed.push({
        ...file,
        sizeBytes: s.sizeBytes,
        modifiedAt: s.modifiedAt,
        checksumSha256: null,
        isPresentLocally: true,
        localStatus: "queued",
        uploadedBytes: 0,
        uploadJobId: null,
        lastError: null,
        updatedAt: now,
      });
    } else if (!file.isPresentLocally) {
      changes.restored.push({ ...file, isPresentLocally: true, updatedAt: now });
    }
  }

  for (const file of byPath.values()) {
    if (!seen.has(file.relativePath) && file.isPresentLocally) {
      changes.missing.push({ ...file, isPresentLocally: false, updatedAt: now });
    }
  }

  return changes;
}
