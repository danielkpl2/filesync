import type { LocalFile, Settings } from "./types";

export interface ManifestFile {
  id: string;
  filename: string;
  relativePath: string;
  sizeBytes: number;
  mimeType: string;
  modifiedAt: string | null;
  checksumSha256: string | null;
  status: string;
  isPresentLocally: boolean;
}

export interface ManifestRequest {
  scanId: string;
  isFinalBatch: boolean;
  syncMode: string;
  connectivityPolicy: string;
  syncDirection?: string;
  files: ManifestFile[];
}

/** Backend limit is 1000 files per batch. */
export const MANIFEST_BATCH_SIZE = 500;

/**
 * Splits the complete local inventory into manifest batches sharing one scan ID. Only the last batch is
 * marked final, which is what allows the backend to mark unreported files as absent.
 */
export function buildManifestBatches(
  files: LocalFile[],
  settings: Pick<Settings, "syncMode" | "connectivityPolicy"> & Partial<Pick<Settings, "syncDirection">>,
  scanId: string,
  batchSize = MANIFEST_BATCH_SIZE,
): ManifestRequest[] {
  const live = files.filter((f) => f.deletedAt === null);
  const batches: ManifestRequest[] = [];
  for (let i = 0; i === 0 || i < live.length; i += batchSize) {
    batches.push({
      scanId,
      isFinalBatch: i + batchSize >= live.length,
      syncMode: settings.syncMode,
      connectivityPolicy: settings.connectivityPolicy,
      syncDirection: settings.syncDirection,
      files: live.slice(i, i + batchSize).map(toManifestFile),
    });
  }
  return batches;
}

function toManifestFile(f: LocalFile): ManifestFile {
  return {
    id: f.id,
    filename: f.filename,
    relativePath: f.relativePath,
    sizeBytes: f.sizeBytes,
    mimeType: f.mimeType,
    modifiedAt: f.modifiedAt === null ? null : new Date(f.modifiedAt).toISOString(),
    checksumSha256: f.checksumSha256,
    status: f.localStatus,
    isPresentLocally: f.isPresentLocally,
  };
}
