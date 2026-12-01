import ActivityKit
import Foundation

/// The ActivityKit calls of the gate. `SystemActivityStarter` in
/// DaakLiveActivityFeed.swift is the real one. A test gives a fake, so it runs
/// with no ActivityKit request.
@available(iOS 16.2, *)
protocol ActivityStarter: AnyObject {
  /// Ends every Daak activity, also one from an earlier launch.
  func endAll()
  /// Throws when the system refuses, for example when no widget extension is
  /// embedded (the release `.ipa`).
  func request(direction: DaakTransferAttributes.Direction,
               state: DaakTransferAttributes.ContentState) throws
  func update(_ state: DaakTransferAttributes.ContentState)
  func end(_ state: DaakTransferAttributes.ContentState)
}

/// Passes at most one update for each interval. The caller gives the clock.
/// The Kotlin `NotifyThrottle` in modules/rn-bgsched does the same.
struct LiveActivityThrottle {
  var interval: TimeInterval = 1
  private var last: TimeInterval?

  mutating func pass(_ now: TimeInterval) -> Bool {
    if let last, now - last < interval { return false }
    last = now
    return true
  }
}

/// The ONE owner of the transfer Live Activity.
///
/// Rules:
///  - `areActivitiesEnabled` is the only runtime guard. When it is false,
///    `start` does nothing.
///  - At most one activity at a time. A second `start` changes the title of
///    the running activity.
///  - `start` ends a stale activity from an earlier launch before the request.
///  - `update` passes at most once a second.
///  - `finish` removes the file count of one transfer.
///  - A request that throws leaves the gate off. It logs nothing.
///  - The content state holds no name: see DaakTransferAttributes.swift.
///
/// Call it from the main queue only.
@available(iOS 16.2, *)
final class LiveActivityGate {
  typealias State = DaakTransferAttributes.ContentState

  private let starter: ActivityStarter
  private let areActivitiesEnabled: () -> Bool
  private let now: () -> TimeInterval
  private var throttle = LiveActivityThrottle()
  private var running = false
  private var sending = false
  private var receiving = false
  private var bytes: [String: (done: Double, total: Double)] = [:]
  /// The file count of each transfer since the activity started.
  private var items: [String: Int] = [:]

  init(starter: ActivityStarter,
       areActivitiesEnabled: @escaping () -> Bool = { ActivityAuthorizationInfo().areActivitiesEnabled },
       now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
    self.starter = starter
    self.areActivitiesEnabled = areActivitiesEnabled
    self.now = now
  }

  /// `title` is a title of `titleFor` (packages/platform/src/notifyTitle.ts).
  func start(title: String) {
    (sending, receiving) = Self.direction(of: title)
    if running {
      starter.update(state())
      return
    }
    guard areActivitiesEnabled() else { return }
    starter.endAll()
    bytes = [:]
    items = [:]
    throttle = LiveActivityThrottle()
    let direction: DaakTransferAttributes.Direction =
      sending && receiving ? .both : (receiving ? .receiving : .sending)
    do {
      try starter.request(direction: direction, state: state())
      running = true
    } catch {
      // No log: the gate stays off. A build with no widget extension gets here.
    }
  }

  /// `itemCount` is the number of file items of the transfer. A feed with no
  /// count gives 0, and the widget then shows the transfer count.
  func update(transferId: String, bytesDone: Double, bytesTotal: Double, itemCount: Int = 0) {
    guard running else { return }
    bytes[transferId] = (max(0, bytesDone), max(0, bytesTotal))
    items[transferId] = max(0, itemCount)
    guard throttle.pass(now()) else { return }
    starter.update(state())
  }

  /// One transfer ended. Its file count leaves the sum. Its bytes stay, so the
  /// percent does not change. An unknown id or a second call does nothing.
  /// The change is shown at once: a transfer ends one time only.
  func finish(transferId: String) {
    guard running, items.removeValue(forKey: transferId) != nil else { return }
    starter.update(state())
  }

  func end() {
    guard running else { return }
    running = false
    starter.end(state())
    bytes = [:]
    items = [:]
  }

  /// The file count of one feed post. A missing or invalid value gives 0.
  static func itemCount(from info: [AnyHashable: Any]) -> Int {
    max(0, info["itemCount"] as? Int ?? 0)
  }

  private func state() -> State {
    let done = bytes.values.reduce(0) { $0 + $1.done }
    let total = bytes.values.reduce(0) { $0 + $1.total }
    let percent = total > 0 ? Int(min(100, done * 100 / total)) : 0
    return State(percent: percent,
                 transferCount: bytes.count,
                 itemCount: items.values.reduce(0, +),
                 sending: sending,
                 receiving: receiving,
                 title: DaakTransferTitle.title(sending: sending, receiving: receiving))
  }

  /// An unknown title counts as a send, like a failed direction lookup in
  /// `createTransferTitle`.
  private static func direction(of title: String) -> (sending: Bool, receiving: Bool) {
    switch title {
    case DaakTransferTitle.both: return (true, true)
    case DaakTransferTitle.receiving: return (false, true)
    default: return (true, false)
    }
  }
}
