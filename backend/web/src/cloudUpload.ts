import { api, type CloudUpload } from "./api";

/** Parts uploaded at once from the browser. */
const CONCURRENCY = 3;

export type PutPart = (url: string, body: Blob) => Promise<Response>;

const defaultPut: PutPart = (url, body) => fetch(url, { method: "PUT", body });

/**
 * Uploads a browser File into a device's cloud area (design spec 20.0, phase 2b): the backend starts an S3 multipart
 * upload and returns presigned part URLs; the browser PUTs each part straight to S3 (bytes never pass through the
 * backend); the backend then verifies and completes. Requires the bucket's CORS rules to allow PUT from this origin.
 */
export async function uploadToCloud(
  deviceId: string,
  file: File,
  onProgress: (fraction: number) => void,
  put: PutPart = defaultPut,
  /** Replace this existing file's cloud copy with a new version (the device then sees it as changed in the cloud). */
  replaceFileId?: string,
): Promise<CloudUpload> {
  const upload = await api.createCloudUpload(deviceId, {
    filename: file.name,
    sizeBytes: file.size,
    mimeType: file.type || "application/octet-stream",
    ...(replaceFileId ? { fileId: replaceFileId } : {}),
  });
  const parts = [...(upload.parts ?? [])];
  let sent = 0;
  onProgress(0);
  try {
    const worker = async () => {
      for (let part = parts.shift(); part; part = parts.shift()) {
        const start = (part.partNumber - 1) * upload.partSizeBytes;
        const blob = file.slice(start, Math.min(start + upload.partSizeBytes, file.size));
        let response: Response;
        try {
          response = await put(part.url, blob);
        } catch {
          // fetch rejects without detail when S3 blocks the request (CORS) or the network fails.
          throw new Error("Could not reach S3. Check the connection and that the bucket's CORS rules allow uploads from this site.");
        }
        if (!response.ok) throw new Error(`S3 rejected part ${part.partNumber} (HTTP ${response.status})`);
        sent += blob.size;
        onProgress(sent / file.size);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, upload.partCount) }, worker));
    return await api.completeCloudUpload(upload.id);
  } catch (e) {
    await api.abortCloudUpload(upload.id).catch(() => undefined);
    throw e;
  }
}
