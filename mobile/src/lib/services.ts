import * as Crypto from "expo-crypto";
import { fetch as expoFetch } from "expo/fetch";
import { BackgroundUploader } from "../../modules/background-uploader";
import { ApiClient } from "./api";
import { appVersion, defaultApiUrl, defaultDeviceName, stableDeviceId } from "./config";
import { FileRepo, openDb, SettingsRepo } from "./db";
import { deleteFile } from "./deletion";
import { JsDownloadExecutor, NativeDownloadExecutor, type NativeDownloadPort } from "./downloadExecutors";
import { availableDiskSpace, downloadUriToFile , deleteManagedFile, managedFileUri, readFileRange, scanManagedFiles } from "./fileStore";
import { DownloadCoordinator } from "./downloads";
import { JsTransferExecutor } from "./jsTransferExecutor";
import { NativeTransferExecutor, type BackgroundUploaderPort } from "./nativeTransferExecutor";
import { secureCredentialStore } from "./secureCredentials";
import { SyncEngine } from "./syncEngine";
import type { NetworkKind } from "./syncPolicy";
import type { TransferExecutor } from "./transfer";
import type { Settings } from "./types";
import { UploadCoordinator } from "./uploadCoordinator";

export interface Services {
  api: ApiClient;
  engine: SyncEngine;
  files: FileRepo;
  settingsRepo: SettingsRepo;
  uploads: UploadCoordinator;
  downloads: DownloadCoordinator;
  executor: TransferExecutor;
  initialSettings: Settings;
}

export interface ServiceHooks {
  getSettings(): Settings;
  getNetwork(): NetworkKind;
  onChange(): void;
  onAuthLost(): void;
}

/**
 * The native background executor (WorkManager / background URLSession) when the native module is present; the
 * JavaScript stand-in otherwise (e.g. Expo Go or tests). Both implement the same interface (design spec 13.1).
 */
export function createTransferExecutor(): TransferExecutor {
  if (BackgroundUploader) return new NativeTransferExecutor(BackgroundUploader as unknown as BackgroundUploaderPort);
  return new JsTransferExecutor({
    readRange: readFileRange,
    put: async (url, body, signal) => {
      // expo/fetch sends typed arrays as raw bytes (normalizeBodyInitAsync), though its BodyInit typing omits them.
      const res = await expoFetch(url, { method: "PUT", body: body as unknown as BodyInit, signal });
      return { status: res.status, etag: res.headers.get("etag") };
    },
  });
}

/** Builds the full sync pipeline; shared by the UI (AppProvider) and the headless background task. */
export async function createServices(hooks: ServiceHooks): Promise<Services> {
  const db = await openDb();
  const settingsRepo = new SettingsRepo(db);
  const files = new FileRepo(db);
  const initialSettings = await settingsRepo.load({
    deviceId: await stableDeviceId(Crypto.randomUUID),
    deviceName: defaultDeviceName(),
    apiBaseUrl: defaultApiUrl(),
  });

  const api = new ApiClient({
    baseUrl: () => hooks.getSettings().apiBaseUrl,
    credentials: secureCredentialStore,
    onAuthLost: hooks.onAuthLost,
  });
  const engine: SyncEngine = new SyncEngine({
    api,
    files,
    settings: settingsRepo,
    getSettings: hooks.getSettings,
    scan: scanManagedFiles,
    newId: Crypto.randomUUID,
    appVersion,
    // Late-bound: the upload coordinator is created below.
    deleteLocal: (fileId): Promise<void> =>
      deleteFile(
        { api, files, deviceId: () => hooks.getSettings().deviceId, cancelUpload: (id): Promise<void> => uploads.cancelFile(id), deleteLocalFile: deleteManagedFile },
        fileId,
        "device",
      ),
  });
  const executor = createTransferExecutor();
  const uploads: UploadCoordinator = new UploadCoordinator({
    api,
    files,
    executor,
    getSettings: hooks.getSettings,
    getNetwork: hooks.getNetwork,
    fileUri: managedFileUri,
    requestReport: (): Promise<unknown> => engine.scanAndReport(),
    onChange: hooks.onChange,
    onAuthLost: hooks.onAuthLost,
    inConflict: (fileId) => engine.remoteFiles().some((r) => r.id === fileId && r.conflict),
  });
  const downloadExecutor = BackgroundUploader
    ? new NativeDownloadExecutor(BackgroundUploader as unknown as NativeDownloadPort)
    : new JsDownloadExecutor(downloadUriToFile);
  const downloads = new DownloadCoordinator({
    api,
    files,
    executor: downloadExecutor,
    getSettings: hooks.getSettings,
    getNetwork: hooks.getNetwork,
    freeSpace: availableDiskSpace,
    fileUri: managedFileUri,
    remoteFiles: () => engine.remoteFiles(),
    requestRefresh: () => engine.scanAndReport(),
    onChange: hooks.onChange,
    requestUpload: (ids) => uploads.requestUpload(ids),
  });
  return { api, engine, files, settingsRepo, uploads, downloads, executor, initialSettings };
}
