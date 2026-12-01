package dev.darshit.daak.fspaths

/**
 * The name rule of the project for a received file. It matches `suffixed` in
 * `crates/daak-core/src/manifest.rs`: `name.ext` becomes `name-1.ext`, then
 * `name-2.ext`. A name with no extension, or a dotfile, gets the suffix at the
 * end. The name must be clean already (`cleanName`).
 */
internal object ReceivedName {
  private const val MAX_N = 10000

  fun free(name: String, taken: (String) -> Boolean): String {
    if (!taken(name)) return name
    var candidate = name
    for (n in 1..MAX_N) {
      candidate = suffixed(name, n)
      if (!taken(candidate)) return candidate
    }
    return candidate
  }

  fun suffixed(name: String, n: Int): String {
    val dot = name.lastIndexOf('.')
    return if (dot > 0) name.substring(0, dot) + "-$n" + name.substring(dot) else "$name-$n"
  }
}
