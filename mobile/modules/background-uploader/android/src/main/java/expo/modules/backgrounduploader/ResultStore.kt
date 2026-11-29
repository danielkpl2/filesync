package expo.modules.backgrounduploader

import android.content.Context
import android.os.Bundle
import org.json.JSONArray
import org.json.JSONObject

/** Outcome of one part upload, delivered to JS as an event or kept until JS drains it. */
data class PartResult(
  val jobId: String,
  val partNumber: Int,
  val ok: Boolean,
  val etag: String? = null,
  val kind: String? = null,
  val status: Int? = null,
  val message: String? = null,
) {
  fun toBundle(): Bundle = Bundle().apply {
    putString("jobId", jobId)
    putInt("partNumber", partNumber)
    putString("etag", etag)
    if (!ok) {
      putBundle("error", Bundle().apply {
        putString("kind", kind)
        status?.let { putInt("status", it) }
        putString("message", message)
      })
    }
  }

  fun toMap(): Map<String, Any?> = mapOf(
    "jobId" to jobId,
    "partNumber" to partNumber,
    "ok" to ok,
    "etag" to etag,
    "error" to if (ok) null else mapOf("kind" to kind, "status" to status, "message" to message),
  )

  fun toJson(): JSONObject = JSONObject().apply {
    put("jobId", jobId); put("partNumber", partNumber); put("ok", ok)
    put("etag", etag); put("kind", kind); put("status", status); put("message", message)
  }

  companion object {
    fun fromJson(o: JSONObject) = PartResult(
      jobId = o.getString("jobId"),
      partNumber = o.getInt("partNumber"),
      ok = o.getBoolean("ok"),
      etag = o.optString("etag").takeIf { o.has("etag") && !o.isNull("etag") },
      kind = o.optString("kind").takeIf { o.has("kind") && !o.isNull("kind") },
      status = if (o.has("status") && !o.isNull("status")) o.getInt("status") else null,
      message = o.optString("message").takeIf { o.has("message") && !o.isNull("message") },
    )
  }
}

/**
 * Delivers results to the JS module while it is alive; otherwise persists them (SharedPreferences) so the app can
 * drain them after a relaunch. S3 stays authoritative: JS also reconciles with ListParts, so a lost result is harmless.
 */
object ResultStore {
  private const val PREFS = "filesync_upload_results"
  private const val KEY = "results"

  @Volatile
  var listener: ((PartResult) -> Unit)? = null

  @Synchronized
  fun deliver(context: Context, result: PartResult) {
    val l = listener
    if (l != null) {
      l(result)
      return
    }
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val array = JSONArray(prefs.getString(KEY, "[]"))
    array.put(result.toJson())
    prefs.edit().putString(KEY, array.toString()).apply()
  }

  @Synchronized
  fun drain(context: Context): List<PartResult> {
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val array = JSONArray(prefs.getString(KEY, "[]"))
    prefs.edit().remove(KEY).apply()
    return (0 until array.length()).map { PartResult.fromJson(array.getJSONObject(it)) }
  }

  @Synchronized
  fun removeJob(context: Context, jobId: String) {
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val array = JSONArray(prefs.getString(KEY, "[]"))
    val kept = JSONArray()
    for (i in 0 until array.length()) {
      val o = array.getJSONObject(i)
      if (o.getString("jobId") != jobId) kept.put(o)
    }
    prefs.edit().putString(KEY, kept.toString()).apply()
  }
}
