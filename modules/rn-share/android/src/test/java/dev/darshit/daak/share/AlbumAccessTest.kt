package dev.darshit.daak.share

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AlbumAccessTest {
  private val images = DaakAlbums.READ_MEDIA_IMAGES
  private val video = DaakAlbums.READ_MEDIA_VIDEO
  private val selected = DaakAlbums.READ_MEDIA_VISUAL_USER_SELECTED
  private val storage = DaakAlbums.READ_EXTERNAL_STORAGE

  @Test
  fun `below API 33 READ_EXTERNAL_STORAGE gives full access`() {
    assertEquals("full", DaakAlbums.state(32, setOf(storage)))
    assertEquals("full", DaakAlbums.state(26, setOf(storage)))
  }

  @Test
  fun `below API 33 no grant gives denied`() {
    assertEquals("denied", DaakAlbums.state(32, emptySet()))
    // The API 33 permissions do not exist below API 33.
    assertEquals("denied", DaakAlbums.state(32, setOf(images, video)))
  }

  @Test
  fun `API 33 needs images and video for full access`() {
    assertEquals("full", DaakAlbums.state(33, setOf(images, video)))
    assertEquals("limited", DaakAlbums.state(33, setOf(images)))
    assertEquals("limited", DaakAlbums.state(33, setOf(video)))
    assertEquals("denied", DaakAlbums.state(33, emptySet()))
    // READ_EXTERNAL_STORAGE gives no media access from API 33.
    assertEquals("denied", DaakAlbums.state(33, setOf(storage)))
  }

  @Test
  fun `API 34 partial access gives limited`() {
    assertEquals("limited", DaakAlbums.state(34, setOf(selected)))
    assertEquals("full", DaakAlbums.state(34, setOf(images, video, selected)))
    assertEquals("denied", DaakAlbums.state(34, emptySet()))
    // The partial grant does not exist on API 33.
    assertEquals("denied", DaakAlbums.state(33, setOf(selected)))
  }

  @Test
  fun `the request asks for the permissions of the API level`() {
    assertArrayEquals(arrayOf(storage), DaakAlbums.requested(32))
    assertArrayEquals(arrayOf(images, video), DaakAlbums.requested(33))
    assertArrayEquals(arrayOf(images, video, selected), DaakAlbums.requested(34))
    assertArrayEquals(arrayOf(images, video, selected), DaakAlbums.requested(35))
  }

  @Test
  fun `rows group by bucket with a count and a byte sum`() {
    val rows = listOf(
      DaakAlbums.Row(id = 1, video = false, bucketId = "10", bucketName = "Camera", name = "a.jpg", size = 100, added = 5),
      DaakAlbums.Row(id = 2, video = true, bucketId = "20", bucketName = "WhatsApp", name = "b.mp4", size = 50, added = 4),
      DaakAlbums.Row(id = 3, video = true, bucketId = "10", bucketName = "Camera", name = "c.mp4", size = null, added = 3),
      DaakAlbums.Row(id = 4, video = false, bucketId = "10", bucketName = "Camera", name = "d.jpg", size = 7, added = 2),
    )
    val albums = DaakAlbums.group(rows)
    assertEquals(2, albums.size)
    assertEquals(DaakAlbums.Album(id = "10", name = "Camera", count = 3, bytes = 107), albums[0])
    assertEquals(DaakAlbums.Album(id = "20", name = "WhatsApp", count = 1, bytes = 50), albums[1])
  }

  @Test
  fun `a row with no bucket is left out and a bucket with no name gets a fixed name`() {
    val rows = listOf(
      DaakAlbums.Row(id = 1, video = false, bucketId = null, bucketName = "X", name = "a.jpg", size = 1, added = 1),
      DaakAlbums.Row(id = 2, video = false, bucketId = "5", bucketName = null, name = "b.jpg", size = 2, added = 1),
    )
    assertEquals(listOf(DaakAlbums.Album(id = "5", name = "Album", count = 1, bytes = 2)), DaakAlbums.group(rows))
  }

  @Test
  fun `the newest item comes first in the bucket order`() {
    val rows = listOf(
      DaakAlbums.Row(id = 1, video = false, bucketId = "old", bucketName = "Old", name = "a.jpg", size = 1, added = 1),
      DaakAlbums.Row(id = 2, video = false, bucketId = "new", bucketName = "New", name = "b.jpg", size = 1, added = 9),
    )
    assertEquals(listOf("new", "old"), DaakAlbums.group(rows).map { it.id })
  }

  @Test
  fun `a token is the MediaStore content uri of the item`() {
    assertEquals("content://media/external/images/media/42", DaakAlbums.token(42, video = false))
    assertEquals("content://media/external/video/media/7", DaakAlbums.token(7, video = true))
  }

  @Test
  fun `refs keep the newest item first and keep a null size`() {
    val rows = listOf(
      DaakAlbums.Row(id = 1, video = false, bucketId = "10", bucketName = "C", name = "a.jpg", size = 3, added = 1),
      DaakAlbums.Row(id = 2, video = true, bucketId = "10", bucketName = "C", name = null, size = null, added = 2),
    )
    val refs = DaakAlbums.refs(rows)
    assertEquals(listOf("content://media/external/video/media/2", "content://media/external/images/media/1"), refs.map { it.token })
    assertEquals("media", refs[0].name)
    assertNull(refs[0].size)
    assertEquals(3L, refs[1].size)
  }

  @Test
  fun `only a number is a valid bucket id`() {
    assertEquals(true, DaakAlbums.validBucketId("-1739773001"))
    assertEquals(true, DaakAlbums.validBucketId("42"))
    assertEquals(false, DaakAlbums.validBucketId(""))
    assertEquals(false, DaakAlbums.validBucketId("1 OR 1=1"))
    assertEquals(false, DaakAlbums.validBucketId("../x"))
    assertEquals(false, DaakAlbums.validBucketId("1".repeat(30)))
  }
}

class AlbumCoverTest {
  private fun row(id: Long, added: Long, bucket: String? = "b1", video: Boolean = false) =
    DaakAlbums.Row(id, video, bucket, "Name", "n", 1, added)

  @Test
  fun `the cover row of a bucket is its newest item`() {
    val rows = listOf(row(1, 10), row(2, 30, video = true), row(3, 20), row(4, 5, bucket = "b2"))
    val newest = DaakAlbums.newestByBucket(rows)
    assertEquals(2L, newest["b1"]!!.id)
    assertEquals(true, newest["b1"]!!.video)
    assertEquals(4L, newest["b2"]!!.id)
  }

  @Test
  fun `a row with no bucket id has no cover and an empty list gives no cover`() {
    assertEquals(0, DaakAlbums.newestByBucket(listOf(row(1, 1, bucket = null))).size)
    assertEquals(0, DaakAlbums.newestByBucket(emptyList()).size)
  }

  @Test
  fun `a tie keeps the first row`() {
    val newest = DaakAlbums.newestByBucket(listOf(row(1, 10), row(2, 10)))
    assertEquals(1L, newest["b1"]!!.id)
  }

  @Test
  fun `the cover name is 32 hex digits and jpg and holds no bucket id`() {
    val n = DaakAlbums.coverName("-123", 7, false)
    assertEquals(true, Regex("[0-9a-f]{32}\\.jpg").matches(n))
    assertEquals(false, n.contains("123"))
  }

  @Test
  fun `the cover name depends on bucket, item, and type`() {
    val a = DaakAlbums.coverName("1", 7, false)
    assertEquals(a, DaakAlbums.coverName("1", 7, false))
    assertEquals(false, a == DaakAlbums.coverName("2", 7, false))
    assertEquals(false, a == DaakAlbums.coverName("1", 8, false))
    assertEquals(false, a == DaakAlbums.coverName("1", 7, true))
  }

  @Test
  fun `the cover name differs from the name of a path thumbnail`() {
    val c = DaakAlbums.coverName("1", 7, false)
    assertEquals(false, c == ThumbPath.cacheName("1", 7, 0))
  }
}
