import type { EventSubscription } from "expo-modules-core";
import type { NativeDownloadEvent, NativeDownloadInput, NativeDownloadTask } from "../../modules/background-uploader";
import type { DownloadExecutor, DownloadListener, DownloadTaskInfo, DownloadTransfer, PartFailureKind } from "./transfer";

export interface NativeDownloadPort {
  enqueueDownload(download: NativeDownloadInput, replace: boolean): Promise<string>;
  cancelDownload(fileId: string): Promise<void>;
  getDownloads(): Promise<NativeDownloadTask[]>;
  addListener(event: "onDownloadCompleted" | "onDownloadFailed", listener: (e: NativeDownloadEvent) => void): EventSubscription;
}

const KINDS: PartFailureKind[] = ["url-rejected", "network", "http", "file"];

/** Native background downloads: Android WorkManager (foreground service), iOS background URLSession. */
export class NativeDownloadExecutor implements DownloadExecutor {
  readonly runsInBackground = true;
  private subscriptions: EventSubscription[] = [];

  constructor(private readonly native: NativeDownloadPort) {}

  async enqueueDownload(d: DownloadTransfer, replace = false) {
    await this.native.enqueueDownload(d, replace);
  }
  cancelDownload = (fileId: string) => this.native.cancelDownload(fileId);
  getDownloads = () => this.native.getDownloads();

  setDownloadListener(listener: DownloadListener | null) {
    for (const s of this.subscriptions) s.remove();
    this.subscriptions = [];
    if (!listener) return;
    this.subscriptions = [
      this.native.addListener("onDownloadCompleted", (e) => listener.onDownloadCompleted({ fileId: e.fileId, sizeBytes: e.sizeBytes ?? 0 })),
      this.native.addListener("onDownloadFailed", (e) => {
        const kind = KINDS.includes(e.error?.kind as PartFailureKind) ? (e.error!.kind as PartFailureKind) : "http";
        listener.onDownloadFailed({ fileId: e.fileId, error: { kind, status: e.error?.status, message: e.error?.message ?? "Download failed" } });
      }),
    ];
  }
}

/** Foreground-only fallback (tests, Expo Go): downloads in the JS process with the given fetch function. */
export class JsDownloadExecutor implements DownloadExecutor {
  readonly runsInBackground = false;
  private listener: DownloadListener | null = null;
  private readonly active = new Map<string, DownloadTaskInfo>();

  constructor(private readonly fetchToUri: (url: string, destUri: string) => Promise<{ sizeBytes: number }>) {}

  setDownloadListener(listener: DownloadListener | null) {
    this.listener = listener;
  }

  async enqueueDownload(d: DownloadTransfer, replace = false) {
    if (this.active.has(d.fileId) && !replace) return;
    this.active.set(d.fileId, { fileId: d.fileId, state: "running" });
    void this.fetchToUri(d.url, d.destUri).then(
      ({ sizeBytes }) => {
        if (!this.active.delete(d.fileId)) return;
        this.listener?.onDownloadCompleted({ fileId: d.fileId, sizeBytes });
      },
      (e) => {
        if (!this.active.delete(d.fileId)) return;
        this.listener?.onDownloadFailed({ fileId: d.fileId, error: { kind: "network", message: e instanceof Error ? e.message : String(e) } });
      },
    );
  }

  async cancelDownload(fileId: string) {
    this.active.delete(fileId);
  }

  async getDownloads() {
    return [...this.active.values()];
  }
}
