package dev.darshit.daak.bgsched

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NotifyTextTest {
  @Test
  fun `a 300-character name is cut to 60`() {
    val name = "a".repeat(300)
    val cut = NotifyText.cleanName(name)
    assertEquals(60, cut.codePointCount(0, cut.length))
    assertTrue(cut.startsWith("a".repeat(59)))
  }

  @Test
  fun `a short name stays the same`() {
    assertEquals("photo.jpg", NotifyText.cleanName("photo.jpg"))
  }

  @Test
  fun `bidi and control characters are removed`() {
    // U+202E makes "exe.jpg" show as "gpj.exe". The cleaned name shows the
    // real extension.
    val fake = "invoice‮gpj.exe"
    assertEquals("invoicegpj.exe", NotifyText.cleanName(fake))
    val all = "a‪b‫c‬d‭e⁦f⁧g⁨h⁩i‎j‏k\u0000l\u0007m\nn\u007Fo\u009Fp"
    assertEquals("abcdefghijklmnop", NotifyText.cleanName(all))
    // U+061C (Arabic letter mark), U+2028 (line separator), and U+2029
    // (paragraph separator). The JS cleanName removes the same set.
    val more = "a\u061Cb\u2028c\u2029d"
    assertEquals("abcd", NotifyText.cleanName(more))
  }

  @Test
  fun `the lock screen version has no file name and no device name`() {
    val file = "secret-plan.pdf"
    val device = "Alice's Pixel"
    val full = NotifyText.progressLines("Receiving", device, file, 50, 100, 2048)
    assertTrue(full.text.contains(file))
    assertTrue(full.text.contains(device))
    val locked = NotifyText.lockScreen("Receiving")
    for (line in listOf(locked.title, locked.text)) {
      assertFalse(line.contains(file))
      assertFalse(line.contains(device))
      assertFalse(line.contains("secret"))
      assertFalse(line.contains("Alice"))
    }
  }

  @Test
  fun `the progress line shows the percent and the speed`() {
    val lines = NotifyText.progressLines("Sending", "Mac", "a.txt", 512, 1024, 3L * 1024 * 1024)
    assertEquals("Sending", lines.title)
    assertEquals("a.txt · Mac · 50% · 3.0 MiB/s", lines.text)
  }

  @Test
  fun `the percent stays from 0 to 100`() {
    assertEquals(0, NotifyText.percent(0, 0))
    assertEquals(100, NotifyText.percent(200, 100))
    assertEquals(33, NotifyText.percent(1, 3))
  }

  @Test
  fun `the speed is the byte change over the time`() {
    assertEquals(1000L, NotifyText.bytesPerSecond(0, 0, 2000, 2000))
    // No time passed, or the bytes went back: no speed.
    assertEquals(0L, NotifyText.bytesPerSecond(100, 5000, 200, 5000))
    assertEquals(0L, NotifyText.bytesPerSecond(300, 0, 200, 1000))
  }

  @Test
  fun `Open refuses a quarantined item`() {
    assertFalse(NotifyText.canOpen("quarantined"))
    assertFalse(NotifyText.canOpen("failed"))
    assertFalse(NotifyText.canOpen("receiving"))
    assertFalse(NotifyText.canOpen("verifying"))
    assertFalse(NotifyText.canOpen("pending"))
    assertFalse(NotifyText.canOpen(""))
    assertTrue(NotifyText.canOpen("done"))
  }

  @Test
  fun `Open refuses a path outside the receive dir and the quarantine dir`() {
    val root = "/data/user/0/dev.darshit.daak/files/daak/downloads"
    assertTrue(NotifyText.insideReceiveDir("$root/a.jpg", root))
    assertTrue(NotifyText.insideReceiveDir("$root/folder/b.jpg", root))
    assertFalse(NotifyText.insideReceiveDir("$root/quarantine/t1/a.jpg", root))
    assertFalse(NotifyText.insideReceiveDir("$root/quarantine", root))
    assertFalse(NotifyText.insideReceiveDir("/data/user/0/dev.darshit.daak/files/daak/daak.db", root))
    assertFalse(NotifyText.insideReceiveDir("${root}x/a.jpg", root))
    assertFalse(NotifyText.insideReceiveDir(root, root))
  }
}
