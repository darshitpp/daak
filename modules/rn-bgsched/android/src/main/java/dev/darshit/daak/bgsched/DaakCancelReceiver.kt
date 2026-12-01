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
 * this process the hook is null and the tap does nothing: the token and the
 * notification stay as they are, so a later tap can still cancel.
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
    // Read the hook first. Taking the token removes the progress line and the
    // Cancel button, so with no engine the token must stay.
    val cancel = DaakWake.cancel ?: return
    val transferId = DaakSyncService.takeCancelToken(context, token) ?: return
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
