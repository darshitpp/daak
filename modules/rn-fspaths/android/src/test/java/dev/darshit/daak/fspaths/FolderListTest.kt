package dev.darshit.daak.fspaths

import java.io.File
import java.nio.file.Files
import java.nio.file.Paths
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

class FolderListTest {
  private lateinit var base: File
  private lateinit var root: File

  @Before
  fun setUp() {
    base = Files.createTempDirectory("folderlist").toFile()
    root = File(base, "album").apply { mkdirs() }
  }

  @After
  fun tearDown() {
    base.deleteRecursively()
  }

  private fun file(path: String) = File(root, path).apply { parentFile?.mkdirs(); writeText("x") }

  private val rootPath get() = root.canonicalFile.toPath()

  @Test
  fun `the list is relative with slash separators`() {
    val f = file("pics/2024/beach.jpg")
    assertEquals("pics/2024/beach.jpg", FolderList.listed(rootPath, f))
    assertEquals("a.txt", FolderList.listed(rootPath, file("a.txt")))
  }

  @Test
  fun `the list is sorted by path`() {
    val listing = FolderListing()
    listing.add("pics/b.jpg", 2)
    listing.add("a.txt", 1)
    listing.add("pics/a.jpg", 3)
    assertEquals(listOf("a.txt", "pics/a.jpg", "pics/b.jpg"), listing.entries().map { it.first })
    assertEquals(listOf(1L, 3L, 2L), listing.entries().map { it.second })
  }

  @Test
  fun `the list stops at the cap and the total stays true`() {
    assertEquals(2000, FolderList.FOLDER_LIST_LIMIT)
    val listing = FolderListing(cap = 3)
    // Added in reverse order: the cap keeps the first 3 paths in sorted order.
    for (i in 9 downTo 0) listing.add("f$i.txt", 10)
    assertEquals(listOf("f0.txt", "f1.txt", "f2.txt"), listing.entries().map { it.first })
    assertEquals(10L, listing.files)
    assertEquals(100L, listing.bytes)
  }

  @Test
  fun `a symlink is skipped and not listed`() {
    val outside = File(base, "secret.txt").apply { writeText("s") }
    val link = File(root, "link.txt")
    Files.createSymbolicLink(link.toPath(), outside.toPath())
    assertNull(FolderList.listed(rootPath, link))
    val dirLink = File(root, "dir")
    Files.createSymbolicLink(dirLink.toPath(), base.toPath())
    // A file reached through a linked folder resolves outside the root.
    assertNull(FolderList.listed(rootPath, File(dirLink, "secret.txt")))
  }

  @Test
  fun `a path with dot-dot is rejected`() {
    val r = Paths.get("/r/album")
    assertNull(FolderList.relPath(r, Paths.get("/r/album/a/../../etc/passwd")))
    assertNull(FolderList.relPath(r, Paths.get("/r/album/./a.txt")))
    assertNull(FolderList.relPath(r, Paths.get("/r/albumX/a.txt")))
    assertNull(FolderList.relPath(r, r))
    assertEquals("a/b.txt", FolderList.relPath(r, Paths.get("/r/album/a/b.txt")))
  }
}
