package dev.darshit.daak.bgsched

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * The Cancel action of the transfer notification.
 *
 * It needs no JavaScript. It reads the opaque token, finds the transfer id in
 * DaakSyncService, and calls the engine cancel through DaakWake.cancel. The
 * Daak module sets that hook when its engine starts. With no live engine in
 * this process the hook is null and the tap does nothing.
 *
 * exported="false" in the manifest: only the PendingIntent of this app reaches
 * it. The token protects against a stale or replayed intent: a token that this
 * process did not make matches no transfer.
 */
class DaakCancelReceiver : BroadcastReceiver() {
  companion object {
    const val ACTION = "dev.darshit.daak.bgsched.CANCEL"
    const val EXTRA_TOKEN = "dev.darshit.daak.bgsched.token"
    private const val TAG = "DaakCancelReceiver"
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ACTION) return
    val token = intent.getStringExtra(EXTRA_TOKEN) ?: return
    val transferId = DaakSyncService.takeCancelToken(context, token) ?: return
    val cancel = DaakWake.cancel ?: return
    // The engine cancel blocks on the engine runtime. goAsync keeps the
    // receiver alive while a worker thread makes the call.
    val pending = goAsync()
    Thread {
          try {
            cancel(transferId)
          } catch (t: Throwable) {
            Log.w(TAG, "cancel failed", t)
          } finally {
            pending.finish()
          }
        }
        .start()
  }
}
