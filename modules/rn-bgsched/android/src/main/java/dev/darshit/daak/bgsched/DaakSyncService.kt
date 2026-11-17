package dev.darshit.daak.bgsched

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import java.security.SecureRandom

/**
 * Keeps the Daak process alive while the Rust outbox is delivering.
 *
 * It raises a low-importance dataSync notification. It also calls the ONE
 * engine wake, DaakWake.wake, when the Daak module has a live engine in this
 * process. It does NOT drain: the outbox worker spawned by Engine::start owns
 * a 5s ticker and is poked on every enqueue and on peer presence. The service
 * has no transport and no crypto in it.
 *
 * The notification shows the progress of the newest transfer: the file name,
 * the device name, the percent, the speed, and a Cancel action. A secure lock
 * screen shows only the public version, which has no file name and no device
 * name (VISIBILITY_PRIVATE).
 *
 * Only the first start uses startForegroundService. When the service runs, an
 * update goes through NotificationManager.notify with the same NOTIF_ID. That
 * call has no background start limit on Android 12 and later.
 *
 * ponytail: the service stops only when JS says a transfer finished. A process
 * killed without stopForegroundSync leaves a stale notification; upgrading to a
 * self-terminating watch on the transfer row is the move if that is ever seen.
 */
class DaakSyncService : Service() {
  /** The newest progress of one transfer. */
  private class Progress(
      val transferId: String,
      val deviceName: String,
      val fileName: String,
      val done: Long,
      val total: Long,
      val bytesPerSec: Long,
  )

  companion object {
    const val CHANNEL = "daak.transfers"
    const val NOTIF_ID = 41
    const val EXTRA_LABEL = "label"
    private const val TAG = "DaakSyncService"

    private val lock = Any()
    private val random = SecureRandom()
    private val throttle = NotifyThrottle(1000)

    // All state below is guarded by `lock`.
    // The start, stop, and destroy decisions. See ServiceRunState.
    private val runState = ServiceRunState()
    private var title: String = NotifyTitle.DEFAULT
    private var shown: Progress? = null
    // The opaque Cancel token of each transfer that shows a notification. The
    // token is random, so another app cannot guess it. It lives only in this
    // process, so a token from a stale notification of a killed process
    // matches nothing.
    private val tokens = HashMap<String, String>()
    // The last sample (bytes, time) of each transfer, for the speed. Two
    // transfers can take turns in the notification.
    private val samples = HashMap<String, Pair<Long, Long>>()

    /**
     * The one entry point: the module and the worker both go through here.
     * The first call starts the service. A later call replaces the title of
     * the running notification.
     */
    fun start(context: Context, label: String) {
      val update = synchronized(lock) {
        title = label
        !runState.start()
      }
      if (update) {
        post(context)
        return
      }
      // The OS throttles a foreground-service start from the background, but a
      // thrown IllegalStateException here would take down whatever called it --
      // a WorkManager worker, or the engine event handler. Log and move on: the
      // outbox still retries on its own ticker without the process being held.
      try {
        context.startForegroundService(
            Intent(context, DaakSyncService::class.java).putExtra(EXTRA_LABEL, label))
      } catch (t: Throwable) {
        Log.w(TAG, "cannot start the transfer foreground service", t)
        // No service came up. The next start must try again.
        synchronized(lock) { runState.markStopping() }
      }
    }

    /**
     * The stop request of the module. It runs BEFORE stopService: onDestroy
     * comes later on the main looper, and a start in that window must bring
     * the service up again with startForegroundService.
     */
    fun markStopping() {
      synchronized(lock) {
        runState.markStopping()
        clearProgress()
      }
    }

    /**
     * The progress of one transfer. At most one update each second reaches
     * the notification. It does nothing when the service does not run: only
     * start() raises the service.
     */
    fun progress(
        context: Context,
        transferId: String,
        deviceName: String,
        fileName: String,
        done: Long,
        total: Long,
    ) {
      val now = SystemClock.elapsedRealtime()
      synchronized(lock) {
        if (!runState.running || !throttle.pass(now)) return
        val prev = samples[transferId]
        val speed = if (prev == null) 0 else NotifyText.bytesPerSecond(prev.first, prev.second, done, now)
        samples[transferId] = done to now
        shown = Progress(transferId, deviceName, fileName, done, total, speed)
      }
      post(context)
    }

    /**
     * Gives the transfer id of a Cancel token and forgets the token. A token
     * that this process did not make gives null.
     */
    fun takeCancelToken(context: Context, token: String): String? {
      val id = synchronized(lock) {
        val found = tokens.entries.firstOrNull { it.value == token }?.key ?: return null
        tokens.remove(found)
        samples.remove(found)
        if (shown?.transferId == found) shown = null
        throttle.reset()
        found
      }
      post(context)
      return id
    }

    private fun tokenFor(transferId: String): String =
        tokens.getOrPut(transferId) {
          val bytes = ByteArray(16).also { random.nextBytes(it) }
          bytes.joinToString("") { "%02x".format(it) }
        }

    /** Replaces the running notification. No-op when the service does not run. */
    private fun post(context: Context) {
      val n = synchronized(lock) { if (runState.running) build(context) else null } ?: return
      try {
        context.getSystemService(NotificationManager::class.java).notify(NOTIF_ID, n)
      } catch (t: Throwable) {
        // A denied POST_NOTIFICATIONS, or a dead NotificationManager. The
        // transfer must not die for a notification.
        Log.w(TAG, "cannot update the transfer notification", t)
      }
    }

    private fun ensureChannel(context: Context) {
      val nm = context.getSystemService(NotificationManager::class.java)
      // R34: the channel must EXIST before startForeground on API 26+, or the
      // notification is silently dropped and startForeground throws.
      // Idempotent: re-creating an existing channel leaves the user's own
      // importance choice alone.
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm.getNotificationChannel(CHANNEL) == null) {
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, "Active transfers", NotificationManager.IMPORTANCE_LOW))
      }
    }

    /** Call with `lock` held. */
    private fun build(context: Context): Notification {
      ensureChannel(context)
      val locked = NotifyText.lockScreen(title)
      // The lock screen version: the direction title and a generic line only.
      val public =
          NotificationCompat.Builder(context, CHANNEL)
              .setSmallIcon(android.R.drawable.stat_sys_upload)
              .setContentTitle(locked.title)
              .setContentText(locked.text)
              .build()
      val b =
          NotificationCompat.Builder(context, CHANNEL)
              .setSmallIcon(android.R.drawable.stat_sys_upload)
              .setContentTitle(title)
              .setOngoing(true)
              .setOnlyAlertOnce(true)
              .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
              .setPublicVersion(public)
      val p = shown
      if (p != null) {
        val lines = NotifyText.progressLines(title, p.deviceName, p.fileName, p.done, p.total, p.bytesPerSec)
        b.setContentText(lines.text)
        if (p.total > 0) {
          b.setProgress(100, NotifyText.percent(p.done, p.total), false)
        } else {
          b.setProgress(0, 0, true)
        }
        b.addAction(0, "Cancel", cancelIntent(context, tokenFor(p.transferId)))
      }
      return b.build()
    }

    /**
     * An explicit, immutable broadcast to the non-exported DaakCancelReceiver.
     * The intent carries the opaque token and no transfer id.
     */
    private fun cancelIntent(context: Context, token: String): PendingIntent {
      val intent =
          Intent(context, DaakCancelReceiver::class.java)
              .setPackage(context.packageName)
              .setAction(DaakCancelReceiver.ACTION)
              .putExtra(DaakCancelReceiver.EXTRA_TOKEN, token)
      return PendingIntent.getBroadcast(
          context,
          token.hashCode(),
          intent,
          PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    /** Call with `lock` held. */
    private fun clearProgress() {
      shown = null
      tokens.clear()
      samples.clear()
      throttle.reset()
    }

    /**
     * The instance of `generation` is destroyed. A late onDestroy of an old
     * instance after a new start changes nothing.
     */
    private fun stopped(generation: Int) {
      synchronized(lock) {
        if (!runState.destroyed(generation)) return
        clearProgress()
        title = NotifyTitle.DEFAULT
      }
    }
  }

  // The generation of this instance. -1 until onStartCommand runs.
  private var generation = -1

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // Wake the shared outbox worker now. No-op when the module has no live
    // engine in this process.
    DaakWake.wake?.invoke()
    val notification =
        synchronized(lock) {
          // A sticky restart has no intent. It keeps the last title.
          intent?.getStringExtra(EXTRA_LABEL)?.let { title = it }
          generation = runState.onStartCommand()
          build(this)
        }
    try {
      startForeground(NOTIF_ID, notification)
    } catch (t: Throwable) {
      // Missing permission, or the OS refused the promotion. Either way the
      // transfer itself must not die: stopSelf so no foreground state is left
      // half-set, and return to the outbox's own retry. A denied
      // POST_NOTIFICATIONS does not throw here: the service runs and the
      // notification does not show.
      Log.w(TAG, "startForeground refused", t)
      synchronized(lock) { runState.markStopping() }
      stopSelf()
    }
    // START_STICKY: a low-memory kill during a long transfer should come back
    // and keep the notification, not silently resume unnotified.
    return START_STICKY
  }

  override fun onDestroy() {
    stopped(generation)
    // STOP_FOREGROUND_REMOVE, not DETACH: a transfer that ended must take its
    // notification with it, or the tray lies about work still in flight.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } else {
      @Suppress("DEPRECATION") stopForeground(true)
    }
    super.onDestroy()
  }
}
