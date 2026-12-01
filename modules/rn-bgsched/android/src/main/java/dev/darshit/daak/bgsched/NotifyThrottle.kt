package dev.darshit.daak.bgsched

/**
 * Passes at most one notification update for each interval. The caller gives
 * the clock, so a JVM unit test can use a fake clock.
 */
class NotifyThrottle(private val intervalMs: Long = 1000) {
  private var last: Long? = null

  /** True when the update can go out at `nowMs`. A true result starts a new interval. */
  @Synchronized
  fun pass(nowMs: Long): Boolean {
    val prev = last
    if (prev != null && nowMs - prev < intervalMs) return false
    last = nowMs
    return true
  }

  /** The next update passes. */
  @Synchronized
  fun reset() {
    last = null
  }
}
