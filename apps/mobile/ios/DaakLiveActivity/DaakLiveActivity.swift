import ActivityKit
import SwiftUI
import WidgetKit

/// The widget extension of the transfer Live Activity.
///
/// The release `.ipa` does not embed this extension: `DAAK_EMBED_PAID_TARGETS`
/// is NO. The target still compiles in every `Daak` build. See AGENTS.md
/// "Full iOS support".
@main
struct DaakLiveActivityBundle: WidgetBundle {
  var body: some Widget {
    DaakTransferLiveActivity()
  }
}

/// The card shows the generic title, a progress bar, the percent, and the
/// file count (or the transfer count when the feed has no file count). It
/// shows no file name, no device name, and no thumbnail: the content state
/// has none (see DaakTransferAttributes.swift).
struct DaakTransferLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: DaakTransferAttributes.self) { context in
      LockScreenCard(state: context.state)
        .padding(16)
    } dynamicIsland: { context in
      let state = context.state
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          Image(systemName: icon(state))
        }
        DynamicIslandExpandedRegion(.trailing) {
          Text("\(state.percent)%").monospacedDigit()
        }
        DynamicIslandExpandedRegion(.center) {
          Text(title(state)).font(.headline)
        }
        DynamicIslandExpandedRegion(.bottom) {
          VStack(alignment: .leading, spacing: 4) {
            ProgressView(value: fraction(state))
            if let count = count(state) {
              Text(count).font(.caption).foregroundStyle(.secondary)
            }
          }
        }
      } compactLeading: {
        Image(systemName: icon(state))
      } compactTrailing: {
        Text("\(state.percent)%").monospacedDigit()
      } minimal: {
        Image(systemName: icon(state))
      }
    }
  }
}

private struct LockScreenCard: View {
  let state: DaakTransferAttributes.ContentState

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Image(systemName: icon(state))
        Text(title(state)).font(.headline)
        Spacer()
        Text("\(state.percent)%").font(.headline).monospacedDigit()
      }
      ProgressView(value: fraction(state))
      if let count = count(state) {
        Text(count).font(.caption).foregroundStyle(.secondary)
      }
    }
  }
}

private func title(_ s: DaakTransferAttributes.ContentState) -> String {
  s.title ?? DaakTransferTitle.title(sending: s.sending, receiving: s.receiving) ?? DaakTransferTitle.sending
}

private func icon(_ s: DaakTransferAttributes.ContentState) -> String {
  if s.sending && s.receiving { return "arrow.up.arrow.down" }
  return s.receiving ? "arrow.down" : "arrow.up"
}

private func fraction(_ s: DaakTransferAttributes.ContentState) -> Double {
  Double(min(max(s.percent, 0), 100)) / 100
}

/// The file count. With no file count the card shows the transfer count. With
/// 0 transfers the card shows no count line.
private func count(_ s: DaakTransferAttributes.ContentState) -> String? {
  switch s.itemCount {
  case ..<1: break
  case 1: return "1 file"
  default: return "\(s.itemCount) files"
  }
  switch s.transferCount {
  case ..<1: return nil
  case 1: return "1 transfer"
  default: return "\(s.transferCount) transfers"
  }
}
