import { NetworkError, type ApiClient } from "./api";
import { mimeTypeFor } from "./mime";
import type { LocalFile } from "./types";

/** Free space kept in reserve when downloading (same margin as test-file generation). */
export const DOWNLOAD_SPACE_MARGIN = 200 * 1024 * 1024;

export interface CloudFileRef {
  id: string;
  sizeBytes: number;
  filename?: string;
}

export interface DownloadDeps {
  api: Pick<ApiClient, "downloadUrl">;
  files: {
    live(): Promise<LocalFile[]>;
    get(id: string): Promise<LocalFile | null>;
    save(file: LocalFile): Promise<void>;
  };
  deviceId(): string;
  freeSpace(): number;
  /** Fetches the URL into the sync folder at relativePath; returns what was written. */
  fetchToFile(url: string, relativePath: string): Promise<{ sizeBytes: number; modifiedAt: number | null }>;
  now?: () => number;
}

export class DownloadError extends Error {}

/**
 * Downloads a file from this device's cloud area (design spec 20.0, phase 2b) and records it locally under the
 * cloud file's ID, already synced, so the next manifest matches it on the backend instead of re-uploading it.
 * Requesting a download of a file deleted on this device is an explicit restore (the backend lifts its tombstone).
 */
export async function downloadCloudFile(deps: DownloadDeps, ref: CloudFileRef): Promise<LocalFile> {
  const free = deps.freeSpace();
  if (free < ref.sizeBytes + DOWNLOAD_SPACE_MARGIN) {
    throw new DownloadError(`Not enough space to download ${ref.filename ?? "this file"}.`);
  }

  let info;
  try {
    info = await deps.api.downloadUrl(deps.deviceId(), ref.id);
  } catch (e) {
    throw e instanceof NetworkError ? new DownloadError("Cannot reach the server.") : e;
  }

  // Never overwrite a different local file that happens to have the same path.
  const clash = (await deps.files.live()).find((f) => f.relativePath === info.relativePath && f.id !== ref.id);
  if (clash) throw new DownloadError(`A different file already exists at ${info.relativePath}.`);

  let written;
  try {
    written = await deps.fetchToFile(info.url, info.relativePath);
  } catch (e) {
    throw new DownloadError(`Download failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (written.sizeBytes !== info.sizeBytes) {
    throw new DownloadError(`Downloaded ${written.sizeBytes} of ${info.sizeBytes} bytes; please retry.`);
  }

  const now = (deps.now ?? Date.now)();
  const existing = await deps.files.get(ref.id);
  const file: LocalFile = {
    id: ref.id,
    relativePath: info.relativePath,
    filename: info.filename,
    sizeBytes: written.sizeBytes,
    mimeType: mimeTypeFor(info.filename),
    modifiedAt: written.modifiedAt,
    checksumSha256: null,
    isPresentLocally: true,
    localStatus: "completed",
    uploadedBytes: written.sizeBytes,
    uploadJobId: null,
    lastError: null,
    excludeFromAutoUpload: false,
    uploadRequested: false,
    deletedAt: null,
    deletionReported: true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await deps.files.save(file);
  return file;
}
