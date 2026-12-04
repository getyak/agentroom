import Foundation

struct RoomAgentExcerptOrigin: Equatable, Sendable {
    let sessionID: UUID
    let sourceID: String
    let sourceURL: URL
    let deviceDigest: String
    let threadID: String
    let agentID: String
    let messageID: String
    let contentDigest: String

    var chatID: String { "workspace/" + sourceID + "/" + threadID }
}

struct RoomAgentExcerptTarget: Hashable, Sendable {
    let cardID: String
    let cardDigest: String
    let ownerCode: String
    let conversationID: String
    let relationshipVersion: Int
    let expiresAt: Date
    let shareExpiresAt: Date?

    var chatID: String { "shared/" + conversationID }
    var validUntil: Date { min(expiresAt, shareExpiresAt ?? expiresAt) }

    func sendFields(actorCode: String) -> [String: any Sendable] {
        ["actorCode": actorCode, "relationshipVersion": relationshipVersion,
         "expiresAt": Int((expiresAt.timeIntervalSince1970 * 1_000).rounded())]
    }
}

struct RoomAgentExcerptOption: Identifiable {
    let target: RoomAgentExcerptTarget
    let agentName: String
    let ownerName: String
    var id: String { target.cardID }
}

struct RoomAgentExcerptRoute: Equatable, Sendable {
    let id = UUID()
    let origin: RoomAgentExcerptOrigin
    let target: RoomAgentExcerptTarget

    func matches(origin: RoomAgentExcerptOrigin?, target: RoomAgentExcerptTarget?) -> Bool {
        self.origin == origin && self.target == target
    }

    @MainActor
    func verify(destination: () async throws -> Void, source: () async throws -> Void) async throws {
        try await destination()
        try Task.checkCancellation()
        try await source()
        try Task.checkCancellation()
    }
}

struct RoomAgentExcerptDraft {
    static let maximumSourceBytes = 64 * 1_024
    static let maximumSelectionLength = 2_000
    static let maximumDraftLength = 4_000

    let route: RoomAgentExcerptRoute
    var text: String
    var submission: RoomAgentExcerptSubmission?

    init?(route: RoomAgentExcerptRoute, excerpt: String, previousDraft: String) {
        guard previousDraft.isEmpty, !excerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              excerpt.utf16.count <= Self.maximumSelectionLength else { return nil }
        self.route = route
        text = excerpt
    }

    static func excerpt(from source: String, selection: NSRange) -> String? {
        guard source.utf8.count <= maximumSourceBytes, (1...maximumSelectionLength).contains(selection.length),
              let range = Range(selection, in: source) else { return nil }
        let excerpt = String(source[range])
        return excerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : excerpt
    }
}

struct RoomAgentExcerptSubmission: Equatable {
    let clientID = UUID().uuidString.lowercased()
    let route: RoomAgentExcerptRoute
    let text: String
}

enum RoomAgentExcerptSendOutcome {
    case sent, notSent, unconfirmed

    static func isConfirmedRejection(status: Int, code: String?) -> Bool {
        if status == 409 { return code == "card_busy" || code == "card_conversation_changed" }
        return (400...499).contains(status) && status != 408
    }

    func pending(after attempt: RoomAgentExcerptSubmission, previous: RoomAgentExcerptSubmission?) -> RoomAgentExcerptSubmission? {
        switch self {
        case .sent: nil
        case .notSent: previous
        case .unconfirmed: attempt
        }
    }
}
