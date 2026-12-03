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
        try sourceDigest(session: session, endpoint: endpoint, scope: scope)
        print("Approval consent rejects stale source snapshots and scopes, and preserves independent outcome facts.")
    }

    private static func sourceDigest(session: UUID, endpoint: URL, scope: RoomApprovalConsent.Scope) throws {
        let digest = String(repeating: "a", count: 64)
        let otherDigest = String(repeating: "b", count: 64)
        let reviewed = try source(advertisesDigest: true, approval: ["consentDigest": digest])
        let request = reviewed.roomApproval(reviewed.approvals[0])
        let consent = RoomApprovalConsent(sessionID: session, approval: request, choice: request.choices[0], scope: scope)!
        let changed = try source(advertisesDigest: true, approval: ["consentDigest": otherDigest])
        precondition(!consent.matchesSourceSnapshot(changed))
        let legacy = try source()
        precondition(!consent.matchesSourceSnapshot(legacy))
        let legacyRow = legacy.roomApproval(legacy.approvals[0])
        let legacyConsent = RoomApprovalConsent(sessionID: session, approval: legacyRow, choice: legacyRow.choices[0], scope: scope)!
        precondition(!legacyConsent.matchesSourceSnapshot(reviewed))
        let resolved = try source(advertisesDigest: true, approval: ["state": "decided", "version": 5])
        precondition(!consent.matchesSourceSnapshot(resolved))
        let resolvedRow = resolved.roomApproval(resolved.approvals[0])
        precondition(RoomApprovalConsent(sessionID: session, approval: resolvedRow, choice: resolvedRow.choices[0], scope: scope) == nil)
        for invalid: Any in [String(repeating: "a", count: 65), String(repeating: "A", count: 64), 42, NSNull()] {
            let decoded = try source(advertisesDigest: true, approval: ["consentDigest": invalid])
            let row = decoded.roomApproval(decoded.approvals[0])
            precondition(RoomApprovalConsent(sessionID: session, approval: row, choice: row.choices[0], scope: scope) == nil)
        }
        let missing = try source(advertisesDigest: true)
        let missingRow = missing.roomApproval(missing.approvals[0])
        precondition(RoomApprovalConsent(sessionID: session, approval: missingRow, choice: missingRow.choices[0], scope: scope) == nil)
        let card = try source(advertisesDigest: true, approval: ["id": "card_836a2d73-7345-45a3-80e6-85c79b077c61", "threadId": ""])
        let cardRow = card.roomApproval(card.approvals[0])
        precondition(cardRow.sourceConsent == .legacy)
        precondition(cardRow.isCardAccessRequest && cardRow.displayTitle == cardRow.title)

        let agentName = "Studio Agent"
        let namedCard = try source(approval: [
            "id": card.approvals[0].id, "threadId": "", "cardAgentName": agentName,
            "choices": [["key": "once", "label": "允许本次对话"], ["key": "deny", "label": "不允许"]],
        ])
        let namedRow = namedCard.roomApproval(namedCard.approvals[0])
        precondition(namedRow.displayTitle == String(localized: "Request to chat with \(agentName)"))
        precondition(namedRow.displayTitle(for: namedRow.choices[0]) == String(localized: "Allow this conversation"))
        precondition(namedRow.displayTitle(for: namedRow.choices[1]) == String(localized: "Decline"))
        precondition(namedRow.choices[0].title == "允许本次对话")
        let cardConsent = RoomApprovalConsent(sessionID: session, approval: cardRow, choice: cardRow.choices[0],
            scope: .source(id: "source", origin: endpoint, deviceDigest: "paired", requestID: card.approvals[0].id))!
        let nullThread = try decisionReply(#"{"thread":null}"#)
        precondition(cardConsent.matchesSourceReceipt(nullThread))
        precondition(!consent.matchesSourceReceipt(nullThread))
        precondition((try? decisionReply("{}")) == nil)
        let exactThread = try decisionReply(#"{"thread":{"id":"thread","agentId":"agent","title":"Chat"}}"#)
        let differentThread = try decisionReply(#"{"thread":{"id":"different","agentId":"agent","title":"Chat"}}"#)
        precondition(consent.matchesSourceReceipt(exactThread) && !cardConsent.matchesSourceReceipt(exactThread))
        precondition(!consent.matchesSourceReceipt(differentThread))

        let accountOrigin = URL(string: "https://friends.example.test")!
        let attempt = consent.sourceSubmission(accountOrigin: accountOrigin, accountCode: "owner")!
        let encoded = try JSONEncoder().encode(attempt)
        let persisted = try JSONDecoder().decode(RoomSourceApprovalSubmission.self, from: encoded)
        let clientID = "same-receipt"
        let retry = persisted.reconciled(with: attempt, savedID: clientID)!
        precondition(retry.hadReceipt && retry.requestID == clientID)
        precondition(retry.submission.fields(clientID: retry.requestID) == ["choice": "approve", "clientId": clientID, "consentDigest": digest])

        // An attempt whose response was lost before a source commit leaves this same version pending.
        // A fresh, exact review of the changed source digest is a new request.
        let changedRow = changed.roomApproval(changed.approvals[0])
        let changedConsent = RoomApprovalConsent(sessionID: session, approval: changedRow, choice: changedRow.choices[0], scope: scope)!
        precondition(changedConsent.matchesSourceSnapshot(changed) && changedRow.version == request.version)
        let freshReview = changedConsent.sourceSubmission(accountOrigin: accountOrigin, accountCode: "owner")!
        let replacement = persisted.reconciled(with: freshReview, savedID: clientID)!
        precondition(!replacement.hadReceipt && UUID(uuidString: replacement.requestID) != nil && replacement.requestID != clientID)
        precondition(replacement.submission.fields(clientID: replacement.requestID)["consentDigest"] == otherDigest)
        let savedReplacement = try JSONDecoder().decode(RoomSourceApprovalSubmission.self, from: JSONEncoder().encode(replacement.submission))
        let retriedReplacement = savedReplacement.reconciled(with: freshReview, savedID: replacement.requestID)!
        precondition(retriedReplacement.hadReceipt && retriedReplacement.requestID == replacement.requestID)
        precondition(retriedReplacement.submission == replacement.submission)
        precondition(persisted.consentDigest == digest)

        let anotherChoice = RoomSourceApprovalSubmission(binding: attempt.binding, version: attempt.version,
            choice: "reject", consentDigest: digest)
        precondition(persisted.reconciled(with: anotherChoice, savedID: clientID) == nil)
        let invalidDigest = RoomSourceApprovalSubmission(binding: attempt.binding, version: attempt.version,
            choice: attempt.choice, consentDigest: "invalid")
        precondition(persisted.reconciled(with: invalidDigest, savedID: clientID) == nil)
        precondition(invalidDigest.reconciled(with: freshReview, savedID: clientID) == nil)
        let otherActor = changedConsent.sourceSubmission(accountOrigin: accountOrigin, accountCode: "other-owner")!
        precondition(persisted.reconciled(with: otherActor, savedID: clientID) == nil)
        let repaired = RoomApprovalConsent(sessionID: session, approval: request, choice: request.choices[0],
            scope: .source(id: "source", origin: endpoint, deviceDigest: "repaired", requestID: "request"))!
        let otherPairing = repaired.sourceSubmission(accountOrigin: accountOrigin, accountCode: "owner")!
        precondition(persisted.reconciled(with: otherPairing, savedID: clientID) == nil)
        let legacyAttempt = attempt.legacySubmission(choice: attempt.choice)
        let persistedLegacy = try JSONDecoder().decode(RoomSourceApprovalSubmission.self, from: JSONEncoder().encode(legacyAttempt))
        precondition(persistedLegacy.reconciled(with: freshReview, savedID: clientID) == nil)
        let legacySubmission = legacyConsent.sourceSubmission(accountOrigin: accountOrigin, accountCode: "owner")!
        let legacyRetry = persistedLegacy.reconciled(with: legacySubmission, savedID: clientID)!
        precondition(legacyRetry.hadReceipt && legacyRetry.requestID == clientID)
        precondition(legacyRetry.submission.fields(clientID: legacyRetry.requestID) == ["choice": "approve", "clientId": clientID])
        precondition(persistedLegacy.reconciled(with: anotherChoice, savedID: clientID) == nil)
        precondition(persisted.reconciled(with: legacyAttempt, savedID: clientID) == nil)
        precondition(persistedLegacy.receiptMaterial == "4/approve")
        precondition(persisted.receiptMaterial != persistedLegacy.receiptMaterial)
        let capableSource = try source(advertisesDigest: true, supportsLegacyReplacement: true, approval: [
            "consentDigest": digest,
            "choices": [["key": "reject", "label": "Decline"]],
        ])
        precondition(capableSource.approvalConsentLegacyReplacement == true)
        precondition(legacy.approvalConsentLegacyReplacement == nil)

        let capableRow = capableSource.roomApproval(capableSource.approvals[0])
        let capableConsent = RoomApprovalConsent(sessionID: session, approval: capableRow, choice: capableRow.choices[0], scope: scope)!
        precondition(capableConsent.matchesSourceSnapshot(capableSource))
        let modernChoice = capableConsent.sourceSubmission(accountOrigin: accountOrigin, accountCode: "owner")!
        let migrated = persistedLegacy.reconciled(with: modernChoice, savedID: clientID, supportsLegacyReplacement: true)!
        precondition(!migrated.hadReceipt && migrated.requestID != clientID)
        precondition(migrated.submission.fields(clientID: migrated.requestID) == [
            "choice": "reject", "clientId": migrated.requestID, "consentDigest": digest,
            "replacesLegacyClientId": clientID, "replacesLegacyChoice": "approve",
        ])
        let storedMigration = try JSONDecoder().decode(RoomSourceApprovalSubmission.self, from: JSONEncoder().encode(migrated.submission))
        precondition(storedMigration.reconciled(with: modernChoice, savedID: migrated.requestID) == nil)
        let migratedRetry = storedMigration.reconciled(with: modernChoice, savedID: migrated.requestID, supportsLegacyReplacement: true)!
        precondition(migratedRetry.hadReceipt && migratedRetry.requestID == migrated.requestID && migratedRetry.submission == storedMigration)
        let supersededMigration = storedMigration.reconciled(with: freshReview, savedID: migrated.requestID, supportsLegacyReplacement: true)!
        let oldIdentity = supersededMigration.submission.replacedLegacySubmission!
        precondition(!supersededMigration.hadReceipt && supersededMigration.requestID != migrated.requestID)
        precondition(supersededMigration.submission.fields(clientID: supersededMigration.requestID)["replacesLegacyClientId"] == clientID)
        precondition(oldIdentity.requestID == clientID && oldIdentity.submission == persistedLegacy)
        precondition(persistedLegacy.reconciled(with: otherActor, savedID: clientID, supportsLegacyReplacement: true) == nil)
    }

    private static func decisionReply(_ json: String) throws -> RoomSourceDecisionReply {
        try JSONDecoder().decode(RoomSourceDecisionReply.self, from: Data(json.utf8))
    }

    private static func source(id: String = "source", advertisesDigest: Bool = false, supportsLegacyReplacement: Bool = false,
                               approval changes: [String: Any] = [:]) throws -> SourceState {
        var approval: [String: Any] = [
            "id": "request", "threadId": "thread", "title": "Review request", "summary": "Write one file",
            "version": 4, "state": "pending", "preview": "/tmp/example", "choices": [["key": "approve", "label": "Allow"]],
        ]
        approval.merge(changes) { _, value in value }
        var state: [String: Any] = [
            "sourceId": id, "sourceName": "My Mac", "agents": [], "threads": [], "approvals": [approval],
        ]
        if advertisesDigest { state["approvalConsentDigests"] = true }
        if supportsLegacyReplacement { state["approvalConsentLegacyReplacement"] = true }
        return try JSONDecoder().decode(SourceState.self, from: JSONSerialization.data(withJSONObject: state))
    }
}
