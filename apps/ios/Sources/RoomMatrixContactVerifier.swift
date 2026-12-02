import Foundation
import MatrixRustSDK
import Synchronization

struct RoomMatrixContactProof: Sendable {
    let state: RoomMatrixContactEvidence.State
    let receiptId: String
    let membership: RoomMatrixContactEvidence.Membership
    let expires: ContinuousClock.Instant

    func peer(for owner: String) -> String { state.initiator == owner ? state.recipient : state.initiator }

    func matches(_ other: Self) -> Bool {
        state.policyEventIds == other.state.policyEventIds && membership == other.membership && receiptId == other.receiptId
    }
}

struct RoomMatrixContactVerifier: Sendable {
    private struct Pointer: Decodable, Sendable { let eventId: String }
    private struct Context: Decodable, Sendable { let event: RoomMatrixContactEvent }
    private struct Joined: Decodable, Sendable {
        struct Profile: Decodable, Sendable {}
        let joined: [String: Profile]
    }
    private typealias Evidence = RoomMatrixContactEvidence

    let http: RoomHTTP
    let homeserver: URL
    let owner: String
    let token: String

    func proof(for room: Room) async throws -> RoomMatrixContactProof? {
        let roomId = room.id()
        guard let state = try await currentState(roomId: roomId) else { return nil }
        let pointer = try await http.call(
            Pointer.self, origin: homeserver, path: "_matrix/client/v3/user",
            components: [owner, "rooms", roomId, "account_data", Evidence.receiptPointer], token: token
        )
        guard Evidence.isEventId(pointer.eventId),
              let membership = try await Evidence.membership(state, fetch: { try await fetchMembership(roomId, eventId: $0) }) else {
            return nil
        }

        try Task.checkCancellation()
        let clear = try await decryptReceipt(room, eventId: pointer.eventId)
        guard let clear else { return nil }
        // Re-read the receipt and current state from the signed-in homeserver after
        // SDK decryption. A redaction or generation change while waiting fails closed.
        async let wire = fetch(roomId, eventId: pointer.eventId)
        async let current = currentState(roomId: roomId)
        async let joined = http.call(
            Joined.self, origin: homeserver, path: "_matrix/client/v3/rooms",
            components: [roomId, "joined_members"], token: token
        )
        let persisted = try await wire
        guard persisted.id == pointer.eventId,
              Evidence.accepts(wire: persisted, decrypted: clear, scope: state, membership: membership),
              let rechecked = try await current, rechecked.sameGeneration(as: state),
              Set(try await joined.joined.keys) == Set([state.initiator, state.recipient]),
              try await localScope(room, matches: state),
              room.membership() == .joined, room.encryptionState() == .encrypted else { return nil }
        try Task.checkCancellation()
        return RoomMatrixContactProof(state: state, receiptId: persisted.id, membership: membership,
                                      expires: .now.advanced(by: .seconds(45)))
    }

    private func localScope(_ room: Room, matches state: Evidence.State) async throws -> Bool {
        // The SDK encrypts for its own synced membership. Require that it has
        // caught up to the authoritative homeserver before showing or sending.
        async let members = room.stateEvents(eventType: .roomMember)
        async let create = room.stateEvents(eventType: .roomCreate)
        async let rules = room.stateEvents(eventType: .roomJoinRules)
        async let history = room.stateEvents(eventType: .roomHistoryVisibility)
        async let encryption = room.stateEvents(eventType: .roomEncryption)
        let memberEvents = try await members
        guard memberEvents.count == 2, Set(memberEvents.compactMap(\.eventId)) ==
            Set([state.initiatorState.id, state.recipientState.id]) else { return false }
        let policyEvents = try await [create, rules, history, encryption]
        return policyEvents.map { $0.first(where: { $0.stateKey == "" })?.eventId } ==
            state.policyEventIds.map(Optional.some)
    }

    private func currentState(roomId: String) async throws -> Evidence.State? {
        let events = try await http.call(
            [RoomMatrixContactEvent].self, origin: homeserver, path: "_matrix/client/v3/rooms",
            components: [roomId, "state"], token: token
        )
        return Evidence.currentState(events, roomId: roomId, own: owner)
    }

    private func fetch(_ roomId: String, eventId: String) async throws -> RoomMatrixContactEvent {
        do {
            return try await http.call(
                RoomMatrixContactEvent.self, origin: homeserver, path: "_matrix/client/v3/rooms",
                components: [roomId, "event", eventId], token: token
            )
        } catch let error as RoomServerError where error.status == 404 {
            throw Evidence.HistoryError.notFound
        }
    }

    private func fetchMembership(_ roomId: String, eventId: String) async throws -> RoomMatrixContactEvent {
        let wire = try await fetch(roomId, eventId: eventId)
        guard wire.type == "m.room.member", wire.content.membership == "join",
              let predecessor = wire.unsigned?.replacesState, wire.unsigned?.previousMembership == nil else { return wire }
        let context = try await http.call(
            Context.self, origin: homeserver, path: "_matrix/client/v3/rooms",
            components: [roomId, "context", eventId], query: [URLQueryItem(name: "limit", value: "0")], token: token
        ).event
        guard context.id == wire.id, context.sender == wire.sender, context.type == wire.type,
              context.stateKey == wire.stateKey, context.content.membership == "join",
              context.unsigned?.replacesState == predecessor else { return wire }
        return context
    }

    private func decryptReceipt(_ room: Room, eventId: String) async throws -> RoomMatrixContactEvent? {
        let timeline = try await room.timelineWithConfiguration(configuration: .init(
            focus: .event(eventId: eventId, numContextEvents: 0, threadMode: .automatic(hideThreadedEvents: false)),
            filter: .all, internalIdPrefix: nil, dateDividerMode: .daily,
            trackReadReceipts: .disabled, reportUtds: false
        ))
        let listener = RoomMatrixReceiptListener(eventId: eventId)
        let handle = await timeline.addListener(listener: listener)
        defer { handle.cancel() }
        return listener.receipt()
    }
}

private final class RoomMatrixReceiptListener: TimelineListener {
    private let eventId: String
    private let received = Mutex<RoomMatrixContactEvent?>(nil)

    init(eventId: String) { self.eventId = eventId }

    func receipt() -> RoomMatrixContactEvent? { received.withLock { $0 } }

    func onUpdate(diff: [TimelineDiff]) {
        for change in diff {
            switch change {
            case .reset(let values), .append(let values):
                for value in values { inspect(value) }
            case .pushFront(let value), .pushBack(let value), .insert(_, let value), .set(_, let value):
                inspect(value)
            default:
                continue
            }
        }
    }

    private func inspect(_ value: TimelineItem) {
        guard let event = value.asEvent(), event.isRemote,
              case .eventId(let id) = event.eventOrTransactionId, id == eventId else { return }
        let receipt: RoomMatrixContactEvent?
        if event.eventTypeRaw == RoomMatrixContactEvidence.receiptType,
           case .msgLike(let content) = event.content,
           case .other = content.kind,
           event.lazyProvider.getShields(strict: true) != .red(code: .sentInClear),
           let json = event.lazyProvider.latestJson(),
           let decoded = try? JSONDecoder().decode(RoomMatrixContactEvent.self, from: Data(json.utf8)),
           decoded.id == id, decoded.sender == event.sender {
            receipt = decoded
        } else {
            receipt = nil
        }
        received.withLock { $0 = receipt }
    }
}
