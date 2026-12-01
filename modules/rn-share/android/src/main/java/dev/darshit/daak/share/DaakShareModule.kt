package dev.darshit.daak.share

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.ext.SdkExtensions
import android.os.StatFs
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.system.ErrnoException
import android.system.OsConstants
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.facebook.react.bridge.*
import com.facebook.react.module.annotations.ReactModule
import com.facebook.react.modules.core.PermissionAwareActivity
import com.facebook.react.modules.core.PermissionListener
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.math.ceil
import org.json.JSONArray
import org.json.JSONObject

@ReactModule(name = DaakShareModule.NAME)
class DaakShareModule(private val ctx: ReactApplicationContext) :
    NativeDaakShareSpec(ctx), ActivityEventListener, LifecycleEventListener {
  companion object {
    const val NAME = "DaakShare"
    private const val PICK = 4711
    private const val PICK_FOLDER = 4712
    private const val PICK_MEDIA = 4713
    // The request code of the album permission request.
    private const val PERM_ALBUMS = 4714
    // The photo picker allows up to 5000 items. The JSON size follows this cap.
    private const val MAX_MEDIA = 5000
    // Room for the file system, on top of the size of one item. A copy that
    // grows past the reported size plus this margin stops.
    private const val MATERIALIZE_MARGIN = 16L * 1024 * 1024
    // At most this count of thumbnail decodes run at one time, also after a deadline.
    private const val MAX_DECODES = 3
    // An open album permission request older than this is stale. A new
    // request replaces it (the activity can be recreated during the dialog).
    private const val ALBUM_REQUEST_MAX_AGE_MS = 60_000L
    /** At most 4 album covers build at one time, and the list waits 4 s for them. */
    private const val ALBUM_COVER_THREADS = 4
    private const val ALBUM_COVER_BUDGET_MS = 4_000L
  }

  private var pickPromise: Promise? = null
  private var folderPromise: Promise? = null
  private var mediaPromise: Promise? = null

  /** Why a folder copy stopped. JS reads the reject code and the message. */
  private class FolderPickError(val code: String, message: String) : Exception(message)

  /** One item of the picked tree. `parts` is the path below the picked folder. */
  private class Entry(val uri: Uri, val id: String, val parts: List<String>, val isDir: Boolean, val size: Long)

  init {
    ctx.addActivityEventListener(this)
    ctx.addLifecycleEventListener(this)
  }

  override fun getName() = NAME

  override fun onHostResume() = Unit

  override fun onHostPause() = Unit

  /**
   * The activity is gone. A rotation during the album permission dialog
   * recreates it, and the answer of the dialog never comes. Resolve the open
   * request with the current grants, so the caller does not wait forever.
   */
  override fun onHostDestroy() {
    albumRequest.take()?.resolve(albumState())
  }

  override fun invalidate() {
    ctx.removeLifecycleEventListener(this)
    albumRequest.take()?.resolve(albumState())
    super.invalidate()
  }

  /**
   * The merged picker of files and folders is iOS only (Task 11). The RN
   * codegen gives the optional method an empty Java body, and a call to it
   * then never settles. So the module rejects at once. The message holds no
   * path.
   */
  override fun pickFilesOrFolders(promise: Promise) {
    promise.reject("E_UNSUPPORTED", "This picker is not available on Android.")
  }

  override fun present(text: String?, urls: ReadableArray?, mime: String?, promise: Promise) {
    val activity = currentActivity ?: return promise.reject("E_NO_ACTIVITY", "no foreground activity")
    val fileUris = (urls?.toArrayList() ?: emptyList<Any>()).map { uriFor(it as String) }
    // The chooser filters on the intent type. An empty mime from the caller
    // means "ask the platform", so resolve each document's own type: a
    // hardcoded wildcard lists every app that accepts any file. When the
    // documents differ, keep the wildcard, because one type would hide every
    // app that accepts only the others.
    val types = fileUris.map { ctx.contentResolver.getType(it) }.distinct()
    val shareType = mime?.takeIf { it.isNotEmpty() } ?: types.singleOrNull() ?: "*/*"
    val intent = if (fileUris.size > 1) {
      Intent(Intent.ACTION_SEND_MULTIPLE).apply {
        type = shareType
        putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(fileUris))
        if (!text.isNullOrEmpty()) putExtra(Intent.EXTRA_TEXT, text)
      }
    } else {
      Intent(Intent.ACTION_SEND).apply {
        type = shareType
        if (fileUris.size == 1) putExtra(Intent.EXTRA_STREAM, fileUris[0])
        if (!text.isNullOrEmpty()) putExtra(Intent.EXTRA_TEXT, text)
      }
    }
    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    // Without a ClipData the grant above reaches nobody: many receivers read the
    // URI permission off the clip, not off the intent extras. And it must carry
    // EVERY uri -- AOSP's migrateExtraStreamToClipData does not migrate a
    // ParcelableArrayList EXTRA_STREAM, so on ACTION_SEND_MULTIPLE items 2..N
    // would advertise no grantable URI if only the first were attached.
    fileUris.firstOrNull()?.let { first ->
      val clip = ClipData.newRawUri(null, first)
      fileUris.drop(1).forEach { clip.addItem(ClipData.Item(it)) }
      intent.clipData = clip
    }
    // Since API 24 startActivity can throw, for example
    // TransactionTooLargeException for a large EXTRA_TEXT. An uncaught throw in
    // a @ReactMethod stops a release app, so the call rejects the promise.
    try {
      activity.startActivity(Intent.createChooser(intent, "Share via"))
    } catch (_: Throwable) {
      return promise.reject("E_SHARE", "the share sheet did not open")
    }
    // Resolves when the OS chooser is up, not when a peer accepted anything.
    promise.resolve(null)
  }

  override fun pickDocuments(multiple: Boolean, promise: Promise) {
    val activity = currentActivity ?: return promise.reject("E_NO_ACTIVITY", "no foreground activity")
    pickPromise = promise
    activity.startActivityForResult(
      Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE); type = "*/*"
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
      }, PICK)
  }

  /**
   * Ask the user for ONE folder. SAF gives a content:// tree and no path, and
   * the engine reads with std::fs. So onActivityResult copies the tree into
   * the app cache and resolves the path of that copy. The grant is not kept,
   * because the copy runs once, at the pick.
   */
  override fun pickFolder(promise: Promise) {
    val activity = currentActivity ?: return promise.reject("E_NO_ACTIVITY", "no foreground activity")
    folderPromise = promise
    try {
      activity.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_FOLDER)
    } catch (_: Throwable) {
      // A device with no documents app throws ActivityNotFoundException.
      folderPromise = null
      promise.reject("E_PICK", "the folder picker did not open")
    }
  }

  /**
   * Ask the user for photos and videos. The result holds references only. The
   * system photo picker is the first choice. A device without it uses the
   * document picker. See materialize for the copy.
   */
  override fun pickMedia(promise: Promise) {
    val activity = currentActivity ?: return promise.reject("E_NO_ACTIVITY", "no foreground activity")
    // A second call gets the error and the open picker stays, as on iOS.
    if (mediaPromise != null) return promise.reject("E_PICK_BUSY", "a pick is open")
    val intent = if (isPhotoPickerAvailable(activity)) {
      Intent(MediaStore.ACTION_PICK_IMAGES).apply {
        putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit())
      }
    } else {
      Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "*/*"
        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("image/*", "video/*"))
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
      }
    }
    mediaPromise = promise
    try {
      activity.startActivityForResult(intent, PICK_MEDIA)
    } catch (_: Throwable) {
      mediaPromise = null
      promise.reject("E_PICK", "the media picker did not open")
    }
  }

  @android.annotation.SuppressLint("NewApi")
  private fun isPhotoPickerAvailable(context: android.content.Context): Boolean {
    val ok = Build.VERSION.SDK_INT >= 33 ||
      (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
        SdkExtensions.getExtensionVersion(Build.VERSION_CODES.R) >= 2)
    return ok && Intent(MediaStore.ACTION_PICK_IMAGES).resolveActivity(context.packageManager) != null
  }

  /** Copy ONE picked item into the send cache. See materializeToSlot. */
  override fun materialize(token: String, promise: Promise) {
    // The copy can take minutes. It must not block the main thread.
    thread(name = "daak-materialize") {
      try {
        promise.resolve(materializeToSlot(token).absolutePath)
      } catch (e: FolderPickError) {
        promise.reject(e.code, e.message)
      } catch (_: Throwable) {
        promise.reject("E_MATERIALIZE", "Daak could not prepare a file for sending.")
      }
    }
  }

  /**
   * Give back the persisted read grants of sent media. Android keeps a limited
   * count of grants and prunes the oldest. The oldest is often the tree grant of
   * the download folder, so a grant that is not needed must go back.
   * rn-share cannot read the download-folder setting of rn-fspaths. So this
   * releases a token only when it is a content URI, the system lists it as a
   * persisted grant, and it is not a tree URI. A tree URI is never a media token.
   * A bad entry is ignored. Nothing is logged, because a token is user data.
   */
  override fun releaseMedia(tokensJson: String, promise: Promise) {
    thread(name = "daak-release-media") {
      try {
        val tokens = JSONArray(tokensJson)
        val held = ctx.contentResolver.persistedUriPermissions.map { it.uri }.toSet()
        for (i in 0 until tokens.length()) {
          try {
            val uri = Uri.parse(tokens.get(i) as String)
            if (uri.scheme != "content" || DocumentsContract.isTreeUri(uri) || uri !in held) continue
            ctx.contentResolver.releasePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
          } catch (_: Throwable) {
            // A bad entry or a grant that is already gone. The next token goes on.
          }
        }
      } catch (_: Throwable) {
        // The text is not a JSON array. Nothing is released.
      }
      promise.resolve(null)
    }
  }

  /**
   * At most MAX_DECODES decodes run at one time. A decode that passes its
   * deadline is not stopped, because BitmapFactory and MediaMetadataRetriever
   * do not stop on an interrupt. It keeps its slot until it really ends, so a
   * peer that sends slow files cannot start more decodes than the cap.
   */
  private val decodeGate = DecodeGate(MAX_DECODES)

  /** A fixed pool the size of the cap. It has no queue: a full pool rejects. */
  private val thumbPool = ThreadPoolExecutor(
      MAX_DECODES, MAX_DECODES, 0L, TimeUnit.MILLISECONDS, SynchronousQueue(),
      { r -> Thread(r, "daak-thumb").apply { isDaemon = true } },
      ThreadPoolExecutor.AbortPolicy())

  /**
   * A JPEG thumbnail of `path` in `<cacheDir>/thumbs`, as a `file://` URI, or
   * null. The rules are in ThumbPath. Each failure resolves null, so the UI
   * shows the extension tile. This never rejects and logs nothing, because a
   * path is user data.
   */
  override fun makeThumbnail(path: String, promise: Promise) {
    // At the cap, resolve null at once: the UI shows the tile.
    if (!decodeGate.tryEnter()) return promise.resolve(null)
    val job = try {
      thumbPool.submit(Callable {
        try { thumbnail(path) } finally { decodeGate.leave() }
      })
    } catch (_: RejectedExecutionException) {
      decodeGate.leave()
      return promise.resolve(null)
    }
    thread(name = "daak-thumb-wait") {
      val result = try {
        job.get(5, TimeUnit.SECONDS)
      } catch (_: Throwable) {
        // The decode keeps its slot until it ends (see decodeGate).
        null
      }
      promise.resolve(result)
    }
  }

  /**
   * JS calls it on iOS and macOS only: the Android post decodes savedPaths
   * itself. The codegen body of an optional method never settles (rule B4),
   * so this override deletes nothing and resolves at once.
   */
  override fun discardThumbnail(path: String, promise: Promise) = promise.resolve(null)

  /** The tokens that pickMedia and albumRefs gave out. Only these decode as a token. */
  private val givenTokens = GivenTokens(20_000)

  private fun thumbnail(path: String): String? {
    try {
      // A token that this module gave out is a content URI. Any other string
      // goes to the path rules below.
      if (givenTokens.contains(path)) {
        return tokenThumbnail(path, File(ctx.cacheDir, "thumbs").apply { mkdirs() })
      }
      // The receive store (its `staging` dir is below it) and the picked copies.
      val sendRoot = File(ctx.cacheDir, "daak-send")
      val roots = listOf(File(ctx.filesDir, "daak/downloads"), sendRoot)
      val dir = File(ctx.cacheDir, "thumbs").apply { mkdirs() }
      // A copy under daak-send has a name from its path alone. The check is
      // lexical, so it runs before any file is read.
      val sendName = ThumbPath.sendCopyName(path, sendRoot)
      val file = ThumbPath.resolve(path, roots)
      if (file == null) {
        // The copy is deleted after the send. Its thumbnail stays.
        if (sendName == null) return null
        val kept = File(dir, sendName)
        if (!kept.isFile || kept.length() <= 0) return null
        kept.setLastModified(System.currentTimeMillis())
        return Uri.fromFile(kept).toString()
      }
      val size = file.length()
      val kind = ThumbPath.sniff(readHeader(file)) ?: return null
      val name = sendName ?: ThumbPath.cacheName(file.path, size, file.lastModified())
      val out = File(dir, name)
      if (out.isFile && out.length() > 0) {
        // The sweep deletes a thumbnail that nobody used for 7 days.
        out.setLastModified(System.currentTimeMillis())
        return Uri.fromFile(out).toString()
      }
      val bitmap = when (kind) {
        ThumbPath.Kind.IMAGE -> if (size > ThumbPath.MAX_IMAGE_BYTES) null else decodeImage(file)
        ThumbPath.Kind.VIDEO -> decodePoster(file)
      } ?: return null
      val tmp = File(dir, "$name.${UUID.randomUUID()}.tmp")
      try {
        val written = FileOutputStream(tmp).use { bitmap.compress(Bitmap.CompressFormat.JPEG, 70, it) }
        if (!written || !tmp.renameTo(out)) return null
      } finally {
        tmp.delete()
        bitmap.recycle()
      }
      ThumbPath.trim(dir, ThumbPath.THUMB_DIR_CAP_BYTES, out)
      return Uri.fromFile(out).toString()
    } catch (_: Throwable) {
      // OutOfMemoryError too: a failed decode shows the tile and never stops the app.
      return null
    }
  }

  /**
   * The thumbnail of a picker token, as a `file://` URI, or null. The caller
   * checked that this module gave the token out. The decode is small: no
   * full-size bitmap is made.
   */
  private fun tokenThumbnail(token: String, dir: File): String? {
    try {
      val out = File(dir, ThumbPath.tokenCacheName(token))
      if (out.isFile && out.length() > 0) {
        out.setLastModified(System.currentTimeMillis())
        return Uri.fromFile(out).toString()
      }
      val uri = Uri.parse(token)
      val mime = ctx.contentResolver.getType(uri) ?: ""
      val bitmap = (if (mime.startsWith("video/")) tokenPoster(uri) else tokenImage(uri)) ?: return null
      val tmp = File(dir, "${out.name}.${UUID.randomUUID()}.tmp")
      try {
        val written = FileOutputStream(tmp).use { bitmap.compress(Bitmap.CompressFormat.JPEG, 70, it) }
        if (!written || !tmp.renameTo(out)) return null
      } finally {
        tmp.delete()
        bitmap.recycle()
      }
      ThumbPath.trim(dir, ThumbPath.THUMB_DIR_CAP_BYTES, out)
      return Uri.fromFile(out).toString()
    } catch (_: Throwable) {
      return null
    }
  }

  /** An image token: the system thumbnail on API 29 and later, else a sampled stream decode. */
  private fun tokenImage(uri: Uri): Bitmap? {
    if (Build.VERSION.SDK_INT >= 29) {
      try {
        val bmp = ctx.contentResolver.loadThumbnail(uri, android.util.Size(ThumbPath.MAX_SIDE, ThumbPath.MAX_SIDE), null)
        return fit(bmp)
      } catch (_: Throwable) {
        // Fall through to the stream decode.
      }
    }
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    ctx.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
    if (ThumbPath.tooLarge(bounds.outWidth, bounds.outHeight)) return null
    val opts = BitmapFactory.Options().apply {
      inSampleSize = ThumbPath.sampleSize(bounds.outWidth, bounds.outHeight)
    }
    val decoded = ctx.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) } ?: return null
    val degrees = try {
      ctx.contentResolver.openInputStream(uri)?.use { exifDegrees(it) } ?: 0
    } catch (_: Throwable) { 0 }
    return orient(fit(decoded), degrees)
  }

  /** A video token: the poster frame, scaled. */
  private fun tokenPoster(uri: Uri): Bitmap? {
    val retriever = MediaMetadataRetriever()
    try {
      retriever.setDataSource(ctx, uri)
      val w = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
      val h = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
      if (ThumbPath.tooLarge(w, h)) return null
      val frame = if (Build.VERSION.SDK_INT >= 27) {
        retriever.getScaledFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
            ThumbPath.MAX_SIDE, ThumbPath.MAX_SIDE)
      } else {
        retriever.getFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
      } ?: return null
      return fit(frame)
    } finally {
      retriever.release()
    }
  }

  private fun readHeader(file: File): ByteArray {
    val header = ByteArray(12)
    var n = 0
    file.inputStream().use { input ->
      while (n < header.size) {
        val got = input.read(header, n, header.size - n)
        if (got < 0) break
        n += got
      }
    }
    return header.copyOf(n)
  }

  /** Bounds first, then a sampled decode, so a decompression bomb never gets a full-size buffer. */
  private fun decodeImage(file: File): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.path, bounds)
    if (ThumbPath.tooLarge(bounds.outWidth, bounds.outHeight)) return null
    val opts = BitmapFactory.Options().apply {
      inSampleSize = ThumbPath.sampleSize(bounds.outWidth, bounds.outHeight)
    }
    val decoded = BitmapFactory.decodeFile(file.path, opts) ?: return null
    return orient(fit(decoded), exifDegrees(file))
  }

  /** The first sync frame of a video. Only the poster frame is decoded. */
  private fun decodePoster(file: File): Bitmap? {
    val retriever = MediaMetadataRetriever()
    try {
      // A file descriptor, not a path: the extractor gets only the bytes of
      // this one file and no path to resolve a reference to another file from.
      FileInputStream(file).use { retriever.setDataSource(it.fd) }
      val w = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
      val h = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
      if (ThumbPath.tooLarge(w, h)) return null
      val frame = if (Build.VERSION.SDK_INT >= 27) {
        retriever.getScaledFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
            ThumbPath.MAX_SIDE, ThumbPath.MAX_SIDE)
      } else {
        retriever.getFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
      } ?: return null
      return fit(frame)
    } finally {
      retriever.release()
    }
  }

  /** Scale so the long side is at most MAX_SIDE. */
  private fun fit(bitmap: Bitmap): Bitmap {
    val long = maxOf(bitmap.width, bitmap.height)
    if (long <= ThumbPath.MAX_SIDE) return bitmap
    val w = maxOf(1, bitmap.width * ThumbPath.MAX_SIDE / long)
    val h = maxOf(1, bitmap.height * ThumbPath.MAX_SIDE / long)
    val scaled = Bitmap.createScaledBitmap(bitmap, w, h, true)
    if (scaled !== bitmap) bitmap.recycle()
    return scaled
  }

  /** The EXIF rotation of a photo. A file with no EXIF gives 0. */
  private fun exifDegrees(file: File): Int = try {
    exifDegrees(ExifInterface(file.path))
  } catch (_: Throwable) {
    0
  }

  private fun exifDegrees(input: java.io.InputStream): Int = try {
    exifDegrees(ExifInterface(input))
  } catch (_: Throwable) {
    0
  }

  private fun exifDegrees(exif: ExifInterface): Int = try {
    when (exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
      ExifInterface.ORIENTATION_ROTATE_90 -> 90
      ExifInterface.ORIENTATION_ROTATE_180 -> 180
      ExifInterface.ORIENTATION_ROTATE_270 -> 270
      else -> 0
    }
  } catch (_: Throwable) {
    0
  }

  private fun orient(bitmap: Bitmap, degrees: Int): Bitmap {
    if (degrees == 0) return bitmap
    val turned = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height,
        Matrix().apply { postRotate(degrees.toFloat()) }, true)
    if (turned !== bitmap) bitmap.recycle()
    return turned
  }

  // Albums (spec section 7). DaakAlbums holds the pure rules. Read access only.
  // No call here logs a name, an id, or a URI.

  /** The promise of the open album permission request. */
  private val albumRequest = PendingRequest<Promise>(ALBUM_REQUEST_MAX_AGE_MS)

  /** The answer of the album permission request. It reads the grants again. */
  private val albumListener = PermissionListener { requestCode, _, _ ->
    if (requestCode != PERM_ALBUMS) return@PermissionListener false
    albumRequest.take()?.resolve(albumState())
    true
  }

  /** The access state from the current grants. It never asks the user. */
  private fun albumState(): String = try {
    val sdk = Build.VERSION.SDK_INT
    val granted = DaakAlbums.requested(sdk)
      .filter { ContextCompat.checkSelfPermission(ctx, it) == PackageManager.PERMISSION_GRANTED }
      .toSet()
    DaakAlbums.state(sdk, granted)
  } catch (_: Throwable) {
    "denied"
  }

  /** The access state. It never asks the user. */
  override fun albumAccess(promise: Promise) = promise.resolve(albumState())

  /**
   * Ask for read access through the current activity, then resolve the new
   * state. With full access, or with no activity, or with a request that is
   * open, it resolves the current state and asks nothing. A request that is
   * open for more than 60 s is stale: this request replaces it, and the old
   * promise resolves the current state.
   */
  override fun requestAlbumAccess(promise: Promise) {
    UiThreadUtil.runOnUiThread {
      val now = albumState()
      val activity = currentActivity
      val t = android.os.SystemClock.elapsedRealtime()
      if (now == "full" || activity !is PermissionAwareActivity || albumRequest.isOpen(t)) {
        promise.resolve(now)
        return@runOnUiThread
      }
      albumRequest.open(promise, t)?.resolve(now)
      try {
        activity.requestPermissions(DaakAlbums.requested(Build.VERSION.SDK_INT), PERM_ALBUMS, albumListener)
      } catch (_: Throwable) {
        albumRequest.take()?.resolve(now)
      }
    }
  }

  /** The albums as JSON text. One album for each MediaStore bucket. `[]` without access. */
  override fun listAlbums(promise: Promise) {
    thread(name = "daak-albums") {
      try {
        if (albumState() == "denied") return@thread promise.resolve("[]")
        val rows = queryMedia(null)
        val covers = albumCovers(DaakAlbums.newestByBucket(rows))
        val out = JSONArray()
        for (a in DaakAlbums.group(rows)) {
          val o = JSONObject().put("id", a.id).put("name", a.name).put("count", a.count).put("bytes", a.bytes)
          covers[a.id]?.let { o.put("coverUri", it) }
          out.put(o)
        }
        promise.resolve(out.toString())
      } catch (_: Throwable) {
        promise.reject("E_ALBUMS", "the albums could not be read")
      }
    }
  }

  /**
   * The cover file URI of each bucket, from its newest item. At most 4 covers
   * build at one time, and the wait ends after ALBUM_COVER_BUDGET_MS. A bucket
   * whose cover fails or is not ready has no entry. This never throws.
   */
  private fun albumCovers(newest: Map<String, DaakAlbums.Row>): Map<String, String> {
    val result = java.util.concurrent.ConcurrentHashMap<String, String>()
    val pool = java.util.concurrent.Executors.newFixedThreadPool(ALBUM_COVER_THREADS) { r ->
      Thread(r, "daak-album-cover").apply { isDaemon = true }
    }
    try {
      val tasks = newest.map { (bucket, row) ->
        Callable { albumCover(bucket, row)?.let { result[bucket] = it } }
      }
      pool.invokeAll(tasks, ALBUM_COVER_BUDGET_MS, TimeUnit.MILLISECONDS)
    } catch (_: Throwable) {
    } finally {
      pool.shutdownNow()
    }
    return HashMap(result)
  }

  /** One cover: a JPEG of the item in `<cacheDir>/thumbs`, as a `file://` URI, or null. */
  private fun albumCover(bucket: String, row: DaakAlbums.Row): String? {
    try {
      val dir = File(ctx.cacheDir, "thumbs").apply { mkdirs() }
      val out = File(dir, DaakAlbums.coverName(bucket, row.id, row.video))
      if (out.isFile && out.length() > 0) {
        out.setLastModified(System.currentTimeMillis())
        return Uri.fromFile(out).toString()
      }
      val base = if (row.video) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI
      val uri = android.content.ContentUris.withAppendedId(base, row.id)
      val raw = if (Build.VERSION.SDK_INT >= 29) {
        ctx.contentResolver.loadThumbnail(uri, android.util.Size(ThumbPath.MAX_SIDE, ThumbPath.MAX_SIDE), null)
      } else {
        // API 26 to 28 have no loadThumbnail. The legacy thumbnail API stands in.
        @Suppress("DEPRECATION")
        if (row.video) MediaStore.Video.Thumbnails.getThumbnail(ctx.contentResolver, row.id, MediaStore.Video.Thumbnails.MINI_KIND, null)
        else MediaStore.Images.Thumbnails.getThumbnail(ctx.contentResolver, row.id, MediaStore.Images.Thumbnails.MINI_KIND, null)
      } ?: return null
      val bitmap = fit(raw)
      val tmp = File(dir, "${out.name}.${UUID.randomUUID()}.tmp")
      try {
        val written = FileOutputStream(tmp).use { bitmap.compress(Bitmap.CompressFormat.JPEG, 70, it) }
        if (!written || !tmp.renameTo(out)) return null
      } finally {
        tmp.delete()
        bitmap.recycle()
      }
      ThumbPath.trim(dir, ThumbPath.THUMB_DIR_CAP_BYTES, out)
      return Uri.fromFile(out).toString()
    } catch (_: Throwable) {
      return null
    }
  }

  /**
   * The items of one bucket as media refs. Each token is a MediaStore content
   * URI, so materialize copies it as it copies a picked item. Android has no
   * iCloud, so skipICloud changes nothing. A bad id gives `[]`.
   */
  override fun albumRefs(albumId: String, skipICloud: Boolean, promise: Promise) {
    thread(name = "daak-album-refs") {
      try {
        if (!DaakAlbums.validBucketId(albumId) || albumState() == "denied") return@thread promise.resolve("[]")
        val out = JSONArray()
        for (r in DaakAlbums.refs(queryMedia(albumId))) {
          givenTokens.add(r.token)
          out.put(JSONObject().put("token", r.token).put("name", r.name).put("size", r.size ?: JSONObject.NULL))
        }
        promise.resolve(out.toString())
      } catch (_: Throwable) {
        promise.reject("E_ALBUMS", "the album could not be read")
      }
    }
  }

  /**
   * The image and video rows of MediaStore, of one bucket or of all buckets.
   * Under partial access (API 34) MediaStore gives only the allowed items.
   * The bucket id is a bound argument, never part of the SQL text.
   */
  private fun queryMedia(bucketId: String?): List<DaakAlbums.Row> {
    val bucketCol = MediaStore.Images.ImageColumns.BUCKET_ID
    val cols = arrayOf(
      MediaStore.MediaColumns._ID, bucketCol, MediaStore.Images.ImageColumns.BUCKET_DISPLAY_NAME,
      MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.DATE_ADDED)
    val where = bucketId?.let { "$bucketCol = ?" }
    val args = bucketId?.let { arrayOf(it) }
    val rows = mutableListOf<DaakAlbums.Row>()
    val sources = listOf(
      MediaStore.Images.Media.EXTERNAL_CONTENT_URI to false,
      MediaStore.Video.Media.EXTERNAL_CONTENT_URI to true)
    for ((uri, video) in sources) {
      ctx.contentResolver.query(uri, cols, where, args, null)?.use { c ->
        while (c.moveToNext()) {
          rows.add(DaakAlbums.Row(
            id = c.getLong(0),
            video = video,
            bucketId = if (c.isNull(1)) null else c.getString(1),
            bucketName = if (c.isNull(2)) null else c.getString(2),
            name = if (c.isNull(3)) null else c.getString(3),
            size = if (c.isNull(4)) null else c.getLong(4),
            added = if (c.isNull(5)) 0L else c.getLong(5)))
        }
      }
    }
    return rows
  }

  override fun consumePendingInbox(promise: Promise) = promise.resolve(ShareInbox.drainToJson(ctx))

  override fun consumeIntentSends(promise: Promise) =
    promise.resolve(ShareInbox.drainIntentSendsToJson(ctx))

  /**
   * Publishes the peer list. On Android that means the Direct Share dynamic
   * shortcuts. The parser lives in the app module (it owns the drawable), so a
   * bare TurboModule host without that class resolves without syncing instead
   * of crashing the JS call.
   */
  override fun updateShortcutTargets(devicesJson: String, promise: Promise) {
    try {
      val sync = Class.forName("dev.darshit.daak.shortcuts.DirectShareShortcuts")
        .getMethod("sync", android.content.Context::class.java, java.util.List::class.java)
      sync.invoke(null, ctx, parseDevices(devicesJson))
      promise.resolve(null)
    } catch (cnf: ClassNotFoundException) {
      promise.resolve(null)
    } catch (_: Throwable) {
      promise.reject("E_SHORTCUTS", "the share shortcuts did not update")
    }
  }

  // Returns a raw List, not List<Pair<..>>: reflection has no compile-time view
  // of the app module's Kotlin generics, so `List<Pair<String,String>>` erases
  // to List either way. Kotlin sees no unchecked cast here because the built-in
  // map already produces the exact List<Pair<String,String>> type it wants.
  private fun parseDevices(json: String): List<Pair<String, String>> {
    val arr = org.json.JSONArray(json)
    return (0 until arr.length()).map {
      val o = arr.getJSONObject(it)
      // Reflection cannot construct DirectShareShortcuts.PairedDevice without
      // compile-time knowledge of the class, so the app-side sync takes a plain
      // List<Pair<String,String>> instead. One shape, one parser, one place.
      o.getString("deviceId") to o.getString("name")
    }
  }

  override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
    if (requestCode == PICK_FOLDER) {
      val promise = folderPromise ?: return
      folderPromise = null
      val tree = if (resultCode == Activity.RESULT_OK) data?.data else null
      // Cancel starts no copy, so nothing is on disk to delete.
      if (tree == null) return promise.resolve(null)
      // The copy can take minutes. It must not block the main thread.
      thread(name = "daak-pick-folder") {
        try {
          promise.resolve(copyPickedFolder(tree).absolutePath)
        } catch (e: FolderPickError) {
          promise.reject(e.code, e.message)
        } catch (t: Throwable) {
          android.util.Log.w("DaakShare", "E_COPY: the picked folder could not be copied: ${t.javaClass.simpleName}")
          promise.reject("E_COPY", "the folder could not be copied")
        }
      }
      return
    }
    if (requestCode == PICK_MEDIA) {
      val promise = mediaPromise ?: return
      mediaPromise = null
      val uris = mutableListOf<Uri>()
      if (resultCode == Activity.RESULT_OK && data != null) {
        val clip = data.clipData
        if (clip != null) {
          // A cut list would send fewer items than the user picked, in silence.
          if (clip.itemCount > MAX_MEDIA) return promise.reject("E_TOO_MANY", "too many items; pick fewer")
          for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
        } else {
          data.data?.let { uris.add(it) }
        }
      }
      if (uris.isEmpty()) return promise.resolve("[]")
      thread(name = "daak-pick-media") {
        try {
          promise.resolve(describePicked(uris))
        } catch (_: Throwable) {
          promise.reject("E_PICK", "the media selection could not be read")
        }
      }
      return
    }
    if (requestCode != PICK) return
    val promise = pickPromise ?: return
    pickPromise = null
    val out = Arguments.createArray()
    if (resultCode == Activity.RESULT_OK && data != null) {
      val clip = data.clipData
      if (clip != null) {
        for (i in 0 until clip.itemCount) out.pushString(ShareInbox.copyToCache(ctx, clip.getItemAt(i).uri).absolutePath)
      } else {
        data.data?.let { out.pushString(ShareInbox.copyToCache(ctx, it).absolutePath) }
      }
    }
    promise.resolve(out)
  }

  override fun onNewIntent(intent: Intent) = Unit

  /**
   * Copy the picked tree into `<cacheDir>/daak-send/<uuid>/<folder name>`.
   * The copy streams file by file. No file goes into memory. Any failure
   * deletes the slot. DaakFsPathsModule.pickedCopiesRoot names the same
   * folder: keep the two equal.
   */
  private fun copyPickedFolder(tree: Uri): File {
    val rootId = DocumentsContract.getTreeDocumentId(tree)
    val name = safeName(queryName(DocumentsContract.buildDocumentUriUsingTree(tree, rootId)) ?: "folder")
    val slot = File(File(ctx.cacheDir, "daak-send"), UUID.randomUUID().toString())
    val dest = File(slot, name)
    try {
      val entries = mutableListOf<Entry>()
      listTree(tree, rootId, emptyList(), entries)
      val files = entries.filter { !it.isDir }
      if (files.isEmpty()) throw FolderPickError("EMPTY", "EMPTY")
      val needed = ceil(files.sumOf { it.size } * 1.1).toLong()
      requireSpace(needed)
      if (!dest.mkdirs()) throw IOException("could not make the copy folder")
      // listTree puts each folder before its contents, so a parent exists.
      for (entry in entries) {
        val target = entry.parts.fold(dest) { dir, part -> File(dir, part) }
        if (entry.isDir) {
          // listTree adds each folder once. A folder that exists is a second
          // folder with the same name, and the two must not merge in silence.
          if (target.exists()) throw FolderPickError("E_COPY", "two folders have the same name")
          if (!target.mkdirs()) throw IOException("could not make a folder")
          continue
        }
        // Some providers allow two items with one name. The second copy must
        // not replace the first in silence.
        if (target.exists()) throw IOException("two items have the name ${entry.parts.last()}")
        val input = ctx.contentResolver.openInputStream(entry.uri)
          ?: throw IOException("could not open ${entry.parts.last()}")
        input.use { i -> FileOutputStream(target).use { o -> i.copyTo(o) } }
      }
      return dest
    } catch (t: Throwable) {
      slot.deleteRecursively()
      throw t
    }
  }

  /** Throws NO_SPACE when the cache has less than `needed` bytes free. */
  private fun requireSpace(needed: Long) {
    if (StatFs(ctx.cacheDir.path).availableBytes < needed) {
      throw FolderPickError("NO_SPACE", "NO_SPACE:$needed")
    }
  }

  /**
   * Build the JSON text for the picked URIs: one token, one name, and one size
   * each. The size is null when the provider gives none. Nothing is copied.
   * The picker grant ends when the app stops, so each URI gets a persistable
   * grant. A failure of that call is ignored.
   */
  private fun describePicked(uris: List<Uri>): String {
    val out = JSONArray()
    for (uri in uris) {
      try {
        ctx.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
      } catch (_: Throwable) {
        // Some providers give no persistable grant. The pick still works now.
      }
      givenTokens.add(uri.toString())
      val (name, size) = queryNameAndSize(uri)
      out.put(JSONObject()
        .put("token", uri.toString())
        .put("name", name ?: "media")
        .put("size", size ?: JSONObject.NULL))
    }
    return out.toString()
  }

  /** The display name and the size of one URI. Each is null when missing. */
  private fun queryNameAndSize(uri: Uri): Pair<String?, Long?> {
    // PickerMediaColumns needs API 33. Its strings equal the OpenableColumns strings.
    val picker = isPhotoPickerAvailable(ctx) && uri.authority == MediaStore.AUTHORITY &&
      Build.VERSION.SDK_INT >= 33
    val nameCol = if (picker) MediaStore.PickerMediaColumns.DISPLAY_NAME else OpenableColumns.DISPLAY_NAME
    val sizeCol = if (picker) MediaStore.PickerMediaColumns.SIZE else OpenableColumns.SIZE
    return try {
      ctx.contentResolver.query(uri, arrayOf(nameCol, sizeCol), null, null, null)?.use { c ->
        if (!c.moveToFirst()) return@use null to null
        val name = if (c.isNull(0)) null else c.getString(0)
        val size = if (c.isNull(1)) null else c.getLong(1).takeIf { it >= 0 }
        name to size
      } ?: (null to null)
    } catch (_: Throwable) {
      null to null
    }
  }

  /**
   * A picker URI opens as a file descriptor. The Android docs name
   * MediaStore.openFileDescriptor, but API 35 has no such method. The resolver
   * call is the real one. Any other URI opens as a stream.
   */
  private fun openSource(uri: Uri): java.io.InputStream? {
    if (isPhotoPickerAvailable(ctx) && uri.authority == MediaStore.AUTHORITY) {
      val fd = ctx.contentResolver.openFileDescriptor(uri, "r") ?: return null
      return android.os.ParcelFileDescriptor.AutoCloseInputStream(fd)
    }
    return ctx.contentResolver.openInputStream(uri)
  }

  /**
   * Copy one picked item into `<cacheDir>/daak-send/<uuid>/<cleaned name>`.
   * DaakFsPathsModule.discardPickedCopy and the startup sweep use the same
   * folder. Any failure deletes the whole slot, so no partial file stays.
   */
  private fun materializeToSlot(token: String): File {
    val uri = Uri.parse(token)
    ShareInbox.requireForeignContentUri(ctx, uri)
    val (name, size) = queryNameAndSize(uri)
    // An unknown size skips the check. A full disk then fails in the copy.
    if (size != null) requireSpace(size + MATERIALIZE_MARGIN)
    val slot = File(File(ctx.cacheDir, "daak-send"), UUID.randomUUID().toString())
    try {
      if (!slot.mkdirs()) throw IOException("could not make the copy folder")
      val out = File(slot, ShareInbox.safeLeaf(name ?: "media"))
      // E_SOURCE_GONE comes only from the source: open and read.
      val input = try {
        openSource(uri) ?: throw FileNotFoundException("no stream")
      } catch (e: SecurityException) {
        throw FolderPickError("E_SOURCE_GONE", "E_SOURCE_GONE")
      } catch (e: FileNotFoundException) {
        throw FolderPickError("E_SOURCE_GONE", "E_SOURCE_GONE")
      }
      input.use { i ->
        FileOutputStream(out).use { o ->
          val buffer = ByteArray(64 * 1024)
          var total = 0L
          var sinceCheck = 0L
          while (true) {
            val n = try {
              i.read(buffer)
            } catch (e: SecurityException) {
              throw FolderPickError("E_SOURCE_GONE", "E_SOURCE_GONE")
            } catch (e: IOException) {
              throw FolderPickError("E_SOURCE_GONE", "E_SOURCE_GONE")
            }
            if (n < 0) break
            try {
              o.write(buffer, 0, n)
            } catch (e: IOException) {
              throw writeFailure(e, size)
            }
            total += n
            if (size != null) {
              if (total > size + MATERIALIZE_MARGIN) throw FolderPickError("E_MATERIALIZE", "E_MATERIALIZE")
            } else {
              sinceCheck += n
              if (sinceCheck >= 64L * 1024 * 1024) {
                requireSpace(MATERIALIZE_MARGIN)
                sinceCheck = 0L
              }
            }
          }
        }
      }
      return out
    } catch (t: Throwable) {
      slot.deleteRecursively()
      throw t
    }
  }

  /** A failed write of the local copy. A full disk is NO_SPACE. Any other cause is E_MATERIALIZE. */
  private fun writeFailure(e: IOException, size: Long?): FolderPickError {
    val full = (e.cause as? ErrnoException)?.errno == OsConstants.ENOSPC ||
      e.message?.contains("ENOSPC") == true
    val needed = (size ?: 0L) + MATERIALIZE_MARGIN
    return if (full) {
      FolderPickError("NO_SPACE", "NO_SPACE:$needed")
    } else {
      FolderPickError("E_MATERIALIZE", "E_MATERIALIZE")
    }
  }

  /**
   * List every folder and file below the tree document `parentId`. Hidden
   * files are included. SAF has no symlink type, so no symlink can occur. An
   * unreadable folder throws, so a copy never misses files in silence.
   *
   * The iOS iCloud placeholder rule has no Android equivalent. A cloud
   * provider gives the bytes through openInputStream, or that call fails and
   * the copy fails.
   */
  private fun listTree(tree: Uri, parentId: String, parts: List<String>, out: MutableList<Entry>) {
    val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId)
    val columns = arrayOf(
      Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE)
    val found: List<Entry> = ctx.contentResolver.query(children, columns, null, null, null)?.use { c ->
      buildList<Entry> {
        while (c.moveToNext()) {
          val id = c.getString(0)
          add(Entry(
            uri = DocumentsContract.buildDocumentUriUsingTree(tree, id),
            id = id,
            parts = parts + safeName(c.getString(1) ?: ""),
            isDir = c.getString(2) == Document.MIME_TYPE_DIR,
            // A provider can omit the size. The space check then counts 0.
            size = if (c.isNull(3)) 0L else c.getLong(3)))
        }
      }
    } ?: throw IOException("could not list a folder in the tree")
    for (entry in found) {
      out.add(entry)
      if (entry.isDir) listTree(tree, entry.id, entry.parts, out)
    }
  }

  /** The display name of one document, or null when the provider gives none. */
  private fun queryName(doc: Uri): String? =
    ctx.contentResolver.query(doc, arrayOf(Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { c ->
      if (c.moveToFirst()) c.getString(0) else null
    }

  /**
   * A display name comes from the provider. It must be one path part, or the
   * copy can write outside the slot. A bad name stops the whole copy.
   */
  private fun safeName(name: String): String {
    if (name.isEmpty() || name == "." || name == ".." || name.contains('/') || name.contains('\u0000')) {
      throw IOException("the folder holds an item with a name that is not valid")
    }
    return name
  }

  private fun uriFor(path: String): Uri =
    if (path.startsWith("content://")) {
      // The download-folder move recorded a SAF document URI, and the app holds
      // the persisted tree grant. FileProvider cannot build a URI for a path
      // that is not a file: it THROWS, present() rejects, and the JS share verb
      // swallows the rejection, so the Share button looks dead. Pass the URI
      // through and let the intent's read flag grant it to the receiver.
      Uri.parse(path)
    } else {
      FileProvider.getUriForFile(ctx, ctx.packageName + ".fileprovider", File(path))
    }

  override fun addListener(eventName: String) = Unit
  override fun removeListeners(count: Double) = Unit
}
