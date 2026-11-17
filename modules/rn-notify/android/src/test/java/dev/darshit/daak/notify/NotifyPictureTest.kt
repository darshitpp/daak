package dev.darshit.daak.notify

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

// The picture decision of a received notification. A String stands in for the
// Bitmap, so the test needs no Android runtime.
class NotifyPictureTest {
  @Test
  fun `the public version has no picture`() {
    val plan = NotifyPicture.forPublic<String>()
    assertNull(plan.largeIcon)
    assertNull(plan.bigPicture)
  }

  @Test
  fun `the expanded style uses one picture`() {
    val plan = NotifyPicture.forPrivate("thumb")
    assertSame("thumb", plan.bigPicture)
    // The collapsed row shows the large icon. The expanded view hides it, so
    // the big picture is the only picture there.
    assertSame("thumb", plan.largeIcon)
    assertTrue(plan.hideLargeIconWhenExpanded)
  }

  @Test
  fun `no thumbnail gives no picture and the text style`() {
    assertEquals(NotifyPicture.Plan<String>(null, null, false), NotifyPicture.forPrivate<String>(null))
  }
}
