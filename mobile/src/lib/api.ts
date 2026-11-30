import type { ManifestRequest } from "./manifest";

export interface DeviceCredentials {
  deviceId: string;
  deviceToken: string;
}

/** Persistent storage for the long-lived device token (secure storage in the app, in-memory in tests). */
export interface CredentialStore {
  load(): Promise<DeviceCredentials | null>;
  save(credentials: DeviceCredentials): Promise<void>;
  clear(): Promise<void>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The server could not be reached (offline, wrong URL, timeout). */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/** The device token was rejected; the user must log in with the password again. */
export class AuthLostError extends Error {
  constructor() {
    super("Signed out: the device token is no longer valid");
    this.name = "AuthLostError";
  }
}

export interface DeviceLoginInput {
  password: string;
  deviceId: string;
  deviceName: string;
  platform: "android" | "ios";
  appVersion: string;
}

export interface UploadJobDto {
  jobId: string;
  fileId: string;
  objectKey: string;
  status: "queued" | "uploading" | "completed" | "aborted" | "failed";
  sizeBytes: number;
  partSizeBytes: number | null;
  partCount: number | null;
  uploadedBytes: number;
  lastError: string | null;
}

export interface ReconcileDto {
  job: UploadJobDto;
  uploadedPartNumbers: number[];
  missingPartNumbers: number[];
}

export interface BackendFileState {
  id: string;
  syncStatus: "waiting" | "uploading" | "synced" | "failed";
  sizeBytes: number;
  jobId: string | null;
  uploadedBytes: number;
  cloudVerifiedAt: string | null;
  cloudDeletedAt: string | null;
  filename?: string;
  /** "device", "cloud" or "both". Cloud-only files (e.g. uploaded from the dashboard) have no local record. */
  location?: "device" | "cloud" | "both";
  /** Dashboard asked this device to delete its local copy. */
  deleteOnDeviceRequestedAt?: string | null;
  /** The cloud copy changed since this device last synced the file. */
  cloudChanged?: boolean;
  localChanged?: boolean;
  /** Changed on both sides: never transferred automatically. */
  conflict?: boolean;
  cloudModifiedAt?: string | null;
}

interface TokenResponse {
  accessToken: string;
  accessTokenExpiresAt: string;
}

export interface ApiClientOptions {
  baseUrl: () => string;
  credentials: CredentialStore;
  fetchFn?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  onAuthLost?: () => void;
}

/** Refresh slightly before expiry to avoid racing the server clock. */
const EXPIRY_MARGIN_MS = 30_000;

export class ApiClient {
  private accessToken: string | null = null;
  private accessExpiresAt = 0;
  private refreshing: Promise<string> | null = null;

  constructor(private readonly opts: ApiClientOptions) {}

  private get now() {
    return (this.opts.now ?? Date.now)();
  }

  async deviceLogin(input: DeviceLoginInput): Promise<void> {
    const res = await this.send<TokenResponse & { deviceId: string; deviceToken: string }>(
      "POST",
      "/api/auth/device-login",
      input,
    );
    await this.opts.credentials.save({ deviceId: res.deviceId, deviceToken: res.deviceToken });
    this.setAccessToken(res);
  }

  /** Revokes this device's token on the server (best effort) and forgets local credentials. */
  async deviceLogout(): Promise<void> {
    try {
      await this.request("POST", "/api/auth/device-logout");
    } catch {
      // Signing out locally must succeed even when the server is unreachable.
    }
    await this.clearLocal();
  }

  async hasCredentials(): Promise<boolean> {
    return (await this.opts.credentials.load()) !== null;
  }

  heartbeat(deviceId: string, body: { syncMode: string; connectivityPolicy: string; syncDirection?: string; appVersion: string }) {
    return this.request<{ serverTime: string }>("POST", `/api/devices/${encodeURIComponent(deviceId)}/heartbeat`, body);
  }

  putManifest(deviceId: string, manifest: ManifestRequest) {
    return this.request<{ received: number; markedAbsent: number; serverTime: string }>(
      "PUT",
      `/api/devices/${encodeURIComponent(deviceId)}/manifest`,
      manifest,
    );
  }

  // ---- Uploads (backend manages the S3 multipart lifecycle; bytes go directly to S3) ----

  createUpload(body: { deviceId: string; fileId: string; filename: string; sizeBytes: number; mimeType: string }) {
    return this.request<UploadJobDto>("POST", "/api/uploads", body);
  }

  startUpload(jobId: string) {
    return this.request<{ jobId: string; uploadId: string; partSizeBytes: number; partCount: number; objectKey: string }>(
      "POST",
      `/api/uploads/${encodeURIComponent(jobId)}/start`,
    );
  }

  partUrls(jobId: string, partNumbers: number[]) {
    return this.request<{ parts: { partNumber: number; url: string; expiresAt: string }[]; completionToken?: string | null }>(
      "POST",
      `/api/uploads/${encodeURIComponent(jobId)}/parts/urls`,
      { partNumbers },
    );
  }

  ackPart(jobId: string, partNumber: number, etag: string | null) {
    return this.request<ReconcileDto>("POST", `/api/uploads/${encodeURIComponent(jobId)}/parts/${partNumber}/ack`, { etag });
  }

  reconcileUpload(jobId: string) {
    return this.request<ReconcileDto>("POST", `/api/uploads/${encodeURIComponent(jobId)}/reconcile`);
  }

  /** Cancels the multipart upload on S3 (uploaded parts are discarded). */
  abortUpload(jobId: string) {
    return this.request<UploadJobDto>("POST", `/api/uploads/${encodeURIComponent(jobId)}/abort`);
  }

  completeUpload(jobId: string) {
    return this.request<UploadJobDto>("POST", `/api/uploads/${encodeURIComponent(jobId)}/complete`);
  }

  // ---- Deletion and backend view of this device's files ----

  reportDeletedLocally(deviceId: string, fileId: string) {
    return this.request("POST", `/api/devices/${encodeURIComponent(deviceId)}/files/${encodeURIComponent(fileId)}/deleted-locally`);
  }

  deleteFromCloud(deviceId: string, fileId: string) {
    return this.request("DELETE", `/api/devices/${encodeURIComponent(deviceId)}/files/${encodeURIComponent(fileId)}/cloud`);
  }

  /** Presigned download URL for a file in this device's cloud area (restores it if it was deleted on the device). */
  downloadUrl(deviceId: string, fileId: string) {
    return this.request<{ fileId: string; url: string; expiresAt: string; sizeBytes: number; etag: string | null; filename: string; relativePath: string }>(
      "POST",
      `/api/devices/${encodeURIComponent(deviceId)}/files/${encodeURIComponent(fileId)}/download`,
    );
  }

  /** Conflict resolution "keep both": the backend copies the cloud version to "name (cloud copy).ext". */
  keepBoth(deviceId: string, fileId: string) {
    return this.request<{ copyFileId: string; copyFilename: string }>(
      "POST",
      `/api/devices/${encodeURIComponent(deviceId)}/files/${encodeURIComponent(fileId)}/keep-both`,
    );
  }

  syncState(deviceId: string) {
    return this.request<{ files: BackendFileState[] }>("GET", `/api/devices/${encodeURIComponent(deviceId)}/sync-state`);
  }

  /** Authenticated request: refreshes the access token when needed and retries once after a 401. */
  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.validAccessToken();
    try {
      return await this.send<T>(method, path, body, token);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 401) throw e;
      this.accessToken = null;
      return this.send<T>(method, path, body, await this.validAccessToken());
    }
  }

  private async validAccessToken(): Promise<string> {
    if (this.accessToken && this.now < this.accessExpiresAt - EXPIRY_MARGIN_MS) return this.accessToken;
    // Single flight: concurrent requests share one refresh.
    this.refreshing ??= this.refresh().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const creds = await this.opts.credentials.load();
    if (!creds) throw await this.authLost();
    try {
      const res = await this.send<TokenResponse>("POST", "/api/auth/refresh", creds);
      return this.setAccessToken(res);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) throw await this.authLost();
      throw e;
    }
  }

  private setAccessToken(res: TokenResponse): string {
    this.accessToken = res.accessToken;
    this.accessExpiresAt = Date.parse(res.accessTokenExpiresAt);
    return res.accessToken;
  }

  private async authLost(): Promise<AuthLostError> {
    await this.clearLocal();
    this.opts.onAuthLost?.();
    return new AuthLostError();
  }

  private async clearLocal() {
    this.accessToken = null;
    this.accessExpiresAt = 0;
    await this.opts.credentials.clear();
  }

  private async send<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
    const fetchFn = this.opts.fetchFn ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 20_000);
    let response: Response;
    try {
      response = await fetchFn(this.opts.baseUrl().replace(/\/+$/, "") + path, {
        method,
        headers: {
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      throw new NetworkError(e instanceof Error && e.name === "AbortError" ? "Request timed out" : "Server unreachable");
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    const json = text ? safeJson(text) : undefined;
    if (!response.ok) {
      const title = (json as { title?: string } | undefined)?.title;
      throw new ApiError(response.status, title ?? `HTTP ${response.status}`);
    }
    return json as T;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
