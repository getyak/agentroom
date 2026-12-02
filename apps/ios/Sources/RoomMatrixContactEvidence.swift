import Foundation

struct RoomMatrixContactEvent: Decodable, Equatable, Sendable {
    let id: String
    let type: String
    let sender: String
    let roomId: String?
    let stateKey: String?
    let content: Content
    let unsigned: Unsigned?

    var isRedacted: Bool { unsigned?.isRedacted == true }

    private enum CodingKeys: String, CodingKey {
        case id = "event_id"
        case roomId = "room_id"
        case stateKey = "state_key"
        case content, sender, type, unsigned
    }

    struct Content: Decodable, Equatable, Sendable {
        let type: String?
        let contactRecipient: String?
        let roomVersion: String?
        let joinRule: String?
        let historyVisibility: String?
        let algorithm: String?
        let ciphertext: String?
        let membership: String?
        let receipt: RoomMatrixContactEvidence.Membership?
        let roomId: String?
        let initiator: String?
        let recipient: String?

        private enum CodingKeys: String, CodingKey {
            case contactRecipient = "com.agentstudio.contact.recipient"
            case roomVersion = "room_version"
            case joinRule = "join_rule"
            case historyVisibility = "history_visibility"
            case type, algorithm, ciphertext, membership, roomId, initiator, recipient
        }

        init(from decoder: any Decoder) throws {
            let contents = try decoder.container(keyedBy: CodingKeys.self)
            func string(_ key: CodingKeys) -> String? { try? contents.decode(String.self, forKey: key) }
            type = string(.type)
            contactRecipient = string(.contactRecipient)
            roomVersion = string(.roomVersion)
            joinRule = string(.joinRule)
            historyVisibility = string(.historyVisibility)
            algorithm = string(.algorithm)
            ciphertext = string(.ciphertext)
            membership = string(.membership)
            receipt = try? contents.decode(RoomMatrixContactEvidence.Membership.self, forKey: .membership)
            roomId = string(.roomId)
            initiator = string(.initiator)
            recipient = string(.recipient)
        }
    }

    struct Unsigned: Decodable, Equatable, Sendable {
        let replacesState: String?
        let previousSender: String?
        let previousMembership: String?
        let isRedacted: Bool

        private struct PreviousContent: Decodable {
            let membership: String?
        }

        private enum CodingKeys: String, CodingKey {
            case replacesState = "replaces_state"
            case previousSender = "prev_sender"
            case previousContent = "prev_content"
            case redactedBecause = "redacted_because"
        }

        init(from decoder: any Decoder) throws {
            let contents = try decoder.container(keyedBy: CodingKeys.self)
            replacesState = try? contents.decode(String.self, forKey: .replacesState)
            previousSender = try? contents.decode(String.self, forKey: .previousSender)
            previousMembership = (try? contents.decode(PreviousContent.self, forKey: .previousContent))?.membership
            isRedacted = contents.contains(.redactedBecause)
        }
    }
}

enum RoomMatrixRoomKind: Equatable, Sendable {
    case standard
    case contact

    var allowsSending: Bool { self == .standard }

    static func fromCreation(_ content: [String: Any]) -> Self? {
        // Older Matrix redactions could strip both the type and room_version.
        guard let version = content["room_version"] as? String, !version.isEmpty else { return nil }
        if content["type"] == nil { return .standard }
        return content["type"] as? String == RoomMatrixContactEvidence.roomType ? .contact : nil
    }
}

enum RoomMatrixContactEvidence {
    static let roomType = "com.agentstudio.contact.v1"
    static let receiptType = "com.agentstudio.contact.accept.v1"
    static let receiptPointer = "com.agentstudio.contact.receipt.v1"
    static let megolm = "m.megolm.v1.aes-sha2"

    struct Membership: Decodable, Equatable, Sendable {
        let initiatorJoin: String
        let recipientJoin: String
        let invitation: String
    }

    struct State: Equatable, Sendable {
        let roomId: String
        let initiator: String
        let recipient: String
        let initiatorState: RoomMatrixContactEvent
        let recipientState: RoomMatrixContactEvent
        let policyEventIds: [String]

        func sameGeneration(as other: State) -> Bool {
            roomId == other.roomId && initiator == other.initiator && recipient == other.recipient &&
                initiatorState.id == other.initiatorState.id && recipientState.id == other.recipientState.id &&
                policyEventIds == other.policyEventIds
        }
    }

    enum HistoryError: Error {
        case notFound
    }

    static func currentState(_ events: [RoomMatrixContactEvent], roomId: String, own: String) -> State? {
        func single(_ type: String) -> RoomMatrixContactEvent? {
            let candidates = events.filter { $0.type == type && $0.stateKey == "" }
            guard candidates.count == 1, let entry = candidates.first,
                  authentic(entry, roomId: roomId) else { return nil }
            return entry
        }

        guard let create = single("m.room.create"), create.content.type == roomType,
              let roomVersion = create.content.roomVersion, !roomVersion.isEmpty,
              let recipient = create.content.contactRecipient, recipient != create.sender,
              own == create.sender || own == recipient,
              let rules = single("m.room.join_rules"), rules.content.joinRule == "invite",
              let history = single("m.room.history_visibility"), history.content.historyVisibility == "joined",
              let encryption = single("m.room.encryption"), encryption.content.algorithm == megolm else { return nil }

        let members = events.filter { $0.type == "m.room.member" }
        guard members.count == 2,
              let initiatorState = members.first(where: { joined($0, user: create.sender, roomId: roomId) }),
              let recipientState = members.first(where: { joined($0, user: recipient, roomId: roomId) }) else { return nil }

        return State(roomId: roomId, initiator: create.sender, recipient: recipient,
                     initiatorState: initiatorState, recipientState: recipientState,
                     policyEventIds: [create.id, rules.id, history.id, encryption.id])
    }

    static func membership(_ state: State, fetch: @Sendable (String) async throws -> RoomMatrixContactEvent) async throws -> Membership? {
        guard let initiator = try await firstJoin(state.initiatorState, user: state.initiator, roomId: state.roomId, fetch: fetch),
              let recipient = try await firstJoin(state.recipientState, user: state.recipient, roomId: state.roomId, fetch: fetch),
              let previous = recipient.unsigned, previous.previousMembership == "invite",
              let inviteId = previous.replacesState, isEventId(inviteId) else { return nil }

        do {
            let invite = try await fetch(inviteId)
            guard authentic(invite, roomId: state.roomId), invite.id == inviteId,
                  invite.type == "m.room.member", invite.stateKey == state.recipient, invite.sender == state.initiator,
                  invite.content.membership == "invite" else { return nil }
        } catch HistoryError.notFound {
            // Joined-only history can hide the invitation even from its recipient.
            // The exact prior ID and invite membership are already bound to this join.
            guard previous.previousSender == state.initiator else { return nil }
        }
        return Membership(initiatorJoin: initiator.id, recipientJoin: recipient.id, invitation: inviteId)
    }

    static func accepts(wire: RoomMatrixContactEvent, decrypted: RoomMatrixContactEvent?,
                        scope: State, membership: Membership) -> Bool {
        guard authentic(wire, roomId: scope.roomId), wire.stateKey == nil,
              wire.type == "m.room.encrypted", wire.sender == scope.recipient, wire.content.algorithm == megolm,
              let ciphertext = wire.content.ciphertext, !ciphertext.isEmpty,
              let decrypted, authentic(decrypted, roomId: scope.roomId), decrypted.stateKey == nil,
              decrypted.id == wire.id, decrypted.type == receiptType, decrypted.sender == scope.recipient else { return false }
        return decrypted.content.roomId == scope.roomId && decrypted.content.initiator == scope.initiator &&
            decrypted.content.recipient == scope.recipient && decrypted.content.receipt == membership
    }

    static func isEventId(_ id: String) -> Bool {
        id.hasPrefix("$") && id.utf8.count > 1 && id.utf8.count <= 255 &&
            id.rangeOfCharacter(from: .whitespacesAndNewlines.union(.controlCharacters)) == nil
    }

    private static func firstJoin(_ starting: RoomMatrixContactEvent, user: String, roomId: String,
                                  fetch: @Sendable (String) async throws -> RoomMatrixContactEvent) async throws -> RoomMatrixContactEvent? {
        var event = starting
        var seen = Set<String>()
        for _ in 0..<20 {
            guard joined(event, user: user, roomId: roomId), seen.insert(event.id).inserted else { return nil }
            if let predecessor = event.unsigned?.replacesState, event.unsigned?.previousMembership == nil {
                // Some homeservers retain the preceding ID in /state but only
                // provide its membership/sender in the join's event context.
                let enriched = try await fetch(event.id)
                guard enriched.id == event.id, joined(enriched, user: user, roomId: roomId),
                      enriched.unsigned?.replacesState == predecessor,
                      enriched.unsigned?.previousMembership != nil else { return nil }
                event = enriched
            }
            guard event.unsigned?.previousMembership == "join" else { return event }
            guard let previous = event.unsigned?.replacesState, isEventId(previous) else { return nil }
            event = try await fetch(previous)
            guard event.id == previous else { return nil }
        }
        return nil
    }

    private static func joined(_ event: RoomMatrixContactEvent, user: String, roomId: String) -> Bool {
        authentic(event, roomId: roomId) && event.type == "m.room.member" && event.stateKey == user &&
            event.sender == user && event.content.membership == "join"
    }

    private static func authentic(_ event: RoomMatrixContactEvent, roomId: String) -> Bool {
        !event.isRedacted && isEventId(event.id) && (event.roomId == nil || event.roomId == roomId)
    }
}
