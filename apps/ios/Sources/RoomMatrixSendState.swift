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
    }

    private(set) var text = ""
    private var revision = UUID()
    private var pendingID: UUID?
    private var unconfirmedFingerprints: Set<SHA256.Digest> = []

    var hasUnknownOutcome: Bool { !unconfirmedFingerprints.isEmpty }

    var canSend: Bool {
        guard pendingID == nil, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return !hasUnknownOutcome || !unconfirmedFingerprints.contains(Self.fingerprint(text))
    }

    mutating func replaceText(_ value: String) {
        guard !text.utf8.elementsEqual(value.utf8) else { return }
        text = value
        revision = UUID()
    }

    mutating func begin() -> Submission? {
        guard canSend else { return nil }
        let submission = Submission(id: UUID(), revision: revision, text: text)
        pendingID = submission.id
        return submission
    }

    func isPending(_ submission: Submission) -> Bool { pendingID == submission.id }

    mutating func complete(_ submission: Submission, outcome: RoomMatrixSendOutcome) {
        guard isPending(submission) else { return }
        pendingID = nil
        switch outcome {
        case .notInvoked: break
        case .queueAccepted:
            if revision == submission.revision { replaceText("") }
        case .unknown:
            unconfirmedFingerprints.insert(Self.fingerprint(submission.text))
        }
    }

    private static func fingerprint(_ text: String) -> SHA256.Digest {
        // Preserve String's canonical Unicode equality without keeping the submitted text.
        SHA256.hash(data: Data(text.precomposedStringWithCanonicalMapping.utf8))
    }
}
