package dev.darshit.daak.bgsched

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.Log
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import java.io.File

/**
 * The Open action of a finished-receive notification.
 *
 * A notification action cannot start an activity from a receiver on Android
 * 12 and later, so the action starts this activity directly. It has no UI and
 * finishes at once.
 *
 * It opens a file only when all of these are true:
 * - the item state is `done` (NotifyText.canOpen). A quarantined item never opens.
 * - the canonical path is below the receive dir, `<filesDir>/daak/downloads`,
 *   and not in its `quarantine` dir.
 * - the file exists.
 *
 * The grant is FLAG_GRANT_READ_URI_PERMISSION on one FileProvider URI. It is
 * never a write grant. exported="false" in the manifest: only the explicit,
 * immutable PendingIntent of this app reaches it.
 */
class DaakOpenActivity : Activity() {
  companion object {
    const val EXTRA_PATH = "dev.darshit.daak.bgsched.path"
    const val EXTRA_STATE = "dev.darshit.daak.bgsched.state"
    // The authority of the app FileProvider (apps/mobile AndroidManifest.xml).
    private const val AUTHORITY_SUFFIX = ".fileprovider"
    private const val TAG = "DaakOpenActivity"

    /** The canonical file to open, or null when the rules above refuse it. */
    fun openable(context: Context, path: String, state: String): File? {
      if (!NotifyText.canOpen(state)) return null
      return try {
        val root = File(context.filesDir, "daak/downloads").canonicalFile
        val file = File(path).canonicalFile
        if (!NotifyText.insideReceiveDir(file.path, root.path) || !file.isFile) null else file
      } catch (t: Throwable) {
        null
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    try {
      val path = intent.getStringExtra(EXTRA_PATH)
      val state = intent.getStringExtra(EXTRA_STATE)
      val file = if (path == null || state == null) null else openable(this, path, state)
      if (file != null) {
        val uri = FileProvider.getUriForFile(this, packageName + AUTHORITY_SUFFIX, file)
        val mime =
            MimeTypeMap.getSingleton()
                .getMimeTypeFromExtension(file.extension.lowercase())
                ?: "application/octet-stream"
        val view =
            Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, mime)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        startActivity(view)
      } else {
        Log.w(TAG, "open refused")
      }
    } catch (t: Throwable) {
      // No app can view the type, or the provider refused the path. The user
      // sees nothing open. A crash here would show an error dialog instead.
      // The class name only: the message can hold the content URI with the
      // peer file name, or the absolute path.
      Log.w(TAG, "open failed: ${t.javaClass.simpleName}")
    }
    finish()
  }
}
