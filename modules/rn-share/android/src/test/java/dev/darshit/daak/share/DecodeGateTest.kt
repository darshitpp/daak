package dev.darshit.daak.share

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DecodeGateTest {
  @Test
  fun `tryEnter returns false at the cap`() {
    val gate = DecodeGate(3)
    assertTrue(gate.tryEnter())
    assertTrue(gate.tryEnter())
    assertTrue(gate.tryEnter())
    assertFalse(gate.tryEnter())
    assertEquals(3, gate.running)
  }

  @Test
  fun `leave frees a slot`() {
    val gate = DecodeGate(1)
    assertTrue(gate.tryEnter())
    assertFalse(gate.tryEnter())
    gate.leave()
    assertTrue(gate.tryEnter())
  }

  @Test
  fun `a timed-out decode still holds its slot until leave`() {
    // The deadline resolves the promise, but it does not call leave. Only the
    // end of the decode calls leave.
    val gate = DecodeGate(1)
    assertTrue(gate.tryEnter())
    // The deadline passes here. The decode still runs.
    assertFalse(gate.tryEnter())
    assertEquals(1, gate.running)
    gate.leave() // the decode ends
    assertEquals(0, gate.running)
    assertTrue(gate.tryEnter())
  }

  @Test
  fun `leave never goes below zero`() {
    val gate = DecodeGate(2)
    gate.leave()
    assertEquals(0, gate.running)
    assertTrue(gate.tryEnter())
    assertTrue(gate.tryEnter())
    assertFalse(gate.tryEnter())
  }
}
