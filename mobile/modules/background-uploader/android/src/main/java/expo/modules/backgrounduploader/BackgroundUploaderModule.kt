package expo.modules.backgrounduploader

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.workDataOf
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import java.util.concurrent.TimeUnit

class PartInput : Record {
  @Field var jobId: String = ""
  @Field var partNumber: Int = 0
  @Field var url: String = ""
  @Field var fileUri: String = ""
  @Field var offset: Double = 0.0
  @Field var length: Double = 0.0
  @Field var allowCellular: Boolean = true
  @Field var completion: CompletionInput? = null
}

class CompletionInput : Record {
  @Field var url: String = ""
  @Field var token: String = ""
}

/** Native transfer executor for Android (design spec 13.1): one WorkManager job per multipart part. */
class BackgroundUploaderModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val workManager: WorkManager
    get() = WorkManager.getInstance(context)

  override fun definition() = ModuleDefinition {
    Name("BackgroundUploader")
    Events("onPartCompleted", "onPartFailed")

    OnStartObserving {
      ResultStore.listener = { result -> sendEvent(if (result.ok) "onPartCompleted" else "onPartFailed", result.toBundle()) }
    }
    OnStopObserving {
      ResultStore.listener = null
    }

    Constant("executorName") { "WorkManager" }

    AsyncFunction("enqueuePart") { part: PartInput ->
      val request = OneTimeWorkRequestBuilder<PartUploadWorker>()
        .setInputData(
          workDataOf(
            PartUploadWorker.KEY_JOB_ID to part.jobId,
            PartUploadWorker.KEY_PART to part.partNumber,
            PartUploadWorker.KEY_URL to part.url,
            PartUploadWorker.KEY_FILE_URI to part.fileUri,
            PartUploadWorker.KEY_OFFSET to part.offset.toLong(),
            PartUploadWorker.KEY_LENGTH to part.length.toLong(),
            PartUploadWorker.KEY_ALLOW_CELLULAR to part.allowCellular,
            PartUploadWorker.KEY_COMPLETION_URL to part.completion?.url,
            PartUploadWorker.KEY_COMPLETION_TOKEN to part.completion?.token,
          )
        )
        // No WorkManager network constraint: WorkManager would *stop* a running (foreground) worker as soon as the
        // network drops, and its restart from the background couldn't be a foreground service (Android 12+).
        // The worker enforces connectivity and the Wi-Fi-only rule itself, waiting in the foreground instead.
        .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.NOT_REQUIRED).build())
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
        .addTag(TAG)
        .addTag("job:${part.jobId}")
        .addTag("part:${part.partNumber}")
        .build()
      // Parts are spread over LANES sequential chains per job, so at most LANES parts upload at once (WorkManager
      // would otherwise run them all in parallel and saturate the uplink). APPEND_OR_REPLACE appends to the lane, or
      // starts a new chain if the previous one finished or was cancelled.
      val lane = part.partNumber % LANES
      workManager.enqueueUniqueWork("filesync:${part.jobId}:lane$lane", ExistingWorkPolicy.APPEND_OR_REPLACE, request)
      request.id.toString()
    }

    AsyncFunction("cancelJob") { jobId: String ->
      workManager.cancelAllWorkByTag("job:$jobId").result.get()
      ResultStore.removeJob(context, jobId)
    }

    // Cancels a job's parts that are queued/blocked but not running, returning their part numbers. Called when the
    // app comes to the foreground so JS can re-enqueue them while Android allows starting a foreground service.
    AsyncFunction("cancelQueued") { jobId: String ->
      val queued = workManager.getWorkInfosByTag("job:$jobId").get()
        .filter { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.BLOCKED }
      queued.forEach { workManager.cancelWorkById(it.id) }
      queued.mapNotNull { info -> info.tags.firstOrNull { it.startsWith("part:") }?.removePrefix("part:")?.toIntOrNull() }
    }

    AsyncFunction("getTasks") {
      workManager.getWorkInfosByTag(TAG).get()
        .filter { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.RUNNING || it.state == WorkInfo.State.BLOCKED }
        .mapNotNull { info ->
          val jobId = info.tags.firstOrNull { it.startsWith("job:") }?.removePrefix("job:") ?: return@mapNotNull null
          val part = info.tags.firstOrNull { it.startsWith("part:") }?.removePrefix("part:")?.toIntOrNull() ?: return@mapNotNull null
          mapOf(
            "taskId" to info.id.toString(),
            "jobId" to jobId,
            "partNumber" to part,
            "state" to if (info.state == WorkInfo.State.RUNNING) "running" else "queued",
            "bytesSent" to info.progress.getLong(PartUploadWorker.KEY_BYTES_SENT, 0),
          )
        }
    }

    AsyncFunction("drainResults") {
      ResultStore.drain(context).map { it.toMap() }
    }
  }

  companion object {
    const val TAG = "filesync-part"
    const val LANES = 3
  }
}
