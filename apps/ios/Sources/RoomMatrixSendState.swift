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
    private var unconfirmedText: String?

    var hasUnknownOutcome: Bool { unconfirmedText != nil }

    var canSend: Bool {
        pendingID == nil && text != unconfirmedText && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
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
            unconfirmedText = nil
            if revision == submission.revision { replaceText("") }
        case .unknown:
            unconfirmedText = submission.text
        }
    }
}
