export type SyncStatus = "waiting" | "uploading" | "synced" | "failed";

export interface FileCounts {
  waiting: number;
  uploading: number;
  synced: number;
  failed: number;
  total: number;
}

export interface DeviceSummary {
  id: string;
  name: string;
  platform: string;
  appVersion: string;
  syncMode: string;
  connectivityPolicy: string;
  /** "upload-only", "download-only" or "two-way". */
  syncDirection?: string;
  createdAt: string;
  lastSeenAt: string;
  lastManifestAt: string | null;
  isStale: boolean;
  isRevoked: boolean;
  files: FileCounts;
}

export interface DeviceFile {
  id: string;
  filename: string;
  relativePath: string;
  sizeBytes: number;
  mimeType: string;
  modifiedAt: string | null;
  isPresentOnDevice: boolean;
  deviceStatus: string;
  syncStatus: SyncStatus;
  jobId: string | null;
  uploadedBytes: number;
  progress: number;
  cloudObjectKey: string | null;
  cloudVerifiedAt: string | null;
  cloudDeletedAt: string | null;
  lastReportedAt: string;
  lastError: string | null;
  /** The dashboard asked the device to delete its local copy; pending until the device reports it. */
  deleteOnDeviceRequestedAt?: string | null;
  /** "device", "cloud" or "both". */
  location?: "device" | "cloud" | "both";
  cloudChanged?: boolean;
  localChanged?: boolean;
  conflict?: boolean;
}

export interface DashboardSummary {
  deviceCount: number;
  staleDeviceCount: number;
  files: FileCounts;
  activeUploads: number;
  serverTime: string;
}

export interface MultipartUpload {
  key: string;
  uploadId: string;
  initiatedAt: string;
  jobId: string | null;
  jobStatus: string | null;
  deviceId: string | null;
  filename: string | null;
}

export interface StorageStatus {
  bucket: string;
  prefix: string;
  lifecycle: { readable: boolean; abortIncompleteMultipartAfterDays: number | null };
  multipartUploads: MultipartUpload[];
}

export interface CloudUpload {
  id: string;
  deviceId: string;
  fileId: string;
  objectKey: string;
  filename: string;
  sizeBytes: number;
  partSizeBytes: number;
  partCount: number;
  status: string;
  parts?: Array<{ partNumber: number; url: string }>;
}

export interface VerifyResult {
  fileId: string;
  exists: boolean;
  sizeMatches: boolean;
  cloudVerifiedAt: string | null;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let onUnauthorized: () => void = () => {};

/** Registers a callback invoked when the session has expired (any 401 outside login). */
export function setUnauthorizedHandler(handler: () => void) {
  onUnauthorized = handler;
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    let message = response.statusText || `HTTP ${response.status}`;
    try {
      const problem = await response.json();
      if (problem?.title) message = problem.title;
    } catch {
      // Not a JSON problem response.
    }
    if (response.status === 401 && url !== "/api/auth/login") onUnauthorized();
    throw new ApiError(response.status, message);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export const api = {
  login: (password: string) => request<void>("POST", "/api/auth/login", { password }),
  logout: () => request<void>("POST", "/api/auth/logout"),
  me: () => request<{ role: string }>("GET", "/api/auth/me"),
  summary: () => request<DashboardSummary>("GET", "/api/dashboard/summary"),
  devices: () => request<DeviceSummary[]>("GET", "/api/devices"),
  device: (id: string) => request<DeviceSummary>("GET", `/api/devices/${encodeURIComponent(id)}`),
  deviceFiles: (id: string) => request<DeviceFile[]>("GET", `/api/devices/${encodeURIComponent(id)}/files`),
  revokeDevice: (id: string) => request<void>("POST", `/api/devices/${encodeURIComponent(id)}/revoke`),
  deleteFromCloud: (deviceId: string, fileId: string) =>
    request<void>("DELETE", `/api/devices/${encodeURIComponent(deviceId)}/files/${encodeURIComponent(fileId)}/cloud`),
  verifyFile: (deviceId: string, fileId: string) =>
    request<VerifyResult>("POST", `/api/devices/${encodeURIComponent(deviceId)}/files/${encodeURIComponent(fileId)}/verify`),
  storage: () => request<StorageStatus>("GET", "/api/storage"),
  abortOrphanUpload: (key: string, uploadId: string) => request<void>("POST", "/api/storage/multipart-uploads/abort", { key, uploadId }),
  createCloudUpload: (deviceId: string, file: { filename: string; sizeBytes: number; mimeType: string; fileId?: string }) =>
    request<CloudUpload>("POST", `/api/devices/${encodeURIComponent(deviceId)}/cloud-uploads`, file),
  completeCloudUpload: (id: string) => request<CloudUpload>("POST", `/api/cloud-uploads/${encodeURIComponent(id)}/complete`),
  abortCloudUpload: (id: string) => request<CloudUpload>("POST", `/api/cloud-uploads/${encodeURIComponent(id)}/abort`),
  deleteOnDevice: (deviceId: string, fileId: string) =>
    request<void>("POST", `/api/devices/${encodeURIComponent(deviceId)}/files/${encodeURIComponent(fileId)}/delete-on-device`),
};
