package dev.darshit.daak.bgsched

/**
 * The title of the transfer notification. It has no Android types, so a JVM
 * unit test can check it.
 *
 * The JavaScript mirror is `titleFor` in packages/platform/src/notifyTitle.ts.
 * The two functions must give the same strings.
 */
object NotifyTitle {
  /** `null` means that no transfer runs. */
  fun titleFor(sending: Boolean, receiving: Boolean): String? =
      when {
        sending && receiving -> "Sending and receiving"
        sending -> "Sending"
        receiving -> "Receiving"
        else -> null
      }

  /**
   * The title when no caller names a direction: a sticky restart of the
   * service, and the drain worker. Both wake the outbox, which only sends.
   */
  val DEFAULT: String = titleFor(sending = true, receiving = false)!!
}
