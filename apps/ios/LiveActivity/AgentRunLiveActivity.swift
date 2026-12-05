import ActivityKit
import Foundation
import SwiftUI
import WidgetKit

@main
struct AgentRunLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgentRunActivityAttributes.self) { context in
            let phase = presentation(context)
            describePhase(phase) {
                HStack(spacing: 13) {
                    phaseGlyph(phase)
                        .font(.title3.weight(.semibold))
                        .frame(width: 44, height: 44)
                        .background(phase.tint.opacity(0.16), in: .rect(cornerRadius: 14))
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Agent run")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color.white.opacity(0.68))
                        phaseTitle(phase)
                            .font(.headline)
                            .foregroundStyle(.white)
                    }
                    Spacer(minLength: 0)
                }
            }
            .padding(16)
            .activityBackgroundTint(Color(red: 0.09, green: 0.10, blue: 0.17))
            .activitySystemActionForegroundColor(.white)
            .widgetURL(context.attributes.url)
        } dynamicIsland: { context in
            let phase = presentation(context)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label("Agent run", systemImage: "sparkles")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.76))
                        .accessibilityHidden(true)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    phaseGlyph(phase)
                        .font(.headline)
                        .accessibilityHidden(true)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    describePhase(phase) {
                        phaseTitle(phase)
                            .font(.headline)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.top, 3)
                }
            } compactLeading: {
                Image(systemName: "sparkles")
                    .foregroundStyle(Color(red: 0.77, green: 0.76, blue: 1))
                    .accessibilityHidden(true)
            } compactTrailing: {
                describePhase(phase) {
                    phaseGlyph(phase).font(.body.weight(.semibold))
                }
            } minimal: {
                describePhase(phase) {
                    phaseGlyph(phase).font(.body.weight(.semibold))
                }
            }
            .keylineTint(phase.tint.opacity(0.7))
            .widgetURL(context.attributes.url)
        }
    }

    private func presentation(_ context: ActivityViewContext<AgentRunActivityAttributes>) -> Phase {
        Phase(state: context.state.phase, isStale: context.isStale)
    }

    private func phaseTitle(_ phase: Phase) -> some View {
        Text(phase.presentation.title)
            .modifier(PhaseContentTransition(transition: .opacity))
            .fixedSize(horizontal: false, vertical: true)
    }

    private func phaseGlyph(_ phase: Phase) -> some View {
        Image(systemName: phase.presentation.symbol)
            .foregroundStyle(phase.tint)
            .modifier(PhaseContentTransition(transition: .symbolEffect(.replace)))
    }

    private func describePhase(_ phase: Phase, content: () -> some View) -> some View {
        content()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("Agent run"))
            .accessibilityValue(Text(phase.presentation.title))
    }

    private struct Phase {
        let presentation: AgentRunActivityPresentation
        let tint: Color

        init(state: AgentRunPhase, isStale: Bool) {
            presentation = .init(phase: state, isStale: isStale)
            if isStale {
                tint = Color(red: 0.72, green: 0.74, blue: 0.84)
            } else {
                tint = switch state {
                case .running, .verifying: Color(red: 0.74, green: 0.72, blue: 1)
                case .waitingForInput, .blocked: Color(red: 1, green: 0.81, blue: 0.49)
                case .failed: Color(red: 1, green: 0.59, blue: 0.64)
                case .completed: Color(red: 0.62, green: 0.91, blue: 0.77)
                default: Color(red: 0.72, green: 0.74, blue: 0.84)
                }
            }
        }
    }
}

private struct PhaseContentTransition: ViewModifier {
    @Environment(\.isLuminanceReduced) private var luminanceReduced
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let transition: ContentTransition

    func body(content: Content) -> some View {
        content.contentTransition(reduceMotion || luminanceReduced ? .identity : transition)
    }
}
