import ActivityKit
import Foundation
import SwiftUI
import WidgetKit

@main
struct AgentRunLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgentRunActivityAttributes.self) { context in
            HStack(spacing: 13) {
                Image(systemName: "sparkles")
                    .font(.title2)
                    .frame(width: 42, height: 42)
                    .background(.quaternary, in: .circle)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Agent run").font(.headline)
                    Text(statusTitle(context)).font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                statusIcon(context).foregroundStyle(.secondary).accessibilityHidden(true)
            }
            .padding(16)
            .widgetURL(context.attributes.url)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label("Agent run", systemImage: "sparkles").font(.headline)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    Label {
                        Text(statusTitle(context))
                    } icon: {
                        Image(systemName: statusSymbol(context))
                    }
                        .font(.subheadline)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                Image(systemName: "sparkles").accessibilityHidden(true)
            } compactTrailing: {
                statusIcon(context)
            } minimal: {
                statusIcon(context)
            }
            .widgetURL(context.attributes.url)
        }
    }

    private func statusTitle(_ context: ActivityViewContext<AgentRunActivityAttributes>) -> LocalizedStringResource {
        context.isStale ? "Waiting for a status update" : context.state.phase.title
    }

    private func statusSymbol(_ context: ActivityViewContext<AgentRunActivityAttributes>) -> String {
        context.isStale ? "clock.badge.exclamationmark" : context.state.phase.symbol
    }

    private func statusIcon(_ context: ActivityViewContext<AgentRunActivityAttributes>) -> some View {
        Image(systemName: statusSymbol(context)).accessibilityLabel(Text(statusTitle(context)))
    }
}
