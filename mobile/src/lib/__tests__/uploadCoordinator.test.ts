import { ApiError, NetworkError, type ReconcileDto, type UploadJobDto } from "../api";
import type { NetworkKind } from "../syncPolicy";
import type { PartFailure, PartTransfer, TransferExecutor, TransferListener } from "../transfer";
import type { LocalFile, Settings } from "../types";
import { UploadCoordinator } from "../uploadCoordinator";

const PART = 10;

/** Fake backend + S3: tracks jobs and which parts S3 has accepted. */
class FakeBackend {
  jobs = new Map<string, UploadJobDto & { parts: Set<number> }>();
  urlVersion = 0;
  failNext: Record<string, unknown> = {};
  calls: string[] = [];
  private seq = 0;

  private maybeFail(name: string) {
    this.calls.push(name);
    const err = this.failNext[name];
    if (err) {
      delete this.failNext[name];
      throw err;
    }
  }

  private dto(j: UploadJobDto & { parts: Set<number> }): UploadJobDto {
    const uploadedBytes = [...j.parts].reduce((sum, n) => sum + Math.min(PART, j.sizeBytes - (n - 1) * PART), 0);
    const { parts: _parts, ...rest } = j;
    return { ...rest, uploadedBytes };
  }

  private rec(jobId: string): ReconcileDto {
    const j = this.jobs.get(jobId)!;
    const all = Array.from({ length: j.partCount ?? 0 }, (_, i) => i + 1);
    return { job: this.dto(j), uploadedPartNumbers: all.filter((n) => j.parts.has(n)), missingPartNumbers: all.filter((n) => !j.parts.has(n)) };
  }

  createUpload = async (b: { fileId: string; sizeBytes: number }) => {
    this.maybeFail("createUpload");
    const active = [...this.jobs.values()].find((j) => j.fileId === b.fileId && (j.status === "queued" || j.status === "uploading"));
    if (active) return this.dto(active);
    const job = { jobId: `job-${++this.seq}`, fileId: b.fileId, objectKey: `k/${b.fileId}`, status: "queued" as const, sizeBytes: b.sizeBytes, partSizeBytes: null, partCount: null, uploadedBytes: 0, lastError: null, parts: new Set<number>() };
    this.jobs.set(job.jobId, job);
    return this.dto(job);
  };

  startUpload = async (jobId: string) => {
    this.maybeFail("startUpload");
    const j = this.jobs.get(jobId)!;
    Object.assign(j, { status: "uploading", partSizeBytes: PART, partCount: Math.max(1, Math.ceil(j.sizeBytes / PART)) });
    return { jobId, uploadId: `u-${jobId}`, partSizeBytes: PART, partCount: j.partCount!, objectKey: j.objectKey };
  };

  reconcileUpload = async (jobId: string) => {
    this.maybeFail("reconcileUpload");
    return this.rec(jobId);
  };

  partUrls = async (jobId: string, partNumbers: number[]) => {
    this.maybeFail("partUrls");
    this.urlVersion++;
    return { parts: partNumbers.map((n) => ({ partNumber: n, url: `https://s3/${jobId}/${n}?v=${this.urlVersion}`, expiresAt: "" })) };
  };

  ackPart = async (jobId: string, _n: number) => {
    this.maybeFail("ackPart");
    return this.rec(jobId);
  };

  completeUpload = async (jobId: string) => {
    this.maybeFail("completeUpload");
    const r = this.rec(jobId);
    if (r.missingPartNumbers.length > 0) throw new ApiError(409, `Missing parts: ${r.missingPartNumbers.join(",")}`);
    this.jobs.get(jobId)!.status = "completed";
    return this.dto(this.jobs.get(jobId)!);
  };
}

class FakeExecutor implements TransferExecutor {
  readonly name = "fake";
  readonly runsInBackground = true;
  queued: PartTransfer[] = [];
  cancelled: string[] = [];
  enqueueCount = 0;
  cancelQueued?: (jobId: string) => Promise<number[]>;
  listener: TransferListener | null = null;
  constructor(public backend: FakeBackend) {}
  enqueuePart = async (p: PartTransfer) => {
    this.enqueueCount++;
    this.queued = [...this.queued.filter((q) => !(q.jobId === p.jobId && q.partNumber === p.partNumber)), p];
    return { taskId: `${p.jobId}:${p.partNumber}` };
  };
  cancelJob = async (jobId: string) => {
    this.cancelled.push(jobId);
    this.queued = this.queued.filter((q) => q.jobId !== jobId);
  };
  getTasks = async () => this.queued.map((q) => ({ taskId: `${q.jobId}:${q.partNumber}`, jobId: q.jobId, partNumber: q.partNumber, state: "queued" as const }));
  /** Simulates S3 accepting a part while no listener was attached (app suspended or closed). */
  succeedSilently(partNumber: number) {
    const p = this.take(partNumber);
    this.backend.jobs.get(p.jobId)!.parts.add(partNumber);
  }
  setListener = (l: TransferListener | null) => void (this.listener = l);

  /** Simulates S3 accepting the part. */
  succeed(partNumber: number) {
    const p = this.take(partNumber);
    this.backend.jobs.get(p.jobId)!.parts.add(partNumber);
    this.listener?.onPartCompleted({ jobId: p.jobId, partNumber, etag: `"e${partNumber}"` });
  }
  fail(partNumber: number, error: PartFailure) {
    const p = this.take(partNumber);
    this.listener?.onPartFailed({ jobId: p.jobId, partNumber, error });
  }
  async succeedAll() {
    while (this.queued.length) {
      this.succeed(this.queued[0].partNumber);
      await flush();
    }
  }
  private take(partNumber: number) {
    const p = this.queued.find((q) => q.partNumber === partNumber)!;
    this.queued = this.queued.filter((q) => q !== p);
    return p;
  }
}

class FakeFiles {
  map = new Map<string, LocalFile>();
  live = async () => [...this.map.values()].filter((f) => f.deletedAt === null);
  get = async (id: string) => this.map.get(id) ?? null;
  update = async (id: string, patch: Partial<LocalFile>) => void this.map.set(id, { ...this.map.get(id)!, ...patch });
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

function file(id: string, sizeBytes = 25, overrides: Partial<LocalFile> = {}): LocalFile {
  return {
    id,
    relativePath: `test-files/${id}.bin`,
    filename: `${id}.bin`,
    sizeBytes,
    mimeType: "application/octet-stream",
    modifiedAt: 1,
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
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function setup(opts: { mode?: Settings["syncMode"]; network?: NetworkKind; files?: LocalFile[] } = {}) {
  const backend = new FakeBackend();
  const executor = new FakeExecutor(backend);
  const files = new FakeFiles();
  for (const f of opts.files ?? [file("a")]) files.map.set(f.id, f);
  const settings: Settings = { deviceId: "dev", deviceName: "d", apiBaseUrl: "x", syncMode: opts.mode ?? "auto", connectivityPolicy: "wifi-only", syncDirection: "upload-only", conflictPolicy: "ask", lastManifestSync: null };
  const env = { network: opts.network ?? ("wifi" as NetworkKind) };
  const timers: { fn: () => void; ms: number }[] = [];
  const requestReport = jest.fn(async () => undefined);
  const coordinator = new UploadCoordinator({
    api: backend as never,
    files,
    executor,
    getSettings: () => settings,
    getNetwork: () => env.network,
    fileUri: (p) => `file:///${p}`,
    requestReport,
    onChange: () => undefined,
    maxAttempts: 3,
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => void timers.splice(timers.indexOf(h as never), 1),
  });
  const fireTimers = async () => {
    for (const t of timers.splice(0)) t.fn();
    await flush();
  };
  return { backend, executor, files, settings, env, coordinator, timers, fireTimers, requestReport };
}

describe("UploadCoordinator", () => {
  it("uploads a queued file in Auto mode: all parts enqueued with correct ranges, then completed", async () => {
    const { coordinator, executor, files, backend } = setup();
    coordinator.start();
    await flush();

    expect(executor.queued.map((p) => [p.partNumber, p.offset, p.length])).toEqual([[1, 0, 10], [2, 10, 10], [3, 20, 5]]);
    expect(executor.queued[0].fileUri).toBe("file:///test-files/a.bin");
    expect(files.map.get("a")).toMatchObject({ localStatus: "uploading", uploadJobId: "job-1" });

    executor.succeed(1);
    await flush();
    expect(files.map.get("a")!.uploadedBytes).toBe(10);
    expect(coordinator.status()).toEqual({ fileId: "a", phase: "uploading" });

    await executor.succeedAll();
    expect(files.map.get("a")).toMatchObject({ localStatus: "completed", uploadedBytes: 25 });
    expect(backend.jobs.get("job-1")!.status).toBe("completed");
    expect(coordinator.status()).toBeNull();
  });

  it("does nothing in Manual mode until the user asks", async () => {
    const { coordinator, executor, files } = setup({ mode: "manual" });
    coordinator.start();
    await flush();
    expect(executor.queued).toHaveLength(0);

    await coordinator.requestUpload(["a"]);
    await flush();
    expect(executor.queued).toHaveLength(3);
    expect(files.map.get("a")!.uploadRequested).toBe(true);
  });

  it("resumes an interrupted upload by sending only the parts S3 is missing", async () => {
    const first = setup();
    first.coordinator.start();
    await flush();
    first.executor.succeed(1);
    await flush();
    await first.coordinator.stop(); // e.g. app killed

    // New coordinator (app relaunch) with the same backend/S3 and database.
    const second = setup();
    second.backend.jobs = first.backend.jobs;
    second.files.map = first.files.map;
    second.coordinator.start();
    await flush();

    expect(second.executor.queued.map((p) => p.partNumber)).toEqual([2, 3]);
    expect(second.files.map.get("a")!.uploadedBytes).toBe(10);
    await second.executor.succeedAll();
    expect(second.files.map.get("a")!.localStatus).toBe("completed");
  });

  it("waits for Wi-Fi under Wi-Fi only and starts when Wi-Fi returns", async () => {
    const { coordinator, executor, env } = setup({ network: "cellular" });
    coordinator.start();
    await flush();
    expect(executor.queued).toHaveLength(0);

    env.network = "wifi";
    await coordinator.conditionsChanged();
    await flush();
    expect(executor.queued).toHaveLength(3);
  });

  it("pauses when connectivity is lost mid-upload and resumes the missing parts", async () => {
    const { coordinator, executor, env, files } = setup();
    coordinator.start();
    await flush();
    executor.succeed(1);
    await flush();

    env.network = "cellular";
    await coordinator.conditionsChanged();
    // Background executor: queued parts stay with the OS (which enforces the network rule itself).
    expect(executor.cancelled).toEqual([]);
    expect(coordinator.status()).toBeNull();
    expect(files.map.get("a")).toMatchObject({ localStatus: "uploading", uploadedBytes: 10 });

    env.network = "wifi";
    await coordinator.conditionsChanged();
    await flush();
    // Re-attached, not re-enqueued.
    expect(executor.queued.map((p) => p.partNumber)).toEqual([2, 3]);
    expect(coordinator.status()).toEqual({ fileId: "a", phase: "uploading" });
  });

  it("pauses an automatically started upload when switching to Manual", async () => {
    const { coordinator, executor, settings } = setup();
    coordinator.start();
    await flush();
    settings.syncMode = "manual";
    await coordinator.conditionsChanged();
    await flush();
    expect(executor.cancelled).toEqual(["job-1"]);
    expect(executor.queued).toHaveLength(0);
  });

  it("requests a fresh URL when S3 rejects an expired one", async () => {
    const { coordinator, executor } = setup();
    coordinator.start();
    await flush();
    const oldUrl = executor.queued.find((p) => p.partNumber === 2)!.url;

    executor.fail(2, { kind: "url-rejected", status: 403, message: "expired" });
    await flush();
    const retried = executor.queued.find((p) => p.partNumber === 2)!;
    expect(retried.url).not.toBe(oldUrl);
  });

  it("retries S3 errors with backoff and marks the file failed after max attempts", async () => {
    const { coordinator, executor, files, timers, fireTimers } = setup();
    coordinator.start();
    await flush();

    executor.fail(1, { kind: "http", status: 500, message: "S3 returned HTTP 500" });
    await flush();
    expect(timers.map((t) => t.ms)).toEqual([2000]);
    expect(files.map.get("a")!.lastError).toBe("S3 returned HTTP 500");

    await fireTimers();
    executor.fail(1, { kind: "http", status: 500, message: "S3 returned HTTP 500" });
    await flush();
    expect(timers.map((t) => t.ms)).toEqual([4000]);

    await fireTimers();
    executor.fail(1, { kind: "http", status: 500, message: "S3 returned HTTP 500" });
    await flush();
    expect(files.map.get("a")).toMatchObject({ localStatus: "failed", lastError: "S3 returned HTTP 500" });
    expect(timers).toHaveLength(0);

    // Not retried automatically in this session; a user retry starts it again.
    await coordinator.conditionsChanged();
    await flush();
    expect(executor.queued).toHaveLength(0);
    await coordinator.requestUpload(["a"]);
    await flush();
    expect(executor.queued.length).toBeGreaterThan(0);
  });

  it("treats API network errors as connectivity waits, not failures", async () => {
    const { coordinator, backend, files, timers, fireTimers, executor } = setup();
    backend.failNext.createUpload = new NetworkError("Server unreachable");
    coordinator.start();
    await flush();
    expect(files.map.get("a")!.lastError).toBeNull();
    expect(timers).toHaveLength(1);

    await fireTimers();
    expect(executor.queued).toHaveLength(3);
  });

  it("re-uploads missing parts when completion reports them missing", async () => {
    const { coordinator, executor, backend, files } = setup();
    coordinator.start();
    await flush();
    executor.succeed(1);
    executor.succeed(2);
    await flush();
    // Part 3's success event arrives but S3 lost it (simulated by not recording it).
    const p3 = executor.queued.find((p) => p.partNumber === 3)!;
    executor.queued = [];
    executor.listener!.onPartCompleted({ jobId: p3.jobId, partNumber: 3, etag: null });
    await flush();

    // S3 doesn't have part 3, so the upload is not completed; part 3 is re-sent instead.
    expect(backend.calls).not.toContain("completeUpload");
    expect(executor.queued.map((p) => p.partNumber)).toEqual([3]);
    await executor.succeedAll();
    expect(files.map.get("a")!.localStatus).toBe("completed");
  });

  it("asks for a manifest report when the backend does not know the file yet", async () => {
    const { coordinator, backend, requestReport, timers } = setup();
    backend.failNext.createUpload = new ApiError(404, "File has not been reported in a manifest");
    coordinator.start();
    await flush();
    expect(requestReport).toHaveBeenCalled();
    expect(timers).toHaveLength(1);
  });

  it("starts a new job when the server-side job was aborted or expired", async () => {
    const { coordinator, executor, backend, files } = setup();
    coordinator.start();
    await flush();
    await coordinator.stop();
    backend.jobs.get("job-1")!.status = "failed";

    coordinator.start();
    await flush();
    expect(files.map.get("a")!.uploadJobId).toBe("job-2");
    expect(executor.queued.map((p) => p.jobId)).toEqual(["job-2", "job-2", "job-2"]);
  });

  it("forgets a job that ends server-side mid-upload and retries with a new one", async () => {
    const { coordinator, executor, backend, files, fireTimers } = setup();
    coordinator.start();
    await flush();
    backend.jobs.get("job-1")!.status = "aborted";
    executor.succeed(1); // the ack returns the aborted job
    await flush();
    expect(executor.cancelled).toEqual(["job-1"]);
    expect(files.map.get("a")!.uploadJobId).toBeNull();

    await fireTimers();
    expect(executor.queued.map((p) => p.jobId)).toEqual(["job-2", "job-2", "job-2"]);
  });

  it("uploads requested files first, one file at a time", async () => {
    const { coordinator, executor, files } = setup({ mode: "auto", files: [file("old", 5, { createdAt: 1 }), file("wanted", 5, { createdAt: 9, uploadRequested: true })] });
    coordinator.start();
    await flush();
    expect(executor.queued.map((p) => p.fileUri)).toEqual(["file:///test-files/wanted.bin"]);
    executor.succeed(1);
    await flush();
    expect(files.map.get("wanted")!.localStatus).toBe("completed");
    expect(files.map.get("old")!.localStatus).toBe("uploading");
    expect(executor.queued.map((p) => p.fileUri)).toEqual(["file:///test-files/old.bin"]);
  });

  it("cancels a file's upload on request (e.g. before deleting it)", async () => {
    const { coordinator, executor } = setup();
    coordinator.start();
    await flush();
    await coordinator.cancelFile("a");
    expect(executor.cancelled).toEqual(["job-1"]);
    expect(coordinator.status()).toBeNull();
  });

  it("cancels tasks of jobs no file refers to on start", async () => {
    const { coordinator, executor, files } = setup({ mode: "manual" });
    executor.queued = [{ jobId: "job-orphan", partNumber: 1, url: "u", fileUri: "f", offset: 0, length: 1, allowCellular: true }];
    files.map.set("a", { ...files.map.get("a")!, uploadJobId: "job-kept" });
    coordinator.start();
    await flush();
    expect(executor.cancelled).toEqual(["job-orphan"]);
  });

  it("passes the connectivity policy to the executor", async () => {
    const { coordinator, executor, settings } = setup();
    coordinator.start();
    await flush();
    expect(executor.queued.every((p) => p.allowCellular === false)).toBe(true);

    settings.connectivityPolicy = "wifi-and-cellular";
    await coordinator.policyChanged();
    await flush();
    expect(executor.cancelled).toContain("job-1");
    expect(executor.queued).toHaveLength(3);
    expect(executor.queued.every((p) => p.allowCellular === true)).toBe(true);
  });

  it("re-attaches to parts the native executor still has queued after a relaunch", async () => {
    const first = setup();
    first.coordinator.start();
    await flush();
    first.executor.succeed(1);
    await flush();
    // App process dies; native tasks for parts 2 and 3 keep running. A new coordinator starts with the same executor.
    first.executor.listener = null;
    const second = setup();
    second.backend.jobs = first.backend.jobs;
    second.files.map = first.files.map;
    (second.executor as unknown as { queued: PartTransfer[] }).queued = first.executor.queued;
    const before = second.executor.enqueueCount;
    second.coordinator.start();
    await flush();

    expect(second.executor.enqueueCount).toBe(before);
    expect(second.coordinator.status()).toEqual({ fileId: "a", phase: "uploading" });
    second.executor.backend = second.backend;
    await second.executor.succeedAll();
    expect(second.files.map.get("a")!.localStatus).toBe("completed");
  });

  it("resync completes an upload whose part events were missed while suspended", async () => {
    const { coordinator, executor, files } = setup();
    coordinator.start();
    await flush();
    executor.succeedSilently(1);
    executor.succeedSilently(2);
    executor.succeedSilently(3);

    await coordinator.resync();
    await flush();
    expect(files.map.get("a")).toMatchObject({ localStatus: "completed", uploadedBytes: 25 });
  });

  it("resync re-enqueues parts that the executor lost", async () => {
    const { coordinator, executor } = setup();
    coordinator.start();
    await flush();
    executor.queued = executor.queued.filter((p) => p.partNumber !== 2); // e.g. task cancelled by the OS
    await coordinator.resync();
    await flush();
    expect(executor.queued.map((p) => p.partNumber).sort()).toEqual([1, 2, 3]);
  });

  it("takes over queued background parts when the app comes to the foreground", async () => {
    const { coordinator, executor } = setup();
    coordinator.start();
    await flush();
    executor.succeed(1);
    await flush();
    const cancelledQueued: number[] = [];
    executor.cancelQueued = async (jobId: string) => {
      const parts = executor.queued.filter((p) => p.jobId === jobId).map((p) => p.partNumber);
      cancelledQueued.push(...parts);
      executor.queued = executor.queued.filter((p) => p.jobId !== jobId);
      return parts;
    };
    const before = executor.enqueueCount;
    await coordinator.takeOver();
    await flush();
    expect(cancelledQueued).toEqual([2, 3]);
    expect(executor.enqueueCount - before).toBe(2);
    expect(executor.queued.map((p) => p.partNumber).sort()).toEqual([2, 3]);
  });

  it("leaves background-executor tasks queued when the network drops", async () => {
    const { coordinator, executor, env } = setup();
    coordinator.start();
    await flush();
    env.network = "none";
    await coordinator.conditionsChanged();
    expect(executor.cancelled).toEqual([]);
    expect(executor.queued).toHaveLength(3);
    expect(coordinator.status()).toBeNull();
  });

  it("leaves background-executor tasks running when the API is temporarily unreachable", async () => {
    const { coordinator, executor, backend, timers } = setup();
    coordinator.start();
    await flush();
    backend.failNext.ackPart = new NetworkError("Request timed out");
    executor.succeed(1);
    await flush();

    expect(executor.cancelled).toEqual([]);
    expect(executor.queued.map((p) => p.partNumber)).toEqual([2, 3]);
    expect(coordinator.status()).toBeNull();
    expect(timers).toHaveLength(1);
  });

  describe("backgroundSweep", () => {
    it("starts uploads for eligible files without waiting and skips Manual files", async () => {
      const { coordinator, executor, files, settings } = setup({ files: [file("a"), file("b", 5)] });
      const summary = await coordinator.backgroundSweep(Date.now() + 10_000);
      expect(summary).toEqual({ completed: 0, enqueued: 4 });
      expect(files.map.get("a")!.localStatus).toBe("uploading");
      expect(new Set(executor.queued.map((p) => p.jobId))).toEqual(new Set(["job-1", "job-2"]));
      expect(coordinator.status()).toBeNull();

      settings.syncMode = "manual";
      const manual = setup({ mode: "manual" });
      expect(await manual.coordinator.backgroundSweep(Date.now() + 10_000)).toEqual({ completed: 0, enqueued: 0 });
    });

    it("completes uploads whose parts all arrived while the app was closed", async () => {
      const { coordinator, executor, files } = setup();
      await coordinator.backgroundSweep(Date.now() + 10_000);
      for (const n of [1, 2, 3]) executor.succeedSilently(n);

      const summary = await coordinator.backgroundSweep(Date.now() + 10_000);
      expect(summary.completed).toBe(1);
      expect(files.map.get("a")).toMatchObject({ localStatus: "completed", uploadedBytes: 25 });
    });

    it("does not re-enqueue parts that are still queued", async () => {
      const { coordinator, executor } = setup();
      await coordinator.backgroundSweep(Date.now() + 10_000);
      const count = executor.enqueueCount;
      expect(await coordinator.backgroundSweep(Date.now() + 10_000)).toEqual({ completed: 0, enqueued: 0 });
      expect(executor.enqueueCount).toBe(count);
    });

    it("respects the connectivity policy", async () => {
      const { coordinator } = setup({ network: "cellular" });
      expect(await coordinator.backgroundSweep(Date.now() + 10_000)).toEqual({ completed: 0, enqueued: 0 });
    });
  });

  it("marks a file failed when it cannot be read", async () => {
    const { coordinator, executor, files } = setup();
    coordinator.start();
    await flush();
    executor.fail(1, { kind: "file", message: "No such file" });
    await flush();
    expect(files.map.get("a")).toMatchObject({ localStatus: "failed", lastError: "Cannot read file: No such file" });
  });
});
