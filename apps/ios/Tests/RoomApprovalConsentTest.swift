import Foundation

@main
struct RoomApprovalConsentTest {
    static func main() throws {
        let session = UUID()
        let endpoint = URL(string: "https://source.example.test")!
        let scope = RoomApprovalConsent.Scope.source(id: "source", origin: endpoint, deviceDigest: "paired", requestID: "request")
        let initial = try source()
        let request = initial.roomApproval(initial.approvals[0])
        let choice = request.choices[0]
        let consent = RoomApprovalConsent(sessionID: session, approval: request, choice: choice, scope: scope)!
        precondition(consent.matches(sessionID: session, approval: request, scope: scope))
        precondition(consent.matchesSourceSnapshot(initial))

        for changed in [
            try source(approval: ["preview": "Write a different file"]),
            try source(approval: ["title": "Different recipient"]),
            try source(approval: ["summary": "Different operation"]),
            try source(approval: ["choices": [["key": "approve", "label": "Allow a different scope"]]]),
            try source(approval: ["choices": []]),
            try source(approval: ["originalAppOnly": true]),
            try source(approval: ["state": "decided"]),
            try source(approval: ["threadId": "different-thread"]),
        ] {
            precondition(changed.approvals[0].version == request.version)
            precondition(!consent.matchesSourceSnapshot(changed))
        }
        let replacement = [try source(approval: ["version": 5]), try source(id: "different-source"),
                           try source(approval: ["id": "different-request"])]
        precondition(replacement.allSatisfy { !consent.matchesSourceSnapshot($0) })
        precondition(!consent.matches(sessionID: UUID(), approval: request, scope: scope))
        precondition(!consent.matches(sessionID: session, approval: nil, scope: scope))
        precondition(!consent.matches(sessionID: session, approval: request, scope: nil))
        precondition(!consent.matches(sessionID: session, approval: request, scope:
            .source(id: "source", origin: endpoint, deviceDigest: "repaired", requestID: "request")))
        precondition(!consent.matches(sessionID: session, approval: request, scope:
            .source(id: "source", origin: URL(string: "https://other.example.test")!, deviceDigest: "paired", requestID: "request")))
        precondition(RoomApprovalConsent(sessionID: session, approval: request, choice: .init(id: choice.id, title: "Different label"), scope: scope) == nil)

        let originalOnly = try source(approval: ["originalAppOnly": true])
        precondition(RoomApprovalConsent(sessionID: session, approval: originalOnly.roomApproval(originalOnly.approvals[0]), choice: choice, scope: scope) == nil)
        let pendingGroup = RoomApproval(id: "group-invite/group", title: "Group", summary: "", source: "Friends",
                                        choices: [.init(id: "join", title: "Join")], state: "pending", threadId: "group")
        let group = RoomApprovalConsent(sessionID: session, approval: pendingGroup, choice: pendingGroup.choices[0], scope: .group("group"))!
        precondition(group.matches(sessionID: session, approval: pendingGroup, scope: .group("group")))
        precondition(!group.matches(sessionID: session, approval: pendingGroup, scope: .group("different")))

        let resolved = try source(approval: [
            "state": "decided", "facts": ["response": "delivered", "execution": "not_observed", "verification": "not_provided"],
        ])
        let facts = resolved.roomApproval(resolved.approvals[0])
        precondition(facts.roomStateTitle == String(localized: "Decision recorded"))
        precondition(facts.responseTitle == String(localized: "Response delivered"))
        precondition(facts.executionTitle == String(localized: "No execution result observed"))
        precondition(facts.verificationTitle == String(localized: "No verification reported"))
        precondition(RoomApprovalConsent(sessionID: session, approval: facts, choice: choice, scope: scope) == nil)
        precondition(request.responseTitle == nil && request.executionTitle == nil && request.verificationTitle == nil)
        print("Approval consent rejects stale source snapshots and scopes, and preserves independent outcome facts.")
    }

    private static func source(id: String = "source", approval changes: [String: Any] = [:]) throws -> SourceState {
        var approval: [String: Any] = [
            "id": "request", "threadId": "thread", "title": "Review request", "summary": "Write one file",
            "version": 4, "state": "pending", "preview": "/tmp/example", "choices": [["key": "approve", "label": "Allow"]],
        ]
        approval.merge(changes) { _, value in value }
        return try JSONDecoder().decode(SourceState.self, from: JSONSerialization.data(withJSONObject: [
            "sourceId": id, "sourceName": "My Mac", "agents": [], "threads": [], "approvals": [approval],
        ]))
    }
}
