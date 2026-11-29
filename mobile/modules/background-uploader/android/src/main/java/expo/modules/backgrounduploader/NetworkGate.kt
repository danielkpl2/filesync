package expo.modules.backgrounduploader

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Connectivity checks shared by upload and download workers. Workers enforce the network rules themselves rather
 * than through WorkManager constraints, so a network drop never stops a running foreground-service worker.
 */
object NetworkGate {
  private fun suitable(caps: NetworkCapabilities?, allowCellular: Boolean) =
    caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
      (allowCellular || caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))

  fun isSuitable(context: Context, allowCellular: Boolean): Boolean {
    val cm = context.getSystemService(ConnectivityManager::class.java) ?: return true
    return suitable(cm.getNetworkCapabilities(cm.activeNetwork), allowCellular)
  }

  /** Waits until a validated (and, for Wi-Fi only, unmetered) network is available, or the timeout passes. */
  suspend fun awaitSuitable(context: Context, allowCellular: Boolean, timeoutMs: Long) {
    val cm = context.getSystemService(ConnectivityManager::class.java)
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
}
