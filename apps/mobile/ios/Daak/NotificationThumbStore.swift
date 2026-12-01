import Foundation

/// The app side of the notification content extension. It copies one app
/// thumbnail into the App Group and writes `thumb.json` next to it.
///
/// Always on (Task 3, user ruling): no setting exists. The JS host puts the
/// thumbnail path in the payload of a received notification. The DaakNotify
/// pod posts `notificationName` before it adds the request, and `install()`
/// observes it. The pod cannot import the app target.
///
/// The App Group holds ONLY the copy and `{ "path", "title" }` with a generic
/// title. No file name, no device name. The copy name is a hash of the
/// notification id (`NotificationThumbFile.copyName`), so the extension shows
/// the picture only for its own notification.
///
/// Lock rule (Task 3 ruling): both files use the file protection
/// `completeUnlessOpen`. A locked device cannot open them, so the extension
/// shows no picture on a locked screen.
///
/// A nil container (no App Group in this build) means "feature off": the store
/// writes nothing and logs nothing.
enum NotificationThumbStore {
  /// The same string is in modules/rn-notify/ios/DaakNotify.swift.
  static let notificationName = Notification.Name("dev.darshit.daak.notificationThumb")
  /// The startup sweep deletes a thumbnail older than this.
  static let maxAge: TimeInterval = 24 * 60 * 60
  static let writeOptions: Data.WritingOptions = [.atomic, .completeFileProtectionUnlessOpen]

  private static var token: NSObjectProtocol?

  /// The app thumbnail cache: `<caches>/thumbs` (DaakThumb in modules/rn-share).
  static func defaultThumbsDir() -> URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("thumbs", isDirectory: true)
  }

  /// At launch: the sweep, then the observer. Idempotent.
  static func install() {
    sweep()
    guard token == nil else { return }
    // queue nil: the handler runs on the posting thread, before the pod adds
    // the notification request.
    token = NotificationCenter.default.addObserver(
      forName: notificationName, object: nil, queue: nil
    ) { note in
      handle(note.userInfo ?? [:])
    }
  }

  /// `info` is `{ "id": <notification id>, "path": <thumbnail> }`.
  @discardableResult
  static func handle(_ info: [AnyHashable: Any],
                     container: URL? = DaakAppGroup.containerURL(),
                     thumbsDir: URL = defaultThumbsDir()) -> Bool {
    guard let id = info["id"] as? String, !id.isEmpty,
          let path = info["path"] as? String, !path.isEmpty
    else { return false }
    return write(thumbPath: path, notificationId: id, title: "Received",
                 container: container, thumbsDir: thumbsDir)
  }

  /// `thumbPath` is a path or a `file://` URL of a file directly in
  /// `thumbsDir`. Returns true when the copy and the JSON are written. The copy
  /// of an earlier notification is deleted first: one copy at a time.
  @discardableResult
  static func write(thumbPath: String, notificationId: String, title: String,
                    container: URL? = DaakAppGroup.containerURL(),
                    thumbsDir: URL = defaultThumbsDir()) -> Bool {
    guard let container else { return false }
    let source = thumbPath.hasPrefix("file://")
      ? URL(string: thumbPath)
      : URL(fileURLWithPath: thumbPath)
    let copyName = NotificationThumbFile.copyName(for: notificationId)
    guard let source, source.isFileURL,
          let root = ThumbPathValidator.realPath(thumbsDir.path),
          let parent = ThumbPathValidator.realPath(source.deletingLastPathComponent().path),
          parent == root,
          let file = ThumbPathValidator(dir: thumbsDir).resolve(source.lastPathComponent),
          let bytes = try? Data(contentsOf: file),
          let json = NotificationThumbFile.encode(path: copyName, title: title)
    else { return false }
    clear(container: container)
    let dir = container.appendingPathComponent(DaakAppGroup.notificationContentDir, isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      try bytes.write(to: dir.appendingPathComponent(copyName), options: writeOptions)
      try json.write(to: dir.appendingPathComponent(DaakAppGroup.thumbName), options: writeOptions)
      return true
    } catch {
      clear(container: container)
      return false
    }
  }

  /// Removes `thumb.json` and every `.jpg` copy. A nil container does nothing.
  static func clear(container: URL? = DaakAppGroup.containerURL()) {
    guard let container else { return }
    let fm = FileManager.default
    let dir = container.appendingPathComponent(DaakAppGroup.notificationContentDir, isDirectory: true)
    try? fm.removeItem(at: dir.appendingPathComponent(DaakAppGroup.thumbName))
    for name in (try? fm.contentsOfDirectory(atPath: dir.path)) ?? [] where name.hasSuffix(".jpg") {
      try? fm.removeItem(at: dir.appendingPathComponent(name))
    }
  }

  /// Clears the store when `thumb.json` is older than 1 day at `now`.
  static func sweep(now: Date = Date(), container: URL? = DaakAppGroup.containerURL()) {
    guard let container else { return }
    let json = container
      .appendingPathComponent(DaakAppGroup.notificationContentDir, isDirectory: true)
      .appendingPathComponent(DaakAppGroup.thumbName)
    guard let mtime = (try? FileManager.default.attributesOfItem(atPath: json.path))?[.modificationDate] as? Date,
          now.timeIntervalSince(mtime) > maxAge
    else { return }
    clear(container: container)
  }
}
