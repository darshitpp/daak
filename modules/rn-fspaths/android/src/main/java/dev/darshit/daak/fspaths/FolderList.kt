package dev.darshit.daak.fspaths

import java.io.File
import java.nio.file.Files
import java.nio.file.Path

/**
 * The pure rules of the folderStats file list: the relative path, the root
 * check, the sort, and the cap. No Android type is used, so JUnit tests them.
 */
object FolderList {
  /** The list holds at most this count of files. The file count stays true. */
  const val FOLDER_LIST_LIMIT = 2000

  /**
   * The path of `child` below `root`, with `/` separators and no leading `/`.
   * The check is on the parts of the path only. A part that is empty, `.`, or
   * `..` gives null. A path that is not below `root` gives null.
   */
  fun relPath(root: Path, child: Path): String? {
    // Path.startsWith compares whole parts, so `albumX` is not below `album`.
    if (!child.startsWith(root) || child.nameCount <= root.nameCount) return null
    val parts = (root.nameCount until child.nameCount).map { child.getName(it).toString() }
    if (parts.any { it.isEmpty() || it == "." || it == ".." }) return null
    return parts.joinToString("/")
  }

  /**
   * The listed path of a file, or null. `root` is the canonical root. A
   * symlink gives null. A file whose canonical path is not below `root` gives
   * null.
   */
  fun listed(root: Path, child: File): String? {
    if (Files.isSymbolicLink(child.toPath())) return null
    return relPath(root, child.canonicalFile.toPath())
  }
}

/**
 * The count, the bytes, and the first `cap` paths in sorted order. The list
 * is cut to `cap` each time it reaches 2 * `cap`, so the memory stays bounded.
 */
class FolderListing(private val cap: Int = FolderList.FOLDER_LIST_LIMIT) {
  var files = 0L
    private set
  var bytes = 0L
    private set
  private val kept = ArrayList<Pair<String, Long>>()

  fun add(path: String, size: Long) {
    files += 1
    bytes += size
    kept.add(path to size)
    if (kept.size >= 2 * cap) trim()
  }

  /** The kept paths and sizes, sorted by path, at most `cap`. */
  fun entries(): List<Pair<String, Long>> {
    trim()
    return kept
  }

  private fun trim() {
    kept.sortBy { it.first }
    while (kept.size > cap) kept.removeAt(kept.lastIndex)
  }
}
