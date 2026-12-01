package dev.darshit.daak.share

/**
 * The one open request of a dialog, for example the album permission request.
 * Pure Kotlin, so a JVM test runs it. The caller passes the clock
 * (`SystemClock.elapsedRealtime()` in the module).
 *
 * A request older than `maxAgeMs` is stale: the activity that showed the dialog
 * can be gone (a rotation recreates it), and its answer never comes. A new
 * request then replaces it, and the caller settles the old value.
 */
internal class PendingRequest<T : Any>(private val maxAgeMs: Long) {
  private var value: T? = null
  private var since = 0L

  /** True when a request is open and is not stale. */
  @Synchronized
  fun isOpen(nowMs: Long): Boolean = value != null && nowMs - since < maxAgeMs

  /** Opens `v`. Returns the earlier value, which the caller must settle, or null. */
  @Synchronized
  fun open(v: T, nowMs: Long): T? {
    val old = value
    value = v
    since = nowMs
    return old
  }

  /** Returns the open value and clears it. Null when no request is open. */
  @Synchronized
  fun take(): T? {
    val v = value
    value = null
    return v
  }
}
