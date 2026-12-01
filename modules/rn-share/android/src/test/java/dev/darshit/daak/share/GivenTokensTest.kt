package dev.darshit.daak.share

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class GivenTokensTest {
  @Test
  fun aTokenThatWasNotGivenOutIsNotKnown() {
    val set = GivenTokens(3)
    assertFalse(set.contains("content://media/external/images/media/1"))
  }

  @Test
  fun aTokenThatWasGivenOutIsKnown() {
    val set = GivenTokens(3)
    set.add("content://x/1")
    assertTrue(set.contains("content://x/1"))
  }

  @Test
  fun theOldestTokenLeavesWhenTheCapIsReached() {
    val set = GivenTokens(2)
    set.add("a"); set.add("b"); set.add("c")
    assertFalse(set.contains("a"))
    assertTrue(set.contains("b"))
    assertTrue(set.contains("c"))
    assertEquals(2, set.size)
  }

  @Test
  fun anAddOfAKnownTokenKeepsTheCount() {
    val set = GivenTokens(2)
    set.add("a"); set.add("a")
    assertEquals(1, set.size)
  }

  @Test
  fun theTokenCacheNameIs32HexAndJpgAndDiffersFromAFileName() {
    val name = ThumbPath.tokenCacheName("content://x/1")
    assertTrue(Regex("[0-9a-f]{32}\\.jpg").matches(name))
    assertNotEquals(name, ThumbPath.tokenCacheName("content://x/2"))
    assertNotEquals(name, ThumbPath.sendCopyName("/c/daak-send/u/content:/x/1", java.io.File("/c/daak-send")))
  }
}
