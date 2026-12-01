package dev.darshit.daak.bgsched

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// The service lifecycle decisions of DaakSyncService. `start()` true means
// startForegroundService. False means NotificationManager.notify only.
class ServiceRunStateTest {
  @Test
  fun `the first start uses startForegroundService`() {
    assertTrue(ServiceRunState().start())
  }

  @Test
  fun `start then start updates the notification only`() {
    val s = ServiceRunState()
    assertTrue(s.start())
    s.onStartCommand()
    assertFalse(s.start())
    assertTrue(s.running)
  }

  // The outbox drains rows in a loop: done(A) stops, progress(B) starts, and
  // both calls can run before onDestroy of the old instance.
  @Test
  fun `stop then start uses startForegroundService`() {
    val s = ServiceRunState()
    s.start()
    s.onStartCommand()
    s.markStopping()
    assertFalse(s.running)
    assertTrue(s.start())
  }

  @Test
  fun `stop then start then the old destroy keeps the new start`() {
    val s = ServiceRunState()
    s.start()
    val old = s.onStartCommand()
    s.markStopping()
    assertTrue(s.start())
    // The old instance ends late. It must not clear the new start.
    assertFalse(s.destroyed(old))
    assertTrue(s.running)
    // The new instance comes up, and the next start is an update.
    val new = s.onStartCommand()
    assertFalse(s.start())
    // The new instance ends: its state clears.
    s.markStopping()
    assertTrue(s.destroyed(new))
    assertFalse(s.running)
  }

  @Test
  fun `stop then destroy then start uses startForegroundService`() {
    val s = ServiceRunState()
    s.start()
    val old = s.onStartCommand()
    s.markStopping()
    assertTrue(s.destroyed(old))
    assertFalse(s.running)
    assertTrue(s.start())
  }

  @Test
  fun `a refused start lets the next start try again`() {
    val s = ServiceRunState()
    assertTrue(s.start())
    // startForegroundService threw, or startForeground refused and stopSelf ran.
    s.markStopping()
    assertTrue(s.start())
  }

  @Test
  fun `a sticky restart with no start call counts as running`() {
    val s = ServiceRunState()
    val gen = s.onStartCommand()
    assertTrue(s.running)
    assertFalse(s.start())
    s.markStopping()
    assertTrue(s.destroyed(gen))
  }
}
