import Foundation
import MatrixRustSDK
import Synchronization

struct RoomMatrixContactProof: Sendable {
    let state: RoomMatrixContactEvidence.State
    let expires: ContinuousClock.Instant

    func peer(for owner: String) -> String { state.initiator == owner ? state.recipient : state.initiator }
}

struct RoomMatrixContactVerifier: Sendable {
    private struct Context: Decodable, Sendable {
        let event: RoomMatrixContactEvent
        let state: [RoomMatrixContactEvent]?
    }
    private struct Joined: Decodable, Sendable {
        struct Profile: Decodable, Sendable {}
        let joined: [String: Profile]
    }
    private typealias Evidence = RoomMatrixContactEvidence

    let http: RoomHTTP
    let homeserver: URL
    let owner: String
    let token: String

    func historyScope(for room: Room) async throws -> RoomMatrixContactEvidence.State? {
        if let legacy = try? await legacyHistoryScope(for: room) { return legacy }
        return try await proof(for: room)?.state
    }

    private func legacyHistoryScope(for room: Room) async throws -> RoomMatrixContactEvidence.State? {
        let roomId = room.id()
        let hint = try await legacyPointer(roomId: roomId)
        guard Evidence.isEventId(hint.eventId),
              let state = try await currentState(roomId: roomId),
              let membership = try await Evidence.membership(state, fetch: { try await fetchMembership(roomId, eventId: $0) }),
              let wire = try? await fetch(roomId, eventId: hint.eventId),
              Evidence.matchesLegacyHistoryPointer(hint, wire: wire, scope: state),
              let context = try? await eventContext(roomId: roomId, eventId: hint.eventId),
              context.event.id == wire.id, context.event.sender == wire.sender,
              let historicState = Evidence.currentState(context.state ?? [], roomId: roomId, own: owner),
              try await Evidence.membership(historicState, fetch: { try await fetchMembership(roomId, eventId: $0) }) == membership,
              try await legacyPointer(roomId: roomId) == hint,
              try await Self.localScope(room, matches: state) else { return nil }
        return state
    }

    func proof(for room: Room) async throws -> RoomMatrixContactProof? {
        let roomId = room.id()
        guard room.membership() == .joined, room.encryptionState() == .encrypted else { return nil }
        async let readState = currentState(roomId: roomId)
        async let readPointer = pointer(roomId: roomId)
        let (input, pointer) = try await (readState, readPointer)
        guard let state = input, pointer.isValid,
              let membership = try await Evidence.membership(state, fetch: { try await fetchMembership(roomId, eventId: $0) }) else {
            return nil
        }

        try Task.checkCancellation()
        guard let clear = try await decryptReceipt(room, eventId: pointer.eventId, recipient: state.recipient) else { return nil }
        // Read both original wire events after SDK decryption. The pointer has no author authority.
        async let notice = fetch(roomId, eventId: pointer.eventId)
        async let legacy = fetch(roomId, eventId: pointer.receiptId)
        async let current = currentState(roomId: roomId)
        async let currentPointer = self.pointer(roomId: roomId)
        async let joined = http.call(
            Joined.self, origin: homeserver, path: "_matrix/client/v3/rooms", token: token,
            maximumResponseBytes: 128 * 1024, pathComponents: [roomId, "joined_members"]
        )
        let (wireNotice, wireLegacy) = try await (notice, legacy)
        guard Evidence.accepts(pointer: pointer, notice: wireNotice, legacy: wireLegacy, decrypted: clear,
                               scope: state, membership: membership),
              try await currentPointer == pointer,
              let rechecked = try await current, rechecked.sameGeneration(as: state),
              Set(try await joined.joined.keys) == Set([state.initiator, state.recipient]),
              try await Self.localScope(room, matches: state) else { return nil }
        try Task.checkCancellation()
        return RoomMatrixContactProof(state: state, expires: .now.advanced(by: .seconds(45)))
    }

    static func localScope(_ room: Room, matches state: RoomMatrixContactEvidence.State) async throws -> Bool {
        guard room.id() == state.roomId, room.membership() == .joined, room.encryptionState() == .encrypted else { return false }
        async let members = room.stateEvents(eventType: .roomMember)
        async let create = room.stateEvents(eventType: .roomCreate)
        async let rules = room.stateEvents(eventType: .roomJoinRules)
        async let history = room.stateEvents(eventType: .roomHistoryVisibility)
        async let encryption = room.stateEvents(eventType: .roomEncryption)
        let memberEvents = try await members
        guard memberEvents.count == 2,
              memberEvents.first(where: { $0.stateKey == state.initiator })?.eventId == state.initiatorState.id,
              memberEvents.first(where: { $0.stateKey == state.recipient })?.eventId == state.recipientState.id else { return false }
        let policyEvents = try await [create, rules, history, encryption]
        return policyEvents.map { $0.first(where: { $0.stateKey == "" })?.eventId } ==
            state.policyEventIds.map(Optional.some) && room.membership() == .joined && room.encryptionState() == .encrypted
    }

    private func legacyPointer(roomId: String) async throws -> Evidence.LegacyPointer {
        try await http.call(Evidence.LegacyPointer.self, origin: homeserver, path: "_matrix/client/v3/user", token: token,
            maximumResponseBytes: 4096, pathComponents: [owner, "rooms", roomId, "account_data", Evidence.legacyReceiptPointer])
    }

    private func pointer(roomId: String) async throws -> Evidence.Pointer {
        try await http.call(Evidence.Pointer.self, origin: homeserver, path: "_matrix/client/v3/user", token: token,
            maximumResponseBytes: 4096, pathComponents: [owner, "rooms", roomId, "account_data", Evidence.receiptPointer])
    }

    private func currentState(roomId: String) async throws -> Evidence.State? {
        let events = try await http.call(
            [RoomMatrixContactEvent].self, origin: homeserver, path: "_matrix/client/v3/rooms", token: token,
            maximumResponseBytes: 1024 * 1024, pathComponents: [roomId, "state"]
        )
        return Evidence.currentState(events, roomId: roomId, own: owner)
    }

    private func fetch(_ roomId: String, eventId: String) async throws -> RoomMatrixContactEvent {
        do {
            return try await http.call(
                RoomMatrixContactEvent.self, origin: homeserver, path: "_matrix/client/v3/rooms", token: token,
                maximumResponseBytes: 128 * 1024, pathComponents: [roomId, "event", eventId]
            )
        } catch let error as RoomServerError where error.status == 404 {
            throw Evidence.HistoryError.notFound
        }
    }

    private func fetchMembership(_ roomId: String, eventId: String) async throws -> RoomMatrixContactEvent {
        let wire = try await fetch(roomId, eventId: eventId)
        guard wire.roomId == roomId, wire.id == eventId else { throw Evidence.HistoryError.invalidScope }
        guard wire.type == "m.room.member", wire.content.membership == "join",
              let predecessor = wire.unsigned?.replacesState, wire.unsigned?.previousMembership == nil else { return wire }
        let context = try await eventContext(roomId: roomId, eventId: eventId).event
        guard context.id == wire.id, context.sender == wire.sender, context.type == wire.type,
              context.stateKey == wire.stateKey, context.content.membership == "join",
              !context.isRedacted, !wire.isRedacted, context.roomId == nil || context.roomId == roomId,
              context.unsigned?.replacesState == predecessor else { return wire }
        return context
    }

    private func eventContext(roomId: String, eventId: String) async throws -> Context {
        try await http.call(
            Context.self, origin: homeserver, path: "_matrix/client/v3/rooms", token: token, maximumResponseBytes: 1024 * 1024,
            pathComponents: [roomId, "context", eventId], queryItems: [URLQueryItem(name: "limit", value: "0")]
        )
    }

    private func decryptReceipt(_ room: Room, eventId: String, recipient: String) async throws -> RoomMatrixContactEvent? {
        let timeline = try await room.timelineWithConfiguration(configuration: .init(
            focus: .event(eventId: eventId, numContextEvents: 0, threadMode: .automatic(hideThreadedEvents: false)),
            filter: .all, internalIdPrefix: nil, dateDividerMode: .daily,
            trackReadReceipts: .disabled, reportUtds: false
        ))
        let listener = RoomMatrixReceiptListener(eventId: eventId, recipient: recipient)
        let handle = await timeline.addListener(listener: listener)
        defer { handle.cancel() }
        return listener.receipt()
    }
}

private final class RoomMatrixReceiptListener: TimelineListener {
    private let eventId: String
    private let recipient: String
    private let received = Mutex<RoomMatrixContactEvent?>(nil)

    init(eventId: String, recipient: String) {
        self.eventId = eventId
        self.recipient = recipient
    }

    func receipt() -> RoomMatrixContactEvent? { received.withLock { $0 } }

    func onUpdate(diff: [TimelineDiff]) {
        for change in diff {
            switch change {
            case .reset(let values):
                received.withLock { $0 = nil }
                for value in values { inspect(value) }
            case .append(let values):
                for value in values { inspect(value) }
            case .pushFront(let value), .pushBack(let value), .insert(_, let value), .set(_, let value):
                inspect(value)
            default:
                continue
            }
        }
    }

    private func inspect(_ value: TimelineItem) {
        guard let event = value.asEvent(), case .eventId(let id) = event.eventOrTransactionId, id == eventId else { return }
        let receipt: RoomMatrixContactEvent?
        if event.isRemote, event.sender == recipient,
           case .msgLike(let content) = event.content,
           case .message(let message) = content.kind, !message.isEdited, case .notice = message.msgType,
           case .none = event.lazyProvider.getShields(strict: true),
           let json = event.lazyProvider.latestJson(),
           json.utf8.count <= 16 * 1024,
           let decoded = try? JSONDecoder().decode(RoomMatrixContactEvent.self, from: Data(json.utf8)),
           decoded.id == id, decoded.sender == event.sender {
            receipt = decoded
        } else {
            receipt = nil
        }
        received.withLock { $0 = receipt }
    }
}
