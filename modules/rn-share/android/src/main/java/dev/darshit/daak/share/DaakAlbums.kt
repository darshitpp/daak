package dev.darshit.daak.share

/**
 * The pure rules of the album methods (spec section 7). This object uses no
 * Android API, so JUnit tests it (AlbumAccessTest). DaakShareModule runs the
 * MediaStore queries and the permission request.
 *
 * Daak asks for read access only. It asks for no MANAGE_EXTERNAL_STORAGE and
 * no ACCESS_MEDIA_LOCATION.
 */
object DaakAlbums {
  const val READ_MEDIA_IMAGES = "android.permission.READ_MEDIA_IMAGES"
  const val READ_MEDIA_VIDEO = "android.permission.READ_MEDIA_VIDEO"
  const val READ_MEDIA_VISUAL_USER_SELECTED = "android.permission.READ_MEDIA_VISUAL_USER_SELECTED"
  const val READ_EXTERNAL_STORAGE = "android.permission.READ_EXTERNAL_STORAGE"

  /** The base of each token. It equals MediaStore.Images.Media.EXTERNAL_CONTENT_URI. */
  private const val IMAGES_URI = "content://media/external/images/media"
  /** The base of each token. It equals MediaStore.Video.Media.EXTERNAL_CONTENT_URI. */
  private const val VIDEO_URI = "content://media/external/video/media"

  /** A bucket id is the decimal text of an Int. */
  private val BUCKET_ID = Regex("""-?\d{1,11}""")

  /** One image or video row of MediaStore. */
  data class Row(
    val id: Long,
    val video: Boolean,
    val bucketId: String?,
    val bucketName: String?,
    val name: String?,
    val size: Long?,
    val added: Long,
  )

  data class Album(val id: String, val name: String, val count: Int, val bytes: Long)

  data class Ref(val token: String, val name: String, val size: Long?)

  /**
   * The access state for the granted permissions at API level `sdk`.
   * - Below API 33: READ_EXTERNAL_STORAGE gives `full`.
   * - API 33 and later: images and video give `full`. One of the two gives
   *   `limited`, because the other media type stays hidden.
   * - API 34 and later: READ_MEDIA_VISUAL_USER_SELECTED alone gives `limited`.
   * Any other set gives `denied`. JavaScript has no "not asked" state.
   */
  fun state(sdk: Int, granted: Set<String>): String {
    if (sdk < 33) return if (READ_EXTERNAL_STORAGE in granted) "full" else "denied"
    val img = READ_MEDIA_IMAGES in granted
    val vid = READ_MEDIA_VIDEO in granted
    return when {
      img && vid -> "full"
      img || vid -> "limited"
      sdk >= 34 && READ_MEDIA_VISUAL_USER_SELECTED in granted -> "limited"
      else -> "denied"
    }
  }

  /** The permissions that the request asks for at API level `sdk`. */
  fun requested(sdk: Int): Array<String> = when {
    sdk < 33 -> arrayOf(READ_EXTERNAL_STORAGE)
    sdk == 33 -> arrayOf(READ_MEDIA_IMAGES, READ_MEDIA_VIDEO)
    else -> arrayOf(READ_MEDIA_IMAGES, READ_MEDIA_VIDEO, READ_MEDIA_VISUAL_USER_SELECTED)
  }

  /**
   * One album for each bucket. A row with no bucket id is left out. The bucket
   * with the newest item comes first. An unknown size counts 0 bytes.
   */
  fun group(rows: List<Row>): List<Album> {
    class Sum(val name: String, var count: Int = 0, var bytes: Long = 0, var newest: Long = Long.MIN_VALUE)
    val sums = LinkedHashMap<String, Sum>()
    for (row in rows) {
      val id = row.bucketId ?: continue
      val sum = sums.getOrPut(id) { Sum(row.bucketName?.takeIf { it.isNotBlank() } ?: "Album") }
      sum.count += 1
      sum.bytes += row.size?.takeIf { it > 0 } ?: 0L
      sum.newest = maxOf(sum.newest, row.added)
    }
    return sums.entries
      .sortedByDescending { it.value.newest }
      .map { (id, s) -> Album(id, s.name, s.count, s.bytes) }
  }

  /** The refs of the rows of one bucket, newest first. */
  fun refs(rows: List<Row>): List<Ref> =
    rows.sortedByDescending { it.added }.map { Ref(token(it.id, it.video), it.name ?: "media", it.size?.takeIf { s -> s >= 0 }) }

  /** The token of one item: its MediaStore content URI. materialize copies from it. */
  fun token(id: Long, video: Boolean): String = (if (video) VIDEO_URI else IMAGES_URI) + "/" + id

  /** The newest row of each bucket (largest `added`; a tie keeps the first). A row with no bucket id is left out. */
  fun newestByBucket(rows: List<Row>): Map<String, Row> {
    val best = LinkedHashMap<String, Row>()
    for (row in rows) {
      val id = row.bucketId ?: continue
      val cur = best[id]
      if (cur == null || row.added > cur.added) best[id] = row
    }
    return best
  }

  /**
   * The cache file name of an album cover: 32 hex digits of SHA-256 over a
   * `cover` tag, the bucket id, the type, and the item id, then `.jpg`. The
   * tag keeps it apart from the names of ThumbPath.cacheName.
   */
  fun coverName(bucketId: String, itemId: Long, video: Boolean): String {
    val digest = java.security.MessageDigest.getInstance("SHA-256")
      .digest("cover\u0000$bucketId\u0000${if (video) "v" else "i"}\u0000$itemId".toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }.take(32) + ".jpg"
  }

  fun validBucketId(id: String): Boolean = BUCKET_ID.matches(id)
}
