import Foundation

@main
struct RoomAgentExcerptDraftTest {
    @MainActor
    static func main() async {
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
        precondition(RoomAgentExcerptSendOutcome.isConfirmedRejection(status: 409, code: "card_busy"))
        precondition(RoomAgentExcerptSendOutcome.isConfirmedRejection(status: 429, code: "card_rate_limited"))
        precondition(!RoomAgentExcerptSendOutcome.isConfirmedRejection(status: 408, code: nil))
        precondition(!RoomAgentExcerptSendOutcome.isConfirmedRejection(status: 502, code: nil))
        precondition(RoomAgentExcerptSendOutcome.notSent.pending(after: submission, previous: nil) == nil)
        precondition(RoomAgentExcerptSendOutcome.notSent.pending(after: submission, previous: retry) == retry)
        precondition(RoomAgentExcerptSendOutcome.unconfirmed.pending(after: submission, previous: nil) == submission)
        precondition(RoomAgentExcerptSendOutcome.sent.pending(after: submission, previous: retry) == nil)
        await checkDelayedCardRevocation(route)
        print("Agent excerpt selection, destination-first source proof, and receipt outcome checks passed.")
    }

    @MainActor
    private static func checkDelayedCardRevocation(_ route: RoomAgentExcerptRoute) async {
        enum SourceError: Error { case pairedDeviceRevoked }
        let (cardStarted, startCard) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        let (cardReleased, releaseCard) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        var remotePairValid = true
        var sourceReads = 0
        var cardSends = 0
        let attempt = Task { @MainActor in
            do {
                try await route.verify(destination: {
                    startCard.yield(())
                    for await _ in cardReleased { break }
                }, source: {
                    sourceReads += 1
                    guard remotePairValid else { throw SourceError.pairedDeviceRevoked }
                })
                // The iPhone still has the old local pairing while the simulated source has revoked it.
                precondition(route.matches(origin: route.origin, target: route.target))
                cardSends += 1
            } catch SourceError.pairedDeviceRevoked {
                return
            } catch {
                preconditionFailure("Unexpected preflight failure: \(error)")
            }
        }
        for await _ in cardStarted { break }
        precondition(sourceReads == 0 && cardSends == 0)
        remotePairValid = false
        releaseCard.yield(())
        await attempt.value
        startCard.finish()
        releaseCard.finish()
        precondition(sourceReads == 1 && cardSends == 0)
    }
}
