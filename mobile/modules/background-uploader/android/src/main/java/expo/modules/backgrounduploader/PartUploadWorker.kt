package expo.modules.backgrounduploader

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL

/**
 * Uploads one multipart part (a byte range of a file) to its presigned S3 URL. Runs under WorkManager, so it
 * survives the app being backgrounded or its process being killed, and respects the network constraint
 * (unmetered for Wi-Fi only). Connectivity errors are retried by WorkManager with backoff.
 */
/** The source file is missing, shorter than expected or unreadable (a permanent, file-level failure). */
class SourceFileException(message: String) : Exception(message)

class PartUploadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

  override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
    val jobId = inputData.getString(KEY_JOB_ID) ?: return@withContext Result.failure()
    val partNumber = inputData.getInt(KEY_PART, 0)
    val url = inputData.getString(KEY_URL) ?: return@withContext Result.failure()
    val fileUri = inputData.getString(KEY_FILE_URI) ?: return@withContext Result.failure()
    val offset = inputData.getLong(KEY_OFFSET, 0)
    val length = inputData.getLong(KEY_LENGTH, 0)

    // A permanent failure is reported to JS but the worker still "succeeds", so the rest of its lane (a WorkManager
    // chain) keeps going; JS re-enqueues the failed part (e.g. with a fresh URL).
    fun fail(kind: String, message: String, status: Int? = null): Result {
      ResultStore.deliver(applicationContext, PartResult(jobId, partNumber, ok = false, kind = kind, status = status, message = message))
      return Result.success()
    }

    val title = Uri.parse(fileUri).lastPathSegment ?: "file"
    promoteToForeground(jobId, title, partNumber, 0)

    // Network errors are retried here, inside the running (foreground) worker, rather than by returning
    // Result.retry(): a retry scheduled by WorkManager would start while the app is in the background, where
    // Android 12+ refuses to start a foreground service, and would then be deferred as an ordinary job.
    // The worker also enforces connectivity and the Wi-Fi-only rule itself (no WorkManager network constraint).
    val allowCellular = inputData.getBoolean(KEY_ALLOW_CELLULAR, true)
    var waitingSince: Long? = null
    var delayMs = 5_000L
    while (true) {
      if (!networkSuitable(allowCellular)) {
        val since = waitingSince ?: System.currentTimeMillis().also { waitingSince = it }
        if (System.currentTimeMillis() - since > MAX_OUTAGE_MS) return@withContext Result.retry()
        promoteToForeground(jobId, title, partNumber, 0, waitingFor = if (allowCellular) "network" else "Wi-Fi")
        waitForSuitableNetwork(allowCellular, 60_000L)
        continue
      }
      val outcome = attemptUpload(jobId, partNumber, url, fileUri, offset, length, title, ::fail)
      if (outcome != null) return@withContext outcome
      // Network error although the network looked usable (e.g. dropped mid-transfer, or S3 unreachable): back off.
      val since = waitingSince ?: System.currentTimeMillis().also { waitingSince = it }
      if (System.currentTimeMillis() - since > MAX_OUTAGE_MS) return@withContext Result.retry()
      promoteToForeground(jobId, title, partNumber, 0, waitingFor = "network")
      if (networkSuitable(allowCellular)) delay(delayMs) else waitForSuitableNetwork(allowCellular, delayMs)
      delayMs = minOf(delayMs * 2, 60_000L)
    }
    @Suppress("UNREACHABLE_CODE")
    Result.retry()
  }

  private fun suitable(caps: NetworkCapabilities?, allowCellular: Boolean) =
    caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
      (allowCellular || caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))

  private fun networkSuitable(allowCellular: Boolean): Boolean {
    val cm = applicationContext.getSystemService(ConnectivityManager::class.java) ?: return true
    return suitable(cm.getNetworkCapabilities(cm.activeNetwork), allowCellular)
  }

  /** Waits until a validated (and, for Wi-Fi only, unmetered) network is available, or the timeout passes. */
  private suspend fun waitForSuitableNetwork(allowCellular: Boolean, timeoutMs: Long) {
    val cm = applicationContext.getSystemService(ConnectivityManager::class.java)
    if (cm == null) {
      delay(timeoutMs)
      return
    }
    val available = CompletableDeferred<Unit>()
    val callback = object : ConnectivityManager.NetworkCallback() {
      override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
        if (suitable(caps, allowCellular)) available.complete(Unit)
      }
    }
    cm.registerDefaultNetworkCallback(callback)
    try {
      withTimeoutOrNull(timeoutMs) { available.await() }
    } finally {
      cm.unregisterNetworkCallback(callback)
    }
  }

  /** One upload attempt. Returns the worker result, or null after a network error (caller waits and retries). */
  private suspend fun attemptUpload(
    jobId: String,
    partNumber: Int,
    url: String,
    fileUri: String,
    offset: Long,
    length: Long,
    title: String,
    fail: (String, String, Int?) -> Result,
  ): Result? {
    val file = try {
      val path = Uri.parse(fileUri).path ?: throw IOException("Invalid file URI")
      RandomAccessFile(File(path), "r").also {
        if (it.length() < offset + length) throw IOException("File is shorter than expected (changed or truncated)")
      }
    } catch (e: Exception) {
      return fail("file", e.message ?: "Cannot read file", null)
    }

    return try {
      file.use { raf ->
        raf.seek(offset)
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
          requestMethod = "PUT"
          doOutput = true
          setFixedLengthStreamingMode(length)
          setRequestProperty("Content-Type", "application/octet-stream")
          connectTimeout = 30_000
          readTimeout = 120_000
        }
        try {
          val buffer = ByteArray(64 * 1024)
          var remaining = length
          var sent = 0L
          var lastProgressAt = 0L
          connection.outputStream.use { out ->
            while (remaining > 0) {
              val n = raf.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
              if (n < 0) throw SourceFileException("Unexpected end of file")
              out.write(buffer, 0, n)
              remaining -= n
              sent += n
              val now = System.currentTimeMillis()
              if (now - lastProgressAt > 1000) {
                lastProgressAt = now
                setProgress(workDataOf(KEY_BYTES_SENT to sent))
                promoteToForeground(jobId, title, partNumber, (sent * 100 / length.coerceAtLeast(1)).toInt())
              }
            }
          }
          val status = connection.responseCode
          when {
            status in 200..299 -> {
              ResultStore.deliver(applicationContext, PartResult(jobId, partNumber, ok = true, etag = connection.getHeaderField("ETag")))
              completeIfLastPart(jobId)
              Result.success()
            }
            status == 403 -> fail("url-rejected", "S3 rejected the presigned URL (expired?)", status)
            // Other 4xx (e.g. 404 NoSuchUpload after the upload completed or was aborted) won't succeed on retry.
            status in 400..499 && status != 408 && status != 429 -> fail("http", "S3 returned HTTP $status", status)
            runAttemptCount < MAX_HTTP_ATTEMPTS -> Result.retry()
            else -> fail("http", "S3 returned HTTP $status", status)
          }
        } finally {
          connection.disconnect()
        }
      }
    } catch (e: CancellationException) {
      // Cancelled by WorkManager (cancelJob, REPLACE, constraints lost): not a failure, report nothing.
      throw e
    } catch (e: SourceFileException) {
      fail("file", e.message ?: "Cannot read file", null)
    } catch (e: IOException) {
      // Network problem: the caller waits (staying in the foreground) and retries.
      null
    }
  }

  /**
   * Runs this worker as a foreground service (type dataSync) with an upload notification, so Android doesn't defer
   * it or cut its network while the app is in the background or the screen is locked. Android 12+ refuses to start a
   * foreground service from the background in some cases; the work then continues as a regular (deferrable) job.
   */
  private suspend fun promoteToForeground(jobId: String, title: String, partNumber: Int, percent: Int, waitingFor: String? = null) {
    try {
      setForeground(foregroundInfo(jobId, title, partNumber, percent, waitingFor))
    } catch (e: CancellationException) {
      throw e
    } catch (_: Exception) {
      // ForegroundServiceStartNotAllowedException / IllegalStateException: keep running as a normal worker.
    }
  }

  private fun foregroundInfo(jobId: String, title: String, partNumber: Int, percent: Int, waitingFor: String? = null): ForegroundInfo {
    val manager = applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.getNotificationChannel(CHANNEL_ID) == null) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "File uploads", NotificationManager.IMPORTANCE_LOW))
    }
    val notification = NotificationCompat.Builder(applicationContext, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.stat_sys_upload)
      .setContentTitle("Uploading $title")
      .setContentText(if (waitingFor != null) "Waiting for $waitingFor…" else "Part $partNumber")
      .setProgress(100, percent, waitingFor != null)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .build()
    // One notification per job, shared by its parallel part workers.
    val notificationId = NOTIFICATION_BASE + (jobId.hashCode() and 0xffff)
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ForegroundInfo(notificationId, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      ForegroundInfo(notificationId, notification)
    }
  }

  /**
   * When no other part of this job is pending, asks the backend to complete the upload using the job-scoped
   * completion token. The app may be frozen or not running at this point, so it can't be relied on to do it.
   * Best effort: the backend verifies S3 (409 if parts are missing), and the app/background task completes as a
   * fallback, so failures here are ignored.
   */
  private fun completeIfLastPart(jobId: String) {
    val url = inputData.getString(KEY_COMPLETION_URL) ?: return
    val token = inputData.getString(KEY_COMPLETION_TOKEN) ?: return
    try {
      val othersPending = WorkManager.getInstance(applicationContext).getWorkInfosByTag("job:$jobId").get().any {
        it.id != id && (it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.RUNNING || it.state == WorkInfo.State.BLOCKED)
      }
      if (othersPending) return
      val connection = (URL(url).openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        setRequestProperty("X-Completion-Token", token)
        connectTimeout = 30_000
        readTimeout = 60_000
      }
      try {
        connection.responseCode
      } finally {
        connection.disconnect()
      }
    } catch (_: Exception) {
      // Fallback: the app or the background sync task completes the upload.
    }
  }

  companion object {
    const val CHANNEL_ID = "filesync_uploads"
    const val NOTIFICATION_BASE = 0x5000
    const val KEY_ALLOW_CELLULAR = "allowCellular"
    const val KEY_COMPLETION_URL = "completionUrl"
    const val KEY_COMPLETION_TOKEN = "completionToken"
    const val KEY_JOB_ID = "jobId"
    const val KEY_PART = "partNumber"
    const val KEY_URL = "url"
    const val KEY_FILE_URI = "fileUri"
    const val KEY_OFFSET = "offset"
    const val KEY_LENGTH = "length"
    const val KEY_BYTES_SENT = "bytesSent"
    const val MAX_HTTP_ATTEMPTS = 5
    // After this long without network the worker hands back to WorkManager (retry when the network returns).
    const val MAX_OUTAGE_MS = 30 * 60_000L
  }
}
