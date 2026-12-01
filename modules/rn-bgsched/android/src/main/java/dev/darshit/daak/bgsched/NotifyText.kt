package dev.darshit.daak.bgsched

/**
 * The text of the transfer notification. It has no Android types, so a JVM
 * unit test can check it.
 *
 * A peer sends the file name and the device name. Both are not trusted.
 */
object NotifyText {
  const val MAX_NAME = 60

  /** One notification: the title line and the text line. */
  data class Lines(val title: String, val text: String)

  // The bidi marks. U+202E can show "exe.jpg" as "gpj.exe". U+061C is the
  // Arabic letter mark. U+2028 and U+2029 are the line and paragraph
  // separators. The JS cleanName removes the same characters.
  private fun isBidi(cp: Int): Boolean =
      cp in 0x202A..0x202E || cp in 0x2066..0x2069 || cp == 0x200E || cp == 0x200F ||
          cp == 0x061C || cp == 0x2028 || cp == 0x2029

  /**
   * Removes the bidi and control characters. Then cuts the name to MAX_NAME
   * code points. A cut name ends in an ellipsis.
   */
  fun cleanName(name: String): String {
    val kept =
        name.codePoints()
            .filter { !isBidi(it) && !Character.isISOControl(it) }
            .toArray()
    if (kept.size <= MAX_NAME) return String(kept, 0, kept.size)
    return String(kept, 0, MAX_NAME - 1) + "…"
  }

  /** The percent from 0 to 100. A total of 0 gives 0. */
  fun percent(done: Long, total: Long): Int =
      if (total <= 0) 0 else ((done.coerceIn(0, total) * 100) / total).toInt()

  /** The byte change over the time. No time, or fewer bytes, gives 0. */
  fun bytesPerSecond(prevBytes: Long, prevMs: Long, bytes: Long, nowMs: Long): Long {
    val ms = nowMs - prevMs
    val delta = bytes - prevBytes
    return if (ms <= 0 || delta <= 0) 0 else delta * 1000 / ms
  }

  /** The speed as text, in binary units: "3.0 MiB/s". */
  fun speedText(bytesPerSec: Long): String {
    val units = listOf("B/s", "KiB/s", "MiB/s", "GiB/s")
    var v = bytesPerSec.toDouble()
    var i = 0
    while (v >= 1024 && i < units.size - 1) {
      v /= 1024
      i++
    }
    return if (i == 0) "${bytesPerSec} B/s" else String.format(java.util.Locale.ROOT, "%.1f %s", v, units[i])
  }

  /**
   * The full notification. Only an unlocked screen shows it. The names are
   * cleaned here, so a caller cannot forget it.
   */
  fun progressLines(
      title: String,
      deviceName: String,
      fileName: String,
      done: Long,
      total: Long,
      bytesPerSec: Long,
  ): Lines {
    val parts =
        listOf(cleanName(fileName), cleanName(deviceName), "${percent(done, total)}%")
            .filter { it.isNotEmpty() }
            .toMutableList()
    if (bytesPerSec > 0) parts += speedText(bytesPerSec)
    return Lines(title, parts.joinToString(" · "))
  }

  /**
   * The lock screen version. It has no file name and no device name. The
   * title is the direction title of NotifyTitle, which has no peer data.
   */
  fun lockScreen(title: String): Lines = Lines(title, "Daak transfer in progress")

  /** Open is only for an item in the state `done`. */
  fun canOpen(itemState: String): Boolean = itemState == "done"

  /**
   * True when `path` is a file below `receiveDir` and not in its quarantine
   * dir. Both paths must be canonical: the caller resolves the symlinks and
   * the `..` parts first.
   */
  fun insideReceiveDir(path: String, receiveDir: String): Boolean {
    val root = receiveDir.trimEnd('/') + "/"
    return path.startsWith(root) && path.length > root.length &&
        !(path + "/").startsWith(root + "quarantine/")
  }
}
