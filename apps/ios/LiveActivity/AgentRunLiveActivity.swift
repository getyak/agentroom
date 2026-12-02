import ActivityKit
import Foundation
import SwiftUI
import WidgetKit

@main
struct AgentRunLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgentRunActivityAttributes.self) { context in
            let presentation = AgentRunActivityPresentation(phase: context.state.phase, isStale: context.isStale)
            describePhase(presentation) {
                HStack(spacing: 12) {
                    Image(systemName: "sparkles")
                        .font(.title3)
                        .frame(width: 40, height: 40)
                        .background(.quaternary, in: .circle)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Agent run")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                        Text(presentation.title)
                            .font(.headline)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: presentation.symbol)
                        .font(.title3.weight(.semibold))
                }
            }
            .padding(16)
            .widgetURL(context.attributes.url)
        } dynamicIsland: { context in
            let presentation = AgentRunActivityPresentation(phase: context.state.phase, isStale: context.isStale)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label("Agent run", systemImage: "sparkles")
                        .font(.caption.weight(.medium))
                        .accessibilityHidden(true)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    phaseGlyph(presentation).accessibilityHidden(true)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    describePhase(presentation) {
                        Text(presentation.title)
                            .font(.headline)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } compactLeading: {
                Image(systemName: "sparkles").accessibilityHidden(true)
            } compactTrailing: {
                describePhase(presentation) { phaseGlyph(presentation) }
            } minimal: {
                describePhase(presentation) { phaseGlyph(presentation) }
            }
            .widgetURL(context.attributes.url)
        }
    }

    private func phaseGlyph(_ presentation: AgentRunActivityPresentation) -> some View {
        Image(systemName: presentation.symbol).font(.body.weight(.semibold))
    }

    private func describePhase(_ presentation: AgentRunActivityPresentation, content: () -> some View) -> some View {
        content()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("Agent run"))
            .accessibilityValue(Text(presentation.title))
    }
}
