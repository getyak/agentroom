import Foundation

@main
struct RoomApprovalNoticeTest {
    static func main() {
        let target = RoomApprovalNoticeTarget(sourceID: "source-a", requestID: "decision_123")!
        let other = RoomApprovalNoticeTarget(sourceID: "source-b", requestID: "decision_123")!
        let otherRequest = RoomApprovalNoticeTarget(sourceID: target.sourceID, requestID: "decision_456")!
        let original = approval(target.approvalID, title: "Current request")
        let updated = approval(target.approvalID, title: "Current result", state: "decided")
        let unrelated = approval(other.approvalID, title: "Different source")
        let sameSourceUnrelated = approval(otherRequest.approvalID, title: "Different request")

        let session = UUID()
        let origin = URL(string: "https://source.example.test")!
        func pairing(sessionID: UUID = session, token: String = "owner", sourceOrigin: URL = origin, device: String = "pair")
            -> RoomApprovalNoticeAuthority {
            .init(accountSessionID: sessionID, accountFingerprint: token, sourceOrigin: sourceOrigin, deviceFingerprint: device)
        }
        let authorized = pairing()
        var presented: RoomApproval? = unrelated
        func present(_ candidates: [RoomApproval], route: RoomApprovalNoticeTarget?, active: RoomApprovalNoticeAuthority?) {
            if let exact = target.approval(in: candidates, observedTarget: route, expected: authorized, active: active) { presented = exact }
        }
        present([unrelated, sameSourceUnrelated], route: other, active: authorized)
        precondition(presented == unrelated, "An unavailable original must leave the current approval alone.")
        present([unrelated, sameSourceUnrelated], route: target, active: authorized)
        precondition(presented == unrelated, "An available source cannot substitute a different current request.")
        present([original], route: nil, active: authorized)
        precondition(presented == unrelated, "A cached row cannot open after its authorized route disappeared.")
        present([original], route: otherRequest, active: authorized)
        precondition(presented == unrelated, "A different request cannot authorize a cached original.")
        for authority in [nil, pairing(sessionID: UUID()), pairing(token: "replacement"),
                          pairing(sourceOrigin: URL(string: "https://other.example.test")!), pairing(device: "replacement")] {
            present([original], route: target, active: authority)
            precondition(presented == unrelated, "A delayed result cannot open under a changed account or pairing.")
        }
        present([unrelated, original], route: target, active: authorized)
        precondition(presented == original)
        present([unrelated, updated], route: target, active: authorized)
        precondition(presented == updated, "Open the current state of the exact original after refresh.")

        precondition(RoomApprovalNoticeTarget(sourceID: nil, requestID: "decision") == nil)
        precondition(RoomApprovalNoticeTarget(sourceID: "", requestID: "decision") == nil)
        precondition(RoomApprovalNoticeTarget(sourceID: "source-a/other", requestID: "decision") == nil)
        precondition(RoomApprovalNoticeTarget(sourceID: "source-a", requestID: "./decision") == nil)
        precondition(RoomApprovalNoticeTarget(sourceID: "source-a", requestID: "") == nil)
        precondition(RoomApprovalNoticeTarget(sourceID: "source-a", requestID: String(repeating: "x", count: 151)) == nil)
        precondition(RoomApprovalNoticeTarget(sourceID: "source-a", requestID: "decision/provider")?.approvalID == "source-a/decision/provider")

        print("Approval notices resolve only the current exact request and compare the authorized account and pairing.")
    }

    private static func approval(_ id: String, title: String, state: String = "pending") -> RoomApproval {
        .init(id: id, title: title, summary: "", source: "Mac", choices: [], state: state)
    }
}
