package expo.modules.backgrounduploader

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** Delivers download results to the JS module while it is alive (the app's file scan is the durable record). */
object DownloadEvents {
  @Volatile
  var listener: ((event: String, body: Bundle) -> Unit)? = null

  fun completed(fileId: String, size: Long) = listener?.invoke("onDownloadCompleted", Bundle().apply {
    putString("fileId", fileId)
    putDouble("sizeBytes", size.toDouble())
  })

  fun failed(fileId: String, kind: String, message: String, status: Int? = null) = listener?.invoke("onDownloadFailed", Bundle().apply {
    putString("fileId", fileId)
    putBundle("error", Bundle().apply {
      putString("kind", kind)
      putString("message", message)
      status?.let { putInt("status", it) }
    })
  })
}

/**
 * Downloads one file from a presigned S3 URL (design spec 20.0, phase 2c) as a WorkManager foreground service. Bytes
 * go to a temporary file in the cache, resumed with HTTP Range after interruptions, and the file is moved to its
 * destination only once complete, so a partial download never appears in the sync folder.
 */
class DownloadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

  override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
    val fileId = inputData.getString(KEY_FILE_ID) ?: return@withContext Result.failure()
    val url = inputData.getString(KEY_URL) ?: return@withContext Result.failure()
    val destPath = Uri.parse(inputData.getString(KEY_DEST_URI) ?: "").path ?: return@withContext Result.failure()
    val expected = inputData.getLong(KEY_EXPECTED_SIZE, -1)
    val allowCellular = inputData.getBoolean(KEY_ALLOW_CELLULAR, true)
    val dest = File(destPath)
    val title = dest.name
    val temp = File(File(applicationContext.cacheDir, "downloads").apply { mkdirs() }, "$fileId.part")

    promote(fileId, title, 0, null)
    var waitingSince: Long? = null
    var delayMs = 5_000L
    while (true) {
      if (!NetworkGate.isSuitable(applicationContext, allowCellular)) {
        val since = waitingSince ?: System.currentTimeMillis().also { waitingSince = it }
        if (System.currentTimeMillis() - since > MAX_OUTAGE_MS) return@withContext Result.retry()
        promote(fileId, title, percent(temp.length(), expected), if (allowCellular) "network" else "Wi-Fi")
        NetworkGate.awaitSuitable(applicationContext, allowCellular, 60_000L)
        continue
      }
      try {
        when (val outcome = attempt(url, temp, expected, fileId, title)) {
          Outcome.Done -> {
            dest.parentFile?.mkdirs()
            if (dest.exists()) dest.delete()
            if (!temp.renameTo(dest)) {
              temp.copyTo(dest, overwrite = true)
              temp.delete()
            }
            DownloadEvents.completed(fileId, dest.length())
            return@withContext Result.success()
          }
          is Outcome.Failed -> {
            temp.delete()
            DownloadEvents.failed(fileId, outcome.kind, outcome.message, outcome.status)
            return@withContext Result.success()
          }
        }
      } catch (e: CancellationException) {
        throw e
      } catch (e: IOException) {
        // Network dropped mid-transfer: keep the partial file and resume with Range.
        val since = waitingSince ?: System.currentTimeMillis().also { waitingSince = it }
        if (System.currentTimeMillis() - since > MAX_OUTAGE_MS) return@withContext Result.retry()
        promote(fileId, title, percent(temp.length(), expected), "network")
        if (NetworkGate.isSuitable(applicationContext, allowCellular)) delay(delayMs) else NetworkGate.awaitSuitable(applicationContext, allowCellular, delayMs)
        delayMs = minOf(delayMs * 2, 60_000L)
      }
    }
    @Suppress("UNREACHABLE_CODE")
    Result.retry()
  }

  private sealed interface Outcome {
    data object Done : Outcome
    data class Failed(val kind: String, val message: String, val status: Int? = null) : Outcome
  }

  private suspend fun attempt(url: String, temp: File, expected: Long, fileId: String, title: String): Outcome {
    val have = if (temp.exists()) temp.length() else 0L
    if (expected >= 0 && have == expected) return Outcome.Done
    val connection = (URL(url).openConnection() as HttpURLConnection).apply {
      connectTimeout = 30_000
      readTimeout = 120_000
      if (have > 0) setRequestProperty("Range", "bytes=$have-")
    }
    try {
      val status = connection.responseCode
      val append = when (status) {
        206 -> true
        200 -> false
        416 -> {
          // Range beyond the end: the partial file is invalid (object changed?). Start over next attempt.
          temp.delete()
          throw IOException("Range not satisfiable")
        }
        403 -> return Outcome.Failed("url-rejected", "S3 rejected the download URL (expired?)", status)
        in 400..499 -> return Outcome.Failed("http", "S3 returned HTTP $status", status)
        else -> throw IOException("S3 returned HTTP $status")
      }
      var written = if (append) have else 0L
      var lastProgressAt = 0L
      connection.inputStream.use { input ->
        FileOutputStream(temp, append).use { out ->
          val buffer = ByteArray(64 * 1024)
          while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            out.write(buffer, 0, n)
            written += n
            val now = System.currentTimeMillis()
            if (now - lastProgressAt > 1000) {
              lastProgressAt = now
              setProgress(workDataOf(KEY_BYTES_WRITTEN to written))
              promote(fileId, title, percent(written, expected), null)
            }
          }
        }
      }
      if (expected >= 0 && written != expected) throw IOException("Incomplete download ($written of $expected bytes)")
      return Outcome.Done
    } finally {
      connection.disconnect()
    }
  }

  private fun percent(done: Long, total: Long) = if (total > 0) (done * 100 / total).toInt() else 0

  private suspend fun promote(fileId: String, title: String, percent: Int, waitingFor: String?) {
    try {
      setForeground(foregroundInfo(fileId, title, percent, waitingFor))
    } catch (e: CancellationException) {
      throw e
    } catch (_: Exception) {
      // Not allowed from the background (Android 12+): continue as a regular worker.
    }
  }

  private fun foregroundInfo(fileId: String, title: String, percent: Int, waitingFor: String?): ForegroundInfo {
    val manager = applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.getNotificationChannel(PartUploadWorker.CHANNEL_ID) == null) {
      manager.createNotificationChannel(NotificationChannel(PartUploadWorker.CHANNEL_ID, "File transfers", NotificationManager.IMPORTANCE_LOW))
    }
    val notification = NotificationCompat.Builder(applicationContext, PartUploadWorker.CHANNEL_ID)
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setContentTitle("Downloading $title")
      .setContentText(if (waitingFor != null) "Waiting for $waitingFor…" else "$percent%")
      .setProgress(100, percent, waitingFor != null)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .build()
    val id = NOTIFICATION_BASE + (fileId.hashCode() and 0xffff)
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ForegroundInfo(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      ForegroundInfo(id, notification)
    }
  }

  companion object {
    const val TAG = "filesync-download"
    const val KEY_FILE_ID = "fileId"
    const val KEY_URL = "url"
    const val KEY_DEST_URI = "destUri"
    const val KEY_EXPECTED_SIZE = "expectedSize"
    const val KEY_ALLOW_CELLULAR = "allowCellular"
    const val KEY_BYTES_WRITTEN = "bytesWritten"
    const val NOTIFICATION_BASE = 0x6000
    const val MAX_OUTAGE_MS = 30 * 60_000L
  }
}
