import Foundation

@main
struct RoomMatrixContactEvidenceTest {
    typealias Evidence = RoomMatrixContactEvidence
    static let room = "!room:example.test"
    static let initiator = "@initiator:example.test"
    static let recipient = "@recipient:other.test"
    static let memberIds = Evidence.Membership(initiatorJoin: "$created-join", recipientJoin: "$accepted-join", invitation: "$invite")

    static func main() async throws {
        let create = event("$create", "m.room.create", initiator, key: "", body: [
            "type": Evidence.roomType, "room_version": "11", "com.agentstudio.contact.recipient": recipient,
        ])
        let rules = event("$rules", "m.room.join_rules", initiator, key: "", body: ["join_rule": "invite"])
        let history = event("$history", "m.room.history_visibility", initiator, key: "", body: ["history_visibility": "joined"])
        let encryption = event("$encrypt", "m.room.encryption", initiator, key: "", body: ["algorithm": Evidence.megolm])
        let currentJoin = event("$accepted-join", "m.room.member", recipient, key: recipient, body: ["membership": "join"],
            unsigned: ["replaces_state": "$invite", "prev_sender": initiator, "prev_content": ["membership": "invite"]])
        let established = event("$created-join", "m.room.member", initiator, key: initiator, body: ["membership": "join"])
        let invited = event("$invite", "m.room.member", initiator, key: recipient, body: ["membership": "invite"])
        let events = [create, rules, history, encryption, currentJoin, established]
        guard let state = Evidence.currentState(events, roomId: room, own: initiator) else {
            preconditionFailure("Expected an encrypted two-person contact room")
        }
        precondition(state.peer(for: initiator) == recipient)
        precondition(state.peer(for: recipient) == initiator)
        precondition(state.peer(for: "@other:example.test") == nil)
        precondition(Evidence.currentState(events, roomId: room, own: "@other:example.test") == nil)
        precondition(Evidence.currentState(events + [invited], roomId: room, own: initiator) == nil)
        precondition(Evidence.currentState(events.dropLast() + [event("$left", "m.room.member", initiator, key: initiator,
            body: ["membership": "leave"])], roomId: room, own: initiator) == nil)
        let membership = try await Evidence.membership(state) { _ in invited }
        precondition(membership == memberIds)
        let hiddenInvitation = try await Evidence.membership(state) { _ in throw Evidence.HistoryError.notFound }
        precondition(hiddenInvitation == memberIds)
        let falseInvitation = event("$invite", "m.room.member", recipient, key: recipient, body: ["membership": "invite"])
        let incorrect = try await Evidence.membership(state) { _ in falseInvitation }
        precondition(incorrect == nil)
        let profileChange = event("$profile", "m.room.member", recipient, key: recipient, body: ["membership": "join"],
            unsigned: ["replaces_state": "$accepted-join", "prev_sender": recipient, "prev_content": ["membership": "join"]])
        let afterProfileEdit = Evidence.currentState([create, rules, history, encryption, profileChange, established],
                                                     roomId: room, own: recipient)!
        precondition(!afterProfileEdit.sameGeneration(as: state))
        let sameMembership = try await Evidence.membership(afterProfileEdit) {
            $0 == currentJoin.id ? currentJoin : invited
        }
        precondition(sameMembership == memberIds)
        let publicRules = event("$public-rules", "m.room.join_rules", initiator, key: "", body: ["join_rule": "public"])
        precondition(Evidence.currentState([create, publicRules, history, encryption, currentJoin, established],
                                           roomId: room, own: recipient) == nil)

        let pointer = try JSONDecoder().decode(Evidence.Pointer.self, from: Data(#"{"eventId":"$notice","receiptId":"$legacy"}"#.utf8))
        let body: [String: Any] = [
            "msgtype": "m.notice", Evidence.compatibilityKey: [
                "version": 1, "roomId": room, "initiator": initiator, "recipient": recipient, "receiptId": "$legacy",
                "membership": ["initiatorJoin": "$created-join", "recipientJoin": "$accepted-join", "invitation": "$invite"],
            ],
        ]
        let clear = event("$notice", "m.room.message", recipient, body: body)
        let wire = encrypted("$notice")
        let legacy = encrypted("$legacy")
        let legacyPointer = Evidence.LegacyPointer(eventId: "$legacy")
        precondition(Evidence.matchesLegacyHistoryPointer(legacyPointer, wire: legacy, scope: state))
        precondition(!Evidence.matchesLegacyHistoryPointer(legacyPointer, wire: encrypted("$legacy", sender: initiator), scope: state))
        precondition(!Evidence.matchesLegacyHistoryPointer(legacyPointer, wire: encrypted("$other"), scope: state))
        precondition(!Evidence.matchesLegacyHistoryPointer(legacyPointer, wire: encrypted("$legacy", redacted: true), scope: state))
        func accepts(_ n: RoomMatrixContactEvent = wire, _ l: RoomMatrixContactEvent = legacy,
                     _ c: RoomMatrixContactEvent = clear, _ p: Evidence.Pointer = pointer) -> Bool {
            Evidence.accepts(pointer: p, notice: n, legacy: l, decrypted: c, scope: state, membership: memberIds)
        }
        precondition(accepts())
        precondition(!accepts(encrypted("$notice", sender: initiator)))
        precondition(!accepts(encrypted("$notice", roomId: "!wrong:example.test")))
        precondition(!accepts(encrypted("$notice", roomId: nil)))
        precondition(!accepts(encrypted("$notice", redacted: true)))
        precondition(!accepts(event("$notice", "m.room.message", recipient, body: body)))
        precondition(!accepts(wire, encrypted("$legacy", redacted: true)))
        precondition(!accepts(wire, encrypted("$legacy", sender: initiator)))
        precondition(!accepts(wire, encrypted("$legacy", roomId: "!wrong:example.test")))
        precondition(!accepts(wire, encrypted("$unrelated")))
        precondition(!accepts(wire, legacy, event("$notice", "m.room.message", recipient, body: body.merging(
            ["m.relates_to": ["rel_type": "m.replace"]], uniquingKeysWith: { _, new in new }))))
        precondition(!accepts(wire, legacy, clear, .init(eventId: "$notice", receiptId: "$notice")))
        var stale = body[Evidence.compatibilityKey] as! [String: Any]
        stale["membership"] = ["initiatorJoin": "$created-join", "recipientJoin": "$old-join", "invitation": "$invite"]
        precondition(!accepts(wire, legacy, event("$notice", "m.room.message", recipient,
            body: ["msgtype": "m.notice", Evidence.compatibilityKey: stale])))
        print("Matrix contact evidence rejects stale membership, plaintext, forged room, sender, anchor and redacted receipts.")
    }

    static func encrypted(_ id: String, sender: String = recipient, roomId: String? = room, redacted: Bool = false) -> RoomMatrixContactEvent {
        event(id, "m.room.encrypted", sender, roomId: roomId,
            body: ["algorithm": Evidence.megolm, "session_id": "fixture-session", "ciphertext": "fixture"],
            unsigned: redacted ? ["redacted_because": [:]] : [:])
    }

    static func event(_ id: String, _ type: String, _ sender: String, roomId: String? = room, key: String? = nil,
                      body: [String: Any], unsigned: [String: Any] = [:]) -> RoomMatrixContactEvent {
        var value: [String: Any] = ["event_id": id, "type": type, "sender": sender, "content": body, "unsigned": unsigned]
        value["room_id"] = roomId
        value["state_key"] = key
        return try! JSONDecoder().decode(RoomMatrixContactEvent.self, from: JSONSerialization.data(withJSONObject: value))
    }
}
