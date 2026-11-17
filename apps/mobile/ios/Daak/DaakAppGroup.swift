import Foundation

/// The App Group names. ONE file. The app, the share extension, the
/// notification content extension, and DaakTests compile this file.
///
/// A free Apple team grants no App Group. With DAAK_EMBED_PAID_TARGETS = NO a
/// device build requests none, so `containerURL()` returns nil. Each caller
/// must treat nil as "feature off": no crash, no other path, no log.
///
/// Privacy rule: the `notification-content/` directory of the App Group holds
/// ONLY a thumbnail and a generic title for a notification. It holds no file
/// name, no device name, no key, no database, and no identity. The other
/// directories (`share-inbox/`, `notify/pending-action.json`) have their own
/// rules.
enum DaakAppGroup {
  static let identifier = "group.dev.darshit.daak"
  /// The share extension writes shared files and text here.
  static let shareInboxDir = "share-inbox"
  /// The app writes the thumbnail and `thumbName` here. The notification
  /// content extension reads them.
  static let notificationContentDir = "notification-content"
  /// The JSON file: `{ "path": "<relative path>", "title": "<generic title>" }`.
  static let thumbName = "thumb.json"

  /// The App Group container, or nil when the build has no App Group.
  static func containerURL() -> URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)
  }
}
