package dev.darshit.daak.bgsched

/**
 * The run state of DaakSyncService. It has no Android types, so a JVM unit
 * test can check the lifecycle sequences. The caller holds a lock.
 *
 * `running` means: a start was requested or a service instance runs, and no
 * stop came after it. A stop clears it AT ONCE, not in onDestroy: the outbox
 * can stop for transfer A and start for transfer B before onDestroy of the
 * old instance runs. That start must then use startForegroundService.
 *
 * Each start that brings up a service gets a new generation. An instance
 * keeps the generation of its onStartCommand. A late onDestroy of an old
 * instance has an old generation, so it does not clear a newer start.
 */
class ServiceRunState {
  var running = false
    private set
  private var generation = 0

  /** True: call startForegroundService. False: the service runs, call notify only. */
  fun start(): Boolean {
    if (running) return false
    running = true
    generation++
    return true
  }

  /** The service instance started. Gives its generation. Also covers a sticky restart. */
  fun onStartCommand(): Int {
    running = true
    return generation
  }

  /**
   * A stop request, or a start that failed. The next start uses
   * startForegroundService.
   */
  fun markStopping() {
    running = false
  }

  /**
   * The instance of `instanceGeneration` is destroyed. True when no start came
   * after it: the caller then clears the notification state. False for a late
   * onDestroy of an old instance.
   */
  fun destroyed(instanceGeneration: Int): Boolean {
    if (instanceGeneration != generation) return false
    running = false
    return true
  }
}
