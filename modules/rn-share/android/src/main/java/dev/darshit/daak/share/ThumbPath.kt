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

  private val CACHE_NAME = Regex("^[0-9a-f]{32}\\.jpg$")

  /**
   * The file that discardThumbnail deletes, or null. `path` (a path or a
   * `file://` URL) must name a cache name (`cacheName`) directly in `thumbsDir`
   * after canonicalization. Task 3.
   */
  fun discardTarget(path: String, thumbsDir: File): File? {
    val given = File(path.removePrefix("file://"))
    if (!given.isAbsolute || !CACHE_NAME.matches(given.name)) return null
    val parent = given.parentFile?.canonicalFile ?: return null
    if (parent != thumbsDir.canonicalFile) return null
    return File(parent, given.name)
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
