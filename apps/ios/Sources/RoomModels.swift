import CryptoKit
import Foundation

enum RoomChatKind: String, Codable, Sendable {
    case agent, friend, group
}

struct RoomAccount: Codable, Sendable {
    let name: String
    let code: String
}

struct RoomPairingRequest: Decodable, Sendable {
    let requestId: String
    let sourceId: String
    let expiresAt: Date
}

enum RoomPairingStart {
    case requested(RoomPairingRequest), legacy
}

struct RoomChat: Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let summary: String
    let kind: RoomChatKind
    let time: Date?
    let unreadCount: Int
    var agentID: String? = nil
    var avatarMembers: [String] = []
    var workspaceOnline: Bool? = nil
    var readSequence: Int? = nil
    var manualUnread = false

    var isUnread: Bool { unreadCount > 0 || manualUnread }

    var unreadBadgeCount: Int? {
        kind == .agent && id.hasPrefix("workspace/") && unreadCount > 0 ? unreadCount : nil
    }

    var readAccessibilityValue: String? {
        if let unreadBadgeCount { return String(localized: "\(unreadBadgeCount) unread messages") }
        if unreadCount > 0 { return String(localized: "Unread") }
        return manualUnread ? String(localized: "Marked as unread") : nil
    }

    var listPreview: String {
        summary.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    var preferenceKey: String {
        switch kind {
        case .friend: "direct/" + id
        case .group: "group/" + id
        case .agent: id
        }
    }
}

struct RoomConversationPreference: Decodable, Sendable {
    enum Field: String, Sendable { case pinned, archived, muted }

    let key: String
    let version: Int
    let pinned: Bool
    let archived: Bool
    let muted: Bool?
}

struct RoomConversationRead: Decodable, Sendable {
    enum Operation: String, Sendable {
        case markUnread = "mark-unread"
        case markRead = "mark-read"
        case open, observe
    }

    let key: String
    let version: Int
    let manualUnread: Bool
    let sequence: Int?
}

struct RoomConversationReadHead: Decodable, Sendable {
    let key: String
    let messageId: String?
    let sequence: Int?
}

struct RoomConversationReadAction: Sendable {
    let key: String
    let operation: RoomConversationRead.Operation
    let sessionID: UUID
    var version: Int? = nil
    var messageId: String? = nil
    var sequence: Int? = nil
}

struct RoomConversationOpenRead: Hashable, Sendable {
    let key: String
    let version: Int
    let sessionID: UUID

    init?(read: RoomConversationRead?, sessionID: UUID) {
        guard let read, read.manualUnread else { return nil }
        key = read.key
        version = read.version
        self.sessionID = sessionID
    }

    func matches(_ current: RoomConversationRead?, sessionID: UUID) -> Bool {
        self.sessionID == sessionID && current?.key == key && current?.version == version && current?.manualUnread == true
    }
}

struct RoomAgent: Identifiable, Codable, Hashable, Sendable {
    let id: String
    let name: String
    let summary: String
    let source: String
    let status: String
    var isShared = false
    var canShare = false
    var explicitShareAudience = false
    var shareExpiration = false
    var shareApproval = false
    var shareOnboarding = false
    var groupSharing = false
    var canShareToGroup = false
    var workspaceToPair: URL? = nil
    var discoveredWithoutConnection = false
    var accountWorkspaceOnline: Bool? = nil
    var appearance: RoomAgentAppearance? = nil

    func directoryDetail(matching query: String) -> String {
        if summary.isEmpty || summary == source { return source }
        if source.isEmpty { return summary }
        if !query.isEmpty && source.localizedStandardContains(query) && !summary.localizedStandardContains(query) {
            return [source, summary].joined(separator: " · ")
        }
        return [summary, source].joined(separator: " · ")
    }
}

struct RoomFriend: Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let summary: String
}

enum RoomContactShareLink {
    static func make(code: String, origin: URL) -> URL? {
        guard isCode(code), var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
        parts.path = "/friends"
        parts.fragment = "contact=" + code
        return parts.url
    }

    static func code(in url: URL, origin: URL) -> String? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.path == "/friends", let fragment = parts.fragment, fragment.hasPrefix("contact=") else { return nil }
        let code = String(fragment.dropFirst("contact=".count))
        guard let expected = make(code: code, origin: origin),
              parts == URLComponents(url: expected, resolvingAgainstBaseURL: false) else { return nil }
        return code
    }

    private static func isCode(_ code: String) -> Bool {
        code.wholeMatch(of: /AR(?:-[0-9A-F]{4}){3}/) != nil
    }
}

struct RoomContactRoute: Hashable {
    let code: String
    let sessionID: UUID
}

struct RoomContactProfile {
    enum Relationship: Equatable {
        case acceptedFriend, mutualContact, following, follower, shareOnly

        var canMessage: Bool { self == .acceptedFriend || self == .mutualContact }
    }

    let person: RoomAccount
    let relationship: Relationship
    let serviceHostname: String?

    init?(code: String, connected: RoomFriend?, accepted: Bool, social: FriendState.SocialContact? = nil,
          invitationOwner: RoomAccount?, origin: URL) {
        if let connected, connected.id == code {
            person = RoomAccount(name: connected.name, code: connected.id)
            relationship = accepted ? .acceptedFriend : .mutualContact
        } else if let social, social.person.code == code {
            person = social.person
            relationship = if social.canMessage { .mutualContact } else if social.following == true { .following } else { .follower }
        } else if let invitationOwner, invitationOwner.code == code {
            person = invitationOwner
            relationship = .shareOnly
        } else {
            return nil
        }
        serviceHostname = origin.host(percentEncoded: true)?.lowercased()
    }
}

struct RoomContactProfileContent: Decodable, Sendable {
    struct Agent: Decodable, Sendable {
        let name: String
        let description: String
        let sample: String
        let cardToken: String?
        let portrait: RoomAgentCardProfile?

        func cardURL(origin: URL) -> URL? {
            guard let cardToken, cardToken.wholeMatch(of: /[A-Za-z0-9_-]{43}/) != nil,
                  var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false),
                  let scheme = parts.scheme, ["https", "http"].contains(scheme),
                  parts.host != nil, parts.user == nil, parts.password == nil, parts.query == nil,
                  parts.fragment == nil, ["", "/"].contains(parts.path) else { return nil }
            parts.path = "/friends"
            parts.fragment = "card=" + cardToken
            return parts.url
        }
    }

    let person: RoomAccount
    let bio: String
    let agents: [Agent]
}

struct RoomContactPreference: Codable, Sendable {
    let code: String
    var version = 0
    var alias = ""
    var note = ""
    var labels: [String] = []
    var labelsSet: Bool?
    var favorite = false
    var hidden = false

    static func labelKey(_ name: String) -> String {
        name.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}

struct RoomContactDirectoryFilter: Equatable {
    enum Scope: String, CaseIterable {
        case all = "All contacts"
        case favorites = "Favorites"
        case encrypted = "Encrypted contacts"
    }

    var scope: Scope = .all
    var label: String?
    var showHidden = false

    var includesEncrypted: Bool {
        scope == .encrypted || label == nil
    }

    func includesEncrypted(_ preference: RoomDirectoryOrganization, labels: [String] = []) -> Bool {
        guard (showHidden || preference.visibility == .active), scope != .favorites || preference.pinned else { return false }
        guard let label else { return true }
        return labels.contains { RoomContactPreference.labelKey($0) == label }
    }

    func includes(_ preference: RoomContactPreference?) -> Bool {
        guard scope != .encrypted, showHidden || preference?.hidden != true,
              scope != .favorites || preference?.favorite == true else { return false }
        guard let label else { return true }
        return preference?.labels.contains { RoomContactPreference.labelKey($0) == label } == true
    }
}

struct RoomDirectoryOrganization: Codable, Equatable {
    enum Visibility: String, Codable {
        case active, archived, removed
    }

    enum Action {
        case pin, archive, restore, remove
    }

    var pinned = false
    var visibility: Visibility = .active

    mutating func apply(_ action: Action) {
        switch action {
        case .pin:
            if visibility == .active { pinned.toggle() }
        case .archive:
            if visibility == .active { visibility = .archived }
        case .restore:
            visibility = .active
        case .remove:
            pinned = false
            visibility = .removed
        }
    }
}

struct RoomAgentDirectoryFilter: Equatable {
    enum Scope: String, CaseIterable {
        case all = "All Agents"
        case mine = "My agents"
        case shared = "Shared with me"
    }

    var scope: Scope = .all
    var status: String?
    var visibility: RoomDirectoryOrganization.Visibility = .active

    func includes(_ agent: RoomAgent, matching search: String,
                  visibility entryVisibility: RoomDirectoryOrganization.Visibility = .active) -> Bool {
        guard visibility == entryVisibility,
              scope == .all || agent.isShared == (scope == .shared),
              status == nil || agent.status == status else { return false }
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return query.isEmpty || [agent.name, agent.source, agent.summary].contains {
            $0.localizedStandardContains(query)
        }
    }
}

struct RoomApprovalChoice: Identifiable, Hashable, Sendable {
    let id: String
    let title: String
}

enum RoomSourceApprovalConsentEvidence: Hashable, Sendable {
    case legacy
    case digest(String)
    case unavailable
}

struct RoomApproval: Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let summary: String
    let source: String
    let choices: [RoomApprovalChoice]
    let state: String
    var threadId: String? = nil
    var version: Int? = nil
    var preview: String? = nil
    var originalAppOnly: Bool = false
    var responseState: String? = nil
    var executionState: String? = nil
    var verificationState: String? = nil
    var sourceConsent: RoomSourceApprovalConsentEvidence? = nil
    var cardAgentName: String? = nil
}

struct RoomApprovalNoticeTarget: Equatable, Sendable {
    let sourceID: String
    let requestID: String

    init?(sourceID: String?, requestID: String) {
        guard let sourceID, sourceID.wholeMatch(of: /[A-Za-z0-9_-]{1,150}/) != nil,
              requestID.wholeMatch(of: #/[A-Za-z0-9_/-]{1,150}/#) != nil else { return nil }
        self.sourceID = sourceID
        self.requestID = requestID
    }

    var approvalID: String { "\(sourceID)/\(requestID)" }

    func approval(in approvals: [RoomApproval], observedTarget: Self?, expected: RoomApprovalNoticeAuthority,
                  active: RoomApprovalNoticeAuthority?) -> RoomApproval? {
        guard self == observedTarget, active == expected else { return nil }
        return approvals.first { $0.id == approvalID }
    }
}

struct RoomApprovalNoticeAuthority: Equatable, Sendable {
    let accountSessionID: UUID
    let accountFingerprint: String
    let sourceOrigin: URL
    let deviceFingerprint: String
}

struct RoomApprovalNoticeSourceReads {
    struct Read: Equatable {
        let sourceID: String
        private let id = UUID()
    }

    private var active: [String: Read] = [:]

    mutating func begin(sourceID: String, forNotice: Bool) -> Read? {
        guard forNotice || active[sourceID] == nil else { return nil }
        let read = Read(sourceID: sourceID)
        active[sourceID] = read
        return read
    }

    func isCurrent(_ read: Read) -> Bool {
        active[read.sourceID] == read
    }

    mutating func finish(_ read: Read) {
        if isCurrent(read) { active.removeValue(forKey: read.sourceID) }
    }
}

struct RoomSource: Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let status: String
    var pairingOrigin: URL? = nil
    var paired = true
    var accountWorkspace = false
}

struct RoomMessage: Identifiable, Codable, Hashable, Sendable {
    let id: String
    let text: String
    let sender: String
    let isMine: Bool
    let time: Date?
    var outgoingClientID: String? = nil
    var isAgent = false
    var senderId: String? = nil
    var targetAgentName: String? = nil
    var agentJobState: String? = nil
    var replyTo: String? = nil
    var trackableRun: RoomAgentRunStatus? = nil
    var friendImage: RoomFriendImageDescriptor? = nil
    var textAttachments: [RoomOwnedTextAttachmentSummary] = []
    var friendReactions: [RoomFriendReaction] = []
    var ownedAgentReplyID: String? = nil
    var sharedRequestWithdrawn = false
    var friendWebLink: URL? = nil
    var friendMedia: [RoomFriendMediaFile]? = nil

    var timelineID: String { outgoingClientID.map { "outgoing/" + $0.lowercased() } ?? id }

    var chatPreview: String {
        if sharedRequestWithdrawn { return String(localized: "Message withdrawn") }
        if text.contains(where: { !$0.isWhitespace }) { return text }
        if friendImage != nil { return String(localized: "Photo") }
        return textAttachments.first?.name ?? ""
    }

    var formattedTimestamp: String? {
        time?.formatted(date: .abbreviated, time: .shortened)
    }

    func hasSameAuthor(as other: RoomMessage) -> Bool {
        isMine == other.isMine && sender == other.sender && senderId == other.senderId && isAgent == other.isAgent
    }
}

enum RoomChatTimeGrouping {
    static let gap: TimeInterval = 15 * 60

    static func startsGroup(at date: Date?, after previous: Date?, calendar: Calendar) -> Bool {
        guard let date else { return false }
        guard let previous else { return true }
        return !calendar.isDate(previous, inSameDayAs: date) || date.timeIntervalSince(previous) >= gap
    }
}

enum RoomFriendReactionEmoji: String, CaseIterable, Codable, Sendable {
    case thumbsUp = "👍", heart = "❤️", laugh = "😂", celebrate = "🎉", think = "🤔", eyes = "👀", check = "✅"
}

enum RoomFriendReactionChoice: Equatable {
    case select(RoomFriendReactionEmoji)
    case remove
    case retry
}

struct RoomFriendReaction: Codable, Hashable, Sendable {
    let from: String
    let emoji: String
}

struct RoomFriendReactionSummary: Equatable {
    private(set) var counts: [RoomFriendReactionEmoji: Int] = [:]
    private(set) var ownEmoji: RoomFriendReactionEmoji?
    private(set) var total = 0

    init(_ reactions: [RoomFriendReaction], actorCode: String) {
        var seen = Set<String>()
        for reaction in reactions {
            guard let emoji = RoomFriendReactionEmoji(rawValue: reaction.emoji), seen.insert(reaction.from).inserted else { continue }
            counts[emoji, default: 0] += 1
            total += 1
            if reaction.from == actorCode { ownEmoji = emoji }
        }
    }
}

enum RoomFriendReactionDestination: Hashable, Codable, Sendable {
    case direct(peer: String, acceptedVersion: Int?)
    case group(id: String)

    var action: String {
        switch self {
        case .direct: "react"
        case .group: "group-react"
        }
    }

    var field: (name: String, value: String) {
        switch self {
        case .direct(let peer, _): ("code", peer)
        case .group(let id): ("groupId", id)
        }
    }
}

struct RoomFriendReactionContext: Hashable, Sendable {
    let sessionID: UUID
    let actorCode: String
    let destination: RoomFriendReactionDestination
    let groupScope: UUID?
}

struct RoomFriendReactionIntent: Equatable, Codable, Sendable {
    let actorCode: String
    let destination: RoomFriendReactionDestination
    let messageID: String
    let emoji: RoomFriendReactionEmoji?

    func fields(clientID: String) -> [String: String] {
        var body = ["action": destination.action, "actorCode": actorCode, destination.field.name: destination.field.value,
                    "messageId": messageID, "clientId": clientID]
        body["emoji"] = emoji?.rawValue
        return body
    }

    var nullFields: [String] { emoji == nil ? ["emoji"] : [] }

    static func needsRetry(status: Int?) -> Bool {
        guard let status else { return true }
        return !(400...499).contains(status) || status == 408 || status == 429
    }
}

enum RoomFriendReactionFailure: Equatable {
    case retry, invalidateConversation, expireAccount, refreshAccount, report

    init(status: Int?, code: String?) {
        switch (status, code) {
        case (403, _): self = .invalidateConversation
        case (401, "friend_login_required"): self = .expireAccount
        case (401, _), (409, "friend_login_changed"): self = .refreshAccount
        default: self = RoomFriendReactionIntent.needsRetry(status: status) ? .retry : .report
        }
    }
}

struct RoomFriendsMessageHistory: Equatable {
    private(set) var latest: [RoomMessage] = []
    private(set) var older: [RoomMessage] = []
    private(set) var cursor: String?
    private(set) var generation: Int?
    private var loadedOlder = false
    private var paginationGeneration = UUID()

    var messages: [RoomMessage] { older + latest }

    func reactionReadAnchor(for messageID: String) -> String? {
        guard let index = older.firstIndex(where: { $0.id == messageID }) else { return nil }
        let next = older.index(after: index)
        return next < older.endIndex ? older[next].id : latest.first?.id
    }

    mutating func replaceOlderReactions(_ reactions: [RoomFriendReaction], for messageID: String) -> Bool {
        guard let index = older.firstIndex(where: { $0.id == messageID }) else { return false }
        older[index].friendReactions = reactions
        return true
    }

    func context(chatID: String, sessionID: UUID, scope: RoomFriendsHistoryContext.Scope) -> RoomFriendsHistoryContext? {
        guard let cursor else { return nil }
        return .init(chatID: chatID, sessionID: sessionID, generation: paginationGeneration, cursor: cursor, scope: scope)
    }

    mutating func restoreCache(_ cached: RoomCachedTimeline) {
        latest = cached.messages
        older = []
        cursor = cached.olderCursor == cached.messages.first?.id ? cached.olderCursor : nil
        generation = nil
        loadedOlder = false
        paginationGeneration = UUID()
    }

    mutating func replaceLatest(_ page: [RoomMessage], cursor next: String?, generation: Int) {
        let verifiedCursor = next == page.first?.id ? next : nil
        let previousCursor = cursor
        let overlap = page.first.flatMap { first in latest.firstIndex { $0.id == first.id } }.flatMap { index in
            latest[index...].map(\.id) == page.prefix(latest.count - index).map(\.id) ? index : nil
        }
        // Contiguous ID overlap bridges rows displaced from the latest window by new arrivals.
        // A new group join cannot overlap the old window because both message and source IDs obey the join cutoff.
        if loadedOlder, verifiedCursor != nil, let overlap {
            older.append(contentsOf: latest[..<overlap])
        } else {
            older = []
            loadedOlder = false
            cursor = verifiedCursor
        }
        if overlap == nil || cursor != previousCursor { paginationGeneration = UUID() }
        latest = page
        self.generation = generation
    }

    mutating func bridge(_ gap: [RoomMessage], to page: [RoomMessage], generation: Int) -> Bool {
        guard !latest.isEmpty, !page.isEmpty else { return false }
        let appended = gap + page
        let ids = Set(appended.map(\.id))
        guard ids.count == appended.count, !messages.contains(where: { ids.contains($0.id) }) else { return false }
        older += latest + gap
        latest = page
        self.generation = generation
        loadedOlder = true
        return true
    }

    mutating func prepend(_ page: [RoomMessage], before requested: String, cursor next: String?) -> Bool {
        guard cursor == requested, (older.first ?? latest.first)?.id == requested else { return false }
        let ids = Set(page.map(\.id))
        guard ids.count == page.count, !(older + latest).contains(where: { ids.contains($0.id) }),
              next == nil || next == page.first?.id else { return false }
        older.insert(contentsOf: page, at: 0)
        loadedOlder = true
        cursor = next
        paginationGeneration = UUID()
        return true
    }
}

struct RoomFriendsHistoryContext: Equatable, Sendable {
    enum Scope: Codable, Equatable, Sendable {
        case accepted(version: Int)
        case mutualContact
        case group(UUID)
        case workspace(String)
    }

    let chatID: String
    let sessionID: UUID
    let generation: UUID
    let cursor: String
    let scope: Scope

    var groupScope: UUID? {
        if case .group(let scope) = scope { return scope }
        return nil
    }
}

struct RoomFriendsGroupAccess {
    static let directoryLimit = 128
    private(set) var revision = 0
    private var scopes: [String: UUID] = [:]

    func scope(for id: String) -> UUID? { scopes[id] }

    func permits(_ id: String, scope: UUID?) -> Bool {
        guard let scope else { return false }
        return scopes[id] == scope
    }

    mutating func verifyJoined(_ id: String) {
        revision += 1
        if scopes[id] == nil { scopes[id] = UUID() }
    }

    mutating func revoke(_ id: String) {
        revision += 1
        scopes.removeValue(forKey: id)
    }

    mutating func applyDirectory(_ listed: [FriendGroupSummary], retaining verified: FriendGroupSummary?,
                                 startedAt snapshotRevision: Int) -> [String: FriendGroupSummary]? {
        guard snapshotRevision == revision else { return nil }
        var rooms = Dictionary(listed.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        if listed.count == Self.directoryLimit, let verified, rooms[verified.id] == nil, scopes[verified.id] != nil {
            rooms[verified.id] = verified
        }
        let joined = rooms.values.filter { $0.membership == "joined" }
        if Set(scopes.keys) != Set(joined.map(\.id)) { revision += 1 }
        scopes = Dictionary(uniqueKeysWithValues: joined.map { ($0.id, scopes[$0.id] ?? UUID()) })
        return rooms
    }
}

struct RoomInvitePreview: Hashable, Sendable {
    let name: String
    let detail: String
    let code: String
}

enum RoomShareAudience: String, CaseIterable, Sendable {
    case friend, email
    case publicLink = "public"
}

enum RoomShareTarget {
    case friend(RoomFriend)
    case email(String)
    case publicLink

    var audience: RoomShareAudience {
        switch self {
        case .friend: .friend
        case .email: .email
        case .publicLink: .publicLink
        }
    }

    var recipient: String? {
        switch self {
        case .friend(let friend): friend.id
        case .email(let email): email
        case .publicLink: nil
        }
    }

    static func normalizedEmail(_ input: String) -> String? {
        let email = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let pattern = /^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/
        guard email.utf16.count <= 254, email.prefix(while: { $0 != "@" }).utf16.count <= 64,
              email.wholeMatch(of: pattern) != nil else { return nil }
        return email
    }
}

struct RoomShare: Decodable, Identifiable, Hashable, Sendable {
    let id: String
    let url: URL
    let name: String?
    let recipient: String?
    let audience: String?
    let expiresAt: Date?
    let expired: Bool?
    let requiresApproval: Bool?
    let management: RoomShareManagement?
    let renewable: Bool?

    var isExpired: Bool { expired == true }

    var resolvedAudience: RoomShareAudience? {
        if let audience { return RoomShareAudience(rawValue: audience) }
        // Older Macs return friend codes but omit the scope of public and email cards.
        return recipient == nil ? nil : .friend
    }
}

enum RoomShareRenewalDuration: String, CaseIterable, Codable {
    case day = "1d"
    case week = "7d"
    case month = "30d"

    var days: Int {
        switch self {
        case .day: 1
        case .week: 7
        case .month: 30
        }
    }

    var title: String {
        switch self {
        case .day: String(localized: "1 day")
        case .week: String(localized: "7 days")
        case .month: String(localized: "30 days")
        }
    }
}

struct RoomShareManagement: Decodable, Hashable, Sendable {
    let status: String
    let acceptedAt: Date?
    let authorizedUntil: Date?
    let pendingRequests: Int?
    let recipientName: String?
    let recipientHint: String?
}

struct AccountCredentials: Codable, Sendable {
    let origin: URL
    let token: String
    let profile: RoomAccount
}

struct SourceCredentials: Codable, Sendable {
    let url: URL
    let sourceId: String
    let sourceName: String
    let deviceToken: String
    let accountCode: String
    let accountOrigin: URL
}

enum RoomSignInProvider: String, CaseIterable {
    case apple, google

    var title: LocalizedStringResource {
        switch self {
        case .apple: "Continue with Apple"
        case .google: "Continue with Google"
        }
    }

    var image: String { "sign-in-" + rawValue }
}

struct RoomAgentRunActivityRoute: Codable, Equatable, Sendable {
    let id: UUID
    let accountOrigin: URL
    let accountCode: String
    let sourceOrigin: URL
    let sourceID: String
    let threadID: String
    let runID: String
    var push: RoomAgentRunPushRegistration? = nil

    static func isPathComponent(_ value: String) -> Bool {
        value.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil
    }
}

enum RoomActivityPushEnvironment: String, Codable, Sendable {
    case sandbox, production

    static func forBuild(_ value: String?) -> Self? {
        switch value {
        case "development": .sandbox
        case "production": .production
        default: nil
        }
    }
}

struct RoomAgentRunPushRegistration: Codable, Equatable, Sendable {
    let id: String
    let environment: RoomActivityPushEnvironment
    let accountFingerprint: String
    let deviceFingerprint: String
    private(set) var tokenFingerprint: String? = nil
    private(set) var tokenVersion = 0
    private(set) var acknowledgedVersion = 0

    mutating func stage(_ token: Data) -> Bool {
        let fingerprint = Self.fingerprint(token)
        guard fingerprint != tokenFingerprint else { return false }
        tokenFingerprint = fingerprint
        tokenVersion += 1
        return true
    }

    mutating func acknowledge(version: Int) -> Bool {
        guard version == tokenVersion, version > acknowledgedVersion else { return false }
        acknowledgedVersion = version
        return true
    }

    static func fingerprint(_ credential: String) -> String { fingerprint(Data(credential.utf8)) }

    static func fingerprint(_ token: Data) -> String { hexadecimal(Data(SHA256.hash(data: token))) }

    static func hexadecimal(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

    func matches(_ account: AccountCredentials, source: SourceCredentials) -> Bool {
        matches(account) && deviceFingerprint == Self.fingerprint(source.deviceToken)
    }

    func matches(_ account: AccountCredentials) -> Bool { accountFingerprint == Self.fingerprint(account.token) }
}

struct RoomAgentRunPushStop: Codable, Equatable, Sendable {
    let id: String
    let accountOrigin: URL
    let accountCode: String
    let accountFingerprint: String
    let expiresAt: Date
    var preparedRouteID: UUID? = nil

    func matches(_ account: AccountCredentials) -> Bool {
        accountOrigin == account.origin && accountCode == account.profile.code &&
            accountFingerprint == RoomAgentRunPushRegistration.fingerprint(account.token)
    }

    func matches(_ route: RoomAgentRunActivityRoute) -> Bool {
        id == route.push?.id && accountOrigin == route.accountOrigin &&
            accountCode == route.accountCode && accountFingerprint == route.push?.accountFingerprint
    }

    func canStop(for account: AccountCredentials, now: Date) -> Bool {
        preparedRouteID == nil && expiresAt > now && matches(account)
    }

    static func recover(_ journal: [Self], saved: RoomAgentRunActivityRoute?, activityRouteID: UUID?,
                        now: Date) -> (route: RoomAgentRunActivityRoute?, stops: [Self]) {
        let entries = journal.filter { $0.expiresAt > now }
        let route = saved.flatMap { candidate -> RoomAgentRunActivityRoute? in
            guard candidate.id == activityRouteID,
                  !entries.contains(where: { $0.matches(candidate) && $0.preparedRouteID != candidate.id }) else { return nil }
            return candidate
        }
        var stops = entries.filter { entry in
            guard let route else { return true }
            return entry.preparedRouteID != route.id || !entry.matches(route)
        }
        for index in stops.indices { stops[index].preparedRouteID = nil }
        return (route, stops)
    }
}

struct FriendState: Decodable, Sendable {
    struct Auth: Decodable, Sendable {
        let required: Bool
        let available: Bool
        let signedIn: Bool
        let providers: [String]?
    }

    struct Relationship: Decodable, Sendable {
        let person: RoomAccount
        let direction: String
        let state: String
        let version: Int
        let updatedAt: Date?

        func confirmsDecision(peer: String, version: Int, choice: String) -> Bool {
            let expectedState = ["accept": "accepted", "decline": "declined"][choice]
            return person.code == peer && direction == "incoming" && version < Int.max && self.version == version + 1 && state == expectedState
        }
    }

    struct SocialContact: Decodable, Sendable {
        let person: RoomAccount
        let following: Bool?
        let canMessage: Bool
        let lastMessageAt: Date?
    }

    enum DirectMessageAccess: Equatable, Sendable {
        case accepted(version: Int)
        case mutualFollow
    }

    struct Invitation: Decodable, Sendable {
        let id: String
        let revealable: Bool?
    }

    let profile: RoomAccount?
    let auth: Auth?
    let sessionToken: String?
    private(set) var relationships: [Relationship]?
    let socialContacts: [SocialContact]?
    let contactPreferences: [RoomContactPreference]?
    let contactLabelOverrides: Bool?
    let contactLabelsSet: [String]?
    let invitation: Invitation?
    let cardShareExpiration: Bool?
    let cardShareApproval: Bool?
    let cardShareOnboarding: Bool?
    let mobileGroupAgentSharing: Bool?
    let cardSentRequests: Bool?
    let cardOwnedShares: Bool?
    let managedMatrix: Bool?
    let messageReplies: Bool?
    let messageReceiptVersion: Int?
    let friendMediaVersion: Int?
    let messageReactions: Bool?
    let outgoingMessageReceipts: Bool?
    let agentExcerptDrafts: Bool?
    let directImageWrites: Bool?
    let mobileSourceRetirement: Bool?
    let mobileSourceDiscovery: Bool?
    let mobileCatalogRevision: String?
    let ownedAgentThreads: RoomAccountWorkspaceThreadIndex?
    let liveActivityRegistration: Bool?
    let mobileInboxRevisions: Bool?
    let mobileHistoryTail: Bool?
    private let mobileInboxReadPositions: Bool?
    let friendInbox: FriendUnreadInbox?
    let conversationPreferences: [RoomConversationPreference]?
    let conversationReads: [RoomConversationRead]?
    let conversationReadHeads: [RoomConversationReadHead]?
    let conversationMute: Bool?
    let conversationDrafts: Bool?
    let receivedConversations: RoomReceivedAgentPage?
    let rooms: [FriendGroupSummary]?
    let revision: Int?

    var supportsMobileInboxReadPositions: Bool { mobileInboxReadPositions == true }
    var supportsGroupReadPositions: Bool { supportsMobileInboxReadPositions && friendInbox != nil }

    @discardableResult
    mutating func applyDecision(_ receipt: Relationship, peer: String, version: Int, choice: String) -> Bool {
        guard receipt.confirmsDecision(peer: peer, version: version, choice: choice),
              let index = relationships?.firstIndex(where: {
                  $0.person.code == peer && $0.state == "pending" && $0.direction == "incoming" && $0.version == version
              }) else { return false }
        relationships?[index] = receipt
        return true
    }

    func directMessageAccess(for peer: String) -> DirectMessageAccess? {
        if let relationship = relationships?.first(where: { $0.person.code == peer && $0.state == "accepted" }) {
            return .accepted(version: relationship.version)
        }
        if socialContacts?.contains(where: { $0.person.code == peer && $0.canMessage }) == true { return .mutualFollow }
        return nil
    }
}

struct RoomDirectNoticeRequest: Sendable {
    let presentationID: UUID
    let actorCode: String
    let peerCode: String
    let access: FriendState.DirectMessageAccess

    @MainActor
    func read<Value: Sendable>(
        whileCurrent: () -> Bool, using load: ([String: String]) async throws -> Value, confirm: () async -> Bool
    ) async rethrows -> Value? {
        guard !Task.isCancelled, whileCurrent() else { return nil }
        let messages = try await load(["code": peerCode, "actorCode": actorCode])
        guard !Task.isCancelled, whileCurrent(), await confirm() else { return nil }
        guard !Task.isCancelled, whileCurrent() else { return nil }
        return messages
    }
}

struct FriendUnreadInbox: Decodable, Sendable {
    struct Direct: Decodable, Sendable {
        let code: String
        let lastMessageAt: Date
        let unread: Bool
    }

    let direct: [Direct]
    let groupUnread: [String]
}

struct FriendGroupSummary: Decodable, Sendable {
    let id: String
    let title: String
    let owner: String
    let membership: String
    var avatarMembers: [String]? = nil
    var historyScope: String? = nil
}

struct FriendGroupDetail: Decodable, Sendable {
    struct Agent: Decodable, Identifiable, Sendable {
        let id: String
        let name: String
        let owner: String
        let canCall: Bool?
        let appearance: RoomAgentAppearance?
    }

    let room: FriendGroupSummary
    let people: [RoomAccount]
    let agents: [Agent]
    let messages: [FriendGroupMessage]
    let historyCursor: String?
    let shareAudience: String?
    let shareRecipients: [String]?
}

struct RoomGroupAgentShare: Decodable, Identifiable, Sendable {
    let groupId: String
    let agentId: String
    let pendingRemove: Bool
    var id: String { agentId }
}

struct FriendMessageHistoryPage<Message: Decodable & Sendable>: Decodable, Sendable {
    let messages: [Message]
    let historyCursor: String?
}

struct RoomFriendMediaFile: Codable, Hashable, Sendable, Identifiable {
    static let chunkBytes = 48 * 1024
    static let maximumBytes = 16 * 1024 * 1024
    let type: String
    let id: String
    let name: String
    let mime: String
    let bytes: Int
    let sha256: String

    var isSupported: Bool {
        ["file", "image", "audio", "video"].contains(type) && UUID(uuidString: id) != nil &&
            !name.isEmpty && name.utf16.count <= 180 && name != "." && name != ".." &&
            !name.contains("/") && !name.contains("\\") &&
            !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) &&
            (1...Self.maximumBytes).contains(bytes) && sha256.wholeMatch(of: /[0-9a-f]{64}/) != nil
    }

    var icon: String {
        switch type {
        case "image": "photo"
        case "video": "film"
        case "audio": "waveform"
        default: "doc"
        }
    }
}

struct RoomFriendMessageContent: Decodable, Sendable {
    private struct Part: Decodable {
        let type: String?
        let url: String?
        let file: RoomFriendMediaFile?

        private enum CodingKeys: String, CodingKey { case type, url }

        init(from decoder: Decoder) throws {
            let values = try? decoder.container(keyedBy: CodingKeys.self)
            type = try? values?.decode(String.self, forKey: .type)
            url = try? values?.decode(String.self, forKey: .url)
            file = try? RoomFriendMediaFile(from: decoder)
        }
    }
    let link: URL?
    let files: [RoomFriendMediaFile]?

    init(from decoder: Decoder) throws {
        struct Envelope: Decodable {
            let version: Int
            let parts: [Part]
        }
        guard let envelope = try? decoder.singleValueContainer().decode(Envelope.self), envelope.version == 1 else {
            link = nil
            files = nil
            return
        }
        if envelope.parts.count == 1, let part = envelope.parts.first, part.type == "link", let url = part.url {
            link = Self.webURL(url)
        } else {
            link = nil
        }
        let supported = envelope.parts.compactMap(\.file).filter(\.isSupported)
        files = supported.isEmpty ? nil : supported
    }

    private static func webURL(_ value: String) -> URL? {
        guard !value.contains("\\"), value.unicodeScalars.allSatisfy({ !CharacterSet.whitespacesAndNewlines.contains($0) &&
            !CharacterSet.controlCharacters.contains($0) }),
              let url = URLComponents(string: value), ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else { return nil }
        return url.url
    }
}

struct RoomFriendSendReceipt: Decodable, Sendable {
    let version: Int
    let state: String
    let clientId: String
    let messageId: String

    private enum CodingKeys: String, CodingKey { case version, state, clientId, messageId }

    init(from decoder: Decoder) throws {
        let values = try? decoder.container(keyedBy: CodingKeys.self)
        version = (try? values?.decode(Int.self, forKey: .version)) ?? 0
        state = (try? values?.decode(String.self, forKey: .state)) ?? ""
        clientId = (try? values?.decode(String.self, forKey: .clientId)) ?? ""
        messageId = (try? values?.decode(String.self, forKey: .messageId)) ?? ""
    }

    func confirms(_ requestID: String, messageID: String) -> Bool {
        version == 1 && state == "committed" && clientId == requestID && messageId == messageID
    }

    static func outgoingID(receipt: Self?, legacyID: String?, messageID: String, required: Bool) -> String? {
        guard let receipt else { return required ? nil : legacyID }
        return !receipt.clientId.isEmpty && receipt.confirms(receipt.clientId, messageID: messageID) ? receipt.clientId : nil
    }
}

struct RoomFriendSendReply<Message: Decodable & Sendable>: Decodable, Sendable {
    let message: Message
    let receipt: RoomFriendSendReceipt?

    func confirms(_ requestID: String, messageID: String, required: Bool) -> Bool {
        !messageID.isEmpty && ((!required && receipt == nil) || receipt?.confirms(requestID, messageID: messageID) == true)
    }
}

struct FriendGroupMessage: Decodable, Sendable {
    let id: String
    let from: String
    let name: String
    let text: String
    let createdAt: Date?
    let agentId: String?
    let targetAgentId: String?
    let jobState: String?
    let replyTo: String?
    let reactions: [RoomFriendReaction]?
    let outgoingClientId: String?
    let content: RoomFriendMessageContent?
    let receipt: RoomFriendSendReceipt?
}

struct FriendInbox: Decodable, Sendable {
    struct Entry: Decodable, Sendable {
        let code: String
        let id: String
        let from: String
        let text: String
        let createdAt: Date?
        let readMessageId: String?
    }
    struct GroupEntry: Decodable, Sendable {
        let groupId: String
        let id: String
        let text: String
        let createdAt: Date?
    }

    let revision: Int?
    let entries: [Entry]?
    let groupEntries: [GroupEntry]?
}

struct RoomMobileHistoryTail<Message: Decodable & Sendable>: Decodable, Sendable {
    let messages: [Message]?
    let more: Bool?
    let reset: Bool?
    let historyScope: String?
}

struct RoomCachedTimeline: Codable, Equatable, Sendable {
    let scope: String
    let messages: [RoomMessage]
    let olderCursor: String?

    init(scope: String, messages: [RoomMessage], olderCursor: String?) {
        self.scope = scope
        var remaining = 240 * 1024
        let suffix = messages.reversed().prefix(100).prefix { message in
            remaining -= message.text.utf8.count + 256
            return remaining >= 0
        }
        self.messages = Array(suffix.reversed())
        self.olderCursor = self.messages.count == messages.count ? olderCursor : self.messages.first?.id
    }
}


struct FriendMessage: Decodable, Sendable {
    let id: String
    let from: String
    let text: String
    let createdAt: Date?
    let replyTo: String?
    let image: RoomFriendImageDescriptor?
    let reactions: [RoomFriendReaction]?

    let outgoingClientId: String?
    let content: RoomFriendMessageContent?
    let receipt: RoomFriendSendReceipt?

    private enum CodingKeys: String, CodingKey { case id, from, text, createdAt, replyTo, image, reactions, outgoingClientId, content, receipt }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        from = try values.decode(String.self, forKey: .from)
        text = try values.decode(String.self, forKey: .text)
        createdAt = try values.decodeIfPresent(Date.self, forKey: .createdAt)
        replyTo = try values.decodeIfPresent(String.self, forKey: .replyTo)
        image = try? values.decode(RoomFriendImageDescriptor.self, forKey: .image)
        reactions = try values.decodeIfPresent([RoomFriendReaction].self, forKey: .reactions)
        outgoingClientId = try values.decodeIfPresent(String.self, forKey: .outgoingClientId)
        content = try? values.decode(RoomFriendMessageContent.self, forKey: .content)
        receipt = try values.decodeIfPresent(RoomFriendSendReceipt.self, forKey: .receipt)
    }
}

struct RoomFriendImageDescriptor: Codable, Hashable, Sendable {
    static let byteLimit = 512 * 1024
    static let dimensionLimit = 1600

    let contentType: String
    let width: Int
    let height: Int
    let bytes: Int

    var isSupported: Bool {
        contentType == "image/jpeg" && (1...Self.byteLimit).contains(bytes) &&
            (1...Self.dimensionLimit).contains(width) && (1...Self.dimensionLimit).contains(height)
    }
}

struct RoomAgentRunStatus: Codable, Hashable, Sendable {
    let runId: String
    let messageId: String?
    private let rawPhase: String

    var phase: AgentRunPhase? { AgentRunPhase(rawValue: rawPhase) }

    private enum CodingKeys: String, CodingKey {
        case runId, messageId
        case rawPhase = "phase"
    }
}

struct SourceState: Decodable, Sendable {
    struct Agent: Decodable, Sendable {
        let id: String
        let name: String
        let description: String
        let status: String
        let canShare: Bool?
        let canShareToGroup: Bool?
        let appearance: RoomAgentAppearance?
    }

    struct Thread: Decodable, Sendable {
        struct Message: Decodable, Sendable {
            let id: String
            let role: String
            let text: String
            let createdAt: Date?
            let textAttachments: [RoomOwnedTextAttachmentSummary]

            private enum CodingKeys: String, CodingKey { case id, role, text, createdAt, textAttachments }

            init(from decoder: any Decoder) throws {
                let value = try decoder.container(keyedBy: CodingKeys.self)
                id = try value.decode(String.self, forKey: .id)
                role = try value.decode(String.self, forKey: .role)
                text = try value.decode(String.self, forKey: .text)
                createdAt = try value.decodeIfPresent(Date.self, forKey: .createdAt)
                let attachments = try? value.decode([RoomOwnedTextAttachmentSummary].self, forKey: .textAttachments)
                textAttachments = Array((attachments ?? []).prefix(20).filter(\.isValid))
            }
        }

        let id: String
        let agentId: String
        let title: String
        let summary: String?
        let updatedAt: Date?
        let status: String?
        let messages: [Message]?
        let trackedRuns: [RoomAgentRunStatus]?
        let readSequence: Int?
        let readBaseline: Int?
        let sentMessageId: String?
        let historyCursor: String?
    }

    struct Approval: Decodable, Sendable {
        struct ConsentDigest: Decodable, Sendable {
            let value: String?

            init(from decoder: any Decoder) throws {
                let raw = try? decoder.singleValueContainer().decode(String.self)
                value = raw.flatMap { Self.isValid($0) ? $0 : nil }
            }

            static func isValid(_ raw: String) -> Bool {
                raw.utf8.prefix(65).count == 64 &&
                    raw.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
            }
        }

        static func isGuestCardRequest(_ id: String) -> Bool {
            id.wholeMatch(of: /card_[a-f0-9-]{36}/) != nil
        }

        struct Choice: Decodable, Sendable {
            let key: String
            let label: String
        }

        let id: String
        let threadId: String
        let title: String
        let summary: String
        let version: Int
        let state: String
        struct Facts: Decodable, Sendable {
            let response: String?
            let execution: String?
            let verification: String?
        }

        let choices: [Choice]
        let preview: String?
        let originalAppOnly: Bool?
        let facts: Facts?
        let consentDigest: ConsentDigest?
        let cardAgentName: String?
    }

    let sourceId: String
    let sourceName: String
    let explicitShareAudience: Bool?
    let shareExpiration: Bool?
    let shareApproval: Bool?
    let shareOnboarding: Bool?
    let groupAgentSharing: Bool?
    let liveActivityBinding: Bool?
    let indexedThreadIds: [String]?
    let textAttachments: Bool?
    let approvalConsentDigests: Bool?
    let approvalConsentLegacyReplacement: Bool?
    let agents: [Agent]
    let threads: [Thread]
    let approvals: [Approval]
}

extension SourceState {
    func removedHistory(comparedWith current: SourceState) -> [String] {
        let newOwners = Dictionary(current.threads.map { ($0.id, $0.agentId) }, uniquingKeysWith: { first, _ in first })
        return threads.filter { newOwners[$0.id] != $0.agentId }.map(\.id)
    }
}

struct AccountSourceDirectory: Decodable, Sendable {
    struct Entry: Decodable, Sendable {
        struct AccountChat: Decodable, Sendable {
            let online: Bool
        }

        let id: String
        let name: String
        let origin: URL?
        let agents: [SourceState.Agent]
        let online: Bool?
        let webChat: AccountChat?

        var connectionStatus: String {
            if let webChat { return webChat.online ? "online" : "offline" }
            if origin != nil { return "pairing required" }
            return online == true ? "setup required on Mac" : "offline"
        }
    }

    struct MatrixConnection: Decodable, Hashable, Sendable {
        let origin: URL
        let userId: String
    }

    let sources: [Entry]
    let catalogRevision: String?
    let retiredSourceIds: [String]?
    let matrixConnections: [MatrixConnection]?
}

enum RoomAccountWorkspaceCommand {
    case open(clientID: String)
    case read(threadID: String, clientID: String)
    case history(threadID: String, before: String, clientID: String)
    case send(threadID: String, clientID: String, text: String)

    var isSend: Bool {
        if case .send = self { return true }
        return false
    }

    var threadID: String? {
        switch self {
        case .open: nil
        case .read(let threadID, _), .send(let threadID, _, _), .history(let threadID, _, _): threadID
        }
    }

    var fields: [String: String] {
        switch self {
        case .open(let clientID):
            ["operation": "open", "clientId": clientID]
        case .read(let threadID, let clientID):
            ["operation": "read", "threadId": threadID, "clientId": clientID]
        case .history(let threadID, let before, let clientID):
            ["operation": "history", "threadId": threadID, "beforeMessageId": before, "clientId": clientID]
        case .send(let threadID, let clientID, let text):
            ["operation": "send", "threadId": threadID, "clientId": clientID, "text": text]
        }
    }
}

struct RoomAccountWorkspaceResult: Decodable, Sendable {
    enum State: String, Decodable, Sendable { case waiting, complete }

    let state: State
    let thread: SourceState.Thread?
    let unavailable: Bool?

    func confirmedThread(command: RoomAccountWorkspaceCommand, agentID: String) -> SourceState.Thread? {
        guard state == .complete, unavailable != true, let thread, thread.agentId == agentID,
              thread.id.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil,
              command.threadID == nil || command.threadID == thread.id else { return nil }
        return thread
    }
}

struct RoomAccountWorkspaceThreadIndex: Decodable, Sendable {
    struct Entry: Decodable, Sendable {
        let sourceId: String
        let id: String
        let agentId: String
        let title: String
        let updatedAt: Date?
        let readSequence: Int?
        let readBaseline: Int?

        var chatID: String { "workspace/" + sourceId + "/" + id }
    }

    let threads: [Entry]
}

enum RoomShareEffect: String, CaseIterable, Identifiable, Sendable {
    case fade, rise, float, pulse, glow

    var id: Self { self }

    var label: String {
        switch self {
        case .fade: String(localized: "Fade in")
        case .rise: String(localized: "Rise in")
        case .float: String(localized: "Float")
        case .pulse: String(localized: "Breathe")
        case .glow: String(localized: "Glow")
        }
    }
}

struct RoomShareOnboarding: Codable, Hashable, Sendable {
    struct Motion: Codable, Hashable, Sendable {
        let entrance: String?
        let avatar: String?
        let cue: String?

        var fields: [String: String] {
            ["entrance": entrance, "avatar": avatar, "cue": cue].compactMapValues { $0 }
        }
    }

    let welcome: String?
    let starters: [String]?
    let motion: Motion?

    // Friends uses JavaScript trim() before storing the exact share receipt.
    private static let shareWhitespace = CharacterSet(charactersIn:
        "\t\n\u{000B}\u{000C}\r \u{00A0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}" +
        "\u{2007}\u{2008}\u{2009}\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}")

    init?(welcome: String, starters: [String], motion: Motion) {
        let cleaned = welcome.trimmingCharacters(in: Self.shareWhitespace)
        let prompts = starters.map { $0.trimmingCharacters(in: Self.shareWhitespace) }.filter { !$0.isEmpty }
        guard !cleaned.isEmpty || !prompts.isEmpty || !motion.fields.isEmpty else { return nil }
        self.welcome = cleaned.isEmpty ? nil : cleaned
        self.starters = prompts.isEmpty ? nil : prompts
        self.motion = motion.fields.isEmpty ? nil : motion
    }

    var hasContent: Bool { welcome != nil || starters?.isEmpty == false }

    var fields: [String: any Sendable] {
        var result: [String: any Sendable] = [:]
        result["welcome"] = welcome
        result["starters"] = starters
        result["motion"] = motion?.fields
        return result
    }
}

struct RoomAgentShareDraft: Codable, Sendable {
    let name: String
    let description: String
    let duration: String?
    let requireApproval: Bool
    var onboarding: RoomShareOnboarding? = nil
}

struct RoomAgentAppearance: Codable, Hashable, Sendable {
    let color: String
    let icon: String
    let avatar: RoomAgentCardProfile.Avatar?
    let avatarAgent: String?
    let avatarService: String?
    let photo: String?

    var hasImage: Bool { avatar != nil || photo != nil }

    var cardProfile: RoomAgentCardProfile {
        RoomAgentCardProfile(harness: avatarAgent ?? avatarService, color: color, icon: icon,
                             model: nil, avatar: avatar, portraitPng: nil, portraitSvg: nil)
    }
}

struct RoomAgentCardProfile: Codable, Hashable, Sendable {
    struct Avatar: Codable, Hashable, Sendable {
        let style: String
        let seed: String?
        let palette: String?
        let eyes: String?
        let mouth: String?
        let top: String?
    }

    struct Model: Codable, Hashable, Sendable {
        let name: String
        let provider: String
        let thinking: String?
    }

    let harness: String?
    let color: String?
    let icon: String?
    let model: Model?
    let avatar: Avatar?
    var portraitPng: String?
    let portraitSvg: String?

    var metadata: Self {
        Self(harness: harness, color: color, icon: icon, model: nil, avatar: avatar, portraitPng: nil, portraitSvg: nil)
    }
}

struct RoomSharedPreview: Hashable, Sendable {
    let url: URL
    let name: String
    let description: String
    let ownerName: String?
    let profile: RoomAgentCardProfile?
    let canOpenNatively: Bool
    let isPublic: Bool
    let declined: Bool
    let requiresApproval: Bool
    let onboarding: RoomShareOnboarding?
}

struct RoomReceivedAgentInvitation: Decodable, Identifiable, Sendable {
    enum Status: String, Decodable, Sendable {
        case pending, accepted, declined, denied, expired
        case awaitingApproval = "awaiting_approval"
    }

    enum Decision: String, Sendable { case accept, decline }
    enum Audience: String, Decodable, Sendable { case friend, email }

    struct Agent: Decodable, Sendable {
        let id: String?
        let name: String
        let profile: RoomAgentCardProfile?
        let description: String
        let onboarding: RoomShareOnboarding?
    }

    let id: String
    let owner: RoomAccount
    let agent: Agent
    let audience: Audience?
    let createdAt: Date?
    let status: Status
    let conversationId: String?
    let conversationUpdatedAt: Date?
    let shareExpiresAt: Date?
    let shareExpired: Bool?
    let expiresAt: Date?
    let requiresApproval: Bool?
    let url: URL?
    var readSequence: Int? = nil
    var readBaseline: Int? = nil

    var sharedAgentKey: String { agent.id.flatMap { $0.isEmpty ? nil : $0 } ?? id }
    var canOpenChat: Bool { url != nil && conversationId != nil }
    var waitsForFirstApproval: Bool { requiresApproval == true && expiresAt == nil }

    var shareTitle: String? {
        audience.map { $0 == .friend ? String(localized: "Friend share") : String(localized: "Email share") }
    }

    var shareContext: String { shareContext(number: nil) }

    func shareContext(number: Int?) -> String {
        [agent.name, shareTitle, createdAt?.formatted(date: .abbreviated, time: .standard), Self.shareNumberLabel(number)]
            .compactMap { $0 }
            .joined(separator: ", ")
    }

    static func shareNumberLabel(_ number: Int?) -> String? {
        number.map { String(localized: "Share \($0)") }
    }

    static func matchingLabelNumbers(in shares: [Self]) -> [String: Int] {
        let matchingLabels = Dictionary(grouping: shares, by: \.shareContext)
        var numbers: [String: Int] = [:]
        for matching in matchingLabels.values where matching.count > 1 {
            let ordered = matching.sorted {
                ($0.createdAt ?? .distantPast, $0.id) < ($1.createdAt ?? .distantPast, $1.id)
            }
            for (offset, share) in ordered.enumerated() {
                numbers[share.id] = offset + 1
            }
        }
        return numbers
    }

    var guestChatDeadline: Date? {
        waitsForFirstApproval ? nil : [expiresAt, shareExpiresAt].compactMap { $0 }.min()
    }

    func isShareExpired(at date: Date) -> Bool {
        shareExpired == true || shareExpiresAt.map { $0 <= date } == true
    }

    func accessStatus(at date: Date) -> Status {
        if isShareExpired(at: date) { return .expired }
        if status == .accepted, let guestChatDeadline, guestChatDeadline <= date { return .expired }
        return status
    }
}

struct RoomReceivedAgentPage: Decodable, Sendable {
    struct Cursor: Decodable, Equatable, Sendable {
        let createdAt: Int
        let id: String
    }

    let revision: Int
    let invitations: [RoomReceivedAgentInvitation]
    let nextCursor: Cursor?
    let validConversationIds: [String]?
}

struct RoomSentAgentRequest: Decodable, Identifiable, Sendable {
    enum Status: String, Decodable, CaseIterable, Sendable {
        case pending, approved, denied, withdrawn, expired

        var title: String {
            switch self {
            case .pending: String(localized: "Awaiting owner approval")
            case .approved: String(localized: "Request approved")
            case .denied: String(localized: "Access denied")
            case .withdrawn: String(localized: "Request withdrawn")
            case .expired: String(localized: "Request expired")
            }
        }
    }

    let requestId: String
    let conversationId: String
    let agentName: String
    let owner: RoomAccount
    let summary: String?
    let requestedAt: Date
    let decidedAt: Date?
    let expiresAt: Date?
    let status: Status
    let canOpen: Bool

    var id: String { requestId }
}

struct RoomSentAgentRequestsPage: Decodable, Sendable {
    let requests: [RoomSentAgentRequest]
    let nextCursor: RoomReceivedAgentPage.Cursor?
}

struct RoomSharedCard: Codable, Sendable {
    let conversationId: String
    let token: String
    let name: String
    let description: String
    let ownerName: String?
    var lastActivityAt: Date?
    var avatarProfile: RoomAgentCardProfile? = nil
    var invitationID: String? = nil
    var ownerCode: String? = nil
    var onboarding: RoomShareOnboarding? = nil
}

struct RoomSharedConversation: Decodable, Sendable {
    struct Reference: Decodable, Sendable { let id: String }
    struct Message: Decodable, Sendable {
        let id: String
        let role: String
        let text: String
        let createdAt: Date?
        let status: String?
        let readSequence: Int?
    }

    let conversation: Reference
    let access: String
    let shareExpired: Bool?
    let pendingRequestId: String?
    let sentMessageId: String?
    let messages: [Message]
    let expiresAt: Date?
    let readSequence: Int?
    let readBaseline: Int?
}
