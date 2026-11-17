package dev.darshit.daak.bgsched

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NotifyThrottleTest {
  @Test
  fun `the throttle passes one update each second`() {
    val throttle = NotifyThrottle(intervalMs = 1000)
    // A fake clock: 10 updates each second for 3 seconds.
    val passed = (0L until 3000L step 100L).count { throttle.pass(it) }
    assertEquals(3, passed)
    assertTrue(throttle.pass(3000))
    assertFalse(throttle.pass(3999))
    assertTrue(throttle.pass(4000))
  }

  @Test
  fun `the first update passes`() {
    assertTrue(NotifyThrottle(intervalMs = 1000).pass(123_456))
  }

  @Test
  fun `a reset lets the next update pass`() {
    val throttle = NotifyThrottle(intervalMs = 1000)
    assertTrue(throttle.pass(0))
    throttle.reset()
    assertTrue(throttle.pass(10))
  }
}
