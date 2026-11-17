import CryptoKit
import Foundation

/// Resolves a RELATIVE path inside one directory, or gives nil.
///
/// The notification content extension reads the thumbnail path from the App
/// Group, so the path is not trusted. The app writer uses the same check on its
/// own thumbnail cache. Rules (the plan "Security rules", Paths):
/// - the path is relative, not empty, and has no `..` part and no NUL;
/// - the last part is not a symlink (`lstat`);
/// - after `realpath` the file is still below the directory;
/// - it is a regular file of 1 byte to 512 KiB.
struct ThumbPathValidator {
  static let maxBytes: Int64 = 512 * 1024
  let dir: URL

  func resolve(_ relative: String) -> URL? {
    guard !relative.isEmpty,
          !relative.hasPrefix("/"),
          !relative.hasPrefix("~"),
          !relative.contains("\0"),
          !relative.split(separator: "/", omittingEmptySubsequences: false).contains(where: { $0 == ".." }),
          let root = Self.realPath(dir.path)
    else { return nil }
    let candidate = root + "/" + relative
    var st = stat()
    // lstat does not follow a symlink in the last part. A symlink is not S_IFREG.
    guard lstat(candidate, &st) == 0,
          (st.st_mode & S_IFMT) == S_IFREG,
          st.st_size > 0, Int64(st.st_size) <= Self.maxBytes,
          // A symlinked directory in the middle can leave the root.
          let real = Self.realPath(candidate),
          real.hasPrefix(root.hasSuffix("/") ? root : root + "/")
    else { return nil }
    return URL(fileURLWithPath: real)
  }

  /// realpath(3) of an existing path, or nil.
  static func realPath(_ path: String) -> String? {
    guard let buf = realpath(path, nil) else { return nil }
    defer { free(buf) }
    return String(cString: buf)
  }
}

/// The JSON file `thumb.json` in the App Group:
/// `{ "path": "<relative path>", "title": "<generic title>" }`. Nothing else.
enum NotificationThumbFile {
  static let defaultTitle = "Daak"
  /// The only titles that the App Group may hold. Any other title becomes
  /// `defaultTitle`, so a file name or a device name never reaches it.
  static let genericTitles: Set<String> = ["Daak", "Received"]

  static func genericTitle(_ title: String) -> String {
    genericTitles.contains(title) ? title : defaultTitle
  }

  /// The name of the copy for one notification: the first 32 hex digits of
  /// SHA-256 over the notification id, then `.jpg`. The name holds no part of
  /// the id. Task 3.
  static func copyName(for id: String) -> String {
    let digest = SHA256.hash(data: Data(id.utf8))
    return String(digest.map { String(format: "%02x", $0) }.joined().prefix(32)) + ".jpg"
  }

  /// `path` when it is the copy of the notification `id`, else nil. A later
  /// notification replaces the copy, so an older one shows no picture and
  /// never the picture of another notification.
  static func picturePath(_ path: String, for id: String) -> String? {
    path == copyName(for: id) ? path : nil
  }

  static func encode(path: String, title: String) -> Data? {
    try? JSONSerialization.data(
      withJSONObject: ["path": path, "title": genericTitle(title)], options: [.sortedKeys])
  }

  /// Reads ONLY the path and the title. The title is checked again here.
  static func decode(_ data: Data) -> (path: String, title: String)? {
    guard let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let path = dict["path"] as? String
    else { return nil }
    return (path, genericTitle(dict["title"] as? String ?? defaultTitle))
  }
}
