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
    private(set) var sendingSubmission: Submission?
    private(set) var unconfirmedSubmissions: [Submission] = []
    private var unconfirmedFingerprints: Set<SHA256.Digest> = []

    var hasUnknownOutcome: Bool { !unconfirmedFingerprints.isEmpty }
    var isSending: Bool { sendingSubmission != nil }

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
        sendingSubmission = submission
        text = ""
        replyTarget = nil
        replyIsUnavailable = false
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

    func isPending(_ submission: Submission) -> Bool { sendingSubmission?.id == submission.id }

    mutating func complete(_ submission: Submission, outcome: RoomMatrixSendOutcome) {
        guard isPending(submission) else { return }
        sendingSubmission = nil
        switch outcome {
        case .notInvoked:
            if revision == submission.revision {
                text = submission.text
                replyTarget = submission.replyTarget
                replyIsUnavailable = replyTarget != nil
            } else {
                unconfirmedSubmissions.append(submission)
            }
        case .queueAccepted:
            break
        case .unknown:
            unconfirmedFingerprints.insert(Self.fingerprint(submission.text))
            unconfirmedSubmissions.append(submission)
        }
    }

    private static func fingerprint(_ text: String) -> SHA256.Digest {
        // Preserve String's canonical Unicode equality when comparing an uncertain retry.
        SHA256.hash(data: Data(text.precomposedStringWithCanonicalMapping.utf8))
    }
}
