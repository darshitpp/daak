import Foundation

/// The app side of the notification content extension. It copies one app
/// thumbnail into the App Group and writes `thumb.json` next to it.
///
/// OFF by default. No user setting and no JavaScript call turns it on yet (a
/// deferred ruling of Task 13c). The plan rule: a lock screen shows no
/// thumbnail unless a setting allows it, and the default is off.
///
/// The App Group holds ONLY the copy (fixed name `thumb.jpg`) and
/// `{ "path", "title" }` with a generic title. No file name, no device name.
/// A nil container (no App Group in this build) means "feature off": the store
/// writes nothing and logs nothing.
enum NotificationThumbStore {
  static var enabled = false
  static let copyName = "thumb.jpg"

  /// The app thumbnail cache: `<caches>/thumbs` (DaakThumb in modules/rn-share).
  static func defaultThumbsDir() -> URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("thumbs", isDirectory: true)
  }

  /// `thumbPath` is a path or a `file://` URL of a file directly in
  /// `thumbsDir`. Returns true when the copy and the JSON are written.
  @discardableResult
  static func write(thumbPath: String, title: String,
                    container: URL? = DaakAppGroup.containerURL(),
                    thumbsDir: URL = defaultThumbsDir()) -> Bool {
    guard enabled, let container else { return false }
    let source = thumbPath.hasPrefix("file://")
      ? URL(string: thumbPath)
      : URL(fileURLWithPath: thumbPath)
    guard let source, source.isFileURL,
          let root = ThumbPathValidator.realPath(thumbsDir.path),
          let parent = ThumbPathValidator.realPath(source.deletingLastPathComponent().path),
          parent == root,
          let file = ThumbPathValidator(dir: thumbsDir).resolve(source.lastPathComponent),
          let bytes = try? Data(contentsOf: file),
          let json = NotificationThumbFile.encode(path: copyName, title: title)
    else { return false }
    let dir = container.appendingPathComponent(DaakAppGroup.notificationContentDir, isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      try bytes.write(to: dir.appendingPathComponent(copyName), options: .atomic)
      try json.write(to: dir.appendingPathComponent(DaakAppGroup.thumbName), options: .atomic)
      return true
    } catch {
      clear(container: container)
      return false
    }
  }

  /// Removes `thumb.json` and the copy. A nil container does nothing.
  static func clear(container: URL? = DaakAppGroup.containerURL()) {
    guard let container else { return }
    let dir = container.appendingPathComponent(DaakAppGroup.notificationContentDir, isDirectory: true)
    try? FileManager.default.removeItem(at: dir.appendingPathComponent(DaakAppGroup.thumbName))
    try? FileManager.default.removeItem(at: dir.appendingPathComponent(copyName))
  }
}
