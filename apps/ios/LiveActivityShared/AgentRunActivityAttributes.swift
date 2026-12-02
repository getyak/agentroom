import Foundation
#if os(iOS)
import ActivityKit
#endif

enum AgentRunPhase: String, Codable, Hashable, Sendable {
    case queued, running, verifying, stopping, completed, failed, blocked, cancelled, unknown
    case waitingForInput = "waiting_for_input"

    var isTerminal: Bool {
        switch self {
        case .completed, .failed, .blocked, .cancelled: true
        default: false
        }
    }

    var title: LocalizedStringResource {
        switch self {
        case .queued: "Queued"
        case .running: "Running"
        case .waitingForInput: "Waiting for input"
        case .verifying: "Verifying"
        case .stopping: "Stopping"
        case .completed: "Completed"
        case .failed: "Failed"
        case .blocked: "Blocked"
        case .cancelled: "Cancelled"
        case .unknown: "Run status uncertain"
        }
    }

    var symbol: String {
        switch self {
        case .queued: "clock"
        case .running: "waveform"
        case .waitingForInput: "bubble.left"
        case .verifying: "checkmark.shield"
        case .stopping: "stop.circle"
        case .completed: "checkmark.circle"
        case .failed, .blocked: "exclamationmark.circle"
        case .cancelled: "xmark.circle"
        case .unknown: "questionmark.circle"
        }
    }
}

#if os(iOS)
struct AgentRunActivityAttributes: ActivityAttributes, Sendable {
    struct ContentState: Codable, Hashable, Sendable {
        let phase: AgentRunPhase
    }

    let routeID: UUID

    var url: URL? {
        URL(string: "agentstudio://run-activity/" + routeID.uuidString.lowercased())
    }

    static func routeID(for url: URL) -> UUID? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "agentstudio", parts.host == "run-activity",
              parts.user == nil, parts.password == nil, parts.port == nil,
              parts.query == nil, parts.fragment == nil, parts.path.first == "/" else { return nil }
        return UUID(uuidString: String(parts.path.dropFirst()))
    }
}
#endif
