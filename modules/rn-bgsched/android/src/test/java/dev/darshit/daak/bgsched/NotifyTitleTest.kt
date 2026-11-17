package dev.darshit.daak.bgsched

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// The same 4 cases as packages/platform/src/notifyTitle.test.ts. The two
// functions must give the same strings.
class NotifyTitleTest {
  @Test
  fun noTitleWhenNoTransferRuns() {
    assertNull(NotifyTitle.titleFor(sending = false, receiving = false))
  }

  @Test
  fun sendingForASend() {
    assertEquals("Sending", NotifyTitle.titleFor(sending = true, receiving = false))
  }

  @Test
  fun receivingForAReceive() {
    assertEquals("Receiving", NotifyTitle.titleFor(sending = false, receiving = true))
  }

  @Test
  fun sendingAndReceivingForBoth() {
    assertEquals("Sending and receiving", NotifyTitle.titleFor(sending = true, receiving = true))
  }

  // The service and the worker use this title when no caller names a
  // direction. The outbox wake path only sends.
  @Test
  fun theDefaultIsTheSendTitle() {
    assertEquals("Sending", NotifyTitle.DEFAULT)
  }
}
