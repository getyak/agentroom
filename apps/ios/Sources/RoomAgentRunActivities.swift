import ActivityKit
import Foundation
import Observation

struct RoomAgentRunActivityRoute: Codable, Equatable, Sendable {
    let id: UUID
    let accountOrigin: URL
    let accountCode: String
    let sourceOrigin: URL
    let sourceID: String
    let threadID: String
    let runID: String

    static func isPathComponent(_ value: String) -> Bool {
        value.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil
    }
}

@MainActor
@Observable
final class RoomAgentRunActivities {
    private static let key = "agent-run-activity"

    private(set) var route: RoomAgentRunActivityRoute?
    @ObservationIgnored private var activity: Activity<AgentRunActivityAttributes>?

    init() {
        let activities = Activity<AgentRunActivityAttributes>.activities
        if let saved = RoomKeychain.data(RoomAgentRunActivityRoute.self, key: Self.key),
           let existing = activities.first(where: { $0.attributes.routeID == saved.id }) {
            route = saved
            activity = existing
        } else {
            RoomKeychain.remove(Self.key)
        }
        for orphan in activities where orphan.id != activity?.id {
            Task { await orphan.end(nil, dismissalPolicy: .immediate) }
        }
    }

    var isEnabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    func start(_ route: RoomAgentRunActivityRoute, phase: AgentRunPhase) throws {
        try RoomKeychain.save(route, key: Self.key)
        do {
            activity = try Activity.request(attributes: AgentRunActivityAttributes(routeID: route.id),
                                            content: Self.content(phase), pushType: nil)
            self.route = route
        } catch {
            RoomKeychain.remove(Self.key)
            throw error
        }
    }

    func update(_ phase: AgentRunPhase, routeID: UUID) async {
        guard route?.id == routeID, let activity else { return }
        await activity.update(Self.content(phase))
    }

    func forgetDismissed() {
        guard let activity, activity.activityState == .ended || activity.activityState == .dismissed else { return }
        stop()
    }

    func stop(routeID: UUID? = nil, phase: AgentRunPhase? = nil) {
        guard let route, routeID == nil || route.id == routeID else { return }
        let ending = activity
        activity = nil
        self.route = nil
        RoomKeychain.remove(Self.key)
        guard let ending else { return }
        let final = phase.map { ActivityContent(state: AgentRunActivityAttributes.ContentState(phase: $0), staleDate: nil) }
        Task { await ending.end(final, dismissalPolicy: .immediate) }
    }

    private static func content(_ phase: AgentRunPhase) -> ActivityContent<AgentRunActivityAttributes.ContentState> {
        ActivityContent(state: .init(phase: phase), staleDate: Date().addingTimeInterval(25))
    }
}
