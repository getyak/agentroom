import CryptoKit
import CoreFoundation
import CoreGraphics
import Foundation
import MatrixRustSDK
import Observation
import Security
import Synchronization
import UIKit

struct RoomMatrixOwner: Codable, Hashable, Sendable {
    let origin: URL
    let code: String
}

struct RoomMatrixAccount: Codable, Equatable, Sendable {
    let homeserver: URL
    let userId: String
    let deviceId: String
}

enum RoomMatrixFriendAddress {
    static func peer(in raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if isExact(value) { return value }
        guard let parts = URLComponents(string: value), parts.scheme?.lowercased() == "https",
              parts.host?.lowercased() == "matrix.to", parts.port == nil || parts.port == 443,
              parts.user == nil, parts.password == nil, parts.percentEncodedPath == "/", parts.query == nil,
              let fragment = parts.percentEncodedFragment, fragment.hasPrefix("/"),
              let path = fragment.dropFirst().split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first,
              let peer = path.removingPercentEncoding, isExact(peer) else { return nil }
        return peer
    }

    private static func isExact(_ value: String) -> Bool {
        value.utf8.count <= 255 && value.wholeMatch(of: /@[^:\s\/?#]+:[^\s\/?#]+/) != nil
            && value.unicodeScalars.allSatisfy { $0.properties.generalCategory != .control }
    }
}

struct RoomMatrixRoom: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let kind: RoomMatrixRoomKind
    var peer: String? = nil
    var contactGeneration: [String] = []
    var avatarURL: String? = nil

    var contactDisplayName: String {
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if let account = name.wholeMatch(of: /@([^:\s]+):\S+/) {
            return String(account.1)
        }
        if let peer {
            let suffix = " (\(peer))"
            if name.hasSuffix(suffix), name.count > suffix.count {
                return String(name.dropLast(suffix.count))
            }
        }
        return name.isEmpty ? String(localized: "Contact") : name
    }
}

private enum MatrixContactPreferenceField: String, CaseIterable {
    case alias, note, labels, pinned, archived

    enum Value: Equatable {
        case text(String), labels([String]), flag(Bool)

        func encoded() throws -> String {
            let value: Any = switch self {
            case .text(let text): text.isEmpty ? NSNull() : text as Any
            case .labels(let labels): labels
            case .flag(let flag): flag
            }
            return String(decoding: try JSONSerialization.data(withJSONObject: ["value": value]), as: UTF8.self)
        }
    }

    static func key(for peer: String) -> String {
        SHA256.hash(data: Data(peer.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func eventType(_ key: String) -> String {
        "com.agentstudio.contact.preferences.v1.\(key).\(rawValue)"
    }

    func decode(_ raw: String) -> Value? {
        guard raw.utf8.count <= 16_384,
              let content = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any],
              let value = content["value"] else { return nil }
        switch self {
        case .alias, .note:
            if value is NSNull { return .text("") }
            guard let text = value as? String, let normalized = normalizedText(text) else { return nil }
            return .text(normalized)
        case .labels:
            guard let labels = value as? [String], let normalized = Self.normalizedLabels(labels) else { return nil }
            return .labels(normalized)
        case .pinned, .archived:
            guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { return nil }
            return .flag(flag.boolValue)
        }
    }

    func value(in preference: RoomContactPreference) -> Value? {
        switch self {
        case .alias: normalizedText(preference.alias).map(Value.text)
        case .note: normalizedText(preference.note).map(Value.text)
        case .labels: Self.normalizedLabels(preference.labels).map(Value.labels)
        case .pinned: .flag(preference.favorite)
        case .archived: .flag(preference.hidden)
        }
    }

    func apply(_ value: Value, to preference: inout RoomContactPreference) {
        switch (self, value) {
        case (.alias, .text(let text)): preference.alias = text
        case (.note, .text(let text)): preference.note = text
        case (.labels, .labels(let labels)): preference.labels = labels
        case (.pinned, .flag(let flag)): preference.favorite = flag
        case (.archived, .flag(let flag)): preference.hidden = flag
        default: break
        }
    }

    private func normalizedText(_ text: String) -> String? {
        let note = self == .note
        let limit = note ? 512 : 80
        guard text.utf16.count <= limit * 2 + 2 else { return nil }
        let normalized = (note ? text.replacingOccurrences(of: "\r\n", with: "\n") : text)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard normalized.unicodeScalars.count <= limit,
              Self.isSafeText(normalized, allowsLineFeed: note) else { return nil }
        return normalized
    }

    private static func normalizedLabels(_ values: [String]) -> [String]? {
        guard values.count <= 12 else { return nil }
        var labels: [String] = []
        var keys = Set<String>()
        for value in values {
            let normalized = value.precomposedStringWithCompatibilityMapping
            let label = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
            guard normalized.utf16.count <= 50, !label.isEmpty, label.unicodeScalars.count <= 24,
                  isSafeText(label), keys.insert(RoomContactPreference.labelKey(label)).inserted else { return nil }
            labels.append(label)
        }
        return labels
    }

    private static func isSafeText(_ text: String, allowsLineFeed: Bool = false) -> Bool {
        text.unicodeScalars.allSatisfy { scalar in
            if allowsLineFeed && scalar.value == 10 { return true }
            return scalar.properties.generalCategory != .control && !(0x202A...0x202E).contains(scalar.value)
                && !(0x2066...0x2069).contains(scalar.value)
        }
    }
}

struct RoomMatrixAvatarRequest: Hashable {
    let epoch: UUID
    let roomID: String
    let sender: String?
    let url: String
}

struct RoomMatrixContactInspection {
    enum State { case checking, unavailable, checked(peer: String) }

    let id = UUID()
    let roomID: String
    var state: State = .checking
    fileprivate var proof: RoomMatrixContactProof?
}

struct RoomMatrixImagePreview: Identifiable {
    enum State { case loading, ready(CGImage), unavailable }

    let id = UUID()
    let roomID: String
    let messageID: String
    let revision: Data
    var state: State = .loading
    var generation: RoomMatrixPreviewStateEvent.Generation?
}

struct RoomMatrixTextFilePreview: Identifiable {
    enum State { case loading, ready(name: String, text: String), unavailable }

    let id = UUID()
    let roomID: String
    let messageID: String
    let sender: String
    let revision: Data
    var state: State = .loading
    var generation: RoomMatrixPreviewStateEvent.Generation?
    var expiresAt: ContinuousClock.Instant?

    func matches(_ message: RoomMatrixMessage) -> Bool {
        message.id == messageID && message.sender == sender && message.textFileRevision == revision
    }
}

@MainActor
@Observable
final class RoomMatrixTransport {
    private typealias PreferenceFields = [MatrixContactPreferenceField: MatrixContactPreferenceField.Value]

    private struct PendingPreference {
        let previous: MatrixContactPreferenceField.Value?
        let value: MatrixContactPreferenceField.Value
        let expires: ContinuousClock.Instant
    }

    private(set) var account: RoomMatrixAccount?
    private(set) var rooms: [RoomMatrixRoom] = []
    private(set) var messages: [String: [RoomMatrixMessage]] = [:]
    private var composers: [String: RoomMatrixComposerState] = [:]
    private(set) var isBusy = false
    private(set) var hasSavedAccount = false
    private(set) var isLoadingEarlier = false
    private(set) var historyStartReached = false
    private(set) var imagePreview: RoomMatrixImagePreview?
    private(set) var textFilePreview: RoomMatrixTextFilePreview?
    private(set) var contactInspection: RoomMatrixContactInspection?
    private(set) var sharesPresence = false
    private var contactPreferences: [String: PreferenceFields] = [:]
    var errorMessage: String?

    private(set) var owner: RoomMatrixOwner?
    @ObservationIgnored private var session: MatrixSavedSession?
    @ObservationIgnored private var client: Client?
    @ObservationIgnored private var syncTask: Task<Void, Never>?
    @ObservationIgnored private var roomRefresh: Task<Void, Never>?
    @ObservationIgnored private var needsRoomRefresh = false
    @ObservationIgnored private var epoch = UUID()
    @ObservationIgnored private var selectedTimeline: MatrixOpenTimeline?
    @ObservationIgnored private var contactScopes: [String: ContactHistoryScope] = [:]
    @ObservationIgnored private var syncedPreferences: [String: PreferenceFields] = [:]
    @ObservationIgnored private var pendingPreferences: [String: [MatrixContactPreferenceField: PendingPreference]] = [:]
    @ObservationIgnored private var savingPreferences = Set<String>()
    @ObservationIgnored private var contactScopeExpiry: Task<Void, Never>?
    @ObservationIgnored private var imagePreviewTask: Task<Void, Never>?
    @ObservationIgnored private var textFilePreviewTask: Task<Void, Never>?
    @ObservationIgnored private var textFileLeaseTask: Task<Void, Never>?
    @ObservationIgnored private let http = RoomHTTP()
    @ObservationIgnored private var avatarCache: [RoomMatrixAvatarRequest: UIImage] = [:]
    @ObservationIgnored private var avatarLoads: [RoomMatrixAvatarRequest: Task<UIImage?, Never>] = [:]

    func avatarRequest(roomID: String, owner: RoomMatrixOwner, message: RoomMatrixMessage? = nil) -> RoomMatrixAvatarRequest? {
        guard self.owner == owner, let room = rooms.first(where: { $0.id == roomID }),
              room.kind == .standard || !room.contactGeneration.isEmpty,
              let url = message == nil ? room.avatarURL : message?.avatarURL,
              url.utf8.count <= 520, RoomMatrixMediaAddress(url) != nil else { return nil }
        return .init(epoch: epoch, roomID: roomID, sender: message?.sender, url: url)
    }

    func permitsAvatar(_ request: RoomMatrixAvatarRequest) -> Bool {
        guard request.epoch == epoch, let owner else { return false }
        if let sender = request.sender {
            guard let message = messages[request.roomID]?.first(where: { $0.sender == sender && $0.avatarURL == request.url }) else { return false }
            return avatarRequest(roomID: request.roomID, owner: owner, message: message) == request
        }
        return avatarRequest(roomID: request.roomID, owner: owner) == request
    }

    func avatarImage(_ request: RoomMatrixAvatarRequest) async -> UIImage? {
        guard let session, permitsAvatar(request), let media = RoomMatrixMediaAddress(request.url) else { return nil }
        if let image = avatarCache[request] { return image }
        if let loading = avatarLoads[request] {
            let image = await loading.value
            return permitsAvatar(request) ? image : nil
        }
        let loading = Task { [http] in
            let bytes = try? await http.downloadMatrixMedia(origin: session.account.homeserver, path: media.path("thumbnail"),
                token: session.accessToken, maximum: 128_000,
                queryItems: [.init(name: "width", value: "96"), .init(name: "height", value: "96"), .init(name: "method", value: "crop")])
            return bytes.flatMap(RoomPortraitImage.decode)
        }
        avatarLoads[request] = loading
        let image = await loading.value
        avatarLoads.removeValue(forKey: request)
        guard permitsAvatar(request), let image else { return nil }
        if avatarCache.count >= 64, let first = avatarCache.keys.first { avatarCache.removeValue(forKey: first) }
        avatarCache[request] = image
        return image
    }

    private struct ContactHistoryScope {
        let state: RoomMatrixContactEvidence.State
        let expires: ContinuousClock.Instant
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
            let sharesPresence = await Self.configurePresence(matrix, saved: saved)
            try Task.checkCancellation()
            guard epoch == currentEpoch else { return }
            activate(matrix, saved: saved, sharesPresence: sharesPresence, epoch: currentEpoch)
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
                       "initial_device_display_name": "Pile In on iPhone"],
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
            try await install(saved, epoch: currentEpoch)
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
    func connectManaged(
        owner: RoomMatrixOwner, isCurrent: @MainActor () -> Bool,
        verifyAuthority: @MainActor () async throws -> Bool,
        issue: @MainActor (String) async throws -> RoomManagedMatrixGrant
    ) async -> Bool {
        guard self.owner == owner, account == nil, !isBusy, !Task.isCancelled, isCurrent() else { return false }
        let currentEpoch = epoch
        isBusy = true
        errorMessage = nil
        defer { finish(currentEpoch) }

        var createdDevice: MatrixLocalDevice?
        var issued: (grant: RoomManagedMatrixGrant, home: URL, token: String)?
        do {
            guard try MatrixSavedSession.read(owner: owner) == nil else {
                hasSavedAccount = true
                errorMessage = "Restore or sign out of this iPhone’s existing Matrix session first."
                return false
            }
            guard try await verifyAuthority(), isCurrent(), epoch == currentEpoch else { throw CancellationError() }
            try Task.checkCancellation()
            let device = try MatrixLocalDevice()
            createdDevice = device
            let grant = try await issue(device.localDeviceId)
            guard grant.hasManagedIdentity, let home = RoomHTTP.origin(grant.homeserver), home.absoluteString == grant.homeserver,
                  let token = grant.token(for: device.localDeviceId) else { throw MatrixLocalError.invalidSession }
            issued = (grant, home, token)
            try Task.checkCancellation()
            guard isCurrent(), epoch == currentEpoch else { throw CancellationError() }
            guard try await verifyManagedDevice(grant, home: home, token: token),
                  isCurrent(), epoch == currentEpoch else { throw MatrixLocalError.invalidSession }
            let saved = MatrixSavedSession(owner: owner, account: .init(homeserver: home, userId: grant.userId, deviceId: device.localDeviceId),
                                           device: device, accessToken: token, refreshToken: nil)
            try await install(saved, epoch: currentEpoch, isCurrent: isCurrent, authorize: verifyAuthority)
            return true
        } catch {
            if isCurrent() { report("Couldn’t connect Pile In Matrix. Refresh your Friends account and try again.", epoch: currentEpoch) }
            if let issued {
                await Task {
                    guard (try? await verifyManagedDevice(issued.grant, home: issued.home, token: issued.token)) == true else { return }
                    _ = try? await http.call(LogoutReply.self, origin: issued.home, path: "_matrix/client/v3/logout",
                                             token: issued.token, body: [:])
                }.value
            }
            try? createdDevice?.removeFiles()
            return false
        }
    }

    private func verifyManagedDevice(_ grant: RoomManagedMatrixGrant, home: URL, token: String) async throws -> Bool {
        let identity = try await http.call(RoomMatrixPreviewIdentity.self, origin: home, path: "_matrix/client/v3/account/whoami",
                                           token: token, maximumResponseBytes: 4_096)
        return grant.matchesIdentity(userId: identity.userID, deviceId: identity.deviceID)
    }

    private func install(
        _ saved: MatrixSavedSession, epoch currentEpoch: UUID,
        isCurrent: @MainActor () -> Bool = { true },
        authorize: @MainActor () async throws -> Bool = { true }
    ) async throws {
        let matrix = try await Self.makeClient(home: saved.account.homeserver, device: saved.device)
        try Task.checkCancellation()
        guard epoch == currentEpoch, isCurrent() else { throw CancellationError() }
        try await matrix.restoreSession(session: saved.sdkSession)
        let sharesPresence = await Self.configurePresence(matrix, saved: saved)
        guard try await authorize() else { throw CancellationError() }
        try Task.checkCancellation()
        guard epoch == currentEpoch, isCurrent() else { throw CancellationError() }
        try saved.insert()
        activate(matrix, saved: saved, sharesPresence: sharesPresence, epoch: currentEpoch)
    }

    @discardableResult
    func loadMessages(roomId: String, owner: RoomMatrixOwner) async -> Bool {
        guard self.owner == owner, let client, let entry = rooms.first(where: { $0.id == roomId }) else { return false }
        let currentEpoch = epoch
        if let selectedTimeline, selectedTimeline.roomId == roomId, selectedTimeline.timeline != nil {
            return true
        }
        clearTimeline()
        let selection = MatrixOpenTimeline(roomId: roomId)
        selectedTimeline = selection
        defer {
            if isCurrent(currentEpoch, selection: selection), selection.timeline == nil { clearTimeline() }
        }

        do {
            guard let room = try client.getRoom(roomId: roomId), await Self.roomKind(room) == entry.kind else { return false }
            if entry.kind == .contact {
                guard let verifier = contactVerifier,
                      let scope = try await verifier.historyScope(for: room),
                      scope.peer(for: verifier.owner) == entry.peer else { return false }
                selection.contactScope = scope
            }
            guard isCurrent(currentEpoch, selection: selection), !Task.isCancelled else { return false }
            selection.room = room
            let timeline = try await room.timeline()
            guard isCurrent(currentEpoch, selection: selection), !Task.isCancelled else { return false }
            let listener = MatrixTimelineListener { [weak self, selectionId = selection.id] version, items in
                Task { @MainActor in
                    self?.applyMessages(items, version: version, epoch: currentEpoch, selectionId: selectionId)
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

    func composer(in roomID: String, owner: RoomMatrixOwner) -> RoomMatrixComposerState {
        guard self.owner == owner, account != nil else { return RoomMatrixComposerState() }
        return composers[roomID] ?? RoomMatrixComposerState()
    }

    func setComposer(_ state: RoomMatrixComposerState, in roomID: String, owner: RoomMatrixOwner) {
        guard self.owner == owner, account != nil else { return }
        composers[roomID] = state
    }

    func closeMessages(roomId: String, owner: RoomMatrixOwner) {
        if self.owner == owner, selectedTimeline?.roomId == roomId { clearTimeline() }
    }

    func openTimelineID(roomID: String, owner: RoomMatrixOwner) -> UUID? {
        guard self.owner == owner, session?.owner == owner, let selection = selectedTimeline, selection.roomId == roomID,
              selection.timeline != nil, let selectedRoom = selection.room,
              selectedRoom.membership() == .joined, selectedRoom.encryptionState() == .encrypted,
              rooms.contains(where: { $0.id == roomID && $0.kind == .standard }) else { return nil }
        return selection.id
    }

    func inspectContact(roomID: String, owner: RoomMatrixOwner) async {
        guard !Task.isCancelled, self.owner == owner, let session, session.owner == owner, let client,
              rooms.contains(where: { $0.id == roomID && $0.kind == .contact }),
              let room = try? client.getRoom(roomId: roomID) else { return }
        let inspection = RoomMatrixContactInspection(roomID: roomID)
        let currentEpoch = epoch
        contactInspection = inspection
        let verifier = RoomMatrixContactVerifier(http: http, homeserver: session.account.homeserver,
                                                owner: session.account.userId, token: session.accessToken)
        do {
            let proof = try await verifier.proof(for: room)
            guard !Task.isCancelled, currentEpoch == epoch, contactInspection?.id == inspection.id else { return }
            guard let proof else {
                invalidateContactInspection()
                return
            }
            contactInspection?.proof = proof
            contactInspection?.state = .checked(peer: proof.peer(for: session.account.userId))
            try await Task.sleep(until: proof.expires, clock: .continuous)
            if currentEpoch == epoch, contactInspection?.id == inspection.id { invalidateContactInspection() }
        } catch {
            guard !Task.isCancelled, currentEpoch == epoch, contactInspection?.id == inspection.id else { return }
            invalidateContactInspection()
        }
    }

    func closeContact(roomID: String, owner: RoomMatrixOwner) {
        if self.owner == owner, contactInspection?.roomID == roomID { contactInspection = nil }
    }

    func verifiedContact(for peer: String, owner: RoomMatrixOwner) -> RoomMatrixRoom? {
        guard self.owner == owner, let account else { return nil }
        return rooms.first { room in
            room.peer?.utf8.elementsEqual(peer.utf8) == true && permitsContactPreferences(room, owner: owner, account: account)
        }
    }

    func contactPreference(_ room: RoomMatrixRoom, owner: RoomMatrixOwner,
                           legacy: RoomDirectoryOrganization) -> RoomContactPreference? {
        guard self.owner == owner, let account, let peer = room.peer,
              permitsContactPreferences(room, owner: owner, account: account) else { return nil }
        var preference = RoomContactPreference(code: peer, favorite: legacy.pinned, hidden: legacy.visibility == .archived)
        for (field, value) in contactPreferences[MatrixContactPreferenceField.key(for: peer)] ?? [:] {
            field.apply(value, to: &preference)
        }
        return preference
    }

    func permitsContactPreferences(_ room: RoomMatrixRoom, owner: RoomMatrixOwner, account: RoomMatrixAccount) -> Bool {
        guard self.owner == owner, self.account == account, room.kind == .contact, let peer = room.peer,
              !room.contactGeneration.isEmpty, let current = rooms.first(where: { $0.id == room.id && $0.kind == .contact }),
              current.peer?.utf8.elementsEqual(peer.utf8) == true,
              current.contactGeneration == room.contactGeneration else { return false }
        return true
    }

    func saveContactPreference(_ draft: RoomContactPreference, original: RoomContactPreference,
                               room entry: RoomMatrixRoom, owner: RoomMatrixOwner, account: RoomMatrixAccount,
                               isCurrent: @MainActor () -> Bool) async throws {
        guard let peer = entry.peer, draft.code.utf8.elementsEqual(peer.utf8), original.code.utf8.elementsEqual(peer.utf8),
              let client, let verifier = contactVerifier else { throw CancellationError() }
        let currentEpoch = epoch
        func scopeIsCurrent() -> Bool {
            !Task.isCancelled && self.epoch == currentEpoch && isCurrent()
                && self.permitsContactPreferences(entry, owner: owner, account: account)
        }
        guard scopeIsCurrent() else { throw CancellationError() }
        let changes = try MatrixContactPreferenceField.allCases.compactMap { field -> (MatrixContactPreferenceField, MatrixContactPreferenceField.Value)? in
            guard let new = field.value(in: draft) else {
                throw RoomServerError(status: 0, message: String(localized: "Check the length and characters in the contact settings."))
            }
            return new == field.value(in: original) ? nil : (field, new)
        }
        guard !changes.isEmpty else { return }
        let key = MatrixContactPreferenceField.key(for: peer)
        guard savingPreferences.insert(key).inserted else {
            throw RoomServerError(status: 0, message: String(localized: "This contact’s settings are already being saved."))
        }
        defer { if epoch == currentEpoch { savingPreferences.remove(key) } }
        guard let room = try client.getRoom(roomId: entry.id),
              let scope = try await verifier.historyScope(for: room),
              scope.peer(for: account.userId)?.utf8.elementsEqual(peer.utf8) == true,
              [scope.initiatorState.id, scope.recipientState.id] + scope.policyEventIds == entry.contactGeneration,
              scopeIsCurrent() else { throw CancellationError() }
        for (field, value) in changes {
            guard scopeIsCurrent(), try await RoomMatrixContactVerifier.localScope(room, matches: scope),
                  scopeIsCurrent() else { throw CancellationError() }
            try await client.setAccountData(eventType: field.eventType(key), content: value.encoded())
            guard scopeIsCurrent() else { throw CancellationError() }
            // The SDK's account data store receives writes on the next sync.
            pendingPreferences[key, default: [:]][field] = .init(previous: syncedPreferences[key]?[field], value: value,
                                                                expires: .now.advanced(by: .seconds(45)))
            contactPreferences[key, default: [:]][field] = value
        }
    }

    func setSharePresence(_ enabled: Bool, owner: RoomMatrixOwner, account: RoomMatrixAccount) async {
        guard self.owner == owner, self.account == account, let client, let session, !isBusy, enabled != sharesPresence else { return }
        let currentEpoch = epoch
        let previous = sharesPresence
        isBusy = true
        defer { finish(currentEpoch) }
        do {
            try RoomKeychain.save(enabled, key: session.presencePreferenceKey)
            do {
                try await client.setPresence(presence: enabled ? .online : .offline, immediate: false)
            } catch {
                // Keep the saved device preference and the SDK's sync setting aligned on retry.
                try? RoomKeychain.save(previous, key: session.presencePreferenceKey)
                throw error
            }
            guard epoch == currentEpoch else { return }
            sharesPresence = enabled
        } catch {
            report(String(localized: "Couldn’t update Matrix presence sharing."), epoch: currentEpoch)
        }
    }

    private func invalidateContactInspection() {
        if let current = contactInspection {
            contactInspection = .init(roomID: current.roomID, state: .unavailable)
        }
    }

    func openImagePreview(_ message: RoomMatrixMessage, roomID: String, owner: RoomMatrixOwner) {
        guard self.owner == owner, let session, session.owner == owner, let revision = message.imageRevision,
              let selection = selectedTimeline, selection.roomId == roomID,
              let room = selection.room, let timeline = selection.timeline,
              room.membership() == .joined, room.encryptionState() == .encrypted,
              messages[roomID]?.contains(where: { $0.id == message.id && $0.imageRevision == revision }) == true else { return }
        closeTextFilePreview()
        closeImagePreview()
        let request = RoomMatrixImagePreview(roomID: roomID, messageID: message.id, revision: revision)
        let currentEpoch = epoch
        imagePreview = request
        imagePreviewTask = Task {
            defer { if imagePreview?.id == request.id { imagePreviewTask = nil } }
            do {
                let original = try await Self.attachment(for: request, sender: message.sender, timeline: timeline)
                guard isCurrentImage(request, epoch: currentEpoch, selection: selection) else { return }
                let proof = try await attachmentProof(roomID: request.roomID, messageID: request.messageID,
                    sender: message.sender, session: session)
                guard await Self.matchesMembership(proof.generation, room: room, account: session.account),
                      isCurrentImage(request, epoch: currentEpoch, selection: selection) else {
                    throw RoomMatrixPreviewError.unavailable
                }
                imagePreview?.generation = proof.generation
                let ciphertext = try await http.downloadMatrixMedia(origin: session.account.homeserver, path: original.path,
                    token: session.accessToken, maximum: original.maximumBytes)
                guard isCurrentImage(request, epoch: currentEpoch, selection: selection) else { return }
                let image = try await original.preview(ciphertext)
                guard isCurrentImage(request, epoch: currentEpoch, selection: selection) else { return }
                let current = try await attachmentProof(roomID: request.roomID, messageID: request.messageID,
                    sender: message.sender, session: session)
                let attachment = try await Self.attachment(for: request, sender: message.sender, timeline: timeline)
                guard current.generation == proof.generation, current.wire.content == proof.wire.content, attachment == original,
                      await Self.matchesMembership(proof.generation, room: room, account: session.account),
                      isCurrentImage(request, epoch: currentEpoch, selection: selection) else {
                    throw RoomMatrixPreviewError.unavailable
                }
                imagePreview?.state = .ready(image)
            } catch {
                guard isCurrentImage(request, epoch: currentEpoch, selection: selection) else { return }
                imagePreview?.state = .unavailable
            }
        }
    }

    func closeImagePreview() {
        imagePreviewTask?.cancel()
        imagePreviewTask = nil
        imagePreview = nil
    }

    func openTextFilePreview(_ message: RoomMatrixMessage, roomID: String, owner: RoomMatrixOwner) {
        guard self.owner == owner, let saved = session, saved.owner == owner, let revision = message.textFileRevision,
              let selection = selectedTimeline, selection.roomId == roomID,
              let room = selection.room, let timeline = selection.timeline,
              room.membership() == .joined, room.encryptionState() == .encrypted,
              rooms.contains(where: { $0.id == roomID && $0.kind == .standard }) else { return }
        let request = RoomMatrixTextFilePreview(roomID: roomID, messageID: message.id, sender: message.sender, revision: revision)
        guard messages[roomID]?.contains(where: request.matches) == true else { return }
        closeImagePreview()
        closeTextFilePreview()
        textFilePreview = request
        let currentEpoch = epoch
        textFilePreviewTask = Task {
            var isReady = false
            @MainActor func current() -> Bool {
                !Task.isCancelled && textFilePreview?.id == request.id && isCurrent(currentEpoch, selection: selection)
                    && owner == self.owner && session?.owner == owner
                    && session?.account == saved.account && session?.accessToken == saved.accessToken
                    && room.membership() == .joined && room.encryptionState() == .encrypted
                    && rooms.contains(where: { $0.id == roomID && $0.kind == .standard })
                    && messages[roomID]?.contains(where: request.matches) == true
            }
            defer {
                if textFilePreview?.id == request.id {
                    textFilePreviewTask = nil
                    if !current() { closeTextFilePreview() }
                }
            }

            do {
                let original = try await textFileAuthority(request, session: saved, room: room, timeline: timeline)
                guard current() else { return }
                textFilePreview?.generation = original.proof.generation
                let ciphertext = try await http.downloadMatrixMedia(origin: saved.account.homeserver, path: original.file.path,
                    token: saved.accessToken, maximum: original.file.maximumBytes)
                guard current() else { return }
                let plain = try await original.file.preview(ciphertext)
                guard current() else { return }
                let confirmed = try await textFileAuthority(request, session: saved, room: room, timeline: timeline, matching: original)
                guard current() else { return }
                textFilePreview?.state = .ready(name: original.file.name, text: plain)
                isReady = true
                var deadline = confirmed.deadline
                renewTextFileLease(request, deadline: confirmed.deadline)
                while current() {
                    try await Task.sleep(for: .seconds(6))
                    guard current() else { break }
                    let refreshed = try await textFileAuthority(request, session: saved, room: room, timeline: timeline, matching: original)
                    guard current() else { break }
                    guard ContinuousClock.now < deadline else { throw RoomMatrixPreviewError.unavailable }
                    deadline = refreshed.deadline
                    renewTextFileLease(request, deadline: deadline)
                }
            } catch {
                guard textFilePreview?.id == request.id, !Task.isCancelled else { return }
                if isReady || !current() {
                    closeTextFilePreview()
                } else {
                    textFilePreview?.state = .unavailable
                }
            }
        }
    }

    func closeTextFilePreview() {
        textFilePreviewTask?.cancel()
        textFilePreviewTask = nil
        textFileLeaseTask?.cancel()
        textFileLeaseTask = nil
        textFilePreview = nil
    }

    private func renewTextFileLease(_ preview: RoomMatrixTextFilePreview, deadline: ContinuousClock.Instant) {
        textFilePreview?.expiresAt = deadline
        textFileLeaseTask?.cancel()
        textFileLeaseTask = Task { [weak self] in
            do { try await ContinuousClock().sleep(until: deadline) }
            catch { return }
            guard !Task.isCancelled, let self, textFilePreview?.id == preview.id else { return }
            closeTextFilePreview()
        }
    }

    private struct TextFileAuthority {
        let proof: AttachmentProof
        let file: RoomMatrixEncryptedTextFile
        let deadline: ContinuousClock.Instant
    }

    private func textFileAuthority(
        _ preview: RoomMatrixTextFilePreview, session: MatrixSavedSession, room: Room, timeline: Timeline,
        matching previous: TextFileAuthority? = nil
    ) async throws -> TextFileAuthority {
        let lease = RoomMatrixTextFileLease()
        let identity = try await http.call(RoomMatrixPreviewIdentity.self, origin: session.account.homeserver,
            path: "_matrix/client/v3/account/whoami", token: session.accessToken, maximumResponseBytes: 4096)
        guard identity.userID == session.account.userId, identity.deviceID == session.account.deviceId else {
            throw RoomMatrixPreviewError.unavailable
        }
        let event = try await timeline.getEventTimelineItemByEventId(eventId: preview.messageID)
        guard event.isRemote, event.sender == preview.sender, case .eventId(let id) = event.eventOrTransactionId, id == preview.messageID,
              event.editSendState == nil, event.redactionSendState == nil,
              case .msgLike(let content) = event.content, case .message(let message) = content.kind, !message.isEdited,
              event.lazyProvider.getShields(strict: true) != .red(code: .sentInClear),
              case .file(let contentFile) = message.msgType, let file = RoomMatrixEncryptedTextFile(contentFile),
              file.revision == preview.revision, previous.map({ $0.file == file }) != false
        else { throw RoomMatrixPreviewError.unavailable }
        let sdkGeneration = try await Self.sdkRoomGeneration(room, userID: session.account.userId)
        try Task.checkCancellation()
        let wireStart = ContinuousClock.now
        let proof = try await attachmentProof(roomID: preview.roomID, messageID: preview.messageID,
            sender: preview.sender, session: session, requireOriginal: true)
        guard lease.acceptsProof(startedAt: wireStart, now: .now), proof.generation == sdkGeneration,
              previous.map({ $0.proof.generation == proof.generation && $0.proof.wire.content == proof.wire.content }) != false
        else { throw RoomMatrixPreviewError.unavailable }
        return TextFileAuthority(proof: proof, file: file, deadline: lease.expiry)
    }

    private func recheckImagePreviewSession(after failure: any Error, session saved: MatrixSavedSession, epoch currentEpoch: UUID) async {
        guard let previewID = imagePreview?.id else { return }
        func isCurrent() -> Bool {
            !Task.isCancelled && epoch == currentEpoch && imagePreview?.id == previewID && owner == saved.owner
                && session?.account == saved.account && session?.accessToken == saved.accessToken
        }
        guard isCurrent() else { return }
        if let sdkError = failure as? ClientError, case let .MatrixApi(_, code, _, _) = sdkError,
           RoomMatrixPreviewIdentity.isRejectedToken(code) {
            closeImagePreview()
            return
        }
        // The SDK can wrap transport failures. Only explicit denial or a mismatched identity clears a visible image.
        do {
            let identity = try await http.call(RoomMatrixPreviewIdentity.self, origin: saved.account.homeserver,
                path: "_matrix/client/v3/account/whoami", token: saved.accessToken, maximumResponseBytes: 4096)
            if isCurrent(), !identity.matches(user: saved.account.userId, device: saved.account.deviceId) {
                closeImagePreview()
            }
        } catch let error as RoomServerError where error.status == 401 {
            if isCurrent() { closeImagePreview() }
        } catch {}
    }

    private func isCurrentImage(_ request: RoomMatrixImagePreview, epoch: UUID, selection: MatrixOpenTimeline) -> Bool {
        !Task.isCancelled && imagePreview?.id == request.id && isCurrent(epoch, selection: selection)
            && selection.room?.membership() == .joined && selection.room?.encryptionState() == .encrypted
            && messages[request.roomID]?.contains(where: {
                $0.id == request.messageID && $0.imageRevision == request.revision
            }) == true
    }

    private static func matchesMembership(_ generation: RoomMatrixPreviewStateEvent.Generation, room: Room,
                                          account: RoomMatrixAccount) async -> Bool {
        let events = try? await room.stateEvents(eventType: .roomMember)
        return events?.first(where: { $0.stateKey == account.userId })?.eventId == generation.membershipID
    }

    private typealias AttachmentProof = (generation: RoomMatrixPreviewStateEvent.Generation, wire: RoomMatrixPreviewWireEvent)

    private func attachmentProof(roomID: String, messageID: String, sender: String, session: MatrixSavedSession,
                                 requireOriginal: Bool = false) async throws -> AttachmentProof {
        async let state = roomStateGeneration(roomID: roomID, session: session, requireOriginal: requireOriginal)
        async let wire = rawRoomEvent(roomID: roomID, eventID: messageID, session: session)
        let (generation, event) = try await (state, wire)
        let matches = requireOriginal
            ? event.matchesOriginal(room: roomID, event: messageID, sender: sender)
            : event.matches(room: roomID, event: messageID, sender: sender)
        guard matches else { throw RoomMatrixPreviewError.unavailable }
        return (generation, event)
    }

    private func rawRoomEvent(roomID: String, eventID: String, session: MatrixSavedSession) async throws -> RoomMatrixPreviewWireEvent {
        try await http.call(RoomMatrixPreviewWireEvent.self, origin: session.account.homeserver,
            path: "_matrix/client/v3/rooms", token: session.accessToken,
            maximumResponseBytes: 128 * 1024, pathComponents: [roomID, "event", eventID])
    }

    private func roomStateGeneration(roomID: String, session: MatrixSavedSession, requireOriginal: Bool) async throws
        -> RoomMatrixPreviewStateEvent.Generation {
        let events = try await http.call([RoomMatrixPreviewStateEvent].self, origin: session.account.homeserver,
            path: "_matrix/client/v3/rooms", token: session.accessToken,
            maximumResponseBytes: 1024 * 1024, pathComponents: [roomID, "state"])
        guard let generation = RoomMatrixPreviewStateEvent.generation(in: events, userID: session.account.userId,
                                                                    requireOriginal: requireOriginal) else {
            throw RoomMatrixPreviewError.unavailable
        }
        return generation
    }

    private static func sdkRoomGeneration(_ room: Room, userID: String) async throws -> RoomMatrixPreviewStateEvent.Generation {
        let creation = try await room.stateEvents(eventType: .roomCreate)
        let encryption = try await room.stateEvents(eventType: .roomEncryption)
        let membership = try await room.stateEvents(eventType: .roomMember)
        guard let createID = creation.first(where: { $0.stateKey.isEmpty })?.eventId,
              let encryptionID = encryption.first(where: { $0.stateKey.isEmpty })?.eventId,
              let memberID = membership.first(where: { $0.stateKey == userID })?.eventId else {
            throw RoomMatrixPreviewError.unavailable
        }
        return .init(creationID: createID, encryptionID: encryptionID, membershipID: memberID)
    }

    private static func attachment(for preview: RoomMatrixImagePreview, sender: String, timeline: Timeline) async throws -> RoomMatrixEncryptedImage {
        let event = try await timeline.getEventTimelineItemByEventId(eventId: preview.messageID)
        guard event.isRemote, event.sender == sender, case .eventId(let id) = event.eventOrTransactionId, id == preview.messageID,
              case .msgLike(let content) = event.content, case .message(let message) = content.kind, !message.isEdited,
              event.lazyProvider.getShields(strict: true) != .red(code: .sentInClear),
              case .image(let image) = message.msgType else { throw RoomMatrixPreviewError.unavailable }
        let source = image.source.toJson()
        guard Data(SHA256.hash(data: Data(source.utf8))) == preview.revision,
              let result = RoomMatrixEncryptedImage(sourceJSON: source, size: image.info?.size,
                  width: image.info?.width, height: image.info?.height, mimeType: image.info?.mimetype) else {
            throw RoomMatrixPreviewError.unavailable
        }
        return result
    }

    @discardableResult
    func loadEarlier(roomId: String, owner: RoomMatrixOwner) async -> Bool {
        guard self.owner == owner else { return false }
        guard let selection = selectedTimeline, selection.roomId == roomId, let timeline = selection.timeline,
              let room = selection.room, room.membership() == .joined, room.encryptionState() == .encrypted else { return false }
        let currentEpoch = epoch
        if let scope = selection.contactScope,
           (try? await RoomMatrixContactVerifier.localScope(room, matches: scope)) != true {
            if isCurrent(currentEpoch, selection: selection) { clearTimeline() }
            return false
        }
        guard isCurrent(currentEpoch, selection: selection) else { return false }
        return await paginate(timeline, in: selection, epoch: currentEpoch, reportErrors: true)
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

    func send(roomId: String, submission: RoomMatrixComposerState.Submission, owner: RoomMatrixOwner, timelineID: UUID,
              isPending: @MainActor () -> Bool) async -> RoomMatrixSendOutcome {
        guard self.owner == owner, !submission.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let client, let selection = selectedTimeline, selection.roomId == roomId, selection.id == timelineID,
              let timeline = selection.timeline, !Task.isCancelled, isPending() else { return .notInvoked }
        let currentEpoch = epoch
        let content: RoomMessageEventContentWithoutRelation
        let reply = submission.replyTarget

        func isCurrentReply(_ target: RoomMatrixReplyTarget, saved: MatrixSavedSession) -> Bool {
            !Task.isCancelled && isPending() && self.owner == owner && account == saved.account
                && session?.owner == owner && session?.accessToken == saved.accessToken
                && isCurrent(currentEpoch, selection: selection)
                && target.original(in: messages[roomId] ?? [], timelineID: openTimelineID(roomID: roomId, owner: owner)) != nil
        }

        do {
            guard let room = try client.getRoom(roomId: roomId),
                  try await room.latestEncryptionState() == .encrypted, await Self.isEligible(room),
                  isCurrent(currentEpoch, selection: selection), !Task.isCancelled, isPending() else {
                if reply == nil {
                    report("This room is no longer available for encrypted messages.", epoch: currentEpoch, selection: selection)
                }
                return .notInvoked
            }
            content = try messageEventContentNew(msgtype: .text(content: .init(body: submission.text, formatted: nil)))
            if let reply {
                guard let saved = session, isCurrentReply(reply, saved: saved) else { return .notInvoked }
                let start = ContinuousClock.now
                let identity = try await http.call(RoomMatrixPreviewIdentity.self, origin: saved.account.homeserver,
                    path: "_matrix/client/v3/account/whoami", token: saved.accessToken, maximumResponseBytes: 4096)
                guard identity.userID == saved.account.userId, identity.deviceID == saved.account.deviceId,
                      isCurrentReply(reply, saved: saved) else { return .notInvoked }
                let generation = try await roomStateGeneration(roomID: roomId, session: saved, requireOriginal: true)
                guard try await Self.sdkRoomGeneration(room, userID: saved.account.userId) == generation,
                      isCurrentReply(reply, saved: saved) else { return .notInvoked }
                let original = try await timeline.getEventTimelineItemByEventId(eventId: reply.eventID)
                guard let row = MatrixTimelineListener.message(original),
                      RoomMatrixReplyTarget(row, timelineID: timelineID) == reply,
                      isCurrentReply(reply, saved: saved) else { return .notInvoked }

                // Keep this as the final asynchronous proof before handing the reply to the SDK.
                let wireStart = ContinuousClock.now
                let wire = try await rawRoomEvent(roomID: roomId, eventID: reply.eventID, session: saved)
                let now = ContinuousClock.now
                guard now < start.advanced(by: .seconds(10)), now < wireStart.advanced(by: .seconds(4)),
                      wire.matchesReplyTarget(room: roomId, event: reply.eventID, sender: reply.sender),
                      isCurrentReply(reply, saved: saved) else { return .notInvoked }
            }
        } catch {
            if reply == nil {
                report("Couldn’t queue the encrypted message.", epoch: currentEpoch, selection: selection)
            }
            return .notInvoked
        }

        do {
            // The stock handle acknowledges the local queue. The timeline owns the send receipt.
            if let reply {
                _ = try await timeline.sendReply(msg: content, eventId: reply.eventID)
            } else {
                _ = try await timeline.send(msg: content)
            }
            return .queueAccepted
        } catch {
            return .unknown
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
            RoomKeychain.remove(saved.presencePreferenceKey)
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
        for loading in avatarLoads.values { loading.cancel() }
        avatarLoads.removeAll()
        avatarCache.removeAll()
        syncTask?.cancel()
        syncTask = nil
        roomRefresh?.cancel()
        roomRefresh = nil
        needsRoomRefresh = false
        clearTimeline()
        composers.removeAll()
        contactInspection = nil
        client = nil
        contactScopeExpiry?.cancel()
        contactScopeExpiry = nil
        contactScopes.removeAll()
        contactPreferences.removeAll()
        syncedPreferences.removeAll()
        pendingPreferences.removeAll()
        savingPreferences.removeAll()
        session = nil
        self.owner = owner
        account = nil
        rooms = []
        errorMessage = nil
        isBusy = false
        hasSavedAccount = false
        sharesPresence = false
    }

    private static func configurePresence(_ client: Client, saved: MatrixSavedSession) async -> Bool? {
        let enabled = RoomKeychain.data(Bool.self, key: saved.presencePreferenceKey) ?? false
        do {
            // The SDK changes the local setting for future sync requests without calling the presence endpoint.
            try await client.setPresence(presence: enabled ? .online : .offline, immediate: false)
            return enabled
        } catch {
            return nil
        }
    }

    private func activate(_ client: Client, saved: MatrixSavedSession, sharesPresence: Bool?, epoch currentEpoch: UUID) {
        self.client = client
        session = saved
        account = saved.account
        self.sharesPresence = sharesPresence ?? false
        hasSavedAccount = true
        scheduleRoomRefresh(epoch: currentEpoch)
        syncTask = Task { [weak self] in
            if sharesPresence == nil {
                // Keep the account connected and recover with privacy enabled if local SDK configuration failed.
                self?.report(String(localized: "Couldn’t update Matrix presence sharing."), epoch: currentEpoch)
                do { try await client.setPresence(presence: .offline, immediate: false) }
                catch { return }
            }
            var fullState = true
            var backoffSeconds = 1
            while !Task.isCancelled, self?.epoch == currentEpoch {
                do {
                    // The SDK persists and reuses its own incrementing sync token.
                    // The FFI continuous loop ends on an error, so retry one-shot long polls here.
                    _ = try await client.syncOnceV2(settings: .init(timeoutMs: 30_000, fullState: fullState))
                    guard !Task.isCancelled, self?.epoch == currentEpoch else { return }
                    fullState = false
                    backoffSeconds = 1
                    self?.scheduleRoomRefresh(epoch: currentEpoch)
                    try await Task.sleep(for: .milliseconds(250))
                } catch {
                    guard !Task.isCancelled, self?.epoch == currentEpoch else { return }
                    self?.invalidateContactInspection()
                    self?.closeTextFilePreview()
                    await self?.recheckImagePreviewSession(after: error, session: saved, epoch: currentEpoch)
                    guard !Task.isCancelled, self?.epoch == currentEpoch else { return }
                    try? await Task.sleep(for: .seconds(backoffSeconds))
                    backoffSeconds = min(backoffSeconds * 2, 30)
                }
            }
        }
    }

    func refreshContacts(owner: RoomMatrixOwner) async {
        guard self.owner == owner else { return }
        if account == nil, hasSavedAccount { await restore(owner: owner) }
        guard self.owner == owner else { return }
        scheduleRoomRefresh(epoch: epoch)
        await roomRefresh?.value
    }

    private func scheduleRoomRefresh(epoch currentEpoch: UUID) {
        guard epoch == currentEpoch, let client else { return }
        needsRoomRefresh = true
        guard roomRefresh == nil else { return }
        roomRefresh = Task { [weak self] in
            await self?.refreshRooms(client, epoch: currentEpoch)
        }
    }

    private var contactVerifier: RoomMatrixContactVerifier? {
        guard let account, let session else { return nil }
        return .init(http: http, homeserver: account.homeserver, owner: account.userId, token: session.accessToken)
    }

    private func contactScope(for room: Room) async -> ContactHistoryScope? {
        if let cached = contactScopes[room.id()], cached.expires > .now.advanced(by: .seconds(25)),
           (try? await RoomMatrixContactVerifier.localScope(room, matches: cached.state)) == true {
            return cached
        }
        guard let verifier = contactVerifier, let state = try? await verifier.historyScope(for: room) else { return nil }
        return .init(state: state, expires: .now.advanced(by: .seconds(60)))
    }

    private func scheduleContactScopeExpiry(epoch currentEpoch: UUID) {
        contactScopeExpiry?.cancel()
        contactScopeExpiry = nil
        guard let next = contactScopes.values.map(\.expires).min() else { return }
        contactScopeExpiry = Task { [weak self] in
            do { try await Task.sleep(until: next, clock: .continuous) } catch { return }
            guard let self, self.epoch == currentEpoch, !Task.isCancelled else { return }
            let expired = self.contactScopes.filter { $0.value.expires <= .now }.keys
            for id in expired { self.contactScopes.removeValue(forKey: id) }
            for index in self.rooms.indices where expired.contains(self.rooms[index].id) {
                self.rooms[index].peer = nil
                self.rooms[index].contactGeneration = []
            }
            if let active = self.selectedTimeline, expired.contains(active.roomId) { self.clearTimeline() }
            self.scheduleRoomRefresh(epoch: currentEpoch)
        }
    }

    private func refreshRooms(_ client: Client, epoch currentEpoch: UUID) async {
        while epoch == currentEpoch, needsRoomRefresh, !Task.isCancelled {
            needsRoomRefresh = false
            var available: [RoomMatrixRoom] = []
            var contacts: [(Room, RoomMatrixRoom)] = []
            for room in client.rooms() {
                guard epoch == currentEpoch, !Task.isCancelled else { return }
                guard let kind = await Self.roomKind(room) else { continue }
                let previous = rooms.first { $0.id == room.id() }
                let entry = RoomMatrixRoom(id: room.id(), title: room.displayName() ?? previous?.peer ?? "Encrypted room",
                                           kind: kind, peer: previous?.peer, contactGeneration: previous?.contactGeneration ?? [],
                                           avatarURL: room.avatarUrl())
                available.append(entry)
                if kind == .contact { contacts.append((room, entry)) }
            }
            guard epoch == currentEpoch, !Task.isCancelled else { return }
            rooms = Self.sortRooms(available)
            var scopes: [String: ContactHistoryScope] = [:]
            for (room, entry) in contacts {
                guard epoch == currentEpoch, !Task.isCancelled else { return }
                let scope = await contactScope(for: room)
                guard epoch == currentEpoch, !Task.isCancelled else { return }
                scopes[entry.id] = scope
                if let index = available.firstIndex(where: { $0.id == entry.id }) {
                    available[index].peer = account.flatMap { scope?.state.peer(for: $0.userId) }
                    available[index].contactGeneration = scope.map { [$0.state.initiatorState.id, $0.state.recipientState.id] + $0.state.policyEventIds } ?? []
                }
            }
            await refreshContactPreferences(client, contacts: available, epoch: currentEpoch)
            guard epoch == currentEpoch, !Task.isCancelled else { return }
            contactScopes = scopes
            scheduleContactScopeExpiry(epoch: currentEpoch)
            rooms = Self.sortRooms(available)
            if let selectedTimeline, selectedTimeline.timeline != nil, !rooms.contains(where: { entry in
                guard entry.id == selectedTimeline.roomId else { return false }
                if entry.kind == .standard { return true }
                guard let original = selectedTimeline.contactScope, let current = scopes[entry.id] else { return false }
                return original.sameGeneration(as: current.state)
            }) {
                clearTimeline()
            } else if let preview = imagePreview, let generation = preview.generation,
                      let account, let room = selectedTimeline?.room,
                      (await Self.matchesMembership(generation, room: room, account: account)) == false,
                      epoch == currentEpoch, imagePreview?.id == preview.id {
                closeImagePreview()
            }
            if let preview = textFilePreview, let generation = preview.generation,
               let account, let room = selectedTimeline?.room,
               (await Self.matchesMembership(generation, room: room, account: account)) == false,
               epoch == currentEpoch, textFilePreview?.id == preview.id {
                closeTextFilePreview()
            }
            if let current = contactInspection {
                let available = rooms.contains { $0.id == current.roomID && $0.kind == .contact }
                var matches = available
                if let proof = current.proof, available {
                    if let room = try? client.getRoom(roomId: current.roomID) {
                        matches = (try? await RoomMatrixContactVerifier.localScope(room, matches: proof.state)) == true
                    } else {
                        matches = false
                    }
                }
                if !matches, epoch == currentEpoch, contactInspection?.id == current.id { invalidateContactInspection() }
            }
        }
        if epoch == currentEpoch { roomRefresh = nil }
    }

    private func refreshContactPreferences(_ client: Client, contacts: [RoomMatrixRoom], epoch currentEpoch: UUID) async {
        let peers = Set(contacts.filter { !$0.contactGeneration.isEmpty }
            .compactMap { $0.peer.map(MatrixContactPreferenceField.key(for:)) })
        var next: [String: PreferenceFields] = [:]
        for key in peers {
            for field in MatrixContactPreferenceField.allCases {
                guard epoch == currentEpoch, !Task.isCancelled else { return }
                do {
                    if let raw = try await client.accountData(eventType: field.eventType(key)), let value = field.decode(raw) {
                        next[key, default: [:]][field] = value
                    }
                } catch {
                    next[key, default: [:]][field] = syncedPreferences[key]?[field]
                }
            }
        }
        guard epoch == currentEpoch, !Task.isCancelled else { return }
        syncedPreferences = next
        pendingPreferences = pendingPreferences.filter { peers.contains($0.key) }
        for (key, pending) in pendingPreferences {
            for (field, write) in pending {
                if next[key]?[field] == write.previous, write.expires > .now {
                    next[key, default: [:]][field] = write.value
                } else {
                    pendingPreferences[key]?[field] = nil
                }
            }
            if pendingPreferences[key]?.isEmpty == true { pendingPreferences[key] = nil }
        }
        if contactPreferences != next { contactPreferences = next }
    }

    private static func sortRooms(_ entries: [RoomMatrixRoom]) -> [RoomMatrixRoom] {
        entries.sorted {
            let order = $0.title.localizedStandardCompare($1.title)
            return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
        }
    }

    private func clearTimeline() {
        closeImagePreview()
        closeTextFilePreview()
        selectedTimeline?.handle?.cancel()
        selectedTimeline = nil
        messages.removeAll()
        isLoadingEarlier = false
        historyStartReached = false
    }

    private func applyMessages(_ items: [RoomMatrixMessage], version: UInt64, epoch currentEpoch: UUID,
                               selectionId: UUID) {
        guard epoch == currentEpoch, let current = selectedTimeline, current.id == selectionId,
              current.snapshotVersion < version, current.room?.membership() == .joined,
              current.room?.encryptionState() == .encrypted, rooms.contains(where: { $0.id == current.roomId }) else { return }
        current.snapshotVersion = version
        let visible = current.contactScope.map { scope in
            items.filter { $0.sender == scope.initiator || $0.sender == scope.recipient }
        } ?? items
        if messages[current.roomId] != visible { messages[current.roomId] = visible }
        if let preview = imagePreview,
           !items.contains(where: { $0.id == preview.messageID && $0.imageRevision == preview.revision }) {
            closeImagePreview()
        }
        if let preview = textFilePreview, !items.contains(where: preview.matches) {
            closeTextFilePreview()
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

    private static func isEligible(_ room: Room) async -> Bool {
        await roomKind(room) == .standard
    }

    private static func roomKind(_ room: Room) async -> RoomMatrixRoomKind? {
        guard room.membership() == .joined, !room.isSpace(), room.encryptionState() == .encrypted,
              let creation = try? await room.stateEvents(eventType: .roomCreate),
              let creationContent = Self.stateContent(creation), let kind = RoomMatrixRoomKind.fromCreation(creationContent),
              let encryption = try? await room.stateEvents(eventType: .roomEncryption),
              let encryptionContent = Self.stateContent(encryption),
              encryptionContent["algorithm"] as? String == "m.megolm.v1.aes-sha2",
              room.membership() == .joined, room.encryptionState() == .encrypted else { return nil }
        return kind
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
    var contactScope: RoomMatrixContactEvidence.State?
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
        guard let event = source.asEvent(), var row = message(event) else { return nil }
        row.sdkTimelineID = source.uniqueId().id
        return row
    }

    static func message(_ event: EventTimelineItem) -> RoomMatrixMessage? {
        guard case .msgLike(let content) = event.content else { return nil }
        let id: String
        switch event.eventOrTransactionId {
        case .eventId(let eventId): id = eventId
        case .transactionId(let transactionId): id = transactionId
        }

        let body: RoomMatrixMessageBody?
        let state: RoomMatrixMessageState
        var imageRevision: Data?
        var textFileRevision: Data?
        var replyTo: String?
        var isRemoteOriginal = false
        var supportsTextReply = false
        switch content.kind {
        case .message(let message):
            let shield = event.isRemote ? event.lazyProvider.getShields(strict: true) : nil
            // SDK marks successfully parsed remote plaintext posted to an encrypted room.
            if event.isRemote {
                // The SDK shield describes the original event, not its aggregated edit.
                guard !message.isEdited else { return nil }
                if shield == .red(code: .sentInClear) { return nil }
            }
            replyTo = content.inReplyTo?.eventId()
            if event.isRemote, case .eventId = event.eventOrTransactionId,
               event.editSendState == nil, event.redactionSendState == nil {
                isRemoteOriginal = true
            }
            func unsupported(_ source: MediaSource) -> RoomMatrixMessageBody? {
                guard isRemoteOriginal, id.hasPrefix("$"), event.localSendState == nil,
                      shield != .red(code: .mismatchedSender),
                      RoomMatrixEncryptedMedia.hasValidDescriptor(source.toJson()) else { return nil }
                return .unsupportedAttachment
            }
            switch message.msgType {
            case .text:
                body = .text(message.body)
                supportsTextReply = isRemoteOriginal && event.localSendState == nil && event.canBeRepliedTo
                    && event.forwarder == nil && shield != .red(code: .mismatchedSender)
                    && content.inReplyTo == nil && content.threadRoot == nil && content.threadSummary == nil
                    && RoomMatrixReplyTarget.isOriginalDecryptedText(event.lazyProvider.latestJson(), eventID: id, sender: event.sender)
            case .image(let image):
                // The SDK serializes a MediaSource as "file" for encrypted media or "url" for clear media.
                // Keep the attachment keys and MXC locator out of the timeline projection.
                let sourceJSON = Data(image.source.toJson().utf8)
                guard let source = try? JSONSerialization.jsonObject(with: sourceJSON) as? [String: Any],
                      let file = source["file"] as? [String: Any], file["v"] as? String == "v2" else { return nil }
                if event.isRemote, case .eventId = event.eventOrTransactionId,
                   RoomMatrixEncryptedImage(sourceJSON: String(decoding: sourceJSON, as: UTF8.self), size: image.info?.size,
                       width: image.info?.width, height: image.info?.height, mimeType: image.info?.mimetype) != nil {
                    imageRevision = Data(SHA256.hash(data: sourceJSON))
                }
                let filename = displayText(image.filename, limit: 160, isReply: replyTo != nil)
                let caption = displayText(image.caption, limit: 500, isReply: replyTo != nil)
                body = .image(filename: filename, caption: caption == filename ? nil : caption)
            case .file(let file):
                guard isRemoteOriginal else { return nil }
                if let attachment = RoomMatrixEncryptedTextFile(file) {
                    textFileRevision = attachment.revision
                    body = .textFile(name: attachment.name)
                } else {
                    guard let placeholder = unsupported(file.source) else { return nil }
                    body = placeholder
                }
            case .audio(let audio):
                guard let placeholder = unsupported(audio.source) else { return nil }
                body = placeholder
            case .video(let video):
                guard let placeholder = unsupported(video.source) else { return nil }
                body = placeholder
            default:
                return nil
            }
            if body == .unsupportedAttachment {
                replyTo = nil
                isRemoteOriginal = false
            }
            switch event.localSendState {
            case .some(.notSentYet): state = .sending
            case .some(.sendingFailed): state = .failed
            case .some(.sent), .none: state = .sent
            }
        case .unableToDecrypt(.megolmV1AesSha2):
            body = nil
            state = .unavailable
        default:
            return nil
        }
        let avatarURL = if case .ready(_, _, let avatarURL, _, _) = event.senderProfile { avatarURL } else { nil as String? }
        return RoomMatrixMessage(id: id, body: body, sender: event.sender, isMine: event.isOwn,
                                 time: Date(timeIntervalSince1970: Double(event.timestamp) / 1_000), state: state,
                                 imageRevision: imageRevision, replyTo: replyTo, isRemoteOriginal: isRemoteOriginal,
                                 textFileRevision: textFileRevision, supportsTextReply: supportsTextReply, avatarURL: avatarURL)
    }

    private static func displayText(_ value: String?, limit: Int, isReply: Bool) -> String? {
        guard let value else { return nil }
        let text = (isReply ? RoomMatrixReplyTargets.stripMediaFallback(value) : value)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : String(text.prefix(limit))
    }
}

private extension RoomMatrixEncryptedTextFile {
    init?(_ file: FileMessageContent) {
        self.init(name: file.filename, sourceJSON: file.source.toJson(), size: file.info?.size, mimeType: file.info?.mimetype)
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

    var presencePreferenceKey: String {
        let identity = Data([owner.origin.absoluteString, owner.code, account.homeserver.absoluteString,
                             account.userId, account.deviceId].joined(separator: "\0").utf8)
        let fingerprint = SHA256.hash(data: identity).map { String(format: "%02x", $0) }.joined()
        return "matrix-presence-" + fingerprint
    }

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
