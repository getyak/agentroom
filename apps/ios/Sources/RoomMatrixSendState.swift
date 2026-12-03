import CryptoKit
import Foundation

enum RoomMatrixSendOutcome: Sendable {
    case notInvoked
    case queueAccepted
    case unknown
}

struct RoomMatrixComposerState {
    struct Submission: Sendable {
        let id: UUID
        let revision: UUID
        let text: String
        let replyTarget: RoomMatrixReplyTarget?
    }

    private(set) var text = ""
    private(set) var replyTarget: RoomMatrixReplyTarget?
    private(set) var replyIsUnavailable = false
    private var revision = UUID()
    private var pendingID: UUID?
    private var unconfirmedFingerprints: Set<SHA256.Digest> = []

    var hasUnknownOutcome: Bool { !unconfirmedFingerprints.isEmpty }
    var isSending: Bool { pendingID != nil }

    var canSend: Bool {
        guard !isSending, !replyIsUnavailable, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return !hasUnknownOutcome || !unconfirmedFingerprints.contains(Self.fingerprint(text))
    }

    mutating func replaceText(_ value: String) {
        guard !text.utf8.elementsEqual(value.utf8) else { return }
        text = value
        revision = UUID()
    }

    mutating func begin() -> Submission? {
        guard canSend else { return nil }
        let submission = Submission(id: UUID(), revision: revision, text: text, replyTarget: replyTarget)
        pendingID = submission.id
        return submission
    }

    mutating func selectReply(_ target: RoomMatrixReplyTarget) {
        guard !isSending, target != replyTarget || replyIsUnavailable else { return }
        replyTarget = target
        replyIsUnavailable = false
        revision = UUID()
    }

    mutating func removeReply() {
        guard !isSending, replyTarget != nil else { return }
        replyTarget = nil
        replyIsUnavailable = false
        revision = UUID()
    }

    func isPending(_ submission: Submission) -> Bool { pendingID == submission.id }

    mutating func complete(_ submission: Submission, outcome: RoomMatrixSendOutcome) {
        guard isPending(submission) else { return }
        pendingID = nil
        switch outcome {
        case .notInvoked:
            replyIsUnavailable = submission.replyTarget != nil
        case .queueAccepted:
            if revision == submission.revision {
                replaceText("")
                removeReply()
            }
        case .unknown:
            unconfirmedFingerprints.insert(Self.fingerprint(submission.text))
        }
    }

    private static func fingerprint(_ text: String) -> SHA256.Digest {
        // Preserve String's canonical Unicode equality without keeping the submitted text.
        SHA256.hash(data: Data(text.precomposedStringWithCanonicalMapping.utf8))
    }
}
