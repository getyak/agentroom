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
    @ObservationIgnored private var activityID: String?

    init() {
        let activities = Activity<AgentRunActivityAttributes>.activities
        if let saved = RoomKeychain.data(RoomAgentRunActivityRoute.self, key: Self.key),
           let existing = activities.first(where: { $0.attributes.routeID == saved.id }) {
            route = saved
            activityID = existing.id
        } else {
            RoomKeychain.remove(Self.key)
        }
        for orphan in activities where orphan.id != activityID {
            let orphanID = orphan.id
            Task { await Self.endActivity(orphanID, phase: nil) }
        }
    }

    var isEnabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    func start(_ route: RoomAgentRunActivityRoute, phase: AgentRunPhase) throws {
        try RoomKeychain.save(route, key: Self.key)
        do {
            activityID = try Activity.request(attributes: AgentRunActivityAttributes(routeID: route.id),
                                              content: Self.content(phase), pushType: nil).id
            self.route = route
        } catch {
            RoomKeychain.remove(Self.key)
            throw error
        }
    }

    func update(_ phase: AgentRunPhase, routeID: UUID) async {
        guard route?.id == routeID, let activityID else { return }
        await Self.updateActivity(activityID, phase: phase)
    }

    func forgetDismissed() {
        guard let activityID else { return }
        if let activity = Activity<AgentRunActivityAttributes>.activities.first(where: { $0.id == activityID }),
           activity.activityState != .ended, activity.activityState != .dismissed { return }
        stop()
    }

    func stop(routeID: UUID? = nil, phase: AgentRunPhase? = nil) {
        guard let route, routeID == nil || route.id == routeID else { return }
        let endingID = activityID
        activityID = nil
        self.route = nil
        RoomKeychain.remove(Self.key)
        guard let endingID else { return }
        Task { await Self.endActivity(endingID, phase: phase) }
    }

    // ActivityKit's reference stays in the task that uses it. Only the system ID crosses actors.
    @concurrent private nonisolated static func updateActivity(_ id: String, phase: AgentRunPhase) async {
        guard let activity = Activity<AgentRunActivityAttributes>.activities.first(where: { $0.id == id }) else { return }
        await activity.update(content(phase))
    }

    @concurrent private nonisolated static func endActivity(_ id: String, phase: AgentRunPhase?) async {
        guard let activity = Activity<AgentRunActivityAttributes>.activities.first(where: { $0.id == id }) else { return }
        let final = phase.map { ActivityContent(state: AgentRunActivityAttributes.ContentState(phase: $0), staleDate: nil) }
        await activity.end(final, dismissalPolicy: .immediate)
    }

    private nonisolated static func content(_ phase: AgentRunPhase) -> ActivityContent<AgentRunActivityAttributes.ContentState> {
        ActivityContent(state: .init(phase: phase), staleDate: Date().addingTimeInterval(25))
    }
}
