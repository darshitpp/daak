package dev.darshit.daak.share

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// Final review B5. The activity can be recreated while the album permission
// dialog shows. The open request must not stay open forever.
class PendingRequestTest {
  @Test
  fun `a stale album request is replaced after 60 s`() {
    val req = PendingRequest<String>(maxAgeMs = 60_000)
    assertFalse(req.isOpen(0))
    assertNull(req.open("first", 1_000))
    // A fresh request blocks a second one.
    assertTrue(req.isOpen(1_000))
    assertTrue(req.isOpen(60_999))
    // After 60 s the request is stale. A new request replaces it, and the
    // caller settles the old one.
    assertFalse(req.isOpen(61_000))
    assertEquals("first", req.open("second", 61_000))
    assertTrue(req.isOpen(61_000))
    assertEquals("second", req.take())
  }

  @Test
  fun `destroy resolves and clears the pending request`() {
    val req = PendingRequest<String>(maxAgeMs = 60_000)
    assertNull(req.take())
    req.open("dialog", 5)
    // The module calls take on destroy and resolves the value it gets.
    assertEquals("dialog", req.take())
    assertNull(req.take())
    assertFalse(req.isOpen(6))
  }

  @Test
  fun `a clock that goes back does not make a request stale`() {
    val req = PendingRequest<String>(maxAgeMs = 60_000)
    req.open("a", 100_000)
    assertTrue(req.isOpen(50))
  }
}
