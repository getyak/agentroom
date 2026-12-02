import CryptoKit
import Foundation
import MatrixRustSDK
import Observation
import Security
import Synchronization

struct RoomMatrixOwner: Codable, Hashable, Sendable {
    let origin: URL
    let code: String
}

struct RoomMatrixAccount: Codable, Equatable, Sendable {
    let homeserver: URL
    let userId: String
    let deviceId: String
}

struct RoomMatrixRoom: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let kind: RoomMatrixRoomKind
}

enum RoomMatrixMessageState: Equatable, Sendable {
    case sent, sending, failed, unavailable
}

struct RoomMatrixMessage: Identifiable, Equatable, Sendable {
    let id: String
    let text: String?
    let sender: String
    let isMine: Bool
    let time: Date?
    let state: RoomMatrixMessageState
}

@MainActor
@Observable
final class RoomMatrixTransport {
    private(set) var account: RoomMatrixAccount?
    private(set) var rooms: [RoomMatrixRoom] = []
    private(set) var messages: [String: [RoomMatrixMessage]] = [:]
    private(set) var isBusy = false
    private(set) var hasSavedAccount = false
    private(set) var isLoadingEarlier = false
    private(set) var historyStartReached = false
    var errorMessage: String?

    private(set) var owner: RoomMatrixOwner?
    @ObservationIgnored private var session: MatrixSavedSession?
    @ObservationIgnored private var client: Client?
    @ObservationIgnored private var syncTask: Task<Void, Never>?
    @ObservationIgnored private var roomRefresh: Task<Void, Never>?
    @ObservationIgnored private var needsRoomRefresh = false
    @ObservationIgnored private var epoch = UUID()
    @ObservationIgnored private var selectedTimeline: MatrixOpenTimeline?
    @ObservationIgnored private let http = RoomHTTP()
    @ObservationIgnored private var contactProofs: [String: RoomMatrixContactProof] = [:]
    @ObservationIgnored private var contactExpiry: Task<Void, Never>?
    @ObservationIgnored private var contactAuthority = UUID()

    private enum RoomAccess {
        case standard
        case contact(RoomMatrixContactProof)
    }

    private struct LoginReply: Decodable, Sendable {
        let userId: String
        let deviceId: String
        let accessToken: String

        private enum CodingKeys: String, CodingKey {
            case userId = "user_id"
            case deviceId = "device_id"
            case accessToken = "access_token"
        }
    }

    private struct LogoutReply: Decodable, Sendable {}

    func restore(owner: RoomMatrixOwner?) async {
        guard !Task.isCancelled else { return }
        if self.owner != owner { detach(owner: owner) }
        guard let owner, account == nil, !isBusy else { return }
        let currentEpoch = epoch
        isBusy = true
        defer { finish(currentEpoch) }

        do {
            hasSavedAccount = MatrixSavedSession.exists(owner: owner)
            guard let saved = try MatrixSavedSession.read(owner: owner) else { return }
            hasSavedAccount = true
            guard Self.isValid(saved, for: owner) else {
                throw MatrixLocalError.invalidSession
            }
            errorMessage = nil
            let matrix = try await Self.makeClient(home: saved.account.homeserver, device: saved.device)
            try Task.checkCancellation()
            try await matrix.restoreSession(session: saved.sdkSession)
            try Task.checkCancellation()
            guard epoch == currentEpoch else { return }
            activate(matrix, saved: saved, epoch: currentEpoch)
        } catch {
            report("Couldn’t restore Matrix on this iPhone.", epoch: currentEpoch)
        }
    }

    @discardableResult
    func login(owner: RoomMatrixOwner, homeserver: String, userId: String, password: String) async -> Bool {
        guard self.owner == owner, account == nil, !isBusy else { return false }
        let mxid = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let home = RoomHTTP.origin(homeserver), Self.isExactUserId(mxid), !password.isEmpty else {
            errorMessage = "Enter an HTTPS homeserver, your full Matrix ID and password."
            return false
        }

        let currentEpoch = epoch
        isBusy = true
        errorMessage = nil
        defer { finish(currentEpoch) }

        var createdDevice: MatrixLocalDevice?
        var issuedToken: String?
        do {
            guard try MatrixSavedSession.read(owner: owner) == nil else {
                hasSavedAccount = true
                errorMessage = "Restore or sign out of this iPhone’s existing Matrix session first."
                return false
            }
            let device = try MatrixLocalDevice()
            createdDevice = device
            try Task.checkCancellation()
            guard epoch == currentEpoch else { throw CancellationError() }
            // Pin the credential submission to the explicitly entered homeserver.
            let issued = try await http.call(LoginReply.self, origin: home, path: "_matrix/client/v3/login",
                body: ["type": "m.login.password", "password": password, "device_id": device.localDeviceId,
                       "initial_device_display_name": "AgentRoom on iPhone"],
                objectFields: ["identifier": ["type": "m.id.user", "user": mxid]])
            if issued.deviceId == device.localDeviceId, !issued.accessToken.isEmpty {
                issuedToken = issued.accessToken
            }
            guard issued.userId == mxid, issued.deviceId == device.localDeviceId,
                  !issued.accessToken.isEmpty else {
                throw MatrixLocalError.invalidSession
            }
            try Task.checkCancellation()
            guard epoch == currentEpoch else { throw CancellationError() }
            let saved = MatrixSavedSession(owner: owner, account: .init(homeserver: home, userId: mxid,
                                                                       deviceId: issued.deviceId),
                                           device: device, accessToken: issued.accessToken,
                                           refreshToken: nil)
            let matrix = try await Self.makeClient(home: home, device: device)
            try await matrix.restoreSession(session: saved.sdkSession)
            try Task.checkCancellation()
            guard epoch == currentEpoch else { throw CancellationError() }
            try saved.insert()
            activate(matrix, saved: saved, epoch: currentEpoch)
            return true
        } catch {
            report("Couldn’t connect that Matrix account. Check the homeserver, Matrix ID and password.",
                   epoch: currentEpoch)
            if let issuedToken {
                // Complete cleanup even if the earlier owner task was cancelled.
                await Task {
                    _ = try? await http.call(LogoutReply.self, origin: home, path: "_matrix/client/v3/logout",
                                             token: issuedToken, body: [:])
                }.value
            }
            try? createdDevice?.removeFiles()
            return false
        }
    }

    @discardableResult
    func loadMessages(roomId: String, owner: RoomMatrixOwner) async -> Bool {
        guard self.owner == owner, let client, rooms.contains(where: { $0.id == roomId }) else { return false }
        let currentEpoch = epoch
        if let selectedTimeline, selectedTimeline.roomId == roomId, selectedTimeline.timeline != nil,
           selectedTimeline.contactProof.map({ $0.expires > .now }) ?? true {
            return true
        }
        clearTimeline()
        let selection = MatrixOpenTimeline(roomId: roomId)
        selectedTimeline = selection
        defer {
            if isCurrent(currentEpoch, selection: selection), selection.timeline == nil { clearTimeline() }
        }

        do {
            guard let room = try client.getRoom(roomId: roomId), let access = await roomAccess(room),
                  isCurrent(currentEpoch, selection: selection), !Task.isCancelled else {
                if isCurrent(currentEpoch, selection: selection), !Task.isCancelled { invalidateContactRooms([roomId]) }
                return false
            }
            if case .contact(let proof) = access {
                selection.contactProof = proof
                contactProofs[roomId] = proof
                scheduleContactExpiry()
            }
            selection.room = room
            let timeline = try await room.timeline()
            guard isCurrent(currentEpoch, selection: selection), !Task.isCancelled else { return false }
            let listener = MatrixTimelineListener { [weak self, selectionId = selection.id] version, items in
                Task { @MainActor in
                    await self?.applyMessages(items, version: version, epoch: currentEpoch, selectionId: selectionId)
                }
            }
            let handle = await timeline.addListener(listener: listener)
            guard isCurrent(currentEpoch, selection: selection), !Task.isCancelled else {
                handle.cancel()
                return false
            }
            selection.timeline = timeline
            selection.handle = handle
            // sync supplies the newest window. Paginate once to populate the first
            // visible conversation with a useful recent history.
            _ = await paginate(timeline, in: selection, epoch: currentEpoch, reportErrors: false)
            return isCurrent(currentEpoch, selection: selection) && !Task.isCancelled
        } catch {
            report("Couldn’t open that encrypted room.", epoch: currentEpoch, selection: selection)
            return false
        }
    }

    func closeMessages(roomId: String, owner: RoomMatrixOwner) {
        if self.owner == owner, selectedTimeline?.roomId == roomId { clearTimeline() }
    }

    @discardableResult
    func loadEarlier(roomId: String, owner: RoomMatrixOwner) async -> Bool {
        guard self.owner == owner else { return false }
        guard let selection = selectedTimeline, selection.roomId == roomId, let timeline = selection.timeline,
              selection.room?.membership() == .joined, selection.room?.encryptionState() == .encrypted else {
            return false
        }
        return await paginate(timeline, in: selection, epoch: epoch, reportErrors: true)
    }

    private func paginate(_ timeline: Timeline, in selection: MatrixOpenTimeline, epoch currentEpoch: UUID,
                          reportErrors: Bool) async -> Bool {
        guard !isLoadingEarlier else { return false }
        if historyStartReached { return true }
        isLoadingEarlier = true
        defer {
            if isCurrent(currentEpoch, selection: selection) { isLoadingEarlier = false }
        }

        do {
            let reachedStart = try await timeline.paginateBackwards(numEvents: 30)
            guard isCurrent(currentEpoch, selection: selection), !Task.isCancelled else { return false }
            historyStartReached = reachedStart
            return true
        } catch {
            if reportErrors {
                report("Couldn’t load earlier encrypted messages.", epoch: currentEpoch, selection: selection)
            }
            return false
        }
    }

    @discardableResult
    func send(roomId: String, text: String, owner: RoomMatrixOwner) async -> Bool {
        guard self.owner == owner, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              rooms.contains(where: { $0.id == roomId && $0.kind.allowsSending }),
              let client, let selection = selectedTimeline, selection.roomId == roomId,
              selection.contactProof == nil, let timeline = selection.timeline else { return false }
        let currentEpoch = epoch

        do {
            guard let room = try client.getRoom(roomId: roomId),
                  try await room.latestEncryptionState() == .encrypted,
                  await roomKind(room) == .standard,
                  isCurrent(currentEpoch, selection: selection), !Task.isCancelled else {
                report("This room is no longer available for encrypted messages.",
                       epoch: currentEpoch, selection: selection)
                return false
            }
            let content = try messageEventContentNew(msgtype: .text(content: .init(body: text, formatted: nil)))
            _ = try await timeline.send(msg: content)
            return isCurrent(currentEpoch, selection: selection) && !Task.isCancelled
        } catch {
            report("Couldn’t send the encrypted message.", epoch: currentEpoch, selection: selection)
            return false
        }
    }

    @discardableResult
    func recover(key: String, owner: RoomMatrixOwner) async -> Bool {
        let recoveryKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard self.owner == owner, let client, !isBusy, !recoveryKey.isEmpty else { return false }
        let currentEpoch = epoch
        isBusy = true
        errorMessage = nil
        defer { finish(currentEpoch) }

        do {
            let encryption = client.encryption()
            guard try await encryption.backupExistsOnServer() else {
                report("There’s no existing Matrix key backup on this homeserver.", epoch: currentEpoch)
                return false
            }
            guard epoch == currentEpoch, !Task.isCancelled else { return false }
            try await encryption.recover(recoveryKey: recoveryKey)
            let backupState = encryption.backupState()
            guard backupState == .enabled || backupState == .downloading else {
                report("The account did not provide a key for its encrypted history backup.", epoch: currentEpoch)
                return false
            }
            return epoch == currentEpoch && !Task.isCancelled
        } catch {
            report("Couldn’t recover the existing backup. Check the recovery key and try again.",
                   epoch: currentEpoch)
            return false
        }
    }

    func signOut(owner: RoomMatrixOwner) async {
        guard self.owner == owner, !isBusy else { return }
        let matrix = client

        // Also allow forgetting a saved session that failed to restore.
        do {
            guard session != nil || hasSavedAccount || MatrixSavedSession.exists(owner: owner) else { return }
            let candidate = session ?? (try? MatrixSavedSession.read(owner: owner))
            try MatrixSavedSession.delete(owner: owner)
            detach(owner: owner)
            guard let saved = candidate, Self.isValid(saved, for: owner) else {
                errorMessage = "Removed the local Matrix sign-in data."
                return
            }
            let currentEpoch = epoch
            isBusy = true
            defer { finish(currentEpoch) }

            do {
                let connected: Client
                if let matrix {
                    connected = matrix
                } else {
                    connected = try await Self.makeClient(home: saved.account.homeserver, device: saved.device)
                    try await connected.restoreSession(session: saved.sdkSession)
                }
                // Logout uses this session's access token and revokes this iPhone only.
                try await connected.logout()
            } catch {
                report("Signed out locally. This iPhone’s Matrix device couldn’t be removed from the server.",
                       epoch: currentEpoch)
            }
            do {
                try saved.device.removeFiles()
            } catch {
                report("Signed out. The protected local Matrix cache couldn’t be removed.", epoch: currentEpoch)
            }
        } catch {
            errorMessage = "Couldn’t remove the Matrix session from this iPhone."
        }
    }

    private func detach(owner: RoomMatrixOwner?) {
        epoch = UUID()
        syncTask?.cancel()
        syncTask = nil
        roomRefresh?.cancel()
        roomRefresh = nil
        needsRoomRefresh = false
        contactAuthority = UUID()
        contactExpiry?.cancel()
        contactExpiry = nil
        contactProofs.removeAll()
        clearTimeline()
        client = nil
        session = nil
        self.owner = owner
        account = nil
        rooms = []
        errorMessage = nil
        isBusy = false
        hasSavedAccount = false
    }

    private func activate(_ client: Client, saved: MatrixSavedSession, epoch currentEpoch: UUID) {
        self.client = client
        session = saved
        account = saved.account
        hasSavedAccount = true
        scheduleRoomRefresh(epoch: currentEpoch)
        syncTask = Task { [weak self] in
            var fullState = true
            var backoffSeconds = 1
            while !Task.isCancelled, self?.epoch == currentEpoch {
                do {
                    // The SDK persists and reuses its own incrementing sync token.
                    // The FFI continuous loop ends on an error, so retry one-shot long polls here.
                    let changes = try await client.syncOnceV2(settings: .init(timeoutMs: 30_000, fullState: fullState))
                    guard !Task.isCancelled, self?.epoch == currentEpoch else { return }
                    self?.invalidateContactRooms(Set(changes.rooms.left))
                    fullState = false
                    backoffSeconds = 1
                    self?.scheduleRoomRefresh(epoch: currentEpoch)
                    try await Task.sleep(for: .milliseconds(250))
                } catch {
                    guard !Task.isCancelled, self?.epoch == currentEpoch else { return }
                    self?.invalidateAllContactRooms()
                    try? await Task.sleep(for: .seconds(backoffSeconds))
                    backoffSeconds = min(backoffSeconds * 2, 30)
                }
            }
        }
    }

    private func scheduleRoomRefresh(epoch currentEpoch: UUID) {
        guard epoch == currentEpoch, let client else { return }
        needsRoomRefresh = true
        guard roomRefresh == nil else { return }
        roomRefresh = Task { [weak self] in
            await self?.refreshRooms(client, epoch: currentEpoch)
        }
    }

    private func refreshRooms(_ client: Client, epoch currentEpoch: UUID) async {
        while epoch == currentEpoch, needsRoomRefresh, !Task.isCancelled {
            needsRoomRefresh = false
            var available: [RoomMatrixRoom] = []
            var approvedContacts: [String: RoomMatrixContactProof] = [:]
            let authority = contactAuthority
            for room in client.rooms() {
                guard epoch == currentEpoch, !Task.isCancelled else { return }
                guard let access = await roomAccess(room) else { continue }
                let roomId = room.id()
                switch access {
                case .standard:
                    available.append(.init(id: roomId, title: room.displayName() ?? "Encrypted room", kind: .standard))
                case .contact(let proof):
                    guard let userId = account?.userId else { continue }
                    approvedContacts[roomId] = proof
                    let peer = proof.peer(for: userId)
                    let displayName = (try? await room.memberDisplayName(userId: peer)) ?? peer
                    available.append(.init(id: roomId, title: displayName, kind: .contact))
                }
            }
            guard epoch == currentEpoch, !Task.isCancelled else { return }
            let now = ContinuousClock.now
            if authority == contactAuthority {
                contactProofs = approvedContacts.filter { $0.value.expires > now }
            }
            rooms = available.filter {
                approvedContacts[$0.id] == nil || (authority == contactAuthority && contactProofs[$0.id] != nil)
            }.sorted {
                let titleOrder = $0.title.localizedStandardCompare($1.title)
                return titleOrder == .orderedSame ? $0.id < $1.id : titleOrder == .orderedAscending
            }
            if let selectedTimeline {
                if !rooms.contains(where: { $0.id == selectedTimeline.roomId }) {
                    clearTimeline()
                } else if let contact = selectedTimeline.contactProof, let replacement = contactProofs[selectedTimeline.roomId] {
                    if contact.matches(replacement) { selectedTimeline.contactProof = replacement }
                    else { clearTimeline() }
                }
            }
            scheduleContactExpiry()
        }
        if epoch == currentEpoch { roomRefresh = nil }
    }

    private func invalidateAllContactRooms() {
        contactAuthority = UUID()
        invalidateContactRooms(Set(contactProofs.keys))
    }

    private func invalidateContactRooms(_ ids: Set<String>) {
        let affected = ids.intersection(contactProofs.keys)
        guard !affected.isEmpty else { return }
        contactAuthority = UUID()
        for id in affected { contactProofs[id] = nil }
        rooms.removeAll { affected.contains($0.id) }
        if let selectedTimeline, affected.contains(selectedTimeline.roomId) { clearTimeline() }
        scheduleContactExpiry()
    }

    private func scheduleContactExpiry() {
        contactExpiry?.cancel()
        contactExpiry = nil
        guard let next = contactProofs.values.map(\.expires).min() else { return }
        contactExpiry = Task { [weak self] in
            do { try await Task.sleep(until: next, clock: .continuous) }
            catch { return }
            guard let self, !Task.isCancelled else { return }
            self.invalidateContactRooms(Set(self.contactProofs.filter { $0.value.expires <= .now }.keys))
        }
    }

    private func clearTimeline() {
        selectedTimeline?.handle?.cancel()
        selectedTimeline = nil
        messages.removeAll()
        isLoadingEarlier = false
        historyStartReached = false
    }

    private func applyMessages(_ items: [RoomMatrixMessage], version: UInt64, epoch currentEpoch: UUID,
                               selectionId: UUID) async {
        guard epoch == currentEpoch, let current = selectedTimeline, current.id == selectionId,
              current.snapshotVersion < version, let room = current.room, room.membership() == .joined,
              room.encryptionState() == .encrypted, rooms.contains(where: { $0.id == current.roomId }) else { return }
        current.snapshotVersion = version
        if let contact = current.contactProof {
            let access = await roomAccess(room)
            guard isCurrent(currentEpoch, selection: current), current.snapshotVersion == version else { return }
            guard case .contact(let fresh)? = access, contact.matches(fresh) else {
                invalidateContactRooms([current.roomId])
                return
            }
            current.contactProof = fresh
            contactProofs[current.roomId] = fresh
            scheduleContactExpiry()
            messages[current.roomId] = items.filter { $0.sender == contact.state.initiator || $0.sender == contact.state.recipient }
        } else {
            messages[current.roomId] = items
        }
    }

    private func isCurrent(_ currentEpoch: UUID, selection: MatrixOpenTimeline) -> Bool {
        epoch == currentEpoch && selectedTimeline === selection
    }

    private func finish(_ currentEpoch: UUID) {
        if epoch == currentEpoch { isBusy = false }
    }

    private func report(_ message: String, epoch currentEpoch: UUID, selection: MatrixOpenTimeline? = nil) {
        guard epoch == currentEpoch, !Task.isCancelled else { return }
        if let selection, selectedTimeline !== selection { return }
        errorMessage = message
    }

    private static func makeClient(home: URL, device: MatrixLocalDevice) async throws -> Client {
        let paths = try device.paths()
        return try await ClientBuilder()
            .homeserverUrl(url: home.absoluteString)
            .disableWellKnownLookup(disableWellKnownLookup: true)
            .sqliteStore(config: SqliteStoreBuilder(dataPath: paths.data.path, cachePath: paths.cache.path)
                .key(key: device.key))
            .slidingSyncVersionBuilder(versionBuilder: .none)
            .autoEnableBackups(autoEnableBackups: false)
            .backupDownloadStrategy(backupDownloadStrategy: .oneShot)
            .autoEnableCrossSigning(autoEnableCrossSigning: false)
            .build()
    }

    private static func isValid(_ saved: MatrixSavedSession, for owner: RoomMatrixOwner) -> Bool {
        saved.owner == owner && saved.account.deviceId == saved.device.localDeviceId &&
            isExactUserId(saved.account.userId) && !saved.accessToken.isEmpty &&
            RoomHTTP.origin(saved.account.homeserver.absoluteString) == saved.account.homeserver
    }

    private static func isExactUserId(_ input: String) -> Bool {
        guard input.hasPrefix("@"), !input.contains(where: \.isWhitespace),
              let separator = input.firstIndex(of: ":") else { return false }
        return input.index(after: input.startIndex) < separator && input.index(after: separator) < input.endIndex
    }

    private func roomKind(_ room: Room) async -> RoomMatrixRoomKind? {
        let requestEpoch = epoch
        guard room.membership() == .joined, !room.isSpace(), room.encryptionState() == .encrypted,
              let creation = try? await room.stateEvents(eventType: .roomCreate),
              let creationContent = Self.stateContent(creation),
              let kind = RoomMatrixRoomKind.fromCreation(creationContent),
              let encryption = try? await room.stateEvents(eventType: .roomEncryption),
              let encryptionContent = Self.stateContent(encryption),
              encryptionContent["algorithm"] as? String == RoomMatrixContactEvidence.megolm,
              epoch == requestEpoch, !Task.isCancelled, room.membership() == .joined,
              room.encryptionState() == .encrypted else { return nil }

        return kind
    }

    private func roomAccess(_ room: Room) async -> RoomAccess? {
        let requestEpoch = epoch
        let authority = contactAuthority
        guard let kind = await roomKind(room) else { return nil }
        if kind == .standard { return .standard }
        guard let session, epoch == requestEpoch, authority == contactAuthority else { return nil }
        let verifier = RoomMatrixContactVerifier(http: http, homeserver: session.account.homeserver,
                                                 owner: session.account.userId, token: session.accessToken)
        guard let proof = try? await verifier.proof(for: room),
              epoch == requestEpoch, authority == contactAuthority, !Task.isCancelled else { return nil }
        return .contact(proof)
    }

    private static func stateContent(_ events: [RoomStateEvent]) -> [String: Any]? {
        guard let event = events.first(where: { $0.stateKey.isEmpty && $0.eventId != nil }),
              let data = event.contentJson.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}

@MainActor
private final class MatrixOpenTimeline {
    let id = UUID()
    let roomId: String
    var room: Room?
    var contactProof: RoomMatrixContactProof?
    var timeline: Timeline?
    var handle: TaskHandle?
    var snapshotVersion: UInt64 = 0

    init(roomId: String) { self.roomId = roomId }
}

private final class MatrixTimelineListener: TimelineListener {
    private struct Snapshot {
        var revision: UInt64 = 0
        var items: [RoomMatrixMessage?] = []
    }

    private let snapshot = Mutex(Snapshot())
    private let update: @Sendable (UInt64, [RoomMatrixMessage]) -> Void

    init(update: @escaping @Sendable (UInt64, [RoomMatrixMessage]) -> Void) { self.update = update }

    func onUpdate(diff: [TimelineDiff]) {
        let (version, visible) = snapshot.withLock { state in
            for change in diff { Self.apply(change, to: &state.items) }
            state.revision += 1
            return (state.revision, state.items.compactMap { $0 })
        }
        update(version, visible)
    }

    private static func apply(_ diff: TimelineDiff, to items: inout [RoomMatrixMessage?]) {
        // Slots for virtual, unsupported and filtered events preserve SDK indices.
        switch diff {
        case .append(let values): items.append(contentsOf: values.map(message))
        case .clear: items.removeAll()
        case .pushFront(let value): items.insert(message(value), at: 0)
        case .pushBack(let value): items.append(message(value))
        case .popFront: if !items.isEmpty { items.removeFirst() }
        case .popBack: _ = items.popLast()
        case .insert(let index, let value):
            if index <= items.count { items.insert(message(value), at: Int(index)) }
        case .set(let index, let value):
            if index < items.count { items[Int(index)] = message(value) }
        case .remove(let index):
            if index < items.count { items.remove(at: Int(index)) }
        case .truncate(let length):
            if length < items.count { items.removeLast(items.count - Int(length)) }
        case .reset(let values): items = values.map(message)
        }
    }

    private static func message(_ source: TimelineItem) -> RoomMatrixMessage? {
        guard let event = source.asEvent(), case .msgLike(let content) = event.content else { return nil }
        let id: String
        switch event.eventOrTransactionId {
        case .eventId(let eventId): id = eventId
        case .transactionId(let transactionId): id = transactionId
        }

        let text: String?
        let state: RoomMatrixMessageState
        switch content.kind {
        case .message(let message):
            guard case .text = message.msgType else { return nil }
            // SDK marks successfully parsed remote plaintext posted to an encrypted room.
            if event.isRemote {
                // The SDK shield describes the original event, not its aggregated edit.
                guard !message.isEdited else { return nil }
                if case .red(code: .sentInClear) = event.lazyProvider.getShields(strict: true) { return nil }
            }
            text = message.body
            switch event.localSendState {
            case .some(.notSentYet): state = .sending
            case .some(.sendingFailed): state = .failed
            case .some(.sent), .none: state = .sent
            }
        case .unableToDecrypt(.megolmV1AesSha2):
            text = nil
            state = .unavailable
        default:
            return nil
        }
        return RoomMatrixMessage(id: id, text: text, sender: event.sender, isMine: event.isOwn,
                                 time: Date(timeIntervalSince1970: Double(event.timestamp) / 1_000), state: state)
    }
}

private enum MatrixLocalError: Error {
    case invalidSession, secureStorage
}

private struct MatrixLocalDevice: Codable, Sendable {
    let storeId: UUID
    let localDeviceId: String
    let key: Data

    init() throws {
        storeId = UUID()
        localDeviceId = "AGENTROOMIOS" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
        var bytes = Data(count: 32)
        let status = bytes.withUnsafeMutableBytes { buffer -> OSStatus in
            guard let address = buffer.baseAddress else { return errSecParam }
            return SecRandomCopyBytes(kSecRandomDefault, buffer.count, address)
        }
        guard status == errSecSuccess else { throw MatrixLocalError.secureStorage }
        key = bytes
    }

    private var folder: URL {
        get throws {
            let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                   appropriateFor: nil, create: true)
            return base.appending(path: "AgentRoomMatrix", directoryHint: .isDirectory)
                .appending(path: storeId.uuidString, directoryHint: .isDirectory)
        }
    }

    func paths() throws -> (data: URL, cache: URL) {
        guard key.count == 32 else { throw MatrixLocalError.secureStorage }
        var folder = try folder
        let data = folder.appending(path: "data", directoryHint: .isDirectory)
        let cache = folder.appending(path: "cache", directoryHint: .isDirectory)
        let protection = [FileAttributeKey.protectionKey: FileProtectionType.complete]
        for path in [folder, data, cache] {
            try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true,
                                                    attributes: protection)
        }
        var resource = URLResourceValues()
        resource.isExcludedFromBackup = true
        try folder.setResourceValues(resource)
        return (data, cache)
    }

    func removeFiles() throws {
        let folder = try folder
        if FileManager.default.fileExists(atPath: folder.path) {
            try FileManager.default.removeItem(at: folder)
        }
    }
}

private struct MatrixSavedSession: Codable, Sendable {
    let owner: RoomMatrixOwner
    let account: RoomMatrixAccount
    let device: MatrixLocalDevice
    let accessToken: String
    let refreshToken: String?

    var sdkSession: Session {
        Session(accessToken: accessToken, refreshToken: refreshToken, userId: account.userId,
                deviceId: account.deviceId, homeserverUrl: account.homeserver.absoluteString,
                oauthData: nil, slidingSyncVersion: .none)
    }

    static func exists(owner: RoomMatrixOwner) -> Bool {
        SecItemCopyMatching(query(owner) as CFDictionary, nil) == errSecSuccess
    }

    static func read(owner: RoomMatrixOwner) throws -> Self? {
        var request = query(owner)
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw MatrixLocalError.secureStorage }
        return try JSONDecoder().decode(Self.self, from: data)
    }

    func insert() throws {
        var request = Self.query(owner)
        request[kSecValueData as String] = try JSONEncoder().encode(self)
        request[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(request as CFDictionary, nil) == errSecSuccess else { throw MatrixLocalError.secureStorage }
    }

    static func delete(owner: RoomMatrixOwner) throws {
        let status = SecItemDelete(query(owner) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw MatrixLocalError.secureStorage }
    }

    private static func query(_ owner: RoomMatrixOwner) -> [String: Any] {
        var service = "com.getyak.agentroom.ios.matrix"
        #if DEBUG
        if let raw = ProcessInfo.processInfo.environment["AGENTROOM_UI_TEST_SCOPE"], let scope = UUID(uuidString: raw) {
            service += ".acceptance." + scope.uuidString
        }
        #endif
        let identity = Data((owner.origin.absoluteString + "\0" + owner.code).utf8)
        let ownerKey = SHA256.hash(data: identity).map { String(format: "%02x", $0) }.joined()
        return [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                kSecAttrAccount as String: ownerKey, kSecAttrSynchronizable as String: false]
    }
}
