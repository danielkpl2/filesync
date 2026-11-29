package expo.modules.backgrounduploader

import android.content.Context
import android.net.Uri
import androidx.work.CoroutineWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import kotlinx.coroutines.Dispatchers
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

    val file = try {
      val path = Uri.parse(fileUri).path ?: throw IOException("Invalid file URI")
      RandomAccessFile(File(path), "r").also {
        if (it.length() < offset + length) throw IOException("File is shorter than expected (changed or truncated)")
      }
    } catch (e: Exception) {
      return@withContext fail("file", e.message ?: "Cannot read file")
    }

    try {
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
              if (n < 0) throw IllegalStateException("Unexpected end of file")
              out.write(buffer, 0, n)
              remaining -= n
              sent += n
              val now = System.currentTimeMillis()
              if (now - lastProgressAt > 500) {
                lastProgressAt = now
                setProgress(workDataOf(KEY_BYTES_SENT to sent))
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
    } catch (e: IllegalStateException) {
      fail("file", e.message ?: "Cannot read file")
    } catch (e: IOException) {
      // Network problem: WorkManager retries with backoff once the network constraint is met again.
      Result.retry()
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
  }
}
