import Foundation

@main
struct RoomAgentExcerptDraftTest {
    static func main() {
        let text = "Private prefix 🐈 Selected text\nsecond line\nPrivate suffix"
        let selected = "🐈 Selected text\nsecond line"
        let range = (text as NSString).range(of: selected)
        precondition(RoomAgentExcerptDraft.excerpt(from: text, selection: range) == selected)
        precondition(RoomAgentExcerptDraft.excerpt(from: text, selection: NSRange(location: range.location, length: 1)) == nil)
        precondition(RoomAgentExcerptDraft.excerpt(from: text, selection: NSRange(location: 0, length: 0)) == nil)
        precondition(RoomAgentExcerptDraft.excerpt(from: " \n ", selection: NSRange(location: 0, length: 3)) == nil)
        let long = String(repeating: "x", count: RoomAgentExcerptDraft.maximumSourceBytes + 1)
        precondition(RoomAgentExcerptDraft.excerpt(from: long, selection: NSRange(location: 0, length: 1)) == nil)
        let oversized = String(repeating: "x", count: RoomAgentExcerptDraft.maximumSelectionLength + 1)
        precondition(RoomAgentExcerptDraft.excerpt(from: oversized, selection: NSRange(location: 0, length: oversized.count)) == nil)

        let session = UUID()
        let sourceURL = URL(string: "https://source.example.test")!
        func origin(_ sessionID: UUID = session, _ pairing: String = "A", _ thread: String = "thread",
                    _ message: String = "reply", _ body: String = "original") -> RoomAgentExcerptOrigin {
            .init(sessionID: sessionID, sourceID: "source", sourceURL: sourceURL, deviceDigest: pairing,
                  threadID: thread, agentID: "agent", messageID: message, contentDigest: body)
        }
        let expiry = Date(timeIntervalSince1970: 1_800_000_000.123)
        func target(_ owner: String = "friend", _ conversation: String = "conversation", _ version: Int = 2,
                    _ card: String = "published", _ expiresAt: Date = expiry, _ shareExpiresAt: Date? = nil) -> RoomAgentExcerptTarget {
            .init(cardID: "card", cardDigest: card, ownerCode: owner, conversationID: conversation,
                  relationshipVersion: version, expiresAt: expiresAt, shareExpiresAt: shareExpiresAt)
        }
        let route = RoomAgentExcerptRoute(origin: origin(), target: target())
        precondition(route.matches(origin: origin(), target: target()))
        precondition(!route.matches(origin: origin(UUID()), target: target()))
        precondition(!route.matches(origin: origin(session, "repaired"), target: target()))
        precondition(!route.matches(origin: origin(session, "A", "friend-thread"), target: target()))
        precondition(!route.matches(origin: origin(session, "A", "thread", "different"), target: target()))
        precondition(!route.matches(origin: origin(session, "A", "thread", "reply", "changed"), target: target()))
        precondition(!route.matches(origin: origin(), target: target("different")))
        precondition(!route.matches(origin: origin(), target: target("friend", "reopened")))
        precondition(!route.matches(origin: origin(), target: target("friend", "conversation", 3)))
        precondition(!route.matches(origin: origin(), target: target("friend", "conversation", 2, "rotated")))
        precondition(!route.matches(origin: origin(), target: target("friend", "conversation", 2, "published", expiry.addingTimeInterval(1))))
        let shorterShare = target("friend", "conversation", 2, "published", expiry, expiry.addingTimeInterval(-10))
        precondition(shorterShare.validUntil == expiry.addingTimeInterval(-10))
        precondition(!route.matches(origin: origin(), target: shorterShare))
        precondition(!route.matches(origin: nil, target: target()))
        precondition(!route.matches(origin: origin(), target: nil))

        precondition(RoomAgentExcerptDraft(route: route, excerpt: selected, previousDraft: "Keep current draft") == nil)
        precondition(RoomAgentExcerptDraft(route: route, excerpt: oversized, previousDraft: "") == nil)
        var draft = RoomAgentExcerptDraft(route: route, excerpt: selected, previousDraft: "")!
        precondition(draft.text == selected)
        draft.text = "Edited before sending"
        let submission = RoomAgentExcerptSubmission(route: draft.route, text: draft.text)
        let retry = submission
        precondition(retry.clientID == submission.clientID && retry.text == "Edited before sending")
        precondition(UUID(uuidString: retry.clientID) != nil)
        precondition(target().sendFields(actorCode: "me")["expiresAt"] as? Int == 1_800_000_000_123)
        print("Agent excerpt selection, exact source and grant, draft precedence, and stable retry checks passed.")
    }
}
