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
/// count. It shows no file name, no device name, and no thumbnail: the
/// content state has none (see DaakTransferAttributes.swift).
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
            Text(count(state)).font(.caption).foregroundStyle(.secondary)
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
      Text(count(state)).font(.caption).foregroundStyle(.secondary)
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

private func count(_ s: DaakTransferAttributes.ContentState) -> String {
  s.fileCount == 1 ? "1 file" : "\(s.fileCount) files"
}
