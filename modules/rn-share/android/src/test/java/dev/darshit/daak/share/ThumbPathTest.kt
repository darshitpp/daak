package dev.darshit.daak.share

import java.io.File
import java.nio.file.Files
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ThumbPathTest {
  private lateinit var base: File
  private lateinit var downloads: File
  private lateinit var outside: File

  @Before
  fun setUp() {
    base = Files.createTempDirectory("thumbpath").toFile()
    downloads = File(base, "daak/downloads").apply { mkdirs() }
    outside = File(base, "other").apply { mkdirs() }
  }

  @After
  fun tearDown() {
    base.deleteRecursively()
  }

  private fun file(dir: File, name: String) = File(dir, name).apply { writeText("x") }

  @Test
  fun `a path inside the allowed dirs is accepted`() {
    val f = file(downloads, "a.jpg")
    assertEquals(f.canonicalFile, ThumbPath.resolve(f.path, listOf(downloads)))
  }

  @Test
  fun `a path outside the allowed dirs is rejected`() {
    val f = file(outside, "a.jpg")
    assertNull(ThumbPath.resolve(f.path, listOf(downloads)))
    // A `..` part that leaves the root.
    assertNull(ThumbPath.resolve(downloads.path + "/../../other/a.jpg", listOf(downloads)))
    // A sibling whose name starts with the root name.
    val sibling = File(base, "daak/downloadsX").apply { mkdirs() }
    assertNull(ThumbPath.resolve(file(sibling, "a.jpg").path, listOf(downloads)))
    // The root itself is not a file below the root.
    assertNull(ThumbPath.resolve(downloads.path, listOf(downloads)))
  }

  @Test
  fun `a symlink escape is rejected`() {
    val target = file(outside, "secret.jpg")
    val link = File(downloads, "link.jpg")
    Files.createSymbolicLink(link.toPath(), target.toPath())
    assertNull(ThumbPath.resolve(link.path, listOf(downloads)))
    // A symlink to a file inside the root is a symlink too.
    val inside = file(downloads, "real.jpg")
    val innerLink = File(downloads, "inner.jpg")
    Files.createSymbolicLink(innerLink.toPath(), inside.toPath())
    assertNull(ThumbPath.resolve(innerLink.path, listOf(downloads)))
    // A linked directory that leaves the root.
    val dirLink = File(downloads, "dir")
    Files.createSymbolicLink(dirLink.toPath(), outside.toPath())
    assertNull(ThumbPath.resolve(File(dirLink, "secret.jpg").path, listOf(downloads)))
  }

  @Test
  fun `a quarantine path is rejected`() {
    val q = File(downloads, "quarantine/t1").apply { mkdirs() }
    assertNull(ThumbPath.resolve(file(q, "a.jpg").path, listOf(downloads)))
  }

  @Test
  fun `the cache name never holds the file name`() {
    val name = ThumbPath.cacheName("/data/daak/downloads/holiday-photo.jpg", 1234, 5678)
    assertFalse(name.contains("holiday"))
    assertFalse(name.contains("photo"))
    assertTrue(Regex("^[0-9a-f]{32}\\.jpg$").matches(name))
  }

  @Test
  fun `the cache name changes when the size or mtime changes`() {
    val p = "/data/daak/downloads/a.jpg"
    val first = ThumbPath.cacheName(p, 10, 20)
    assertEquals(first, ThumbPath.cacheName(p, 10, 20))
    assertNotEquals(first, ThumbPath.cacheName(p, 11, 20))
    assertNotEquals(first, ThumbPath.cacheName(p, 10, 21))
    assertNotEquals(first, ThumbPath.cacheName("/data/daak/downloads/b.jpg", 10, 20))
  }

  @Test
  fun `an input over 64 megapixels is refused`() {
    assertFalse(ThumbPath.tooLarge(8000, 8000))
    assertTrue(ThumbPath.tooLarge(8001, 8000))
    assertTrue(ThumbPath.tooLarge(30000, 30000))
    assertTrue(ThumbPath.tooLarge(0, 100))
    assertTrue(ThumbPath.tooLarge(-1, 100))
  }

  @Test
  fun `the sample size keeps the long side at 256 or more`() {
    assertEquals(1, ThumbPath.sampleSize(256, 100))
    assertEquals(1, ThumbPath.sampleSize(511, 100))
    assertEquals(2, ThumbPath.sampleSize(512, 100))
    assertEquals(16, ThumbPath.sampleSize(4000, 6000))
  }

  private fun bytes(vararg b: Int) = ByteArray(b.size) { b[it].toByte() }
  private fun ascii(s: String) = s.toByteArray(Charsets.US_ASCII)
  private fun ftyp(brand: String) = bytes(0, 0, 0, 24) + ascii("ftyp") + ascii(brand) + bytes(0, 0, 0, 0)

  @Test
  fun `a file header sniff maps jpeg png gif webp heic mp4 and rejects text`() {
    assertEquals(ThumbPath.Kind.IMAGE, ThumbPath.sniff(bytes(0xFF, 0xD8, 0xFF, 0xE0)))
    assertEquals(ThumbPath.Kind.IMAGE, ThumbPath.sniff(bytes(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)))
    assertEquals(ThumbPath.Kind.IMAGE, ThumbPath.sniff(ascii("GIF89a")))
    assertEquals(ThumbPath.Kind.IMAGE, ThumbPath.sniff(ascii("GIF87a")))
    assertEquals(ThumbPath.Kind.IMAGE, ThumbPath.sniff(ascii("RIFF") + bytes(1, 2, 3, 4) + ascii("WEBP")))
    assertEquals(ThumbPath.Kind.IMAGE, ThumbPath.sniff(ftyp("heic")))
    assertEquals(ThumbPath.Kind.VIDEO, ThumbPath.sniff(ftyp("isom")))
    assertEquals(ThumbPath.Kind.VIDEO, ThumbPath.sniff(ftyp("qt  ")))
    assertNull(ThumbPath.sniff(ascii("hello, this is text")))
    assertNull(ThumbPath.sniff(ascii("RIFF") + bytes(1, 2, 3, 4) + ascii("WAVE")))
    assertNull(ThumbPath.sniff(ByteArray(0)))
    assertNull(ThumbPath.sniff(bytes(0xFF, 0xD8)))
  }

  @Test
  fun `a missing file is rejected`() {
    assertNull(ThumbPath.resolve(File(downloads, "gone.jpg").path, listOf(downloads)))
    assertNotNull(ThumbPath.resolve(file(downloads, "here.jpg").path, listOf(downloads)))
  }

  @Test
  fun `a copy under the send root gets a name from the path alone`() {
    val send = File(base, "cache/daak-send")
    val p = File(send, "11111111-2222-3333-4444-555555555555/holiday.jpg").path
    val name = ThumbPath.sendCopyName(p, send)
    assertNotNull(name)
    assertTrue(Regex("^[0-9a-f]{32}\\.jpg$").matches(name!!))
    assertFalse(name.contains("holiday"))
    assertEquals(name, ThumbPath.sendCopyName(p, send))
    // Another uuid gives another name.
    assertNotEquals(name, ThumbPath.sendCopyName(File(send, "11111111-2222-3333-4444-555555555556/holiday.jpg").path, send))
    // The name does not equal the download rule for the same path.
    assertNotEquals(name, ThumbPath.cacheName(p, 0, 0))
  }

  @Test
  fun `the send name check is lexical and refuses every other path`() {
    val send = File(base, "cache/daak-send")
    assertNull(ThumbPath.sendCopyName(File(send, "u/../../other/a.jpg").path, send))
    assertNull(ThumbPath.sendCopyName(File(send, "u/../a.jpg").path, send))
    assertNull(ThumbPath.sendCopyName(File(base, "cache/daak-sendX/u/a.jpg").path, send))
    assertNull(ThumbPath.sendCopyName(File(base, "other/u/a.jpg").path, send))
    assertNull(ThumbPath.sendCopyName("cache/daak-send/u/a.jpg", send))
    assertNull(ThumbPath.sendCopyName(send.path, send))
    assertNull(ThumbPath.sendCopyName(File(send, "a.jpg").path, send))
    assertNull(ThumbPath.sendCopyName(send.path + "/u/a\u0000.jpg", send))
  }

  private fun sized(dir: File, name: String, bytes: Int, mtime: Long) =
      File(dir, name).apply { writeBytes(ByteArray(bytes)); setLastModified(mtime) }

  @Test
  fun `the trim deletes the oldest files first until the folder is at or under the cap`() {
    val dir = File(base, "thumbs").apply { mkdirs() }
    val a = sized(dir, "a.jpg", 400, 1_000_000)
    val b = sized(dir, "b.jpg", 400, 2_000_000)
    val c = sized(dir, "c.jpg", 400, 3_000_000)
    val keep = sized(dir, "d.jpg", 400, 4_000_000)
    ThumbPath.trim(dir, 1000, keep)
    assertFalse(a.exists())
    assertFalse(b.exists())
    assertTrue(c.exists())
    assertTrue(keep.exists())
  }

  @Test
  fun `the trim keeps a folder that is at the cap and never deletes the kept file`() {
    val dir = File(base, "thumbs").apply { mkdirs() }
    val a = sized(dir, "a.jpg", 500, 1_000_000)
    val keep = sized(dir, "b.jpg", 500, 0)
    ThumbPath.trim(dir, 1000, keep)
    assertTrue(a.exists())
    assertTrue(keep.exists())
    // The kept file is the oldest and alone is over the cap: it stays, the rest goes.
    val big = sized(dir, "big.jpg", 2000, 0)
    ThumbPath.trim(dir, 1000, big)
    assertTrue(big.exists())
    assertFalse(a.exists())
    assertFalse(keep.exists())
  }

  @Test
  fun `the cap is 10 MiB`() {
    assertEquals(10L * 1024 * 1024, ThumbPath.THUMB_DIR_CAP_BYTES)
  }
}
