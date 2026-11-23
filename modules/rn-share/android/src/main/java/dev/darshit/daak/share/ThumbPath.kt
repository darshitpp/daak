package dev.darshit.daak.share

import java.io.File
import java.nio.file.Files
import java.security.MessageDigest

/**
 * The pure rules of makeThumbnail: the path check, the cache name, the size
 * limits, and the type sniff. No Android type is used, so JUnit tests the rules.
 */
object ThumbPath {
  /** The decoder refuses an image above this count of pixels. */
  const val MAX_PIXELS = 64_000_000L
  /** The decoder refuses an image file larger than 256 MiB. */
  const val MAX_IMAGE_BYTES = 256L * 1024 * 1024
  /** The long side of a thumbnail, in pixels. */
  const val MAX_SIDE = 256

  enum class Kind { IMAGE, VIDEO }

  /**
   * The canonical file of `path`, or null. The result is a regular file below
   * one of `roots` after the symlinks and the `..` parts are resolved. A path
   * whose last part is a symlink gives null. A path with a `quarantine` part
   * gives null.
   */
  fun resolve(path: String, roots: List<File>): File? {
    val given = File(path)
    if (!given.isAbsolute || Files.isSymbolicLink(given.toPath())) return null
    val canonical = given.canonicalFile
    if (!canonical.isFile) return null
    val target = canonical.toPath()
    if (target.any { it.toString() == "quarantine" }) return null
    // Path.startsWith compares whole parts, so `downloadsX` is not below `downloads`.
    val inside = roots.any { root ->
      val r = root.canonicalFile.toPath()
      target.startsWith(r) && target != r
    }
    return if (inside) canonical else null
  }

  /**
   * The cache file name: the first 32 hex digits of SHA-256 over the canonical
   * path, the size, and the mtime. The name never holds the peer file name.
   */
  fun cacheName(path: String, size: Long, mtime: Long): String {
    val digest = MessageDigest.getInstance("SHA-256")
        .digest("$path\u0000$size\u0000$mtime".toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }.take(32) + ".jpg"
  }

  /**
   * The cache file name of a picker token: 32 hex digits of SHA-256 over
   * "token", a NUL, and the token. The name never holds the token or a file name.
   */
  fun tokenCacheName(token: String): String {
    val digest = MessageDigest.getInstance("SHA-256")
        .digest("token\u0000$token".toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }.take(32) + ".jpg"
  }

  /** `<caches>/thumbs` holds at most this many bytes after each write. */
  const val THUMB_DIR_CAP_BYTES = 10L * 1024 * 1024

  /**
   * The cache file name of a copy under `sendRoot` (`<caches>/daak-send`), or
   * null. The name comes from the path alone: the uuid folder makes the path
   * unique, so the name stays the same after the copy is deleted. The check is
   * lexical, so it reads no file. The path must be absolute, with no NUL and no
   * `.` or `..` part, and at least a uuid folder and a name below the root.
   * The root matches by its given path or by its canonical path.
   */
  fun sendCopyName(path: String, sendRoot: File): String? {
    if (path.contains('\u0000') || !path.startsWith("/")) return null
    val parts = path.split('/').filter { it.isNotEmpty() }
    if (parts.any { it == ".." || it == "." }) return null
    val under = listOf(sendRoot.path, sendRoot.canonicalPath).any { root ->
      val r = root.split('/').filter { it.isNotEmpty() }
      parts.size >= r.size + 2 && parts.subList(0, r.size) == r
    }
    if (!under) return null
    val digest = MessageDigest.getInstance("SHA-256")
        .digest("send\u0000${parts.joinToString("/")}".toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }.take(32) + ".jpg"
  }

  /**
   * Deletes the files of `dir` with the oldest modified time first, until the
   * files total `cap` bytes or less. It never deletes `keep`. A `.tmp` file is
   * a write that runs now, so it stays and does not count.
   */
  fun trim(dir: File, cap: Long, keep: File) {
    val files = dir.listFiles { f -> f.isFile && !f.name.endsWith(".tmp") } ?: return
    var total = files.sumOf { it.length() }
    val keepPath = keep.absoluteFile
    for (f in files.sortedBy { it.lastModified() }) {
      if (total <= cap) return
      if (f.absoluteFile == keepPath) continue
      val size = f.length()
      if (f.delete()) total -= size
    }
  }

  /** True when the decoder must refuse the image: no size, or above 64 MP. */
  fun tooLarge(width: Int, height: Int): Boolean =
      width <= 0 || height <= 0 || width.toLong() * height.toLong() > MAX_PIXELS

  /** The largest power of 2 that keeps the long side at MAX_SIDE or more. */
  fun sampleSize(width: Int, height: Int): Int {
    val long = maxOf(width, height)
    var sample = 1
    while (long / (sample * 2) >= MAX_SIDE) sample *= 2
    return sample
  }

  /** The HEIF brands that the image decoder reads. */
  private val HEIF_BRANDS = setOf("heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1")
  /** The ftyp brands of a still image that is not HEIC. The decoder does not read them. */
  private val OTHER_IMAGE_BRANDS = setOf("avif", "avis")

  /** The type from the first 12 bytes of the file. The file name is not used. */
  fun sniff(h: ByteArray): Kind? {
    fun at(i: Int, vararg b: Int) = h.size >= i + b.size && b.indices.all { h[i + it] == b[it].toByte() }
    fun ascii(i: Int, s: String) = at(i, *s.map { it.code }.toIntArray())
    return when {
      at(0, 0xFF, 0xD8, 0xFF) -> Kind.IMAGE
      at(0, 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A) -> Kind.IMAGE
      ascii(0, "GIF87a") || ascii(0, "GIF89a") -> Kind.IMAGE
      ascii(0, "RIFF") && ascii(8, "WEBP") -> Kind.IMAGE
      ascii(4, "ftyp") && h.size >= 12 -> {
        val brand = String(h, 8, 4, Charsets.US_ASCII)
        when (brand) {
          in HEIF_BRANDS -> Kind.IMAGE
          in OTHER_IMAGE_BRANDS -> null
          else -> Kind.VIDEO
        }
      }
      else -> null
    }
  }
}

/**
 * A count of the decodes that run, with a cap. A decode that passes its
 * deadline still runs, so it holds its slot until it really ends (`leave`).
 * At the cap, makeThumbnail resolves null at once and starts no decode.
 */
class DecodeGate(private val cap: Int) {
  var running = 0
    private set

  @Synchronized
  fun tryEnter(): Boolean {
    if (running >= cap) return false
    running += 1
    return true
  }

  @Synchronized
  fun leave() {
    if (running > 0) running -= 1
  }
}

/**
 * The tokens that this module gave out in this process. makeThumbnail decodes
 * a token only when it is here. The set holds at most `cap` tokens and drops
 * the oldest first.
 */
class GivenTokens(private val cap: Int) {
  private val tokens = object : LinkedHashMap<String, Unit>() {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Unit>?): Boolean = size > cap
  }

  @Synchronized
  fun add(token: String) {
    tokens.remove(token)
    tokens[token] = Unit
  }

  @Synchronized
  fun contains(token: String): Boolean = tokens.containsKey(token)

  val size: Int
    @Synchronized get() = tokens.size
}
