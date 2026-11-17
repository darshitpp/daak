import ActivityKit
import Foundation

/// The Live Activity data of a running transfer.
///
/// THREE targets compile this ONE file: `Daak` (the app starts the activity),
/// `DaakLiveActivity` (the widget draws it), and `DaakTests`. ActivityKit finds
/// the widget for an activity by this type, so the app and the widget must
/// share the file. No App Group is necessary.
///
/// PRIVACY (plan "Security rules", Notifications): the lock screen shows no
/// file name, no device name, and no thumbnail by default. This type has NO
/// field for a name or a thumbnail. Do not add one. A setting that shows names
/// on the lock screen is a later task, and it must change this rule first.
@available(iOS 16.1, *)
struct DaakTransferAttributes: ActivityAttributes {
  enum Direction: String, Codable, Hashable {
    case sending
    case receiving
    case both
  }

  struct ContentState: Codable, Hashable {
    /// The percent of all running transfers, from 0 to 100.
    var percent: Int
    /// The number of transfers since the activity started, also the transfers
    /// that ended. The widget shows it when `itemCount` is 0.
    var transferCount: Int
    /// The number of file items of the transfers since the activity started.
    /// Text items do not count. A feed with no count gives 0.
    var itemCount: Int
    var sending: Bool
    var receiving: Bool
    /// One of the 3 generic titles of `DaakTransferTitle`. Never a name.
    var title: String?
  }

  /// The direction when the activity starts. `ContentState` holds the
  /// direction now.
  var direction: Direction
}

/// The generic title of a transfer.
///
/// This mirrors `titleFor` in packages/platform/src/notifyTitle.ts and
/// `NotifyTitle` in modules/rn-bgsched (Kotlin). The 3 strings must stay equal.
enum DaakTransferTitle {
  static let sending = "Sending"
  static let receiving = "Receiving"
  static let both = "Sending and receiving"

  static func title(sending: Bool, receiving: Bool) -> String? {
    if sending && receiving { return both }
    if sending { return Self.sending }
    if receiving { return Self.receiving }
    return nil
  }
}
