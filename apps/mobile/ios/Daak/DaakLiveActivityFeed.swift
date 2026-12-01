import ActivityKit
import Foundation

/// Feeds the transfer Live Activity from the rn-bgsched TurboModule.
///
/// The JS calls are the Android foreground-service calls. No new JS API exists:
///  - `startForegroundSync(title)` starts the activity, or changes its title;
///  - `updateForegroundSync(transferId, deviceName, fileName, done, total,
///    itemCount)` feeds the progress and the file count. DaakBgSched.swift
///    drops both names before the post;
///  - `finishForegroundSync(transferId)` removes the file count of a transfer
///    that ended;
///  - `stopForegroundSync()` ends the activity.
///
/// The pod cannot import the app target, so DaakBgSched posts
/// `DaakLiveActivityFeed.name` and this class observes it. The gate runs on
/// the main queue only.
///
/// The activity updates only while the app runs. The app is LAN-only and uses
/// no push, so the request uses `pushType: nil`.
@objc final class DaakLiveActivityFeed: NSObject {
  /// The same string is in modules/rn-bgsched/ios/DaakBgSched.swift.
  static let name = Notification.Name("dev.darshit.daak.liveActivity")

  private static var gate: AnyObject?
  private static var token: NSObjectProtocol?

  /// AppDelegate calls this at launch. Before iOS 16.2 it does nothing.
  @objc static func install() {
    guard #available(iOS 16.2, *), token == nil else { return }
    let starter = SystemActivityStarter()
    let gate = LiveActivityGate(starter: starter)
    self.gate = gate
    // An activity from an earlier launch shows old progress. End it.
    if ActivityAuthorizationInfo().areActivitiesEnabled { starter.endAll() }
    token = NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { note in
      let info = note.userInfo ?? [:]
      DispatchQueue.main.async {
        switch info["op"] as? String {
        case "start":
          gate.start(title: info["title"] as? String ?? "")
        case "update":
          gate.update(transferId: info["transferId"] as? String ?? "",
                      bytesDone: info["bytesDone"] as? Double ?? 0,
                      bytesTotal: info["bytesTotal"] as? Double ?? 0,
                      itemCount: LiveActivityGate.itemCount(from: info))
        case "finish":
          gate.finish(transferId: info["transferId"] as? String ?? "")
        case "stop":
          gate.end()
        default:
          break
        }
      }
    }
  }
}

/// The real ActivityKit calls. It holds at most one activity.
@available(iOS 16.2, *)
final class SystemActivityStarter: ActivityStarter {
  private var activity: Activity<DaakTransferAttributes>?

  func endAll() {
    for stale in Activity<DaakTransferAttributes>.activities {
      Task { await stale.end(nil, dismissalPolicy: .immediate) }
    }
  }

  /// Throws when the app embeds no widget extension (the release `.ipa`).
  func request(direction: DaakTransferAttributes.Direction,
               state: DaakTransferAttributes.ContentState) throws {
    activity = try Activity.request(
      attributes: DaakTransferAttributes(direction: direction),
      content: ActivityContent(state: state, staleDate: nil),
      pushType: nil)
  }

  func update(_ state: DaakTransferAttributes.ContentState) {
    guard let activity else { return }
    Task { await activity.update(ActivityContent(state: state, staleDate: nil)) }
  }

  func end(_ state: DaakTransferAttributes.ContentState) {
    guard let activity else { return }
    self.activity = nil
    Task { await activity.end(ActivityContent(state: state, staleDate: nil), dismissalPolicy: .immediate) }
  }
}
