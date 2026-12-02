import Foundation

@main
struct RoomMatrixContactEvidenceTests {
    static let room = "!contact:example.test"
    static let own = "@first:example.test"
    static let peer = "@second:example.test"

    static func main() async throws {
        check(RoomMatrixRoomKind.fromCreation(["room_version": "11"])?.allowsSending == true,
              "ordinary encrypted rooms can send")
        let contact = RoomMatrixRoomKind.fromCreation(["room_version": "11", "type": "com.agentstudio.contact.v1"])
        check(contact == .contact && contact?.allowsSending == false, "a verified contact stays read-only")
        check(RoomMatrixRoomKind.fromCreation(["room_version": "11", "type": "m.space"]) == nil,
              "another custom room cannot be treated as standard")
        check(RoomMatrixRoomKind.fromCreation(["creator": own]) == nil,
              "ambiguous or redacted creation state cannot become writable")

        let create = event("$create", "m.room.create", own, key: "", body: [
            "type": "com.agentstudio.contact.v1", "room_version": "11", "com.agentstudio.contact.recipient": peer,
        ])
        let joinRules = event("$rule", "m.room.join_rules", own, key: "", body: ["join_rule": "invite"])
        let history = event("$history", "m.room.history_visibility", own, key: "", body: ["history_visibility": "joined"])
        let encryption = event("$meg", "m.room.encryption", own, key: "", body: ["algorithm": "m.megolm.v1.aes-sha2"])
        let initiatorJoin = event("$own", "m.room.member", own, key: own, body: ["membership": "join"])
        let recipientJoin = event("$peer", "m.room.member", peer, key: peer, body: ["membership": "join"], unsigned: [
            "replaces_state": "$invite", "prev_content": ["membership": "invite"], "prev_sender": own,
        ])
        let profileJoin = event("$profile", "m.room.member", peer, key: peer, body: ["membership": "join"], unsigned: [
            "replaces_state": "$peer", "prev_content": ["membership": "join"], "prev_sender": peer,
        ])
        let invite = event("$invite", "m.room.member", own, key: peer, body: ["membership": "invite"])
        let state = [create, joinRules, history, encryption, initiatorJoin, profileJoin]
        let scope = try require(RoomMatrixContactEvidence.currentState(state, roomId: room, own: own))
        let generation = try await require(RoomMatrixContactEvidence.membership(scope) { id in
            switch id {
            case "$peer": recipientJoin
            case "$invite": invite
            default: throw FixtureError.unexpected
            }
        })
        check(generation.recipientJoin == "$peer", "profile changes keep the original join generation")
        let stateOnly = event("$profile", "m.room.member", peer, key: peer, body: ["membership": "join"],
                              unsigned: ["replaces_state": "$peer"])
        let contextScope = try require(RoomMatrixContactEvidence.currentState(
            state.filter { $0 != profileJoin } + [stateOnly], roomId: room, own: own
        ))
        let enriched = try await RoomMatrixContactEvidence.membership(contextScope) { id in
            switch id {
            case "$profile": profileJoin
            case "$peer": recipientJoin
            case "$invite": invite
            default: throw FixtureError.unexpected
            }
        }
        check(enriched == generation, "authoritative event context fills in the missing previous membership")
        check(contextScope.sameGeneration(as: scope), "event context can enrich unsigned data without changing the member generation")
        let fallback = try await RoomMatrixContactEvidence.membership(scope) { id in
            if id == "$peer" { return recipientJoin }
            throw RoomMatrixContactEvidence.HistoryError.notFound
        }
        check(fallback == generation, "authenticated joined-only history can supply exact prior invite through unsigned state")
        let stale = event("$peer", "m.room.member", peer, key: peer, body: ["membership": "join"], unsigned: [
            "replaces_state": "$invite", "prev_content": ["membership": "invite"], "prev_sender": peer,
        ])
        let badFallback = try await RoomMatrixContactEvidence.membership(scope) { id in
            if id == "$peer" { return stale }
            throw RoomMatrixContactEvidence.HistoryError.notFound
        }
        check(badFallback == nil, "recipient-origin invite metadata cannot substitute for the initiator's invite")

        let extra = event("$removed", "m.room.member", "@third:example.test", key: "@third:example.test",
                          body: ["membership": "leave"])
        check(RoomMatrixContactEvidence.currentState(state + [extra], roomId: room, own: own) == nil,
              "third participant, including former participant, breaks room policy")
        check(RoomMatrixContactEvidence.currentState(state.filter { $0 != history }, roomId: room, own: own) == nil,
              "missing joined history proof fails closed")
        check(RoomMatrixContactEvidence.currentState(state + [initiatorJoin], roomId: room, own: own) == nil,
              "duplicate current membership slot fails closed")
        check(RoomMatrixContactEvidence.currentState(state, roomId: room, own: "@third:example.test") == nil,
              "owner must be one of the two current participants")

        let wire = event("$receipt", "m.room.encrypted", peer, body: ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "opaque"])
        let correct: [String: Any] = ["roomId": room, "initiator": own, "recipient": peer, "membership": [
            "invitation": "$invite", "initiatorJoin": "$own", "recipientJoin": "$peer",
        ]]
        let valid = event("$receipt", "com.agentstudio.contact.accept.v1", peer, body: correct)
        let clear = event("$receipt", "com.agentstudio.contact.accept.v1", peer, body: correct)
        let redacted = event("$receipt", "m.room.encrypted", peer, body: ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "opaque"],
                             unsigned: ["redacted_because": ["event_id": "$redaction"]])
        check(RoomMatrixContactEvidence.accepts(wire: wire, decrypted: valid, scope: scope, membership: generation), "exact encrypted receipt")
        check(!RoomMatrixContactEvidence.accepts(wire: clear, decrypted: valid, scope: scope, membership: generation), "plaintext receipt")
        check(!RoomMatrixContactEvidence.accepts(wire: redacted, decrypted: valid, scope: scope, membership: generation), "redacted receipt")
        check(!RoomMatrixContactEvidence.accepts(wire: wire, decrypted: nil, scope: scope, membership: generation), "undecryptable receipt")
        let oldBody = correct.merging(["membership": ["invitation": "$old", "initiatorJoin": "$own", "recipientJoin": "$peer"]]) { _, next in next }
        let old = event("$receipt", "com.agentstudio.contact.accept.v1", peer, body: oldBody)
        check(!RoomMatrixContactEvidence.accepts(wire: wire, decrypted: old, scope: scope, membership: generation), "old invitation receipt")
        let foreign = event("$other", "com.agentstudio.contact.accept.v1", peer, body: correct)
        check(!RoomMatrixContactEvidence.accepts(wire: wire, decrypted: foreign, scope: scope, membership: generation), "mismatched decrypted event ID")
        let wrongSender = event("$receipt", "com.agentstudio.contact.accept.v1", own, body: correct)
        check(!RoomMatrixContactEvidence.accepts(wire: wire, decrypted: wrongSender, scope: scope, membership: generation), "initiator cannot accept for recipient")
        print("Matrix contact evidence fixtures passed")
    }

    private enum FixtureError: Error { case unexpected }

    private static func require<T>(_ value: T?) throws -> T {
        guard let value else { throw FixtureError.unexpected }
        return value
    }

    private static func check(_ value: @autoclosure () -> Bool, _ explanation: String) {
        precondition(value(), explanation)
    }

    private static func event(
        _ id: String, _ type: String, _ sender: String, key: String? = nil, body: [String: Any],
        unsigned: [String: Any]? = nil
    ) -> RoomMatrixContactEvent {
        var json: [String: Any] = ["room_id": room, "event_id": id, "type": type, "sender": sender, "content": body]
        json["state_key"] = key
        json["unsigned"] = unsigned
        return try! JSONDecoder().decode(RoomMatrixContactEvent.self, from: JSONSerialization.data(withJSONObject: json))
    }
}
