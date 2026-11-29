import { requireOptionalNativeModule, type EventSubscription } from "expo-modules-core";

export interface NativePartInput {
  jobId: string;
  partNumber: number;
  url: string;
  fileUri: string;
  offset: number;
  length: number;
  allowCellular: boolean;
  completion?: { url: string; token: string };
}

export interface NativePartEvent {
  jobId: string;
  partNumber: number;
  etag?: string | null;
  error?: { kind: string; status?: number; message: string };
}

export interface NativeStoredResult extends NativePartEvent {
  ok: boolean;
}

export interface NativeTask {
  taskId: string;
  jobId: string;
  partNumber: number;
  state: "queued" | "running";
  bytesSent?: number;
}

interface BackgroundUploaderNativeModule {
  executorName: string;
  enqueuePart(part: NativePartInput): Promise<string>;
  cancelJob(jobId: string): Promise<void>;
  cancelQueued(jobId: string): Promise<number[]>;
  getTasks(): Promise<NativeTask[]>;
  drainResults(): Promise<NativeStoredResult[]>;
  addListener(event: "onPartCompleted" | "onPartFailed", listener: (e: NativePartEvent) => void): EventSubscription;
}

/** The native background uploader (WorkManager / background URLSession), or null where unavailable (tests, web). */
export const BackgroundUploader = requireOptionalNativeModule<BackgroundUploaderNativeModule>("BackgroundUploader");
