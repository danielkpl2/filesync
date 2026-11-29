import * as BackgroundTask from "expo-background-task";
import * as Network from "expo-network";
import * as TaskManager from "expo-task-manager";
import { AuthLostError } from "@/lib/api";
import { createServices } from "@/lib/services";
import { networkKind, type NetworkKind } from "@/lib/syncPolicy";
import type { Settings } from "@/lib/types";

export const BACKGROUND_SYNC_TASK = "filesync-background-sync";

/** Android allows ≥15 min; iOS decides itself when to run (BGTaskScheduler). */
const MINIMUM_INTERVAL_MINUTES = 15;
/** Stay well inside the OS's execution budget (~30 s on iOS). */
const TIME_BUDGET_MS = 20_000;

/**
 * Headless sync run (design spec 13.1): rescans, flushes pending deletions, reports the manifest, completes uploads
 * whose parts finished while the app was closed, and in Auto mode hands new parts to the native executor.
 * Must be defined at module scope so the OS can run it without the UI.
 */
TaskManager.defineTask(BACKGROUND_SYNC_TASK, async () => {
  const deadline = Date.now() + TIME_BUDGET_MS;
  try {
    let settings: Settings | null = null;
    let network: NetworkKind = networkKind(await Network.getNetworkStateAsync());
    const services = await createServices({
      getSettings: () => settings!,
      getNetwork: () => network,
      onChange: () => undefined,
      onAuthLost: () => undefined,
    });
    settings = services.initialSettings;
    if (!(await services.api.hasCredentials()) || network === "none") return BackgroundTask.BackgroundTaskResult.Success;

    await services.engine.scanAndReport();
    network = networkKind(await Network.getNetworkStateAsync());
    await services.uploads.backgroundSweep(deadline);
    // Auto + download only / two-way: hand missing cloud files to the native downloader.
    await services.downloads.reconcile();
    await services.downloads.sweep();
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch (e) {
    if (e instanceof AuthLostError) return BackgroundTask.BackgroundTaskResult.Success;
    console.warn("Background sync failed", e);
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

export async function registerBackgroundSync() {
  if ((await BackgroundTask.getStatusAsync()) !== BackgroundTask.BackgroundTaskStatus.Available) return;
  if (!(await TaskManager.isTaskRegisteredAsync(BACKGROUND_SYNC_TASK))) {
    await BackgroundTask.registerTaskAsync(BACKGROUND_SYNC_TASK, { minimumInterval: MINIMUM_INTERVAL_MINUTES });
  }
}

export async function unregisterBackgroundSync() {
  if (await TaskManager.isTaskRegisteredAsync(BACKGROUND_SYNC_TASK)) await BackgroundTask.unregisterTaskAsync(BACKGROUND_SYNC_TASK);
}

/** Development helper: asks the OS to run the background task now. */
export const runBackgroundSyncForTesting = () => BackgroundTask.triggerTaskWorkerForTestingAsync();
