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
        guard approval.isRoomPending, !approval.originalAppOnly, approval.choices.contains(choice) else { return nil }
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
              let current = source.approvals.first(where: { $0.id == requestID }) else { return false }
        return approval == source.roomApproval(current)
    }
}

enum RoomApprovalSubmissionResult {
    case recorded, changed, failed
}

extension SourceState {
    func roomApproval(_ approval: Approval) -> RoomApproval {
        RoomApproval(id: sourceId + "/" + approval.id, title: approval.title, summary: approval.summary, source: sourceName,
                     choices: approval.choices.map { .init(id: $0.key, title: $0.label) },
                     state: approval.state, threadId: approval.threadId.isEmpty ? nil : "workspace/" + sourceId + "/" + approval.threadId,
                     version: approval.version, preview: approval.preview, originalAppOnly: approval.originalAppOnly ?? false,
                     responseState: approval.facts?.response, executionState: approval.facts?.execution,
                     verificationState: approval.facts?.verification)
    }
}

extension RoomApproval {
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
