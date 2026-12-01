package dev.darshit.daak.notify

/**
 * The picture decision of a received notification. Pure, so JUnit tests it.
 * `T` is the Bitmap in the app and any type in a test.
 *
 * - The public version (a secure lock screen) has no picture.
 * - With a thumbnail, the collapsed row shows it as the large icon, and the
 *   expanded view shows it as the big picture. The expanded view hides the
 *   large icon, so it shows one picture only.
 * - Without a thumbnail, there is no picture and the text style stays.
 */
object NotifyPicture {
  data class Plan<T>(val largeIcon: T?, val bigPicture: T?, val hideLargeIconWhenExpanded: Boolean)

  fun <T> forPrivate(thumb: T?): Plan<T> =
      if (thumb == null) Plan(null, null, false) else Plan(thumb, thumb, true)

  fun <T> forPublic(): Plan<T> = Plan(null, null, false)

  /**
   * The plan at post time. The default Android lock screen shows all content,
   * also with VISIBILITY_PRIVATE. So a locked keyguard gives no picture, and
   * `decode` does not run. The title and the body do not change.
   */
  fun <T> forPost(locked: Boolean, decode: () -> T?): Plan<T> =
      if (locked) forPublic() else forPrivate(decode())
}
