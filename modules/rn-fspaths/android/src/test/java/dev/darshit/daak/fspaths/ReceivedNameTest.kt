package dev.darshit.daak.fspaths

import org.junit.Assert.assertEquals
import org.junit.Test

class ReceivedNameTest {
  private fun free(name: String, vararg taken: String) = ReceivedName.free(name) { it in taken }

  @Test fun a_free_name_stays() = assertEquals("a.apk", free("a.apk"))

  @Test fun a_taken_name_gets_the_suffix_before_the_extension() =
      assertEquals("a-1.apk", free("a.apk", "a.apk"))

  @Test fun the_next_free_number_is_used() =
      assertEquals("a-2.apk", free("a.apk", "a.apk", "a-1.apk"))

  @Test fun no_extension_gets_the_suffix_at_the_end() =
      assertEquals("README-1", free("README", "README"))

  @Test fun a_dotfile_gets_the_suffix_at_the_end() =
      assertEquals(".env-1", free(".env", ".env"))

  @Test fun only_the_last_extension_moves() =
      assertEquals("archive.tar-1.gz", free("archive.tar.gz", "archive.tar.gz"))

  @Test fun the_cap_returns_the_last_candidate() =
      assertEquals("a-10000.apk", ReceivedName.free("a.apk") { true })
}
