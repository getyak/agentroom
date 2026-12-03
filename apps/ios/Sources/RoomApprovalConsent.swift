import Foundation

struct RoomApprovalConsent: Identifiable {
    enum Scope: Equatable {
        case friend(String)
        case group(String)
        case source(id: String, origin: URL, deviceDigest: String, requestID: String)
    }

    let id = UUID()
    let sessionID: UUID
    let approval: RoomApproval
    let choice: RoomApprovalChoice
    let scope: Scope

    init?(sessionID: UUID, approval: RoomApproval, choice: RoomApprovalChoice, scope: Scope) {
        guard approval.isRoomPending, !approval.originalAppOnly, approval.choices.contains(choice),
              approval.sourceConsent != .unavailable else { return nil }
        self.sessionID = sessionID
        self.approval = approval
        self.choice = choice
        self.scope = scope
    }

    func matches(sessionID: UUID, approval: RoomApproval?, scope: Scope?) -> Bool {
        self.sessionID == sessionID && self.approval == approval && self.scope == scope
    }

    func matchesSourceSnapshot(_ source: SourceState) -> Bool {
        guard case .source(let id, _, _, let requestID) = scope, source.sourceId == id,
              let current = source.phoneApprovals.first(where: { $0.id == requestID }) else { return false }
        return approval == source.roomApproval(current)
    }

    func sourceSubmission(accountOrigin: URL, accountCode: String) -> RoomSourceApprovalSubmission? {
        guard case .source(let id, let origin, let deviceDigest, let requestID) = scope,
              let version = approval.version, version > 0 else { return nil }
        let digest: String?
        switch approval.sourceConsent {
        case .digest(let value): digest = value
        case .legacy: digest = nil
        case .unavailable, nil: return nil
        }
        return .init(binding: .init(accountOrigin: accountOrigin, accountCode: accountCode, sourceID: id,
                                    sourceOrigin: origin, deviceDigest: deviceDigest, requestID: requestID),
                     version: version, choice: choice.id, consentDigest: digest)
    }

    func matchesSourceReceipt(_ receipt: RoomSourceDecisionReply) -> Bool {
        guard case .source(let id, _, _, let requestID) = scope else { return false }
        if SourceState.Approval.isGuestCardRequest(requestID) {
            return approval.threadId == nil && receipt.thread == nil
        }
        guard let threadID = receipt.thread?.id, !threadID.isEmpty else { return false }
        return approval.threadId == "workspace/\(id)/\(threadID)"
    }
}

enum RoomApprovalSubmissionResult {
    case recorded, changed, failed
}

struct RoomSourceDecisionReply: Decodable, Sendable {
    let thread: SourceState.Thread?

    private enum CodingKeys: CodingKey { case thread }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        thread = try values.decode(SourceState.Thread?.self, forKey: .thread)
    }
}

struct RoomSourceApprovalSubmission: Codable, Equatable {
    struct Binding: Codable, Equatable {
        let accountOrigin: URL
        let accountCode: String
        let sourceID: String
        let sourceOrigin: URL
        let deviceDigest: String
        let requestID: String
    }

    struct LegacyIdentity: Codable, Equatable {
        let requestID: String
        let choice: String
    }

    let binding: Binding
    let version: Int
    let choice: String
    let consentDigest: String?
    let legacyReplacement: LegacyIdentity?

    init(binding: Binding, version: Int, choice: String, consentDigest: String?, legacyReplacement: LegacyIdentity? = nil) {
        self.binding = binding
        self.version = version
        self.choice = choice
        self.consentDigest = consentDigest
        self.legacyReplacement = legacyReplacement
    }

    func legacySubmission(choice: String) -> Self {
        .init(binding: binding, version: version, choice: choice, consentDigest: nil)
    }

    var replacedLegacySubmission: (requestID: String, submission: Self)? {
        guard let legacyReplacement else { return nil }
        return (legacyReplacement.requestID, legacySubmission(choice: legacyReplacement.choice))
    }

    var receiptMaterial: String {
        if let consentDigest, let legacyReplacement {
            return "source-approval-legacy-replacement/v1/" + [String(version), choice, consentDigest,
                legacyReplacement.requestID, legacyReplacement.choice].map { "\($0.utf8.count):\($0)" }.joined()
        }
        if let consentDigest { return "source-approval/v1/\(version)/\(choice)/\(consentDigest)" }
        return "\(version)/\(choice)"
    }

    func reconciled(with reviewed: Self, savedID: String,
                    supportsLegacyReplacement: Bool = false) -> (submission: Self, requestID: String, hadReceipt: Bool)? {
        guard binding == reviewed.binding, version == reviewed.version,
              legacyReplacement == nil || supportsLegacyReplacement else { return nil }
        if let reviewedDigest = reviewed.consentDigest {
            guard SourceState.Approval.ConsentDigest.isValid(reviewedDigest) else { return nil }
            if let consentDigest {
                guard SourceState.Approval.ConsentDigest.isValid(consentDigest) else { return nil }
                if consentDigest != reviewedDigest {
                    let replacement = reviewed.withLegacyReplacement(legacyReplacement)
                    return (replacement, UUID().uuidString, false)
                }
            } else if supportsLegacyReplacement {
                let replacement = reviewed.withLegacyReplacement(.init(requestID: savedID, choice: choice))
                return (replacement, UUID().uuidString, false)
            }
        }
        guard choice == reviewed.choice, consentDigest == reviewed.consentDigest else { return nil }
        return (self, savedID, true)
    }

    private func withLegacyReplacement(_ legacy: LegacyIdentity?) -> Self {
        .init(binding: binding, version: version, choice: choice, consentDigest: consentDigest, legacyReplacement: legacy)
    }

    func fields(clientID: String) -> [String: String] {
        var fields = ["choice": choice, "clientId": clientID]
        fields["consentDigest"] = consentDigest
        fields["replacesLegacyClientId"] = legacyReplacement?.requestID
        fields["replacesLegacyChoice"] = legacyReplacement?.choice
        return fields
    }
}

extension SourceState {
    var phoneApprovals: [Approval] {
        approvals.filter { approval in
            // Older Macs do not send a decision kind. The provider adapter owns this ID namespace.
            approval.originalAppOnly != true && approval.id.wholeMatch(of: /pdec_[0-9a-f]{40}/) == nil
                && (approval.state != "pending" || !approval.choices.isEmpty)
        }
    }

    func roomApproval(_ approval: Approval) -> RoomApproval {
        RoomApproval(id: sourceId + "/" + approval.id, title: approval.title, summary: approval.summary, source: sourceName,
                     choices: approval.choices.map { .init(id: $0.key, title: $0.label) },
                     state: approval.state, threadId: approval.threadId.isEmpty ? nil : "workspace/" + sourceId + "/" + approval.threadId,
                     version: approval.version, preview: approval.preview, originalAppOnly: approval.originalAppOnly ?? false,
                     responseState: approval.facts?.response, executionState: approval.facts?.execution,
                     verificationState: approval.facts?.verification, sourceConsent: consentEvidence(approval),
                     cardAgentName: Approval.isGuestCardRequest(approval.id) ? approval.cardAgentName : nil)
    }

    private func consentEvidence(_ approval: Approval) -> RoomSourceApprovalConsentEvidence? {
        guard approval.state == "pending", approval.originalAppOnly != true, !approval.choices.isEmpty else { return nil }
        if Approval.isGuestCardRequest(approval.id) || approvalConsentDigests != true {
            return approval.consentDigest == nil ? .legacy : .unavailable
        }
        return approval.consentDigest?.value.map(RoomSourceApprovalConsentEvidence.digest) ?? .unavailable
    }
}

extension RoomApproval {
    var isCardAccessRequest: Bool {
        let parts = id.split(separator: "/", maxSplits: 1)
        return threadId == nil && parts.count == 2 && SourceState.Approval.isGuestCardRequest(String(parts[1]))
    }

    var displayTitle: String {
        guard isCardAccessRequest, let cardAgentName, !cardAgentName.isEmpty else { return title }
        return String(localized: "Request to chat with \(cardAgentName)")
    }

    func displayTitle(for choice: RoomApprovalChoice) -> String {
        guard isCardAccessRequest else { return choice.title }
        switch choice.id {
        case "once": return String(localized: "Allow this conversation")
        case "1d": return String(localized: "Allow for up to 1 day")
        case "7d": return String(localized: "Allow for up to 7 days")
        case "30d": return String(localized: "Allow for up to 30 days")
        case "deny": return String(localized: "Decline")
        default: return choice.title
        }
    }

    var isRoomPending: Bool { state == "pending" }

    var roomStateTitle: String {
        switch state {
        case "pending": String(localized: "Needs a decision")
        case "accepted", "approved", "allowed": String(localized: "Approved")
        case "declined", "rejected", "denied": String(localized: "Declined")
        case "decided": String(localized: "Decision recorded")
        case "closed": String(localized: "Closed")
        case "expired": String(localized: "Expired")
        case "cancelled", "canceled": String(localized: "Cancelled")
        case "withdrawn": String(localized: "Withdrawn")
        case "unknown": String(localized: "Check on the source")
        default: String(localized: "Request status unavailable")
        }
    }

    var responseTitle: String? {
        switch responseState {
        case "not_sent": String(localized: "Response not sent")
        case "queued": String(localized: "Waiting to send the response")
        case "sending": String(localized: "Sending the response")
        case "delivered": String(localized: "Response delivered")
        case "failed": String(localized: "Response delivery failed")
        case "unknown": String(localized: "Response delivery unconfirmed")
        case "stale": String(localized: "Request changed before the response was sent")
        case "not_required": String(localized: "No response sent from AgentRoom")
        default: nil
        }
    }

    var executionTitle: String? {
        switch executionState {
        case "not_started": String(localized: "Execution not started")
        case "queued": String(localized: "Waiting to run")
        case "running": String(localized: "Execution in progress")
        case "completed": String(localized: "Execution result reported")
        case "failed": String(localized: "Execution reported unsuccessful")
        case "cancelled", "canceled": String(localized: "Source stopped waiting for execution")
        case "unknown": String(localized: "Execution result unconfirmed")
        case "not_observed": String(localized: "No execution result observed")
        default: nil
        }
    }

    var verificationTitle: String? {
        switch verificationState {
        case "verified": String(localized: "Verification recorded by source")
        case "not_provided": String(localized: "No verification reported")
        case "failed": String(localized: "Verification failed")
        case "unknown": String(localized: "Verification unconfirmed")
        default: nil
        }
    }
}
