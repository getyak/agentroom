import AuthenticationServices
import CryptoKit
import Foundation
import Observation
import OSLog
import UIKit
import UserNotifications

@MainActor
@Observable
final class RoomStore {
    private(set) var session: RoomAccount?
    private(set) var accountSessionID = UUID()
    private(set) var busy = false
    var errorMessage: String?
    private(set) var serviceAddress: String
    private(set) var signInMethods: SignInMethods = .loading

    enum SignInMethods {
        case loading
        case loaded(FriendState.Auth?)
        case failed

        var allowsEmail: Bool {
            guard case .loaded(let auth) = self else { return false }
            return auth?.available == true
        }
    }
    enum ProviderSignInResult: Equatable { case finished, needsEmail, cancelled }

    var isRestoringAccount: Bool {
        session == nil && (account != nil || waitingForProtectedActivityData)
    }

    static let signInCallbackScheme = "agentstudio"
    private static let signInToken = /^[A-Za-z0-9_-]{43}$/
    private(set) var chats: [RoomChat] = []
    private var directoryOrganization: [String: RoomDirectoryOrganization] = [:]
    private var conversationPreferences: [String: RoomConversationPreference]?
    private var supportsConversationMute = false
    private var pendingConversationPreferences: Set<String> = []
    private var conversationReads: [String: RoomConversationRead]?
    private var conversationReadHeads: [String: RoomConversationReadHead] = [:]
    private var pendingConversationReadActions: Set<String> = []
    private var renderedAgentReadTails: [String: AgentReadTail] = [:]
    private var sharedReadHeads: [String: SharedReadHead] = [:]
    private(set) var agents: [RoomAgent] = []
    private(set) var friends: [RoomFriend] = []
    private(set) var contactPreferences: [String: RoomContactPreference]?
    private(set) var acceptedFriends: [RoomFriend] = []
    var groupInvitees: [RoomFriend] { acceptedFriends }
    var socialDirectoryContacts: [RoomFriend] {
        (contactState?.socialContacts ?? []).map { RoomFriend(id: $0.person.code, name: $0.person.name, summary: $0.person.code) }
    }
    private(set) var groupDetails: [String: FriendGroupDetail] = [:]
    private(set) var approvals: [RoomApproval] = []
    private(set) var sources: [RoomSource] = []
    private(set) var discoveredMatrixConnections: [AccountSourceDirectory.MatrixConnection] = []
    private(set) var messages: [String: [RoomMessage]] = [:]
    private(set) var incomingInvite: RoomInvitePreview?
    private(set) var incomingContact: RoomContactRoute?
    private(set) var incomingSharedCard: RoomSharedPreview?
    private(set) var noticeFocus: RoomPushNotice?
    private(set) var friendsTimelineGeneration = 0
    private(set) var supportsFriendReplies = false
    private(set) var supportsFriendReactions = false
    private var supportsFriendImageWrites = false
    private var friendImageEligibility: [String: RoomFriendImageScope] = [:]
    private(set) var supportsSourceRetirement = false
    private(set) var supportsPrivateReadPositions = false
    private(set) var supportsGroupReadPositions = false
    private(set) var sentAgentRequestsRevision: Int?
    private(set) var ownedShareStatusesRevision: Int?
    private(set) var receivedAgentInvitations: [RoomReceivedAgentInvitation] = []
    private(set) var receivedAgentInvitationError: String?
    private(set) var receivedAgentInvitationLoad: UUID?
    private(set) var receivedAgentInvitationActions: Set<String> = []
    private(set) var receivedAgentInvitationCursor: RoomReceivedAgentPage.Cursor?
    private var rejectedAgentExcerpt: UUID?
    private(set) var receivedChatCursor: RoomReceivedAgentPage.Cursor?
    private(set) var loadingMoreReceivedChats = false
    private var startingAgentRunActivity: UUID?

    var isStartingAgentRunActivity: Bool { startingAgentRunActivity != nil }
    var agentRunActivityRouteID: UUID? { agentRunActivities.route?.id }

    func pendingReceivedAgentCount(at date: Date) -> Int {
        receivedAgentInvitations.count { $0.accessStatus(at: date) == .pending }
    }

    var matrixOwner: RoomMatrixOwner? {
        guard let account, session?.code == account.profile.code,
              contactState?.auth?.signedIn == true, contactState?.profile?.code == account.profile.code else { return nil }
        return RoomMatrixOwner(origin: account.origin, code: account.profile.code)
    }

    var canConnectManagedMatrix: Bool {
        matrixOwner != nil && contactState?.managedMatrix == true
    }

    func connectManagedMatrix(_ matrix: RoomMatrixTransport, owner: RoomMatrixOwner) async {
        guard canConnectManagedMatrix, matrixOwner == owner, let current = account else { return }
        let sessionID = accountSessionID
        func isCurrent() -> Bool {
            accountSessionID == sessionID && account?.token == current.token && matrixOwner == owner
        }
        func verify() async throws -> Bool {
            guard isCurrent() else { return false }
            let state = try await FriendsTransport(http: http, origin: current.origin).state(current.token)
            return isCurrent() && state.auth?.signedIn == true && state.profile?.code == owner.code && state.managedMatrix == true
        }
        await matrix.connectManaged(owner: owner, isCurrent: isCurrent, verifyAuthority: verify) { deviceID in
            guard isCurrent() else { throw CancellationError() }
            return try await http.call(RoomManagedMatrixGrant.self, origin: current.origin, path: "api/friends/matrix-session",
                                       token: current.token, body: ["deviceId": deviceID], maximumResponseBytes: 16_384)
        }
    }

    private struct Challenge {
        let id: String
        let proof: String
        let origin: URL
    }

    private struct ProviderLink {
        let origin: URL
        let proof: String
        let receipt: String
        let verifier: String
        let providerEmailCode: Bool
    }

    private struct ProviderStart: Decodable {
        let state: String
        let url: URL
        let providerEmailCode: Bool?
    }

    private struct PendingInvite {
        let person: RoomAccount
        let token: String?
        let relationship: FriendState.Relationship?
    }

    private struct SourceRoute {
        let sourceId: String
        let value: String
    }

    private struct AccountWorkspaceAgentRoute: Equatable {
        let sourceID: String
        let agentID: String
        let version = UUID()

        var id: String { sourceID + "/" + agentID }
    }

    private typealias AccountWorkspaceThread = RoomAccountWorkspaceThreadIndex.Entry

    private struct DecisionRoute {
        let source: SourceRoute
        let version: Int
    }

    private struct ShareRenewalIntent: Codable {
        let deadline: Int
        let duration: RoomShareRenewalDuration
    }

    struct FriendsTextSubmission: Codable {
        let text: String
        let replyTo: String?
        let targetAgentID: String?
        let accountBinding: String
        let chatKey: String
        let position: Int
        let createdAt: Date
        var accessScope: RoomFriendsHistoryContext.Scope
        var attempted = false
        var rejection: String? = nil
    }

    struct PendingFriendsText: Identifiable {
        let id: String
        let submission: FriendsTextSubmission
        let isSending: Bool
        let requiresReview: Bool
    }

    private struct AgentTextSubmission: Codable {
        let text: String
        let accountBinding: String
        let createdAt: Date
    }

    private struct Receipt: Codable {
        let fingerprint: String
        let requestId: String
        var reaction: RoomFriendReactionIntent? = nil
        var sourceApproval: RoomSourceApprovalSubmission? = nil
        var shareRenewal: ShareRenewalIntent? = nil
        var shareCreate: RoomAgentShareDraft? = nil
        var agentText: AgentTextSubmission? = nil
    }

    private struct CachedSharedCard {
        enum Verification { case unverified, verified, revalidating }

        let card: RoomSharedCard
        let version = UUID()
        var verification: Verification

        var canRead: Bool { verification != .unverified }
    }

    private struct SavedSharedCards: Codable {
        let origin: URL
        let accountCode: String
        let cards: [String: RoomSharedCard]
    }

    private struct Success: Decodable {}
    private struct FriendDecisionReply: Decodable { let relationship: FriendState.Relationship }
    private struct FriendsRevision: Decodable { let revision: Int }
    private struct PrivateReadPosition: Decodable { let messageId: String? }
    private struct ConversationPreferenceReply: Decodable {
        let preference: RoomConversationPreference
        let revision: Int
    }
    struct ChallengeReply: Decodable {
        let challengeId: String
        let retryAt: Date?
        let expiresAt: Date?
        let email: String?

        private enum CodingKeys: String, CodingKey { case challengeId, retryAt, expiresAt, email }

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            challengeId = try values.decode(String.self, forKey: .challengeId)
            email = try? values.decode(String.self, forKey: .email)
            let now = Date()
            retryAt = (try? values.decode(Date.self, forKey: .retryAt)).map { min(max($0, now), now.addingTimeInterval(60)) }
            if let expiry = try? values.decode(Date.self, forKey: .expiresAt),
               abs(expiry.timeIntervalSince(now)) <= 3_600 {
                expiresAt = expiry
            } else {
                expiresAt = nil
            }
        }
    }
    private struct FriendMessages: Decodable {
        let messages: [FriendMessage]
        let directImageEligible: Bool?
        let historyCursor: String?
    }
    private typealias SentMessage = RoomFriendSendReply<FriendMessage>
    private struct GroupReply: Decodable { let room: FriendGroupSummary }
    private struct GroupAgentShares: Decodable, Sendable { let shares: [RoomGroupAgentShare] }
    private struct GroupAgentShareReceipt: Decodable, Sendable { let agentId: String }
    private typealias SentGroupMessage = RoomFriendSendReply<FriendGroupMessage>
    private struct FriendPreview: Decodable {
        let person: RoomAccount
        let relationship: FriendState.Relationship?
    }

    private struct LinkReply: Decodable {
        struct Link: Decodable { let url: URL }
        let link: Link
    }

    private struct PairReply: Decodable {
        let deviceToken: String
        let sourceId: String
        let sourceName: String
    }

    private struct SourceThread: Decodable { let thread: SourceState.Thread? }
    private struct OwnedAgentCardReply: Decodable { let profile: RoomAgentCardProfile? }
    @ObservationIgnored private var portraitCache: [RoomPortraitRequest: UIImage] = [:]
    @ObservationIgnored private var portraitLoads: [RoomPortraitRequest: Task<UIImage?, Never>] = [:]

    private struct AgentCardPortraitReply: Decodable { let portraitPng: String? }
    private struct SharedPreviewReply: Decodable {
        struct Card: Decodable {
            let name: String
            let description: String
            let audience: String
            let ownerName: String?
            let requiresApproval: Bool?
            let profile: RoomAgentCardProfile?
            let onboarding: RoomShareOnboarding?
        }
        let card: Card
        let eligible: Bool
        let declined: Bool?
    }
    private struct AgentShareReply: Decodable {
        let url: URL
        let cardId: String
        let expiresAt: Date?
        let expired: Bool?
        let requiresApproval: Bool?
        let onboarding: RoomShareOnboarding?
    }
    private struct ReceivedAgentReply: Decodable { let invitation: RoomReceivedAgentInvitation }
    private struct ContactPreferenceReply: Decodable {
        let contactPreference: RoomContactPreference
        let revision: Int
        let labelsSet: Bool?
    }
    private struct AgentSharesReply: Decodable { let shares: [RoomShare] }
    private struct AgentShareRenewalReply: Decodable, Sendable {
        struct Receipt: Decodable, Sendable {
            let cardId: String
            let previousExpiresAt: Int
            let expiresAt: Int
        }
        let renewal: Receipt
    }

    private let http = RoomHTTP()
    private let localHistory = RoomLocalHistory()
    private let syncSignposts = OSSignposter(subsystem: "com.getyak.agentroom.ios", category: "ChatSync")
    @ObservationIgnored private var historyWrites: Task<Void, Never>?
    @ObservationIgnored private var groupPreviews: [String: FriendInbox.GroupEntry] = [:]
    @ObservationIgnored private var inboxRevision: Int?
    @ObservationIgnored private var cachedWorkspaceAgents: [RoomAgent] = []
    @ObservationIgnored private var loadedDirectory = false
    @ObservationIgnored private var restoredLocalDirectory = false
    @ObservationIgnored private var preloadTask: Task<Void, Never>?
    @ObservationIgnored private var preloadedTimeline: [String: String] = [:]
    @ObservationIgnored private var lastCachedTimelines: [String: RoomCachedTimeline] = [:]
    private struct CachedAgentDirectory: Codable, Equatable, Sendable {
        let revision: String
        let agents: [RoomAgent]
    }

    @ObservationIgnored private var lastCachedAgents: CachedAgentDirectory?
    @ObservationIgnored private var needsSourceDirectoryRefresh = false
    private let agentRunActivities = RoomAgentRunActivities()
    private var waitingForProtectedActivityData = !UIApplication.shared.isProtectedDataAvailable
    @ObservationIgnored private var agentRunPushUploads: Set<UUID> = []
    @ObservationIgnored private var agentRunPushStopTasks: [String: (id: UUID, task: Task<Bool, Never>)] = [:]
    private var account: AccountCredentials? {
        didSet { accountSessionID = UUID() }
    }
    @ObservationIgnored private var didRestoreAccountCaches = false
    @ObservationIgnored private var sourceCredentials: [SourceCredentials] = []
    private var sourceStates: [String: SourceState] = [:]
    @ObservationIgnored private var sourceStateReads = RoomApprovalNoticeSourceReads()
    @ObservationIgnored private var accountSources: [AccountSourceDirectory.Entry] = []
    @ObservationIgnored private var accountWorkspaceRoutes: [String: AccountWorkspaceAgentRoute] = [:]
    @ObservationIgnored private var accountWorkspaceIndex: [String: AccountWorkspaceThread] = [:]
    @ObservationIgnored private var accountWorkspaceRecent: [String: AccountWorkspaceThread] = [:]
    @ObservationIgnored private var agentDetailLoads: [String: UUID] = [:]
    @ObservationIgnored private var sourceHistoryEpochs: [String: UUID] = [:]
    @ObservationIgnored private var removedPairedThreads: Set<String> = []
    @ObservationIgnored private var deniedWorkspaceHistory: Set<String> = []
    @ObservationIgnored private var retiredSourceIds = Set<String>()
    private var onlineSources: Set<String> = []
    @ObservationIgnored private var contactState: FriendState?
    @ObservationIgnored private var contactPreferencesRevision = 0
    @ObservationIgnored private var conversationPreferencesRevision = 0
    @ObservationIgnored private var conversationReadsRevision = 0
    @ObservationIgnored private var pendingAgentReads: [String: (sequence: Int, task: Task<Void, Never>)] = [:]
    @ObservationIgnored private var friendPreviews: [String: FriendInbox.Entry] = [:]
    @ObservationIgnored private var loadedChatPreviews: [String: ChatPreviewRequest] = [:]
    @ObservationIgnored private var nextChatPreviewRead: [RoomChatKind: ContinuousClock.Instant] = [:]
    @ObservationIgnored private var activeChatPreviewReads: Set<RoomChatKind> = []
    @ObservationIgnored private var friendRead: [String: String] = [:]
    @ObservationIgnored private var confirmedFriendsRead: [String: String] = [:]
    @ObservationIgnored private var pendingFriendsRead: [String: UUID] = [:]
    @ObservationIgnored private var friendLoads: [String: UUID] = [:]
    @ObservationIgnored private var deniedDirectHistory: [String: UUID] = [:]
    private var friendsMessageHistory: [String: RoomFriendsMessageHistory] = [:]
    @ObservationIgnored private var groupSummaries: [String: FriendGroupSummary] = [:]
    @ObservationIgnored private var groupAccess = RoomFriendsGroupAccess()
    @ObservationIgnored private var groupOutsideDirectory: String?
    @ObservationIgnored private var groupLoads: [String: GroupLoad] = [:]

    private struct GroupLoad: Equatable {
        let id = UUID()
        let notification: UUID?
    }
    @ObservationIgnored private var sharedCards: [String: CachedSharedCard] = [:]
    @ObservationIgnored private var sharedCardRevision: Int?
    @ObservationIgnored private var sharedCardDenials: [String: (revision: Int, generation: Int)] = [:]
    @ObservationIgnored private var sharedCardDenialGeneration = 0
    @ObservationIgnored private var receivedChatPageRevision: Int?
    @ObservationIgnored private var sharedCardVerification: UUID?
    @ObservationIgnored private var sharedCardsFallbackCheckedAt: Date?
    private var sharedAccess: [String: String] = [:]
    private var pendingSharedRequests: [String: String] = [:]
    @ObservationIgnored private var agentRoutes: [String: SourceRoute] = [:]
    @ObservationIgnored private var threadRoutes: [String: SourceRoute] = [:]
    @ObservationIgnored private var decisionRoutes: [String: DecisionRoute] = [:]
    @ObservationIgnored private var friendRequests: [String: FriendState.Relationship] = [:]
    @ObservationIgnored private var friendDecisionRevision = 0
    @ObservationIgnored private var challenge: Challenge?
    @ObservationIgnored private var providerLink: ProviderLink?
    @ObservationIgnored private var pendingInvite: PendingInvite?
    @ObservationIgnored private var deferredInviteURL: URL?
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var refreshID: UUID?
    @ObservationIgnored private var friendsRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var friendsRefreshID: UUID?
    private var friendsWatchRevision: Int?
    @ObservationIgnored private var friendsMetadataTask: Task<Void, Never>?
    @ObservationIgnored private var friendsMetadataNeedsRefresh = false
    @ObservationIgnored private var receivedAgentRevision: Int?
    @ObservationIgnored private var receivedAgentPageCount = 0
    @ObservationIgnored private var receivedAgentMutation = 0
    @ObservationIgnored private var receivedAgentLastAttempt: Date?
    @ObservationIgnored private var registeredPushToken: String?
    @ObservationIgnored private var openingNotice: UUID?
    @ObservationIgnored private var noticeApprovalAuthority: RoomApprovalNoticeAuthority?
    private var receipts: [String: Receipt] = [:]
    private var pendingTextAttachments: [String: (scope: RoomOwnedTextAttachmentScope, draft: RoomOwnedTextAttachmentDraft)] = [:]
    private var pendingPhotos: [String: (scope: RoomFriendImageScope, request: RoomFriendImageSend)] = [:]
    private var friendsTextOutbox: [String: FriendsTextSubmission] = [:]
    private var sendingFriendsText: [String: UUID] = [:]
    @ObservationIgnored private var friendReactionWrites: Set<String> = []

    init() {
        serviceAddress = UserDefaults.standard.string(forKey: "friends-origin")
            ?? Bundle.main.object(forInfoDictionaryKey: "AgentRoomFriendsURL") as? String ?? ""
        restoreSavedAccount()
    }

    private func restoreSavedAccount() {
        if let saved = RoomKeychain.data(AccountCredentials.self, key: "account"),
           RoomHTTP.origin(serviceAddress) == saved.origin {
            account = saved
            // Read back the account before showing account-bound data.
        }
    }

    func restoreAgentRunActivityContext() {
        if waitingForProtectedActivityData && UIApplication.shared.isProtectedDataAvailable {
            if account == nil { restoreSavedAccount() }
            agentRunActivities.restore()
            waitingForProtectedActivityData = false
        }
        if let account { scheduleAgentRunPushStops(account) }
    }

    @discardableResult
    func configureService(_ address: String) -> Bool {
        guard account == nil, !busy, let origin = RoomHTTP.origin(address) else {
            errorMessage = account == nil ? "Enter a valid HTTPS service address." : "Sign out before switching services."
            return false
        }
        guard RoomHTTP.origin(serviceAddress) != origin else { return true }
        serviceAddress = origin.absoluteString
        UserDefaults.standard.set(serviceAddress, forKey: "friends-origin")
        challenge = nil
        providerLink = nil
        signInMethods = .loading
        return true
    }

    func loadSignInMethods() async {
        guard account == nil, let origin = RoomHTTP.origin(serviceAddress) else { return }
        if case .failed = signInMethods { signInMethods = .loading }
        let service = FriendsTransport(http: http, origin: origin)
        let state = try? await service.state()
        guard !Task.isCancelled, account == nil, RoomHTTP.origin(serviceAddress) == origin else { return }
        if let state {
            signInMethods = .loaded(state.auth)
        } else if case .loading = signInMethods {
            signInMethods = .failed
        }
    }

    var canSendProviderEmailCode: Bool { providerLink?.providerEmailCode == true }

    func useEmailWithoutLinking() {
        providerLink = nil
    }

    func startLogin(email: String?) async -> ChallengeReply? {
        guard account == nil, let origin = RoomHTTP.origin(serviceAddress) else {
            errorMessage = "Enter the Pile In service address to continue."
            return nil
        }
        return await perform(default: nil as ChallengeReply?) {
            let login = FriendsTransport(http: self.http, origin: origin)
            let proof = try self.providerLink?.proof ?? RoomHTTP.randomToken()
            let fields: [String: String]
            if let email {
                fields = ["email": email]
            } else {
                guard let link = self.providerLink, link.origin == origin, link.providerEmailCode else {
                    throw Self.invalidProviderResponse
                }
                fields = ["providerReceipt": link.receipt, "providerVerifier": link.verifier]
            }
            let result = try await login.action(ChallengeReply.self, "auth-start", token: proof, fields: fields)
            if email == nil, result.email?.isEmpty != false { throw Self.invalidProviderResponse }
            self.challenge = Challenge(id: result.challengeId, proof: proof, origin: origin)
            return result
        }
    }

    func verifyLogin(code: String) async -> Bool {
        guard account == nil, let challenge else { return false }
        let success = await perform(default: false) {
            let service = FriendsTransport(http: self.http, origin: challenge.origin)
            var fields = ["challengeId": challenge.id, "code": code]
            if let link = self.providerLink, link.origin == challenge.origin, link.proof == challenge.proof {
                fields["providerReceipt"] = link.receipt
                fields["providerVerifier"] = link.verifier
            }
            let result = try await service.action(FriendState.self, "auth-verify", token: challenge.proof, fields: fields)
            try self.installLogin(result, origin: challenge.origin)
            return true
        }
        if success { await finishLogin() }
        return success
    }

    func signIn(
        with provider: RoomSignInProvider, authorize: (URL) async throws -> URL
    ) async -> ProviderSignInResult {
        guard account == nil, let origin = RoomHTTP.origin(serviceAddress), origin.scheme == "https" else { return .cancelled }
        let outcome = await perform(default: ProviderSignInResult.cancelled) {
            self.providerLink = nil
            self.challenge = nil
            let proof = try RoomHTTP.randomToken()
            let verifier = try RoomHTTP.randomToken()
            let hash = Data(SHA256.hash(data: Data(verifier.utf8))).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
            let service = FriendsTransport(http: self.http, origin: origin)
            let started = try await service.action(ProviderStart.self, "auth-provider-start", token: proof,
                fields: ["client": "ios", "provider": provider.rawValue, "verifierHash": hash])
            var canonicalOrigin = URLComponents(url: origin, resolvingAgainstBaseURL: false)
            if canonicalOrigin?.port == 443 { canonicalOrigin?.port = nil }
            guard started.state.wholeMatch(of: Self.signInToken) != nil,
                  started.url == canonicalOrigin?.url?.appending(path: "auth/friends/start/" + started.state) else {
                throw Self.invalidProviderResponse
            }

            let callback: URL
            do { callback = try await authorize(started.url) }
            catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin { return .cancelled }
            guard let url = URLComponents(url: callback, resolvingAgainstBaseURL: false),
                  url.scheme == Self.signInCallbackScheme, url.host == "friends-auth", url.path.isEmpty,
                  url.user == nil, url.password == nil, url.port == nil, url.fragment == nil,
                  let items = url.queryItems, Set(items.map(\.name)).count == items.count,
                  items.allSatisfy({ ["state", "status", "receipt"].contains($0.name) }),
                  items.first(where: { $0.name == "state" })?.value == started.state else {
                throw Self.invalidProviderResponse
            }
            let status = items.first(where: { $0.name == "status" })?.value
            let receipt = items.first(where: { $0.name == "receipt" })?.value
            if status == "cancelled", receipt == nil { return .cancelled }
            if status == "email-required" {
                if let receipt {
                    guard receipt.wholeMatch(of: Self.signInToken) != nil else { throw Self.invalidProviderResponse }
                    self.providerLink = ProviderLink(origin: origin, proof: proof, receipt: receipt, verifier: verifier,
                                                     providerEmailCode: started.providerEmailCode == true)
                }
                return .needsEmail
            }
            guard status == nil, let receipt, receipt.wholeMatch(of: Self.signInToken) != nil else {
                throw Self.invalidProviderResponse
            }
            let result = try await service.action(FriendState.self, "auth-provider-finish", token: proof,
                fields: ["receipt": receipt, "verifier": verifier])
            try self.installLogin(result, origin: origin)
            return .finished
        }
        if outcome == .finished { await finishLogin() }
        return outcome
    }

    private static var invalidProviderResponse: RoomServerError {
        RoomServerError(status: 422, message: String(localized: "We couldn’t finish browser sign-in. Try again."))
    }

    private func installLogin(_ result: FriendState, origin: URL) throws {
        guard account == nil, RoomHTTP.origin(serviceAddress) == origin,
              result.auth?.signedIn == true, let profile = result.profile, let token = result.sessionToken,
              token.wholeMatch(of: Self.signInToken) != nil else {
            throw RoomServerError(status: 401, message: "The service did not return a verified account.")
        }
        let credentials = AccountCredentials(origin: origin, token: token, profile: profile)
        try RoomKeychain.save(credentials, key: "account")
        account = credentials
        session = profile
        challenge = nil
        providerLink = nil
        contactState = result
        supportsFriendReplies = result.messageReplies == true
        supportsFriendReactions = result.messageReactions == true
        supportsFriendImageWrites = result.directImageWrites == true
        supportsSourceRetirement = result.mobileSourceRetirement == true
        supportsPrivateReadPositions = result.supportsMobileInboxReadPositions
        supportsGroupReadPositions = result.supportsGroupReadPositions
        applyContactPreferences(result)
        applyConversationPreferences(result)
        applyConversationReads(result)
        restoreAccountSources(credentials)
        if let page = result.receivedConversations {
            applyReceivedChatIndex(page, observedDenials: sharedCardDenialGeneration, account: credentials)
        }
        rebuild()
    }

    private func finishLogin() async {
        await refresh()
        await restoreNotificationRegistration()
        if let link = deferredInviteURL { await handleIncomingURL(link) }
    }

    func signOut() async {
        guard let current = account else { clearAccount(); return }
        clearAccount()
        let service = FriendsTransport(http: http, origin: current.origin)
        do { _ = try await service.action(Success.self, "auth-logout", token: current.token) }
        catch where account == nil { errorMessage = "This iPhone has signed out. The service could not confirm logout." }
        catch {}
    }

    var accountSessionsRoute: RoomAccountSessionsRoute? {
        guard let account, session?.code == account.profile.code else { return nil }
        return .init(sessionID: accountSessionID, origin: account.origin, actorCode: account.profile.code,
                     tokenFingerprint: Self.fingerprint(account.token))
    }

    func readAccountSessions(_ route: RoomAccountSessionsRoute) async throws -> [RoomAccountLoginSession] {
        guard !Task.isCancelled, accountSessionsRoute == route, let current = account else { throw CancellationError() }
        let service = FriendsTransport(http: http, origin: current.origin)
        let rows = try await service.accountSessions(current)
        guard !Task.isCancelled, accountSessionsRoute == route else { throw CancellationError() }
        return rows
    }

    func revokeAccountSession(_ attempt: RoomAccountSessionRevocation) async throws
        -> (rows: [RoomAccountLoginSession], confirmed: Bool) {
        guard !Task.isCancelled, accountSessionsRoute == attempt.route, let current = account else { throw CancellationError() }
        let service = FriendsTransport(http: http, origin: current.origin)
        let rows: [RoomAccountLoginSession]
        let exactResponse: Bool
        do {
            rows = try await service.revokeAccountSession(attempt, account: current)
            exactResponse = true
        } catch {
            let exactAbsence = (error as? RoomServerError)?.code == "friend_session_unavailable"
            rows = try await readAccountSessions(attempt.route)
            exactResponse = exactAbsence
        }
        guard !Task.isCancelled, accountSessionsRoute == attempt.route else { throw CancellationError() }
        return (rows, attempt.confirmsRemoval(in: rows, exactResponse: exactResponse))
    }

    func refresh() async {
        guard let current = account else { return }
        async let friends: Void = refreshFriends(current)
        async let companions: Void = refreshCompanions()
        _ = await (friends, companions)
    }

    func refreshCompanions() async {
        if let refreshTask {
            await refreshTask.value
            return
        }
        guard let account, session?.code == account.profile.code else { return }
        let id = UUID()
        refreshID = id
        let task = Task { @MainActor in
            repeat {
                self.needsSourceDirectoryRefresh = false
                await self.refreshSourceState(account)
            } while self.needsSourceDirectoryRefresh && !Task.isCancelled && self.account?.token == account.token
        }
        refreshTask = task
        await task.value
        if refreshID == id {
            refreshTask = nil
            refreshID = nil
        }
    }

    func watchFriends() async {
        guard let current = account else { return }
        let service = FriendsTransport(http: http, origin: current.origin)
        let clock = ContinuousClock()
        var supportsWatch = true
        await refreshFriends(current)
        var nextMaintenance = clock.now.advanced(by: .seconds(30))
        while !Task.isCancelled, account?.token == current.token {
            guard supportsWatch, let revision = friendsWatchRevision else {
                do { try await Task.sleep(for: .seconds(9)) } catch { return }
                await refreshFriends(current)
                continue
            }
            let started = clock.now
            do {
                let result = try await service.action(FriendsRevision.self, "watch", token: current.token,
                                                      numbers: ["revision": revision])
                guard !Task.isCancelled, account?.token == current.token else { return }
                let changed = result.revision != revision
                if changed || clock.now >= nextMaintenance {
                    await refreshFriends(current)
                    nextMaintenance = clock.now.advanced(by: .seconds(30))
                    if changed && friendsWatchRevision == revision {
                        try await Task.sleep(for: .seconds(9))
                        continue
                    }
                }
                // Leave headroom for the server's per-session rate limit during bursts.
                try await clock.sleep(until: started.advanced(by: .seconds(2)))
            } catch {
                guard !Task.isCancelled, account?.token == current.token else { return }
                let failure = error as? RoomServerError
                let status = failure?.status
                if status == 401, failure?.code == "friend_login_required" {
                    clearAccount()
                    errorMessage = "Your account session expired. Sign in again to continue."
                    return
                }
                if [400, 404, 405, 501].contains(status ?? 0) { supportsWatch = false }
                if status == 401 { await refreshFriends(current) }
                do { try await Task.sleep(for: .seconds(9)) } catch { return }
                if status != 401 { await refreshFriends(current) }
            }
        }
    }

    private func refreshFriends(_ current: AccountCredentials) async {
        guard !Task.isCancelled, account?.token == current.token else { return }
        if let friendsRefreshTask {
            await friendsRefreshTask.value
            return
        }
        let id = UUID()
        friendsRefreshID = id
        let task = Task { @MainActor in
            await self.refreshFriendsData(current)
        }
        friendsRefreshTask = task
        await task.value
        if friendsRefreshID == id {
            friendsRefreshTask = nil
            friendsRefreshID = nil
        }
    }

    @discardableResult
    private func refreshFriendsState(_ current: AccountCredentials, retryAfterDecision: Bool = true) async -> FriendState? {
        let service = FriendsTransport(http: http, origin: current.origin)
        let priorGroupRevision = groupAccess.revision
        let priorDirectDenials = deniedDirectHistory
        let sessionID = accountSessionID
        let observedDenials = sharedCardDenialGeneration
        let decisionRevision = friendDecisionRevision
        do {
            let state = try await service.state(current.token)
            guard !Task.isCancelled, accountSessionID == sessionID, account?.token == current.token else { return nil }
            // Retry a read that overlaps a decision so other callers still get fresh authority.
            if decisionRevision != friendDecisionRevision {
                return retryAfterDecision ? await refreshFriendsState(current, retryAfterDecision: false) : nil
            }
            guard state.auth?.signedIn == true, let profile = state.profile, profile.code == current.profile.code else {
                clearAccount()
                errorMessage = "Your account session expired. Sign in again to continue."
                return nil
            }
            // An in-flight poll can complete after a read or a newer inbound message.
            if let revision = state.revision, let applied = contactState?.revision, revision < applied {
                return nil
            }
            if !didRestoreAccountCaches { restoreAccountSources(current, restoreLegacySharedCards: true) }
            session = profile
            discardChangedFriendTimelines(from: contactState, to: state)
            for (id, denial) in priorDirectDenials where deniedDirectHistory[id] == denial && state.directMessageAccess(for: id) != nil {
                deniedDirectHistory.removeValue(forKey: id)
            }
            let priorCatalog = contactState?.mobileCatalogRevision
            contactState = state
            if let index = state.ownedAgentThreads, loadedDirectory {
                applyAccountWorkspaceIndex(index)
            }
            if let priorCatalog, state.mobileCatalogRevision != priorCatalog {
                cachedWorkspaceAgents = []
                needsSourceDirectoryRefresh = true
                Task { await refreshCompanions() }
            }
            sentAgentRequestsRevision = state.cardSentRequests == true ? state.revision ?? 0 : nil
            ownedShareStatusesRevision = state.cardOwnedShares == true ? state.revision ?? 0 : nil
            if state.liveActivityRegistration != true, agentRunActivities.route?.push != nil {
                stopAgentRunActivity()
            }
            supportsFriendReplies = state.messageReplies == true
            supportsFriendReactions = state.messageReactions == true
            supportsFriendImageWrites = state.directImageWrites == true
            if !supportsFriendImageWrites { friendImageEligibility.removeAll() }
            supportsSourceRetirement = state.mobileSourceRetirement == true
            supportsPrivateReadPositions = state.supportsMobileInboxReadPositions
            supportsGroupReadPositions = state.supportsGroupReadPositions
            applyContactPreferences(state)
            applyConversationPreferences(state)
            applyConversationReads(state)
            let listed = state.rooms ?? []
            let retained = groupOutsideDirectory.flatMap { groupSummaries[$0] }
            if let summaries = groupAccess.applyDirectory(listed, retaining: retained, startedAt: priorGroupRevision) {
                let listedIDs = Set(listed.map(\.id))
                for room in listed where room.membership == "joined" {
                    if let previous = groupSummaries[room.id], previous.historyScope != room.historyScope {
                        discardGroup(room.id)
                        groupAccess.revoke(room.id)
                        groupAccess.verifyJoined(room.id)
                    }
                }
                let tracked = Set(groupSummaries.keys).union(groupDetails.keys).union(groupLoads.keys)
                if let retained, summaries[retained.id]?.membership != "joined" || listedIDs.contains(retained.id) {
                    groupOutsideDirectory = nil
                }
                groupSummaries = summaries
                let joined = Set(groupSummaries.values.filter { $0.membership == "joined" }.map(\.id))
                for id in tracked.subtracting(joined) {
                    // Saturated directory responses may omit the exact group a push is verifying.
                    if listed.count == RoomFriendsGroupAccess.directoryLimit, !listedIDs.contains(id),
                       let notice = groupLoads[id]?.notification, openingNotice == notice, groupDetails[id] == nil {
                        continue
                    }
                    discardGroup(id)
                }
            }
            if !observeSharedCardRevision(state.revision),
               let verifiedAt = sharedCardsFallbackCheckedAt, Date().timeIntervalSince(verifiedAt) >= 60 {
                markSharedCardsForVerification()
            }
            if let page = state.receivedConversations {
                applyReceivedChatIndex(page, observedDenials: observedDenials, account: current)
            }
            rebuild()
            if !restoredLocalDirectory {
                restoredLocalDirectory = true
                Task { await restoreLocalPresentation(current, sessionID: sessionID) }
            }
            return state
        } catch {
            guard !Task.isCancelled, accountSessionID == sessionID, account?.token == current.token,
                  decisionRevision == friendDecisionRevision else { return nil }
            if (error as? RoomServerError)?.status == 401 {
                clearAccount()
                errorMessage = "Your account session expired. Sign in again to continue."
                return nil
            }
            if session == nil {
                // Keep the verified credential for a later retry, with no cached private data.
                session = current.profile
                errorMessage = error.localizedDescription
            }
            return nil
        }
    }

    private func refreshFriendsData(_ current: AccountCredentials) async {
        let sessionID = accountSessionID
        let state = await refreshFriendsState(current)
        guard !Task.isCancelled, accountSessionID == sessionID, account?.token == current.token else { return }
        guard let state else { return }
        if friendsWatchRevision != state.revision || state.revision == nil {
            friendsTimelineGeneration += 1
        }
        friendsWatchRevision = state.revision
        scheduleFriendsMetadataRefresh(current)
    }

    private func scheduleFriendsMetadataRefresh(_ current: AccountCredentials) {
        friendsMetadataNeedsRefresh = true
        guard friendsMetadataTask == nil else { return }
        let sessionID = accountSessionID
        friendsMetadataTask = Task { [weak self] in
            guard let self else { return }
            defer { if self.accountSessionID == sessionID { self.friendsMetadataTask = nil } }
            let service = FriendsTransport(http: self.http, origin: current.origin)
            while !Task.isCancelled, self.accountSessionID == sessionID, self.friendsMetadataNeedsRefresh {
                self.friendsMetadataNeedsRefresh = false
                let revision = self.contactState?.revision
                let numbers = self.contactState?.mobileInboxRevisions == true
                    ? self.inboxRevision.map { ["revision": $0] } ?? [:] : [:]
                async let previews = service.action(FriendInbox.self, "mobile-inbox", token: current.token, numbers: numbers)
                async let invitations: Void = self.refreshFriendsInvitations(current, using: service)
                if let inbox = try? await previews, !Task.isCancelled, self.accountSessionID == sessionID,
                   self.contactState?.revision == revision, inbox.revision == nil || inbox.revision == revision {
                    if let entries = inbox.entries {
                        self.friendPreviews = Dictionary(entries.map { ($0.code, $0) }, uniquingKeysWith: { newer, _ in newer })
                        self.groupPreviews = Dictionary((inbox.groupEntries ?? []).map { ($0.groupId, $0) },
                                                    uniquingKeysWith: { newer, _ in newer })
                        self.inboxRevision = inbox.revision
                        self.rebuild()
                    }
                    if inbox.revision != nil { self.scheduleHistoryPreload(current) }
                }
                await invitations
            }
        }
    }

    private func refreshFriendsInvitations(_ current: AccountCredentials, using service: FriendsTransport) async {
        await verifySharedCards(current, using: service)
        guard account?.token == current.token, !Task.isCancelled else { return }
        let timeSinceAttempt = receivedAgentLastAttempt.map { Date().timeIntervalSince($0) } ?? .infinity
        if timeSinceAttempt >= 60 || (receivedAgentInvitationError == nil && contactState?.revision != receivedAgentRevision) {
            await loadReceivedAgents(current, more: false)
        }
    }

    private func refreshSourceState(_ current: AccountCredentials) async {
        let service = FriendsTransport(http: http, origin: current.origin)
        let sessionID = accountSessionID
        func isCurrent() -> Bool {
            !Task.isCancelled && accountSessionID == sessionID && account?.token == current.token
        }
        let knownSources = Set(sourceCredentials.map(\.sourceId)).union(accountSources.map(\.id))
        let lists: [String: [String]] = supportsSourceRetirement && !knownSources.isEmpty
            ? ["knownSourceIds": Array(knownSources.sorted().prefix(100))] : [:]
        let flags = contactState?.mobileSourceDiscovery == true ? ["includeDiscovered": true] : [:]
        if let directory = try? await service.action(AccountSourceDirectory.self, "mobile-source-list", token: current.token,
                                                      flags: flags, lists: lists),
           isCurrent() {
            _ = forgetRetiredSources(directory.retiredSourceIds ?? [])
            accountSources = directory.sources.filter { !retiredSourceIds.contains($0.id) }
            loadedDirectory = true
            cachedWorkspaceAgents = []
            updateAccountWorkspaceRoutes()
            discoveredMatrixConnections = (directory.matrixConnections ?? []).filter { connection in
                connection.origin.scheme == "https" && RoomHTTP.origin(connection.origin.absoluteString) == connection.origin
            }
            rebuild()
            if let revision = directory.catalogRevision {
                let rows = accountSources.flatMap { source in
                    source.agents.map { agent in
                        RoomAgent(id: source.id + "/" + agent.id, name: agent.name, summary: agent.description,
                                  source: source.name, status: "offline", appearance: agent.appearance)
                    }
                }
                let cached = CachedAgentDirectory(revision: revision, agents: Array(rows.prefix(200)))
                if lastCachedAgents != cached {
                    lastCachedAgents = cached
                    saveLocalValue(cached, key: "agent-directory", account: current)
                }
            }
            if !accountWorkspaceRoutes.isEmpty,
               let index = try? await service.action(RoomAccountWorkspaceThreadIndex.self, "owned-agent-thread-index",
                   token: current.token, fields: ["actorCode": current.profile.code]), isCurrent() {
                applyAccountWorkspaceIndex(index)
                rebuild()
            }
        }
        let sources = sourceCredentials
        await withTaskGroup(of: Void.self) { group in
            var pending = sources.makeIterator()
            for _ in 0..<3 {
                guard let next = pending.next() else { break }
                group.addTask { await self.refreshCompanion(next, account: current) }
            }
            while await group.next() != nil, isCurrent() {
                guard let next = pending.next() else { break }
                group.addTask { await self.refreshCompanion(next, account: current) }
            }
        }
        if isCurrent() { rebuild() }
    }

    private func applyAccountWorkspaceIndex(_ index: RoomAccountWorkspaceThreadIndex) {
        accountWorkspaceIndex = Dictionary(index.threads.filter(accountWorkspaceAllows).map { ($0.chatID, $0) },
                                           uniquingKeysWith: { first, _ in first })
        accountWorkspaceRecent = accountWorkspaceRecent.filter { entry in
            guard let indexed = accountWorkspaceIndex[entry.key] else { return true }
            return (entry.value.updatedAt ?? .distantPast) > (indexed.updatedAt ?? .distantPast)
        }
    }

    private func refreshCompanion(_ source: SourceCredentials, account current: AccountCredentials) async {
        guard !Task.isCancelled, account?.token == current.token else { return }
        let previous = onlineSources.contains(source.sourceId)
        let result = await refreshPairedSource(SourceTransport(http: http, account: current, source: source))
        if !Task.isCancelled, account?.token == current.token, result || previous { rebuild() }
    }

    private func refreshPairedSource(_ transport: SourceTransport, forNotice: Bool = false,
                                     isRequested: () -> Bool = { true }) async -> Bool {
        let sourceID = transport.source.sourceId
        let sessionID = accountSessionID
        let historyEpoch = sourceHistoryEpochs[sourceID]
        guard !Task.isCancelled, isRequested(), isCurrentSource(transport),
              let read = sourceStateReads.begin(sourceID: sourceID, forNotice: forNotice) else { return false }
        defer { sourceStateReads.finish(read) }
        @MainActor func isCurrent() -> Bool {
            !Task.isCancelled && accountSessionID == sessionID && isCurrentSource(transport)
                && sourceStateReads.isCurrent(read) && sourceHistoryEpochs[sourceID] == historyEpoch && isRequested()
        }

        do {
            let proof = try await transport.proof()
            guard isCurrent() else { return false }
            let state = try await http.call(SourceState.self, origin: transport.source.url, path: "api/mobile/v1/state",
                token: proof.proof, deviceToken: transport.source.deviceToken)
            guard isCurrent() else { return false }
            guard state.sourceId == sourceID else {
                discardSourceState(sourceID)
                return false
            }
            reconcilePairedHistory(state)
            sourceStates[sourceID] = state
            onlineSources.insert(sourceID)
            if let route = agentRunActivities.route, route.sourceID == sourceID,
               route.push != nil, state.liveActivityBinding != true {
                stopAgentRunActivity(routeID: route.id)
            }
            return true
        } catch {
            guard isCurrent() else { return false }
            let problem = error as? RoomServerError
            if problem?.code == "mobile_source_retired" {
                if forgetRetiredSources([sourceID]) { rebuild() }
            } else if problem?.status == 401 || problem?.status == 403 {
                discardSourceState(sourceID)
            } else {
                onlineSources.remove(sourceID)
            }
            return false
        }
    }

    private func reconcilePairedHistory(_ current: SourceState) {
        let sourceID = current.sourceId
        let prefix = "workspace/" + sourceID + "/"
        let visible = Set(current.threads.map { prefix + $0.id })
        removedPairedThreads.subtract(visible)
        guard let previous = sourceStates[sourceID] else { return }
        let removed = previous.removedHistory(comparedWith: current).map { prefix + $0 }
        let oldAgents = Set(previous.agents.map(\.id))
        let newAgents = Set(current.agents.map(\.id))
        guard !removed.isEmpty || !oldAgents.isSubset(of: newAgents) else { return }
        sourceHistoryEpochs[sourceID] = UUID()
        removedPairedThreads.formUnion(removed)
        for id in removed {
            agentDetailLoads.removeValue(forKey: id)
            accountWorkspaceIndex.removeValue(forKey: id)
            accountWorkspaceRecent.removeValue(forKey: id)
            messages.removeValue(forKey: id)
            removeLocalTimeline(id)
        }
    }

    func requestSourcePairing(origin: URL, sourceId: String?, clientId: String) async -> RoomPairingStart? {
        guard let current = account else { return nil }
        let sessionID = accountSessionID
        return await perform(default: nil) {
            let proof = try await FriendsTransport(http: self.http, origin: current.origin)
                .action(SourceProof.self, "mobile-proof", token: current.token, fields: ["sourceOrigin": origin.absoluteString])
            guard self.accountSessionID == sessionID, !Task.isCancelled else { return nil }
            var fields = ["deviceName": "iPhone", "clientId": clientId]
            if let sourceId { fields["sourceId"] = sourceId }
            do {
                let request = try await self.http.call(RoomPairingRequest.self, origin: origin,
                    path: "api/mobile/v1/pair/request", token: proof.proof, body: fields)
                guard self.accountSessionID == sessionID, !Task.isCancelled else { return nil }
                guard (sourceId == nil || sourceId == request.sourceId), !self.retiredSourceIds.contains(request.sourceId) else {
                    throw RoomServerError(status: 409, message: String(localized: "This workspace has changed. Refresh and try again."))
                }
                return .requested(request)
            } catch let error as RoomServerError where error.code == "mobile_device_required" || error.code == "mobile_not_found" {
                guard self.accountSessionID == sessionID, !Task.isCancelled else { return nil }
                return .legacy
            }
        }
    }

    func pairSource(url: String, code: String, request: RoomPairingRequest? = nil, sourceId: String? = nil) async -> RoomSource? {
        guard let current = account, let origin = RoomHTTP.origin(url) else {
            errorMessage = "Enter the workspace’s HTTPS address."
            return nil
        }
        let sessionID = accountSessionID
        let key = "pair/" + origin.absoluteString + (request.map { "/" + $0.requestId } ?? "")
        let paired: RoomSource? = await perform(default: nil, receiptKey: key) {
            let pairingCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
            let clientId = try self.receipt(key, material: pairingCode)
            let proof = try await FriendsTransport(http: self.http, origin: current.origin)
                .action(SourceProof.self, "mobile-proof", token: current.token, fields: ["sourceOrigin": origin.absoluteString])
            guard self.accountSessionID == sessionID, !Task.isCancelled else { return nil }
            var fields = ["pairingCode": pairingCode, "deviceName": "iPhone", "clientId": clientId]
            if let request { fields["requestId"] = request.requestId }
            let result = try await self.http.call(PairReply.self, origin: origin, path: "api/mobile/v1/pair", token: proof.proof,
                                                  body: fields)
            guard self.accountSessionID == sessionID, !Task.isCancelled else { return nil }
            let expected = request?.sourceId ?? sourceId
            guard (expected == nil || expected == result.sourceId), !self.retiredSourceIds.contains(result.sourceId) else {
                throw RoomServerError(status: 409, message: String(localized: "This workspace has changed. Refresh and try again."))
            }
            let source = SourceCredentials(url: origin, sourceId: result.sourceId, sourceName: result.sourceName,
                                           deviceToken: result.deviceToken, accountCode: current.profile.code, accountOrigin: current.origin)
            var sources = self.sourceCredentials.filter { $0.sourceId != source.sourceId }
            sources.append(source)
            try RoomKeychain.save(sources, key: "sources")
            if let prior = self.sourceCredentials.first(where: { $0.sourceId == source.sourceId }),
               prior.deviceToken != source.deviceToken || prior.url != source.url {
                self.discardSourceState(source.sourceId)
            }
            self.sourceCredentials = sources
            self.finishReceipt(key)
            return RoomSource(id: result.sourceId, name: result.sourceName, status: "online")
        }
        if let paired {
            if request != nil, let transport = source(paired.id) {
                _ = await refreshPairedSource(transport)
                rebuild()
            } else {
                await refresh()
            }
        }
        guard accountSessionID == sessionID, !Task.isCancelled else { return nil }
        return paired
    }

    func disconnectSource(_ source: RoomSource) async -> Bool {
        guard let transport = self.source(source.id) else { return false }
        return await perform(default: false) {
            _ = try await transport.call(Success.self, "device", method: "DELETE")
            guard self.isCurrentSource(transport) else { return false }
            let remaining = self.sourceCredentials.filter { $0.sourceId != source.id }
            try RoomKeychain.save(remaining, key: "sources")
            self.sourceCredentials = remaining
            self.discardSourceState(source.id)
            self.rebuild()
            return true
        }
    }

    func refreshWorkspace(_ id: String) async {
        guard let transport = source(id) else { return }
        _ = await refreshPairedSource(transport)
        if isCurrentSource(transport), !Task.isCancelled { rebuild() }
    }

    func canRetireSource(_ source: RoomSource) -> Bool {
        supportsSourceRetirement && accountSources.contains { $0.id == source.id }
    }

    func retireSource(_ source: RoomSource) async {
        guard let current = account, canRetireSource(source) else { return }
        let _: Bool = await perform(default: false) {
            let service = FriendsTransport(http: self.http, origin: current.origin)
            _ = try await service.action(Success.self, "owned-agent-source-remove", token: current.token,
                                         fields: ["actorCode": current.profile.code, "sourceId": source.id])
            guard self.account?.token == current.token else { return false }
            self.forgetRetiredSources([source.id])
            self.rebuild()
            return true
        }
    }

    @discardableResult
    private func forgetRetiredSources(_ sourceIds: [String]) -> Bool {
        let newlyRetired = Set(sourceIds).subtracting(retiredSourceIds)
        guard !newlyRetired.isEmpty else { return false }
        retiredSourceIds.formUnion(newlyRetired)
        sourceCredentials.removeAll { retiredSourceIds.contains($0.sourceId) }
        accountSources.removeAll { retiredSourceIds.contains($0.id) }
        updateAccountWorkspaceRoutes()
        try? RoomKeychain.save(sourceCredentials, key: "sources")
        for id in newlyRetired { discardSourceState(id) }
        return true
    }

    func openAgent(_ agent: RoomAgent) async -> RoomChat? {
        if agent.isShared {
            guard let cached = sharedCards[agent.id], cached.canRead else { return nil }
            return sharedChat(cached.card)
        }
        let relay = accountWorkspaceRoutes[agent.id]
        if let route = agentRoutes[agent.id], let transport = source(route.sourceId),
           onlineSources.contains(route.sourceId) || relay == nil {
            let epoch = sourceHistoryEpochs[route.sourceId]
            return await perform(default: nil) {
                let result = try await transport.call(SourceThread.self, "agents/\(route.value)/open",
                                                      body: ["clientId": UUID().uuidString])
                guard self.isCurrentSource(transport), self.sourceHistoryEpochs[route.sourceId] == epoch,
                      let thread = result.thread, thread.agentId == route.value else { return nil }
                return self.retain(thread, sourceId: route.sourceId)
            }
        }
        guard let relay, let current = account else {
            errorMessage = String(localized: "This workspace is unavailable. Refresh Agents to check its connection.")
            return nil
        }
        return await perform(default: nil) {
            let thread = try await self.accountWorkspaceThread(.open(clientID: UUID().uuidString), route: relay, account: current)
            return self.retainAccountWorkspaceThread(thread, route: relay)
        }
    }

    private func accountWorkspaceAllows(_ thread: AccountWorkspaceThread) -> Bool {
        thread.id.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil && !removedPairedThreads.contains(thread.chatID) &&
            accountWorkspaceRoutes[thread.sourceId + "/" + thread.agentId] != nil
    }

    private func updateAccountWorkspaceRoutes() {
        var routes: [String: AccountWorkspaceAgentRoute] = [:]
        for source in accountSources where source.webChat != nil {
            for agent in source.agents {
                let id = source.id + "/" + agent.id
                routes[id] = accountWorkspaceRoutes[id] ?? .init(sourceID: source.id, agentID: agent.id)
            }
        }
        accountWorkspaceRoutes = routes
        let departed = accountWorkspaceIndex.values.filter { !accountWorkspaceAllows($0) } +
            accountWorkspaceRecent.values.filter { !accountWorkspaceAllows($0) }
        for thread in departed {
            accountWorkspaceIndex.removeValue(forKey: thread.chatID)
            accountWorkspaceRecent.removeValue(forKey: thread.chatID)
            agentDetailLoads.removeValue(forKey: thread.chatID)
            messages.removeValue(forKey: thread.chatID)
            removeLocalTimeline(thread.chatID)
        }
    }

    private func accountWorkspaceThreadRoute(_ chatID: String) -> (agent: AccountWorkspaceAgentRoute, threadID: String)? {
        guard !removedPairedThreads.contains(chatID) else { return nil }
        if let thread = accountWorkspaceRecent[chatID] ?? accountWorkspaceIndex[chatID],
           let route = accountWorkspaceRoutes[thread.sourceId + "/" + thread.agentId] {
            return (route, thread.id)
        }
        guard let paired = threadRoutes[chatID],
              let thread = sourceStates[paired.sourceId]?.threads.first(where: { $0.id == paired.value }),
              let route = accountWorkspaceRoutes[paired.sourceId + "/" + thread.agentId] else { return nil }
        return (route, thread.id)
    }

    private func accountWorkspaceThread(_ command: RoomAccountWorkspaceCommand, route: AccountWorkspaceAgentRoute,
                                        account current: AccountCredentials) async throws -> SourceState.Thread {
        let sessionID = accountSessionID
        func isCurrent() -> Bool {
            !Task.isCancelled && accountSessionID == sessionID && account?.token == current.token &&
                accountWorkspaceRoutes[route.id] == route
        }
        do {
            let thread = try await FriendsTransport(http: http, origin: current.origin).accountWorkspaceThread(
                account: current, sourceID: route.sourceID, agentID: route.agentID, command: command, isCurrent: isCurrent
            )
            guard isCurrent() else { throw CancellationError() }
            return thread
        } catch {
            guard isCurrent() else { throw CancellationError() }
            if (error as? RoomServerError)?.code == "owned_workspace_offline" {
                throw RoomServerError(status: 503, message: String(localized: "The Mac is offline. Try again when it reconnects."),
                                      code: "owned_workspace_offline")
            }
            throw error
        }
    }

    func canTrackAgentRun(in chat: RoomChat) -> Bool {
        guard chat.kind == .agent, agentRunActivities.route == nil, agentRunActivities.isEnabled,
              let route = threadRoutes[chat.id], let transport = source(route.sourceId) else { return false }
        return session?.code == transport.account.profile.code
    }

    func tracksAgentRun(in chat: RoomChat) -> Bool {
        guard let route = agentRunActivities.route else { return false }
        return chat.id == "workspace/\(route.sourceID)/\(route.threadID)"
    }

    func trackAgentRun(_ run: RoomAgentRunStatus, in chat: RoomChat) async {
        guard !isStartingAgentRunActivity, canTrackAgentRun(in: chat),
              let thread = threadRoutes[chat.id], let transport = source(thread.sourceId),
              run.phase?.isTerminal == false,
              RoomAgentRunActivityRoute.isPathComponent(thread.value),
              RoomAgentRunActivityRoute.isPathComponent(run.runId) else { return }
        let route = RoomAgentRunActivityRoute(id: UUID(), accountOrigin: transport.account.origin,
            accountCode: transport.account.profile.code, sourceOrigin: transport.source.url, sourceID: thread.sourceId,
            threadID: thread.value, runID: run.runId)
        startingAgentRunActivity = route.id
        defer { if startingAgentRunActivity == route.id { startingAgentRunActivity = nil } }
        do {
            var phase = try await agentRunPhase(route, using: transport)
            guard isCurrentAgentRunStart(route, using: transport) else { return }
            if !phase.isTerminal, let environment = Self.activityPushEnvironment,
               contactState?.liveActivityRegistration == true, sourceStates[route.sourceID]?.liveActivityBinding == true {
                do {
                    try await startAgentRunPush(route, phase: phase, environment: environment, using: transport)
                    return
                } catch {
                    guard isCurrentAgentRunStart(route, using: transport) else { return }
                    // A fallback still requires a current owned run after an unsuccessful handshake.
                    phase = try await agentRunPhase(route, using: transport)
                }
            }
            guard isCurrentAgentRunStart(route, using: transport) else { return }
            guard !phase.isTerminal else {
                errorMessage = String(localized: "This run has already finished.")
                return
            }
            try agentRunActivities.start(route, phase: phase)
        } catch {
            if !Task.isCancelled, isCurrentSource(transport) {
                errorMessage = String(localized: "Couldn’t start tracking this run.")
            }
        }
    }

    func stopTrackingAgentRun() {
        startingAgentRunActivity = nil
        stopAgentRunActivity()
    }

    func watchAgentRunActivity() async {
        while !Task.isCancelled, let route = agentRunActivities.route {
            guard agentRunActivityIsPresent(route.id) else { return }
            if let transport = agentRunSource(route) {
                async let pushDelivery = recheckAgentRunPush(route.id)
                do {
                    let phase = try await agentRunPhase(route, using: transport)
                    guard !Task.isCancelled, isCurrentSource(transport), agentRunActivityIsPresent(route.id) else { return }
                    if phase.isTerminal {
                        stopAgentRunActivity(routeID: route.id, phase: phase)
                        return
                    }
                    let delivery = await pushDelivery
                    guard !Task.isCancelled, isCurrentSource(transport), agentRunActivityIsPresent(route.id) else { return }
                    if delivery == .local {
                        await agentRunActivities.update(phase, routeID: route.id)
                    } else if delivery == .remote, agentRunActivities.isStale {
                        // Let APNs own fresh content. An authorized foreground read can recover a stale display.
                        let freshPhase = try await agentRunPhase(route, using: transport)
                        guard !Task.isCancelled, isCurrentSource(transport), agentRunActivityIsPresent(route.id) else { return }
                        if freshPhase.isTerminal { stopAgentRunActivity(routeID: route.id, phase: freshPhase) }
                        else if agentRunActivities.isStale { await agentRunActivities.update(freshPhase, routeID: route.id) }
                    }
                } catch {
                    guard !Task.isCancelled, isCurrentSource(transport) else { return }
                    stopUnavailableAgentRun(route, error: error)
                    if agentRunActivities.route?.id == route.id { _ = await pushDelivery }
                }
            }
            guard agentRunActivities.route?.id == route.id else { return }
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
        }
    }

    func observeAgentRunActivity() async {
        guard let route = agentRunActivities.route, agentRunActivityIsPresent(route.id) else { return }
        if !didRestoreAccountCaches, let current = account, current.origin == route.accountOrigin,
           current.profile.code == route.accountCode {
            await refreshFriendsState(current)
        }
        guard !Task.isCancelled, agentRunActivityIsPresent(route.id), agentRunSource(route) != nil else { return }
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await self.watchAgentRunDismissal(route.id) }
            group.addTask { await self.watchAgentRunAuthorization(route.id) }
            if route.push != nil {
                group.addTask { await self.watchAgentRunPushTokens(route.id) }
            }
        }
    }

    private func watchAgentRunDismissal(_ routeID: UUID) async {
        await agentRunActivities.waitForDismissal(routeID: routeID)
        guard !Task.isCancelled else { return }
        _ = agentRunActivityIsPresent(routeID)
    }

    private func watchAgentRunAuthorization(_ routeID: UUID) async {
        await RoomAgentRunActivities.waitForAuthorizationLoss()
        guard !Task.isCancelled else { return }
        stopAgentRunActivity(routeID: routeID)
    }

    private func watchAgentRunPushTokens(_ routeID: UUID) async {
        await agentRunActivities.watchTokenUpdates(routeID: routeID) { token in
            let delivery = await self.submitAgentRunPushToken(token, routeID: routeID, recheck: false)
            guard delivery == .waiting, !Task.isCancelled else { return }
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            _ = await self.submitAgentRunPushToken(token, routeID: routeID, recheck: false)
        }
    }

    func openAgentRunActivity(_ routeID: UUID) async -> RoomChat? {
        guard let route = agentRunActivities.route, route.id == routeID, let current = account else { return nil }
        if !didRestoreAccountCaches { await refreshFriendsState(current) }
        guard !Task.isCancelled, agentRunActivityIsPresent(routeID),
              let transport = agentRunSource(route) else { return nil }
        do {
            _ = await recheckAgentRunPush(routeID)
            guard !Task.isCancelled, isCurrentSource(transport), agentRunActivityIsPresent(routeID) else { return nil }
            let phase = try await agentRunPhase(route, using: transport)
            guard !Task.isCancelled, agentRunActivityIsPresent(routeID),
                  isCurrentSource(transport) else { return nil }
            let result = try await transport.call(SourceThread.self, "threads/\(route.threadID)")
            guard !Task.isCancelled, agentRunActivityIsPresent(routeID), isCurrentSource(transport),
                  let thread = result.thread, thread.id == route.threadID else { return nil }
            if phase.isTerminal { stopAgentRunActivity(routeID: route.id, phase: phase) }
            return retain(thread, sourceId: route.sourceID)
        } catch {
            if !Task.isCancelled, agentRunActivities.route?.id == routeID, isCurrentSource(transport) {
                stopUnavailableAgentRun(route, error: error)
                errorMessage = String(localized: "Couldn’t open the tracked run.")
            }
            return nil
        }
    }

    private func agentRunSource(_ route: RoomAgentRunActivityRoute) -> SourceTransport? {
        guard let current = account, current.origin == route.accountOrigin, current.profile.code == route.accountCode else {
            stopAgentRunActivity(routeID: route.id)
            return nil
        }
        guard didRestoreAccountCaches, session?.code == current.profile.code else { return nil }
        guard let transport = source(route.sourceID), transport.source.url == route.sourceOrigin,
              RoomAgentRunActivityRoute.isPathComponent(route.threadID),
              RoomAgentRunActivityRoute.isPathComponent(route.runID) else {
            stopAgentRunActivity(routeID: route.id)
            return nil
        }
        if let push = route.push, !push.matches(current, source: transport.source) || push.environment != Self.activityPushEnvironment {
            stopAgentRunActivity(routeID: route.id)
            return nil
        }
        return transport
    }

    private func isCurrentSource(_ transport: SourceTransport) -> Bool {
        guard account?.token == transport.account.token,
              let current = source(transport.source.sourceId)?.source else { return false }
        return current.url == transport.source.url && current.deviceToken == transport.source.deviceToken
    }

    private func agentRunPhase(_ route: RoomAgentRunActivityRoute, using transport: SourceTransport) async throws -> AgentRunPhase {
        let result = try await transport.call(RoomAgentRunStatus.self, "threads/\(route.threadID)/runs/\(route.runID)")
        guard result.runId == route.runID, let phase = result.phase else {
            throw RoomServerError(status: 0, message: "The run status is unavailable.")
        }
        return phase
    }

    private func stopUnavailableAgentRun(_ route: RoomAgentRunActivityRoute, error: Error) {
        if let failure = error as? RoomServerError, [401, 403, 404, 410].contains(failure.status) {
            stopAgentRunActivity(routeID: route.id)
        }
    }

    private enum AgentRunPushDelivery { case local, remote, waiting }

    private static var activityPushEnvironment: RoomActivityPushEnvironment? {
        RoomActivityPushEnvironment.forBuild(Bundle.main.object(forInfoDictionaryKey: "AgentRoomPushEnvironment") as? String)
    }

    private func isCurrentAgentRunStart(_ route: RoomAgentRunActivityRoute, using transport: SourceTransport) -> Bool {
        !Task.isCancelled && agentRunActivities.route == nil && isCurrentSource(transport) && startingAgentRunActivity == route.id
    }

    private func startAgentRunPush(_ route: RoomAgentRunActivityRoute, phase: AgentRunPhase,
                                   environment: RoomActivityPushEnvironment, using transport: SourceTransport) async throws {
        let current = transport.account
        let service = FriendsTransport(http: http, origin: current.origin)
        await reconcileAgentRunPushStops(current)
        guard isCurrentAgentRunStart(route, using: transport) else { throw CancellationError() }
        let prepared = try await service.liveActivity(RoomAgentRunPushPreparation.self, "prepare", account: current,
                                                       fields: ["sourceId": route.sourceID])
        guard UUID(uuidString: prepared.registrationId)?.uuidString.lowercased() == prepared.registrationId else {
            throw RoomServerError(status: 0, message: "The activity registration is unavailable.")
        }
        let push = RoomAgentRunPushRegistration(id: prepared.registrationId, environment: environment,
            accountFingerprint: RoomAgentRunPushRegistration.fingerprint(current.token),
            deviceFingerprint: RoomAgentRunPushRegistration.fingerprint(transport.source.deviceToken))
        var installed = false
        defer {
            if !installed {
                agentRunActivities.queueStop(push, route: route)
                scheduleAgentRunPushStops(current)
            }
        }
        guard isCurrentAgentRunStart(route, using: transport), prepared.expiresAt > Date(),
              prepared.bindSecret.wholeMatch(of: Self.signInToken) != nil else { throw CancellationError() }
        // Startup can recover this registration if the app exits after the Mac binds it.
        try agentRunActivities.recordPushPreparation(push, route: route)
        let bound = try await transport.call(RoomAgentRunPushReply.self, "threads/\(route.threadID)/runs/\(route.runID)/live-activity",
            body: ["registrationId": push.id, "bindSecret": prepared.bindSecret])
        guard bound.ok, isCurrentAgentRunStart(route, using: transport), contactState?.liveActivityRegistration == true,
              sourceStates[route.sourceID]?.liveActivityBinding == true else { throw CancellationError() }
        var pushRoute = route
        pushRoute.push = push
        try agentRunActivities.start(pushRoute, phase: phase)
        installed = true
    }

    private func agentRunActivityIsPresent(_ routeID: UUID) -> Bool {
        guard agentRunActivities.route?.id == routeID else { return false }
        if agentRunActivities.isPresent && agentRunActivities.isEnabled { return true }
        stopAgentRunActivity(routeID: routeID)
        return false
    }

    private func recheckAgentRunPush(_ routeID: UUID) async -> AgentRunPushDelivery {
        guard let route = agentRunActivities.route, route.id == routeID else { return .waiting }
        guard let push = route.push else { return .local }
        guard let token = agentRunActivities.pushToken else { return push.acknowledgedVersion == 0 ? .local : .waiting }
        let delivery = await submitAgentRunPushToken(token, routeID: routeID, recheck: true)
        if delivery == .waiting, agentRunActivities.route?.push?.acknowledgedVersion == 0 { return .local }
        return delivery
    }

    private func submitAgentRunPushToken(_ token: Data, routeID: UUID, recheck: Bool) async -> AgentRunPushDelivery {
        guard !Task.isCancelled, let route = agentRunActivities.route, route.id == routeID,
              agentRunActivityIsPresent(routeID), let transport = agentRunSource(route),
              let registration = route.push, token == agentRunActivities.pushToken else { return .waiting }
        guard agentRunPushUploads.insert(routeID).inserted else { return .waiting }
        defer { agentRunPushUploads.remove(routeID) }
        let current = transport.account
        guard (16...128).contains(token.count) else {
            if registration.acknowledgedVersion == 0 { return dropUnregisteredAgentRunPush(routeID, account: current) }
            stopAgentRunActivity(routeID: routeID)
            return .waiting
        }
        guard let staged = try? agentRunActivities.stagePushToken(token, routeID: routeID) else { return .waiting }
        if !recheck, staged.acknowledgedVersion == staged.tokenVersion { return .remote }
        let service = FriendsTransport(http: http, origin: current.origin)
        do {
            let result = try await service.liveActivity(RoomAgentRunPushReply.self, "token", account: current,
                fields: ["registrationId": staged.id, "environment": staged.environment.rawValue,
                         "token": RoomAgentRunPushRegistration.hexadecimal(token)], numbers: ["version": staged.tokenVersion])
            guard result.ok, !Task.isCancelled, isCurrentSource(transport), agentRunActivityIsPresent(routeID) else { return .waiting }
            agentRunActivities.acceptPushToken(staged, routeID: routeID)
            return .remote
        } catch {
            guard !Task.isCancelled, isCurrentSource(transport), agentRunActivityIsPresent(routeID),
                  let active = agentRunActivities.route?.push, active.id == staged.id,
                  let failure = error as? RoomServerError else { return .waiting }
            if failure.status == 400, active.acknowledgedVersion == 0 {
                return dropUnregisteredAgentRunPush(routeID, account: current)
            }
            if [400, 401, 403, 404, 409, 410].contains(failure.status) { stopAgentRunActivity(routeID: routeID) }
            return .waiting
        }
    }

    private func dropUnregisteredAgentRunPush(_ routeID: UUID, account: AccountCredentials) -> AgentRunPushDelivery {
        do { try agentRunActivities.dropUnregisteredPush(routeID: routeID) }
        catch { return .waiting }
        scheduleAgentRunPushStops(account)
        return .local
    }

    private func stopAgentRunActivity(routeID: UUID? = nil, phase: AgentRunPhase? = nil) {
        agentRunActivities.stop(routeID: routeID, phase: phase)
        if let account { scheduleAgentRunPushStops(account) }
    }

    private func scheduleAgentRunPushStops(_ current: AccountCredentials) {
        Task { await reconcileAgentRunPushStops(current) }
    }

    private func reconcileAgentRunPushStops(_ current: AccountCredentials) async {
        let service = FriendsTransport(http: http, origin: current.origin)
        for stop in agentRunActivities.queuedStops(for: current) {
            let attempt = agentRunPushStopTasks[stop.id] ?? {
                let task = Task {
                    do {
                        return try await service.liveActivity(RoomAgentRunPushReply.self, "stop", account: current,
                                                              fields: ["registrationId": stop.id]).ok
                    } catch let failure as RoomServerError {
                        return [401, 403, 404, 410].contains(failure.status)
                    } catch { return false }
                }
                let attempt = (id: UUID(), task: task)
                agentRunPushStopTasks[stop.id] = attempt
                return attempt
            }()
            let acknowledged = await attempt.task.value
            if agentRunPushStopTasks[stop.id]?.id == attempt.id {
                if acknowledged { agentRunActivities.acknowledgeStop(stop.id) }
                agentRunPushStopTasks.removeValue(forKey: stop.id)
            }
        }
    }

    func openFriend(_ friend: RoomFriend) async -> RoomChat? {
        guard let current = friends.first(where: { $0.id == friend.id }) else { return nil }
        return chats.first(where: { $0.kind == .friend && $0.id == current.id })
            ?? RoomChat(id: current.id, title: current.name, summary: "", kind: .friend, time: nil, unreadCount: 0)
    }

    func contactProfile(for route: RoomContactRoute) -> RoomContactProfile? {
        guard accountSessionID == route.sessionID, let current = account, session?.code == current.profile.code else { return nil }
        let accepted = acceptedFriends.first { $0.id == route.code }
        return RoomContactProfile(code: route.code, connected: accepted ?? friends.first { $0.id == route.code },
                                  accepted: accepted != nil,
                                  social: contactState?.socialContacts?.first { $0.person.code == route.code },
                                  invitationOwner: receivedAgentInvitations.first { $0.owner.code == route.code }?.owner,
                                  origin: current.origin)
    }

    func loadContactProfileContent(for route: RoomContactRoute,
                                   relationship: RoomContactProfile.Relationship) async -> RoomContactProfileContent? {
        struct Reply: Decodable, Sendable { let socialProfile: RoomContactProfileContent }
        guard !Task.isCancelled, let current = account, contactState?.auth?.signedIn == true,
              contactState?.profile?.code == current.profile.code,
              contactProfile(for: route)?.relationship == relationship else { return nil }
        let service = FriendsTransport(http: http, origin: current.origin)
        let result = try? await service.action(Reply.self, "profile-view", token: current.token,
            fields: ["code": route.code, "actorCode": current.profile.code], maximumResponseBytes: 64 * 1024)
        guard !Task.isCancelled, account?.token == current.token, result?.socialProfile.person.code == route.code,
              contactProfile(for: route)?.relationship == relationship else { return nil }
        return result?.socialProfile
    }

    func contactFeaturedAgentURL(_ agent: RoomContactProfileContent.Agent, for route: RoomContactRoute) -> URL? {
        guard let current = account, contactProfile(for: route) != nil,
              let url = agent.cardURL(origin: current.origin),
              Self.serviceLink(url, origin: current.origin, field: "card") != nil else { return nil }
        return url
    }

    func openContactMessage(_ route: RoomContactRoute) async -> RoomChat? {
        guard contactProfile(for: route)?.relationship.canMessage == true,
              let friend = friends.first(where: { $0.id == route.code }) else { return nil }
        return await openFriend(friend)
    }

    func contactShareURL(_ route: RoomContactRoute) -> URL? {
        guard contactProfile(for: route) != nil, let current = account else { return nil }
        return RoomContactShareLink.make(code: route.code, origin: current.origin)
    }

    func removableFriendVersion(_ route: RoomContactRoute) -> Int? {
        guard accountSessionID == route.sessionID else { return nil }
        return contactState?.relationships?.first { $0.person.code == route.code && $0.state == "accepted" }?.version
    }

    func removeFriend(_ route: RoomContactRoute, version: Int) async {
        guard accountSessionID == route.sessionID, let current = account else { return }
        guard removableFriendVersion(route) == version else {
            errorMessage = String(localized: "This contact changed on another device. Review it and try again.")
            return
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        do {
            _ = try await service.action(Success.self, "respond", token: current.token,
                fields: ["code": route.code, "actorCode": current.profile.code, "decision": "remove"],
                numbers: ["version": version])
            _ = await refreshFriendsState(current)
        } catch {
            guard accountSessionID == route.sessionID, !Task.isCancelled else { return }
            _ = await refreshFriendsState(current)
            if accountSessionID == route.sessionID, removableFriendVersion(route) != nil { errorMessage = error.localizedDescription }
        }
    }

    func canMarkRead(_ chat: RoomChat) -> Bool {
        if conversationReads != nil { return canUseConversationRead(chat) && !pendingConversationReadActions.contains(chat.preferenceKey) }
        return switch chat.kind {
        case .friend: canObserveFriendsRead(chat)
        case .group: supportsGroupReadPositions && groupAccess.scope(for: chat.id) != nil
        case .agent: false
        }
    }

    func markRead(_ chat: RoomChat, sessionID: UUID) async {
        guard accountSessionID == sessionID, let current = account, canMarkRead(chat) else { return }
        if conversationReads != nil {
            if let action = conversationReadAction(for: chat, operation: .markRead) { await changeConversationRead(action) }
            return
        }
        let loaded: Bool
        if chat.kind == .friend {
            loaded = await loadFriendMessages(chat, account: current)
        } else {
            loaded = await loadGroupMessages(chat.id, account: current)
        }
        guard accountSessionID == sessionID, !Task.isCancelled else { return }
        guard loaded, let tail = friendsReadTailID(in: chat) else {
            errorMessage = String(localized: "Couldn’t mark this chat as read. Try again.")
            return
        }
        await observeFriendsRead(chat, messageId: tail, sessionID: sessionID, reportFailure: true)
    }

    func refreshContact(_ route: RoomContactRoute) async {
        guard !Task.isCancelled, accountSessionID == route.sessionID, let current = account else { return }
        await refreshFriendsState(current)
        guard !Task.isCancelled, accountSessionID == route.sessionID else { return }
        await loadReceivedAgents(current, more: false)
    }

    func createGroup(title: String, people: Set<String>) async -> RoomChat? {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let members = people.sorted()
        guard (1...80).contains(title.utf16.count), (1...7).contains(members.count),
              people.isSubset(of: Set(groupInvitees.map(\.id))), let current = account else { return nil }
        let key = "group-create"
        return await perform(default: nil, receiptKey: key) {
            let fingerprint = String(decoding: try JSONEncoder().encode([title] + members), as: UTF8.self)
            let requestId = try self.receipt(key, material: fingerprint).lowercased()
            let service = FriendsTransport(http: self.http, origin: current.origin)
            let result = try await service.action(GroupReply.self, "group-create", token: current.token,
                fields: ["title": title, "clientId": requestId], lists: ["people": members])
            guard self.account?.token == current.token, result.room.owner == current.profile.code,
                  result.room.membership == "joined" else { return nil }
            self.groupAccess.verifyJoined(result.room.id)
            self.groupSummaries[result.room.id] = result.room
            self.finishReceipt(key)
            self.rebuild()
            return self.chats.first { $0.id == result.room.id }
        }
    }

    func canTargetGroupAgent(_ agentId: String, in groupId: String) -> Bool {
        if receipts["message/" + groupId] != nil || receipts["message-reply/" + groupId] != nil { return true }
        return groupDetails[groupId]?.agents.contains { $0.id == agentId && $0.canCall != false } == true
    }

    struct ChatPreviewRequest: Hashable {
        let sessionID: UUID
        let chatID: String
        let revision: Int?
        let updatedAt: Date?
    }

    func chatPreviewRequest(for chat: RoomChat) -> ChatPreviewRequest? {
        guard chat.kind != .friend, chat.kind != .group || contactState?.mobileInboxRevisions != true else { return nil }
        if chat.id.hasPrefix("workspace/") {
            guard chat.workspaceOnline == true else { return nil }
            let updatedAt = accountWorkspaceIndex[chat.id]?.updatedAt ?? chat.time
            if let latest = messages[chat.id]?.last?.time, let updatedAt, latest >= updatedAt { return nil }
            return ChatPreviewRequest(sessionID: accountSessionID, chatID: chat.id, revision: nil, updatedAt: updatedAt)
        }
        return ChatPreviewRequest(sessionID: accountSessionID, chatID: chat.id,
                                  revision: friendsWatchRevision ?? friendsTimelineGeneration, updatedAt: nil)
    }

    func loadChatPreview(_ request: ChatPreviewRequest) async {
        guard let kind = chats.first(where: { $0.id == request.chatID })?.kind else { return }
        let clock = ContinuousClock()
        while true {
            guard accountSessionID == request.sessionID, !Task.isCancelled else { return }
            let now = clock.now
            let pacing = nextChatPreviewRead[kind] ?? now
            let pending = activeChatPreviewReads.contains(kind) || groupLoads[request.chatID] != nil || agentDetailLoads[request.chatID] != nil
            let nextRead = pending ? max(pacing, now.advanced(by: .milliseconds(250))) : pacing
            guard nextRead > now else { break }
            do { try await clock.sleep(until: nextRead) }
            catch { return }
        }
        guard accountSessionID == request.sessionID, !Task.isCancelled, let current = account,
              let chat = chats.first(where: { $0.id == request.chatID }), chatPreviewRequest(for: chat) == request,
              loadedChatPreviews[chat.id] != request else { return }
        // Preview reads share the service's request budget with opening and sending messages.
        nextChatPreviewRead[kind] = clock.now.advanced(by: .seconds(kind == .group ? 5 : 2))
        activeChatPreviewReads.insert(kind)
        defer {
            if accountSessionID == request.sessionID { activeChatPreviewReads.remove(kind) }
        }
        let loaded = await readMessages(chat, account: current, previewOnly: true)
        if loaded, accountSessionID == request.sessionID, !Task.isCancelled {
            loadedChatPreviews[chat.id] = request
        }
    }

    @discardableResult
    func loadMessages(chat: RoomChat) async -> Bool {
        guard !Task.isCancelled, let current = account else { return false }
        await hydrateLocalTimeline(chat, account: current)
        guard !Task.isCancelled, account?.token == current.token else { return false }
        let span = syncSignposts.beginInterval("Latest conversation read")
        defer { syncSignposts.endInterval("Latest conversation read", span) }
        return await readMessages(chat, account: current)
    }

    private func readMessages(_ chat: RoomChat, account current: AccountCredentials, previewOnly: Bool = false) async -> Bool {
        if chat.kind == .group {
            return await loadGroupMessages(chat.id, account: current, previewOnly: previewOnly)
        }
        if chat.id.hasPrefix("shared/") {
            return await loadSharedMessages(chat.id, account: current)
        }
        if chat.kind == .friend {
            return await loadFriendMessages(chat, account: current)
        }
        let relay = accountWorkspaceThreadRoute(chat.id)
        guard let route = threadRoutes[chat.id], let transport = source(route.sourceId),
              onlineSources.contains(route.sourceId) || relay == nil else {
            if let relay {
                return await loadAccountWorkspaceMessages(chat.id, threadID: relay.threadID, route: relay.agent, account: current)
            }
            return false
        }
        let epoch = sourceHistoryEpochs[route.sourceId]
        let request = UUID()
        agentDetailLoads[chat.id] = request
        defer {
            if agentDetailLoads[chat.id] == request { agentDetailLoads.removeValue(forKey: chat.id) }
        }
        do {
            let result = try await transport.call(SourceThread.self, "threads/\(route.value)")
            guard !Task.isCancelled, isCurrentSource(transport), sourceHistoryEpochs[route.sourceId] == epoch,
                  agentDetailLoads[chat.id] == request,
                  let thread = result.thread, thread.id == route.value else { return false }
            _ = retain(thread, sourceId: route.sourceId)
            return true
        } catch {
            guard !Task.isCancelled, isCurrentSource(transport), sourceHistoryEpochs[route.sourceId] == epoch,
                  agentDetailLoads[chat.id] == request else { return false }
            let status = (error as? RoomServerError)?.status
            if status == 401 || status == 403 {
                discardSourceState(route.sourceId)
                rebuild()
            } else if status == 404 {
                denyPairedThread(chat.id, sourceID: route.sourceId)
            }
            return false
        }
    }

    private func loadAccountWorkspaceMessages(_ chatID: String, threadID: String, route: AccountWorkspaceAgentRoute,
                                              account current: AccountCredentials) async -> Bool {
        let attempt = UUID()
        agentDetailLoads[chatID] = attempt
        defer {
            if agentDetailLoads[chatID] == attempt { agentDetailLoads.removeValue(forKey: chatID) }
        }
        do {
            let thread = try await accountWorkspaceThread(.read(threadID: threadID, clientID: UUID().uuidString),
                                                         route: route, account: current)
            guard !Task.isCancelled, agentDetailLoads[chatID] == attempt else { return false }
            _ = retainAccountWorkspaceThread(thread, route: route)
            return true
        } catch {
            guard !Task.isCancelled, agentDetailLoads[chatID] == attempt,
                  let status = (error as? RoomServerError)?.status, [401, 403, 404].contains(status) else { return false }
            handleWorkspaceHistoryDenial(status, chatID: chatID)
            return false
        }
    }

    @discardableResult
    private func loadFriendMessages(
        _ chat: RoomChat, account current: AccountCredentials, notification: RoomDirectNoticeRequest? = nil
    ) async -> Bool {
        let request = UUID()
        let sessionID = accountSessionID
        let generation = friendsTimelineGeneration
        let imageScope = friendImageScope(in: chat)
        let previousDenial = deniedDirectHistory[chat.id]
        friendLoads[chat.id] = request
        defer {
            if friendLoads[chat.id] == request { friendLoads.removeValue(forKey: chat.id) }
        }
        func isCurrent() -> Bool {
            guard !Task.isCancelled, accountSessionID == sessionID, account?.token == current.token,
                  friendLoads[chat.id] == request, friendsTimelineGeneration == generation else { return false }
            guard let notification else { return true }
            return openingNotice == notification.presentationID && session?.code == notification.actorCode
                && current.profile.code == notification.actorCode && chat.id == notification.peerCode
                && contactState?.directMessageAccess(for: chat.id) == notification.access
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        func read(_ fields: [String: String]) async throws -> FriendMessages {
            let flags = contactState?.outgoingMessageReceipts == true ? ["includeOutgoingReceipts": true] : [:]
            return try await service.action(FriendMessages.self, "messages", token: current.token, fields: fields, flags: flags)
        }
        do {
            let result: FriendMessages
            if let notification {
                let fresh = try await notification.read(whileCurrent: isCurrent, using: read, confirm: {
                    await refreshFriendsState(current)?.directMessageAccess(for: chat.id) == notification.access
                })
                guard let fresh else { return false }
                result = fresh
            } else {
                result = try await read(["code": chat.id])
            }
            guard isCurrent() else { return false }
            let canSendImage = supportsFriendImageWrites && result.directImageEligible == true && friendImageScope(in: chat) == imageScope
            let page = result.messages.map { friendMessage($0, chat: chat, account: current) }
            let recovered = try await recoverHistoryGap(chatID: chat.id, groupScope: nil, page: page,
                                                     cursor: result.historyCursor, using: service, account: current)
            guard isCurrent() else { return false }
            if let previousDenial, deniedDirectHistory[chat.id] == previousDenial {
                deniedDirectHistory.removeValue(forKey: chat.id)
            }
            friendImageEligibility[chat.id] = canSendImage ? imageScope : nil
            retainFriendsLatest(page, chatID: chat.id, cursor: result.historyCursor, generation: generation, recovered: recovered)
            confirmFriendsText(((recovered ?? []) + page).compactMap(\.outgoingClientID),
                               chatKey: chat.preferenceKey, account: current)
            persistLocalTimeline(chat, account: current)
            rebuild()
            startFriendsText(in: chat)
            return true
        } catch {
            guard isCurrent() else { return false }
            let status = (error as? RoomServerError)?.status
            if status == 401 {
                clearAccount()
                errorMessage = String(localized: "Your account session expired. Sign in again to continue.")
            } else if status == 403 {
                denyDirectHistory(chat.id)
                rebuild()
                Task { _ = await refreshFriendsState(current) }
            }
            return false
        }
    }

    private func recoverHistoryGap(chatID: String, groupScope: String?, page: [RoomMessage], cursor: String?,
                                   using service: FriendsTransport, account current: AccountCredentials) async throws -> [RoomMessage]? {
        guard contactState?.mobileHistoryTail == true, cursor != nil, let first = page.first?.id,
              let history = friendsMessageHistory[chatID], let tail = history.latest.last?.id,
              !page.contains(where: { $0.id == tail }) else { return nil }
        let group = groupScope != nil
        let field = group ? "groupId" : "code"
        var after = tail
        var recovered: [RoomMessage] = []
        for _ in 0..<4 {
            guard !Task.isCancelled, account?.token == current.token else { return nil }
            let fields = ["actorCode": current.profile.code, field: chatID, "afterMessageId": after]
            let slice: [RoomMessage]
            let more: Bool
            if group {
                guard let reply = try await historyContinuation(FriendGroupMessage.self, service: service,
                                                         account: current, fields: fields) else { return nil }
                guard reply.historyScope == groupScope else {
                    throw RoomServerError(status: 403, message: String(localized: "The group history changed."))
                }
                guard reply.reset != true, let rows = reply.messages else { return nil }
                let agents = groupDetails[chatID]?.agents ?? []
                slice = rows.map { groupMessage($0, agents: agents, account: current) }
                more = reply.more == true
            } else {
                guard let reply = try await historyContinuation(FriendMessage.self, service: service,
                                                         account: current, fields: fields),
                      reply.reset != true, let rows = reply.messages,
                      let chat = chats.first(where: { $0.id == chatID && $0.kind == .friend }) else { return nil }
                slice = rows.map { friendMessage($0, chat: chat, account: current) }
                more = reply.more == true
            }
            if let overlap = slice.firstIndex(where: { $0.id == first }) {
                recovered += slice[..<overlap]
                return recovered
            }
            guard more, let next = slice.last?.id, next != after else { return nil }
            recovered += slice
            after = next
        }
        return nil
    }

    private func historyContinuation<Message: Decodable & Sendable>(
        _ type: Message.Type, service: FriendsTransport, account current: AccountCredentials, fields: [String: String]
    ) async throws -> RoomMobileHistoryTail<Message>? {
        do {
            return try await service.action(RoomMobileHistoryTail<Message>.self, "mobile-history-tail",
                                            token: current.token, fields: fields)
        } catch let error as RoomServerError where error.status == 401 || error.status == 403 {
            throw error
        } catch {
            return nil
        }
    }

    private func retainFriendsLatest(_ page: [RoomMessage], chatID: String, cursor: String?, generation: Int,
                                     recovered: [RoomMessage]? = nil) {
        var history = friendsMessageHistory[chatID] ?? RoomFriendsMessageHistory()
        let bridged = recovered.map { history.bridge($0, to: page, generation: generation) } ?? false
        if !bridged { history.replaceLatest(page, cursor: cursor, generation: generation) }
        if friendsMessageHistory[chatID] != history { friendsMessageHistory[chatID] = history }
        setTimeline(history.messages, chatID: chatID)
    }

    @discardableResult
    private func setTimeline(_ rows: [RoomMessage], chatID: String) -> Bool {
        let current = messages[chatID]
        let retainedIDs = Dictionary((current ?? []).compactMap { row in row.outgoingClientID.map { (row.id, $0) } },
                                     uniquingKeysWith: { first, _ in first })
        let next = rows.map { row in
            var copy = row
            if copy.outgoingClientID == nil { copy.outgoingClientID = retainedIDs[row.id] }
            return copy
        }
        guard current != next else { return false }
        messages[chatID] = next
        return true
    }

    private func publishChats(_ rows: [RoomChat]) {
        let sorted = rows.sorted {
            let left = $0.time ?? .distantPast, right = $1.time ?? .distantPast
            return left == right ? $0.preferenceKey < $1.preferenceKey : left > right
        }
        if chats != sorted { chats = sorted }
    }

    private func localPartition(_ account: AccountCredentials) -> String {
        Self.fingerprint(account.origin.absoluteString + "\n" + account.profile.code + "\n" + account.token)
    }

    private func queueHistoryWrite(_ operation: @escaping @Sendable (RoomLocalHistory) async -> Void) {
        let previous = historyWrites
        let history = localHistory
        historyWrites = Task {
            await previous?.value
            await operation(history)
        }
    }

    private func saveLocalValue<Value: Encodable & Sendable>(_ value: Value, key: String, account: AccountCredentials) {
        let partition = localPartition(account)
        queueHistoryWrite { history in try? await history.write(value, partition: partition, key: key) }
    }

    private func removeLocalTimeline(_ chatKey: String) {
        guard let account else { return }
        lastCachedTimelines.removeValue(forKey: chatKey)
        if chatKey.hasPrefix("workspace/") { friendsMessageHistory.removeValue(forKey: chatKey) }
        preloadedTimeline.removeValue(forKey: chatKey)
        let partition = localPartition(account)
        queueHistoryWrite { history in try? await history.remove(partition: partition, key: "timeline/" + chatKey) }
    }

    private func localHistoryScope(_ chat: RoomChat) -> String? {
        guard let account, session?.code == account.profile.code, let contactState,
              contactState.auth?.signedIn == true, contactState.profile?.code == account.profile.code else { return nil }
        switch chat.kind {
        case .friend:
            guard deniedDirectHistory[chat.id] == nil else { return nil }
            switch contactState.directMessageAccess(for: chat.id) {
            case .accepted(let version): return "accepted/" + String(version)
            case .mutualFollow: return "mutual"
            case nil: return nil
            }
        case .group:
            guard groupAccess.scope(for: chat.id) != nil, groupSummaries[chat.id]?.membership == "joined" else { return nil }
            return groupSummaries[chat.id]?.historyScope
        case .agent:
            guard !deniedWorkspaceHistory.contains(chat.id) else { return nil }
            if let paired = threadRoutes[chat.id], let transport = source(paired.sourceId),
               let thread = sourceStates[paired.sourceId]?.threads.first(where: { $0.id == paired.value }) {
                return "paired/" + Self.fingerprint(transport.source.deviceToken) + "/" + thread.agentId
            }
            if let relay = accountWorkspaceThreadRoute(chat.id) { return "relay/" + relay.agent.agentID }
            return nil
        }
    }

    private func persistLocalTimeline(_ chat: RoomChat, account current: AccountCredentials) {
        guard account?.token == current.token, let scope = localHistoryScope(chat),
              let rows = messages[chat.id], !rows.isEmpty else { return }
        let cached = RoomCachedTimeline(scope: scope, messages: rows,
                                        olderCursor: friendsMessageHistory[chat.id]?.cursor)
        guard !cached.messages.isEmpty, lastCachedTimelines[chat.preferenceKey] != cached else { return }
        if lastCachedTimelines.count >= 24 { lastCachedTimelines.removeAll() }
        lastCachedTimelines[chat.preferenceKey] = cached
        saveLocalValue(cached, key: "timeline/" + chat.preferenceKey, account: current)
    }

    private func hydrateLocalTimeline(_ chat: RoomChat, account current: AccountCredentials) async {
        guard messages[chat.id] == nil, let scope = localHistoryScope(chat) else { return }
        let span = syncSignposts.beginInterval("Local history restore")
        defer { syncSignposts.endInterval("Local history restore", span) }
        let sessionID = accountSessionID
        let partition = localPartition(current)
        if chat.kind == .agent, sourceHistoryEpochs.keys.contains(where: { chat.id.hasPrefix("workspace/" + $0 + "/") }) {
            await historyWrites?.value
        }
        guard let cached = try? await localHistory.read(RoomCachedTimeline.self, partition: partition,
                                                         key: "timeline/" + chat.preferenceKey),
              !Task.isCancelled, accountSessionID == sessionID, account?.token == current.token,
              messages[chat.id] == nil, localHistoryScope(chat) == scope, cached.scope == scope else { return }
        var history = RoomFriendsMessageHistory()
        history.restoreCache(cached)
        friendsMessageHistory[chat.id] = history
        renderedAgentReadTails.removeValue(forKey: chat.id)
        setTimeline(cached.messages, chatID: chat.id)
        lastCachedTimelines[chat.preferenceKey] = cached
        rebuild()
    }

    private func restoreLocalPresentation(_ current: AccountCredentials, sessionID: UUID) async {
        if let saved = try? await localHistory.read(CachedAgentDirectory.self, partition: localPartition(current), key: "agent-directory"),
           !Task.isCancelled, accountSessionID == sessionID, !loadedDirectory,
           saved.revision == contactState?.mobileCatalogRevision {
            lastCachedAgents = saved
            cachedWorkspaceAgents = saved.agents.filter { agent in
                !retiredSourceIds.contains { agent.id.hasPrefix($0 + "/") }
            }
            rebuild()
        }
        let recent = chats.lazy.filter { $0.kind != .agent && $0.time != nil }.prefix(8)
        for chat in Array(recent) {
            guard !Task.isCancelled, accountSessionID == sessionID else { return }
            await hydrateLocalTimeline(chat, account: current)
        }
    }

    private func scheduleHistoryPreload(_ current: AccountCredentials) {
        guard preloadTask == nil else { return }
        let recent = chats.compactMap { chat -> (RoomChat, String)? in
            let latest: String?
            switch chat.kind {
            case .friend: latest = friendPreviews[chat.id]?.id
            case .group: latest = groupPreviews[chat.id]?.id
            case .agent: return nil
            }
            guard let latest, messages[chat.id]?.last?.id != latest, preloadedTimeline[chat.preferenceKey] != latest else { return nil }
            return (chat, latest)
        }.prefix(4)
        guard !recent.isEmpty else { return }
        let sessionID = accountSessionID
        preloadTask = Task {
            defer { if accountSessionID == sessionID { preloadTask = nil } }
            for (chat, latest) in recent {
                guard !Task.isCancelled, accountSessionID == sessionID else { return }
                guard friendLoads[chat.id] == nil, groupLoads[chat.id] == nil else { continue }
                await hydrateLocalTimeline(chat, account: current)
                guard !Task.isCancelled, accountSessionID == sessionID,
                      friendLoads[chat.id] == nil, groupLoads[chat.id] == nil, messages[chat.id]?.last?.id != latest else { continue }
                preloadedTimeline[chat.preferenceKey] = latest
                let loaded = await readMessages(chat, account: current, previewOnly: true)
                if !loaded, accountSessionID == sessionID {
                    preloadedTimeline.removeValue(forKey: chat.preferenceKey)
                }
            }
        }
    }

    func friendsReadTailID(in chat: RoomChat) -> String? {
        guard canObserveFriendsRead(chat), let history = friendsMessageHistory[chat.id],
              history.generation == friendsTimelineGeneration, let tail = history.latest.last?.id,
              messages[chat.id]?.last?.id == tail else { return nil }
        return tail
    }

    func hasFreshReadTimeline(in chat: RoomChat) -> Bool {
        guard messages[chat.id] != nil else { return false }
        if chat.kind != .agent { return friendsMessageHistory[chat.id]?.generation == friendsTimelineGeneration }
        if chat.id.hasPrefix("shared/") { return sharedCards[chat.id]?.canRead == true }
        return friendsMessageHistory[chat.id]?.generation == 0
    }

    func friendsHistoryContext(in chat: RoomChat) -> RoomFriendsHistoryContext? {
        guard let history = friendsMessageHistory[chat.id] else { return nil }
        let scope = chat.kind == .agent ? localHistoryScope(chat).map(RoomFriendsHistoryContext.Scope.workspace)
            : friendsConversationScope(in: chat)
        guard let scope else { return nil }
        return history.context(chatID: chat.id, sessionID: accountSessionID, scope: scope)
    }

    private func friendsConversationScope(in chat: RoomChat) -> RoomFriendsHistoryContext.Scope? {
        guard let session, session.code == account?.profile.code else { return nil }
        switch chat.kind {
        case .friend:
            guard friends.contains(where: { $0.id == chat.id }) else { return nil }
            if let relationship = contactState?.relationships?.first(where: { $0.person.code == chat.id && $0.state == "accepted" }) {
                return .accepted(version: relationship.version)
            }
            return contactState?.socialContacts?.contains(where: { $0.person.code == chat.id && $0.canMessage }) == true
                ? .mutualContact : nil
        case .group:
            guard let joined = groupAccess.scope(for: chat.id), groupDetails[chat.id]?.room.membership == "joined" else { return nil }
            return .group(joined)
        case .agent: return nil
        }
    }

    func canStageForward(to chat: RoomChat) -> Bool {
        switch chat.kind {
        case .friend:
            friendsConversationScope(in: chat) != nil
        case .group:
            session != nil && groupSummaries[chat.id]?.membership == "joined" && groupAccess.scope(for: chat.id) != nil
        case .agent:
            false
        }
    }

    private func friendsMessagePage(before messageID: String, in chat: RoomChat, account current: AccountCredentials)
        async throws -> (messages: [RoomMessage], cursor: String?) {
        let service = FriendsTransport(http: http, origin: current.origin)
        let conversation = chat.kind == .group ? "groupId" : "code"
        let fields = ["actorCode": current.profile.code, "beforeMessageId": messageID, conversation: chat.id]
        let flags = contactState?.messageReceiptVersion == 1 ? ["includeOutgoingReceipts": true] : [:]
        if chat.kind == .group {
            let result = try await service.action(FriendMessageHistoryPage<FriendGroupMessage>.self,
                                                  "message-history", token: current.token, fields: fields, flags: flags)
            let agents = groupDetails[chat.id]?.agents ?? []
            return (result.messages.map { groupMessage($0, agents: agents, account: current) }, result.historyCursor)
        }
        let result = try await service.action(FriendMessageHistoryPage<FriendMessage>.self,
                                              "message-history", token: current.token, fields: fields, flags: flags)
        return (result.messages.map { friendMessage($0, chat: chat, account: current) }, result.historyCursor)
    }

    func loadOlderFriendsMessages(in chat: RoomChat, context: RoomFriendsHistoryContext) async throws {
        guard !Task.isCancelled, let current = account, friendsHistoryContext(in: chat) == context else { throw CancellationError() }
        if chat.kind == .agent {
            try await loadOlderWorkspaceMessages(chat, context: context, account: current)
            return
        }
        do {
            let (page, cursor) = try await friendsMessagePage(before: context.cursor, in: chat, account: current)
            guard !Task.isCancelled, account?.token == current.token, friendsHistoryContext(in: chat) == context,
                  var history = friendsMessageHistory[chat.id] else { throw CancellationError() }
            guard history.prepend(page, before: context.cursor, cursor: cursor) else {
                throw RoomServerError(status: 0, message: String(localized: "The older messages could not be verified."))
            }
            friendsMessageHistory[chat.id] = history
            // Keep any independently acknowledged sends and keep the read marker bound to the latest response.
            messages[chat.id, default: []].insert(contentsOf: page, at: 0)
            confirmFriendsText(page.compactMap(\.outgoingClientID), chatKey: chat.preferenceKey, account: current)
            persistLocalTimeline(chat, account: current)
            startFriendsText(in: chat)
        } catch {
            guard !Task.isCancelled, accountSessionID == context.sessionID, account?.token == current.token,
                  chat.kind == .group ? groupAccess.permits(chat.id, scope: context.groupScope)
                                      : friendsHistoryContext(in: chat) == context else { throw CancellationError() }
            let status = (error as? RoomServerError)?.status
            if status == 401 {
                clearAccount()
                errorMessage = String(localized: "Your account session expired. Sign in again to continue.")
            } else if status == 403 || status == 409 {
                if chat.kind == .group { invalidateGroup(chat.id) }
                else { denyDirectHistory(chat.id) }
                rebuild()
                _ = await refreshFriendsState(current)
            }
            throw error
        }
    }

    private func loadOlderWorkspaceMessages(_ chat: RoomChat, context: RoomFriendsHistoryContext,
                                            account current: AccountCredentials) async throws {
        guard context.cursor.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil else { throw CancellationError() }
        let relay = accountWorkspaceThreadRoute(chat.id)
        let thread: SourceState.Thread
        if let paired = threadRoutes[chat.id], let transport = source(paired.sourceId),
           onlineSources.contains(paired.sourceId) || relay == nil {
            let epoch = sourceHistoryEpochs[paired.sourceId]
            do {
                let reply = try await transport.call(SourceThread.self, "threads/\(paired.value)/history/\(context.cursor)")
                guard isCurrentSource(transport), sourceHistoryEpochs[paired.sourceId] == epoch,
                      let returned = reply.thread, returned.id == paired.value else { throw CancellationError() }
                thread = returned
            } catch let error as RoomServerError where error.status == 401 || error.status == 403 {
                if !Task.isCancelled, isCurrentSource(transport), sourceHistoryEpochs[paired.sourceId] == epoch {
                    discardSourceState(paired.sourceId)
                    rebuild()
                }
                throw error
            } catch let error as RoomServerError where error.status == 404 {
                if !Task.isCancelled, isCurrentSource(transport), sourceHistoryEpochs[paired.sourceId] == epoch {
                    Task { await loadMessages(chat: chat) }
                }
                throw error
            }
        } else if let relay {
            do {
                thread = try await accountWorkspaceThread(.history(threadID: relay.threadID, before: context.cursor, clientID: UUID().uuidString),
                                                          route: relay.agent, account: current)
            } catch let error as RoomServerError where error.status == 401 || error.status == 403 {
                if !Task.isCancelled, account?.token == current.token, friendsHistoryContext(in: chat) == context {
                    handleWorkspaceHistoryDenial(error.status, chatID: chat.id)
                }
                throw error
            }
        } else {
            throw CancellationError()
        }
        guard !Task.isCancelled, account?.token == current.token, friendsHistoryContext(in: chat) == context,
              var history = friendsMessageHistory[chat.id] else { throw CancellationError() }
        let page = workspaceMessages(thread, outgoingClientID: nil)
        guard history.prepend(page, before: context.cursor, cursor: thread.historyCursor) else {
            throw RoomServerError(status: 0, message: String(localized: "The older messages could not be verified."))
        }
        friendsMessageHistory[chat.id] = history
        setTimeline(history.messages, chatID: chat.id)
        persistLocalTimeline(chat, account: current)
    }

    func observeFriendsRead(_ chat: RoomChat, messageId: String, sessionID: UUID, reportFailure: Bool = false) async {
        guard !Task.isCancelled, sessionID == accountSessionID, let current = account,
              session?.code == current.profile.code, canObserveFriendsRead(chat),
              friendsReadTailID(in: chat) == messageId else { return }
        if !supportsPrivateReadPositions {
            guard friendRead[chat.id] != messageId else { return }
            friendRead[chat.id] = messageId
            try? RoomKeychain.save(friendRead, key: "friend-read")
            rebuild()
            return
        }
        guard confirmedFriendsRead[chat.id] != messageId,
              chat.kind != .friend || friendPreviews[chat.id]?.readMessageId != messageId else { return }
        let request = UUID()
        let groupScope = groupAccess.scope(for: chat.id)
        pendingFriendsRead[chat.id] = request
        defer {
            if pendingFriendsRead[chat.id] == request { pendingFriendsRead.removeValue(forKey: chat.id) }
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        let scope = chat.kind == .group ? "groupId" : "code"
        let result: PrivateReadPosition
        do {
            result = try await service.action(PrivateReadPosition.self, "read-position", token: current.token,
                fields: ["actorCode": current.profile.code, scope: chat.id, "messageId": messageId])
        } catch {
            if chat.kind == .group, (error as? RoomServerError)?.status == 403, !Task.isCancelled,
               sessionID == accountSessionID, account?.token == current.token, pendingFriendsRead[chat.id] == request,
               groupAccess.permits(chat.id, scope: groupScope) {
                invalidateGroup(chat.id)
                rebuild()
                _ = await refreshFriendsState(current)
            }
            if reportFailure, !Task.isCancelled, accountSessionID == sessionID {
                errorMessage = error.localizedDescription
            }
            return
        }
        guard let confirmedMessageID = result.messageId, !Task.isCancelled,
              sessionID == accountSessionID, account?.token == current.token, pendingFriendsRead[chat.id] == request,
              chat.kind != .group || groupAccess.permits(chat.id, scope: groupScope), canObserveFriendsRead(chat) else { return }
        if contactState?.friendInbox != nil {
            // The receipt confirms only the cursor. A newer incoming message may already be unread.
            confirmedFriendsRead[chat.id] = messageId
            await refreshFriendsState(current)
        } else {
            confirmedFriendsRead[chat.id] = confirmedMessageID
            rebuild()
        }
    }

    func canObserveFriendsRead(_ chat: RoomChat) -> Bool {
        switch chat.kind {
        case .friend: friends.contains { $0.id == chat.id }
        case .group:
            supportsGroupReadPositions && groupAccess.scope(for: chat.id) != nil
                && groupDetails[chat.id]?.room.membership == "joined"
        case .agent: false
        }
    }

    @discardableResult
    private func loadGroupMessages(
        _ id: String, account current: AccountCredentials, notification: UUID? = nil, previewOnly: Bool = false
    ) async -> Bool {
        let scope = groupAccess.scope(for: id)
        guard notification != nil || scope != nil else { return false }
        let request = GroupLoad(notification: notification)
        let sessionID = accountSessionID
        let generation = friendsTimelineGeneration
        groupLoads[id] = request
        defer {
            if groupLoads[id] == request { groupLoads.removeValue(forKey: id) }
        }
        do {
            let service = FriendsTransport(http: http, origin: current.origin)
            let flags = contactState?.outgoingMessageReceipts == true ? ["includeOutgoingReceipts": true] : [:]
            let detail = try await service.action(FriendGroupDetail.self, "group-view", token: current.token,
                fields: ["groupId": id, "actorCode": current.profile.code], flags: flags)
            guard isCurrentGroupLoad(id, request: request, sessionID: sessionID, token: current.token, scope: scope) else { return false }
            guard detail.room.id == id, detail.room.membership == "joined" else {
                invalidateGroup(id)
                rebuild()
                return false
            }
            guard notification != nil || friendsTimelineGeneration == generation else { return false }
            if notification != nil && groupAccess.scope(for: id) == nil {
                if let previous = groupOutsideDirectory, previous != id { invalidateGroup(previous) }
                groupOutsideDirectory = id
                groupAccess.verifyJoined(id)
                groupSummaries[id] = detail.room
            }
            if let scope = detail.room.historyScope, groupSummaries[id]?.historyScope != scope {
                discardGroupHistory(id)
                groupSummaries[id] = detail.room
            }
            let page = detail.messages.map { groupMessage($0, agents: detail.agents, account: current) }
            let recovered: [RoomMessage]?
            if let historyScope = detail.room.historyScope {
                recovered = try await recoverHistoryGap(chatID: id, groupScope: historyScope, page: page,
                                                     cursor: detail.historyCursor, using: service, account: current)
                guard isCurrentGroupLoad(id, request: request, sessionID: sessionID, token: current.token, scope: scope),
                      notification != nil || friendsTimelineGeneration == generation else { return false }
            } else {
                recovered = nil
            }
            groupDetails[id] = detail
            retainFriendsLatest(page, chatID: id, cursor: detail.historyCursor, generation: friendsTimelineGeneration, recovered: recovered)
            if let chat = chats.first(where: { $0.id == id && $0.kind == .group }) {
                persistLocalTimeline(chat, account: current)
                if !previewOnly {
                    confirmFriendsText(((recovered ?? []) + page).compactMap(\.outgoingClientID),
                                       chatKey: chat.preferenceKey, account: current)
                    startFriendsText(in: chat)
                }
            }
            rebuild()
            return true
        } catch {
            let status = (error as? RoomServerError)?.status
            if isCurrentGroupLoad(id, request: request, sessionID: sessionID, token: current.token, scope: scope) {
                if status == 401 {
                    clearAccount()
                    errorMessage = String(localized: "Your account session expired. Sign in again to continue.")
                } else if status == 403 {
                    invalidateGroup(id)
                    rebuild()
                }
                if let notification, openingNotice == notification { errorMessage = error.localizedDescription }
            }
            return false
        }
    }

    private func isCurrentGroupLoad(_ id: String, request: GroupLoad, sessionID: UUID, token: String, scope: UUID?) -> Bool {
        guard !Task.isCancelled, accountSessionID == sessionID, account?.token == token, groupLoads[id] == request else { return false }
        if let notification = request.notification { return openingNotice == notification }
        return groupAccess.permits(id, scope: scope)
    }

    func friendImageScope(in chat: RoomChat) -> RoomFriendImageScope? {
        guard chat.kind == .friend, let session, session.code == account?.profile.code,
              acceptedFriends.contains(where: { $0.id == chat.id }),
              let relationship = contactState?.relationships?.first(where: { $0.person.code == chat.id && $0.state == "accepted" }) else { return nil }
        return RoomFriendImageScope(sessionID: accountSessionID, peer: chat.id, relationshipVersion: relationship.version)
    }

    func friendReactionContext(in chat: RoomChat) -> RoomFriendReactionContext? {
        guard supportsFriendReactions else { return nil }
        return reactionConversationContext(in: chat)
    }

    private func reactionConversationContext(in chat: RoomChat) -> RoomFriendReactionContext? {
        guard let session, let scope = friendsConversationScope(in: chat) else { return nil }
        let destination: RoomFriendReactionDestination
        let groupScope: UUID?
        switch scope {
        case .accepted(let version):
            destination = .direct(peer: chat.id, acceptedVersion: version)
            groupScope = nil
        case .mutualContact:
            destination = .direct(peer: chat.id, acceptedVersion: nil)
            groupScope = nil
        case .group(let joined):
            destination = .group(id: chat.id)
            groupScope = joined
        case .workspace:
            return nil
        }
        return RoomFriendReactionContext(sessionID: accountSessionID, actorCode: session.code,
                                         destination: destination, groupScope: groupScope)
    }

    func canReact(to messageID: String) -> Bool {
        UUID(uuidString: messageID)?.uuidString.lowercased() == messageID
    }

    func hasUnconfirmedFriendReaction(_ messageID: String, in context: RoomFriendReactionContext) -> Bool {
        guard let current = account, context.sessionID == accountSessionID else { return false }
        let receipt = receipts[reactionReceiptKey(messageID, context)]
        return receipt?.reaction?.actorCode == context.actorCode
            && receipt?.reaction?.destination == context.destination
            && receipt?.reaction?.messageID == messageID
            && receipt?.fingerprint == reactionReceiptBinding(current)
    }

    func updateFriendReaction(_ choice: RoomFriendReactionChoice, to messageID: String,
                              in chat: RoomChat, context: RoomFriendReactionContext) async {
        guard !Task.isCancelled, let current = account, friendReactionContext(in: chat) == context,
              canReact(to: messageID), messages[chat.id]?.contains(where: { $0.id == messageID }) == true else { return }
        let key = reactionReceiptKey(messageID, context)
        guard friendReactionWrites.insert(key).inserted else { return }
        let binding = reactionReceiptBinding(current)
        defer {
            if accountSessionID == context.sessionID { friendReactionWrites.remove(key) }
        }

        let saved = receipts[key]
        let intent: RoomFriendReactionIntent
        let clientID: String
        if hasUnconfirmedFriendReaction(messageID, in: context), let saved, let reaction = saved.reaction {
            guard choice == .retry else { return }
            intent = reaction
            clientID = saved.requestId
        } else {
            let emoji: RoomFriendReactionEmoji?
            switch choice {
            case .select(let value): emoji = value
            case .remove: emoji = nil
            case .retry: return
            }
            intent = RoomFriendReactionIntent(actorCode: context.actorCode, destination: context.destination,
                                              messageID: messageID, emoji: emoji)
            clientID = UUID().uuidString.lowercased()
            var next = receipts
            next[key] = Receipt(fingerprint: binding, requestId: clientID, reaction: intent)
            do {
                // Persist the exact selection before dispatch so an uncertain result can be replayed.
                try RoomKeychain.save(next, key: "receipts")
                receipts = next
            } catch {
                errorMessage = error.localizedDescription
                return
            }
        }

        do {
            let service = FriendsTransport(http: http, origin: current.origin)
            try await service.react(intent, account: current, clientID: clientID)
        } catch {
            guard accountSessionID == context.sessionID, receipts[key]?.requestId == clientID else { return }
            let failure = error as? RoomServerError
            let recovery = RoomFriendReactionFailure(status: failure?.status, code: failure?.code)
            guard recovery != .retry else { return }
            finishReceipt(key)
            recoverFromReactionFailure(recovery, in: chat, account: current, context: context, message: error.localizedDescription)
            return
        }
        guard accountSessionID == context.sessionID, receipts[key]?.requestId == clientID else { return }
        finishReceipt(key)
        guard !Task.isCancelled, friendReactionContext(in: chat) == context else { return }
        await refreshFriendReaction(messageID, in: chat, account: current, context: context)
    }

    private func refreshFriendReaction(_ messageID: String, in chat: RoomChat, account current: AccountCredentials,
                                       context: RoomFriendReactionContext) async {
        guard let anchor = friendsMessageHistory[chat.id]?.reactionReadAnchor(for: messageID) else {
            await loadMessages(chat: chat)
            return
        }
        do {
            // The latest page leaves already loaded older rows intact. Read this row through its visible successor.
            let (page, _) = try await friendsMessagePage(before: anchor, in: chat, account: current)
            guard !Task.isCancelled, friendReactionContext(in: chat) == context,
                  let fresh = page.first(where: { $0.id == messageID }),
                  let index = messages[chat.id]?.firstIndex(where: { $0.id == messageID }),
                  var history = friendsMessageHistory[chat.id],
                  history.replaceOlderReactions(fresh.friendReactions, for: messageID) else { return }
            friendsMessageHistory[chat.id] = history
            messages[chat.id]?[index].friendReactions = fresh.friendReactions
        } catch {
            let failure = error as? RoomServerError
            let recovery = RoomFriendReactionFailure(status: failure?.status, code: failure?.code)
            recoverFromReactionFailure(recovery, in: chat, account: current, context: context)
        }
    }

    private func recoverFromReactionFailure(_ recovery: RoomFriendReactionFailure, in chat: RoomChat,
                                            account current: AccountCredentials, context: RoomFriendReactionContext,
                                            message: String? = nil) {
        guard accountSessionID == context.sessionID, account?.token == current.token else { return }
        let currentConversation = reactionConversationContext(in: chat) == context
        switch recovery {
        case .retry: return
        case .expireAccount:
            clearAccount()
            errorMessage = String(localized: "Your account session expired. Sign in again to continue.")
            return
        case .invalidateConversation:
            guard currentConversation else { return }
            if chat.kind == .group { invalidateGroup(chat.id) }
            else { denyDirectHistory(chat.id) }
            rebuild()
        case .refreshAccount, .report: break
        }
        if currentConversation, !Task.isCancelled, let message { errorMessage = message }
        if recovery == .invalidateConversation || recovery == .refreshAccount {
            // Clearing the conversation or showing a notice can end its view task.
            // The account refresh belongs to the still-current session.
            Task { [weak self] in
                guard let self, self.accountSessionID == context.sessionID, self.account?.token == current.token else { return }
                _ = await self.refreshFriendsState(current)
            }
        }
    }

    private func reactionReceiptKey(_ messageID: String, _ context: RoomFriendReactionContext) -> String {
        "friend-reaction/\(context.destination.action)/\(messageID)"
    }

    private func reactionReceiptBinding(_ account: AccountCredentials) -> String {
        Self.fingerprint(account.origin.absoluteString + "\n" + account.token)
    }

    func friendMediaScope(in chat: RoomChat) -> RoomFriendsHistoryContext.Scope? {
        guard contactState?.friendMediaVersion == 1, let scope = friendsConversationScope(in: chat) else { return nil }
        if chat.kind == .friend, case .accepted = scope { return scope }
        return chat.kind == .group ? scope : nil
    }

    func previewFriendMedia(_ file: RoomFriendMediaFile, messageID: String, chat: RoomChat) async throws -> URL {
        struct Chunk: Decodable, Sendable {
            let file: RoomFriendMediaFile
            let offset: Int
            let base64: String
        }
        guard let current = account, let scope = friendMediaScope(in: chat), file.isSupported else { throw CancellationError() }
        let sessionID = accountSessionID
        func requireAccess() throws {
            try Task.checkCancellation()
            guard accountSessionID == sessionID, account?.token == current.token, friendMediaScope(in: chat) == scope,
                  messages[chat.id]?.contains(where: { $0.id == messageID && $0.friendMedia?.contains(file) == true }) == true
            else { throw CancellationError() }
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        let key = chat.kind == .group ? "groupId" : "code"
        let fields = ["actorCode": current.profile.code, key: chat.id, "id": file.id, "messageId": messageID]
        let directory = FileManager.default.temporaryDirectory.appending(path: "FriendMedia-" + UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.protectionKey: FileProtectionType.complete])
        var opened = false
        defer { if !opened { try? FileManager.default.removeItem(at: directory) } }
        let destination = directory.appending(component: file.name)
        guard FileManager.default.createFile(atPath: destination.path, contents: nil) else {
            throw CocoaError(.fileWriteUnknown)
        }
        let output = try FileHandle(forWritingTo: destination)
        defer { try? output.close() }
        var hash = SHA256()
        for offset in stride(from: 0, to: file.bytes, by: RoomFriendMediaFile.chunkBytes) {
            try requireAccess()
            let chunk = try await service.action(Chunk.self, "media-read", token: current.token,
                                                  fields: fields, numbers: ["offset": offset], maximumResponseBytes: 80_000)
            try requireAccess()
            guard chunk.file == file, chunk.offset == offset, let data = Data(base64Encoded: chunk.base64),
                  data.count == min(RoomFriendMediaFile.chunkBytes, file.bytes - offset) else {
                throw CocoaError(.fileReadCorruptFile)
            }
            try output.write(contentsOf: data)
            hash.update(data: data)
        }
        guard hash.finalize().map({ String(format: "%02x", $0) }).joined() == file.sha256 else {
            throw CocoaError(.fileReadCorruptFile)
        }
        opened = true
        return destination
    }

    func canSendFriendImage(in chat: RoomChat, scope: RoomFriendImageScope) -> Bool {
        supportsFriendImageWrites && friendImageScope(in: chat) == scope && friendImageEligibility[chat.id] == scope
    }

    func pendingPhoto(in chat: RoomChat, scope: RoomFriendImageScope) -> RoomFriendImageSend? {
        guard let item = pendingPhotos[chat.id], item.scope == scope, friendImageScope(in: chat) == scope else { return nil }
        return item.request
    }

    func retainPendingPhoto(_ request: RoomFriendImageSend, in chat: RoomChat, scope: RoomFriendImageScope) {
        guard friendImageScope(in: chat) == scope else { return }
        pendingPhotos[chat.id] = (scope, request)
    }

    func finishPendingPhoto(_ id: String, in chat: RoomChat) {
        if pendingPhotos[chat.id]?.request.clientID == id { pendingPhotos.removeValue(forKey: chat.id) }
    }

    func sendFriendImage(_ upload: RoomFriendImageSend, chat: RoomChat, scope: RoomFriendImageScope) async throws {
        try Task.checkCancellation()
        guard let current = account, friendImageScope(in: chat) == scope else { throw CancellationError() }
        guard canSendFriendImage(in: chat, scope: scope) else {
            throw RoomServerError(status: 403, message: String(localized: "Photo sending is unavailable on this server."))
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        let receiptRequired = contactState?.messageReceiptVersion == 1
        var fields = ["clientId": upload.clientID, "caption": upload.caption, "base64": upload.photo.jpeg.base64EncodedString()]
        fields["replyTo"] = upload.replyTo
        do {
            let result = try await service.directImage(SentMessage.self, "send-direct-image", account: current,
                                                       peer: scope.peer, fields: fields,
                                                       numbers: receiptRequired ? ["receiptVersion": 1] : [:])
            try Task.checkCancellation()
            guard friendImageScope(in: chat) == scope else { throw CancellationError() }
            guard result.confirms(upload.clientID, messageID: result.message.id, required: receiptRequired),
                  result.message.image?.isSupported == true, result.message.from == current.profile.code,
                  UUID(uuidString: result.message.id)?.uuidString.lowercased() == result.message.id else { throw RoomFriendPhoto.unreadable }
            friendLoads.removeValue(forKey: chat.id)
            var message = friendMessage(result.message, chat: chat, account: current)
            message.outgoingClientID = upload.clientID
            if messages[chat.id]?.contains(where: { $0.id == message.id }) != true {
                messages[chat.id, default: []].append(message)
            }
            rebuild()
        } catch {
            if friendImageEligibility[chat.id] == scope, let status = (error as? RoomServerError)?.status, status == 403 || status == 404 {
                friendImageEligibility.removeValue(forKey: chat.id)
            }
            await reviewFriendImageAccess(error, account: current, scope: scope)
            throw error
        }
    }

    func readFriendImage(_ message: RoomMessage, chat: RoomChat, scope: RoomFriendImageScope) async throws -> RoomFriendPhoto {
        try Task.checkCancellation()
        guard let current = account, friendImageScope(in: chat) == scope else { throw CancellationError() }
        guard let expected = message.friendImage, expected.isSupported,
              messages[chat.id]?.contains(where: { $0.id == message.id && $0.friendImage == expected }) == true else {
            throw RoomFriendPhoto.unreadable
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        do {
            let result = try await service.directImage(RoomFriendImageRead.self, "read-direct-image", account: current,
                                                       peer: scope.peer, fields: ["messageId": message.id])
            try Task.checkCancellation()
            guard friendImageScope(in: chat) == scope else { throw CancellationError() }
            let latest = try await service.state(current.token)
            try Task.checkCancellation()
            guard friendImageScope(in: chat) == scope,
                  messages[chat.id]?.contains(where: { $0.id == message.id && $0.friendImage == expected }) == true else {
                throw CancellationError()
            }
            guard latest.auth?.signedIn == true, latest.profile?.code == current.profile.code else {
                throw RoomServerError(status: 401, message: String(localized: "Photo unavailable"))
            }
            // Keep the verification response local so reordered account reads cannot overwrite the shared projection.
            guard latest.relationships?.contains(where: {
                $0.person.code == scope.peer && $0.state == "accepted" && $0.version == scope.relationshipVersion
            }) == true else {
                throw RoomServerError(status: 404, message: String(localized: "Photo unavailable"))
            }
            return try result.photo(matching: expected)
        } catch {
            await reviewFriendImageAccess(error, account: current, scope: scope)
            throw error
        }
    }

    private func reviewFriendImageAccess(_ error: Error, account current: AccountCredentials, scope: RoomFriendImageScope) async {
        guard !Task.isCancelled, accountSessionID == scope.sessionID, let status = (error as? RoomServerError)?.status else { return }
        if status == 401 {
            clearAccount()
            errorMessage = "Your account session expired. Sign in again to continue."
        } else if status == 403 || status == 404 {
            await refreshFriends(current)
        }
    }

    func ownedTextAttachmentScope(in chat: RoomChat) -> RoomOwnedTextAttachmentScope? {
        guard chat.kind == .agent, let route = threadRoutes[chat.id],
              chat.id == "workspace/" + route.sourceId + "/" + route.value,
              let transport = source(route.sourceId), session?.code == transport.account.profile.code else { return nil }
        return .init(sessionID: accountSessionID, sourceID: route.sourceId, sourceURL: transport.source.url,
                     deviceDigest: Self.fingerprint(transport.source.deviceToken), threadID: route.value)
    }

    func canSendOwnedTextAttachments(in chat: RoomChat, scope: RoomOwnedTextAttachmentScope) -> Bool {
        ownedTextAttachmentScope(in: chat) == scope && onlineSources.contains(scope.sourceID)
            && sourceStates[scope.sourceID]?.textAttachments == true
    }

    func agentExcerptOrigin(chat: RoomChat, message: RoomMessage) -> RoomAgentExcerptOrigin? {
        guard contactState?.agentExcerptDrafts == true, let source = ownedTextAttachmentScope(in: chat),
              onlineSources.contains(source.sourceID), let agentID = message.ownedAgentReplyID, !message.isMine,
              message.text.utf8.count <= RoomAgentExcerptDraft.maximumSourceBytes,
              !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              messages[chat.id]?.contains(message) == true else { return nil }
        return .init(sessionID: source.sessionID, sourceID: source.sourceID, sourceURL: source.sourceURL,
                     deviceDigest: source.deviceDigest, threadID: source.threadID, agentID: agentID,
                     messageID: message.id, contentDigest: Self.fingerprint(message.text))
    }

    func isCurrentAgentExcerptOrigin(_ origin: RoomAgentExcerptOrigin) -> Bool {
        currentAgentExcerptOrigin(origin) == origin
    }

    private func currentAgentExcerptOrigin(_ origin: RoomAgentExcerptOrigin) -> RoomAgentExcerptOrigin? {
        guard origin.sessionID == accountSessionID, let chat = chats.first(where: { $0.id == origin.chatID }),
              let message = messages[chat.id]?.first(where: { $0.id == origin.messageID }) else { return nil }
        return agentExcerptOrigin(chat: chat, message: message)
    }

    var agentExcerptOptions: [RoomAgentExcerptOption] {
        guard contactState?.agentExcerptDrafts == true else { return [] }
        return (contactState?.receivedConversations?.invitations ?? []).compactMap { invitation in
            guard let target = agentExcerptTarget(invitation), receipts["message/" + target.chatID] == nil else { return nil }
            let ownerName = acceptedFriends.first { $0.id == target.ownerCode }?.name ?? invitation.owner.name
            return RoomAgentExcerptOption(target: target, agentName: invitation.agent.name, ownerName: ownerName)
        }
    }

    private func agentExcerptTarget(_ invitation: RoomReceivedAgentInvitation) -> RoomAgentExcerptTarget? {
        guard let current = account, session?.code == current.profile.code,
              contactState?.profile?.code == current.profile.code, contactState?.auth?.signedIn == true,
              invitation.status == .accepted, let conversationID = invitation.conversationId,
              let expiresAt = invitation.expiresAt,
              min(expiresAt, invitation.shareExpiresAt ?? expiresAt) > Date(),
              let url = invitation.url, let token = Self.serviceLink(url, origin: current.origin, field: "card"),
              let existing = sharedCards["shared/" + conversationID], existing.canRead,
              existing.card.conversationId == conversationID, existing.card.token == token,
              sharedAccess["shared/" + conversationID].map({ $0 == "allowed" }) != false,
              case .accepted(let version) = contactState?.directMessageAccess(for: invitation.owner.code) else { return nil }
        return .init(cardID: invitation.id, cardDigest: Self.fingerprint(token), ownerCode: invitation.owner.code,
                     conversationID: conversationID, relationshipVersion: version, expiresAt: expiresAt,
                     shareExpiresAt: invitation.shareExpiresAt)
    }

    func isCurrentAgentExcerptRoute(_ route: RoomAgentExcerptRoute) -> Bool {
        guard rejectedAgentExcerpt != route.id,
              let invitation = contactState?.receivedConversations?.invitations.first(where: { $0.id == route.target.cardID }) else { return false }
        return route.matches(origin: currentAgentExcerptOrigin(route.origin), target: agentExcerptTarget(invitation))
    }

    func verifyAgentExcerptRoute(_ route: RoomAgentExcerptRoute) async throws {
        let target = route.target
        let origin = route.origin
        let changed = RoomServerError(status: 403, message: String(localized: "This excerpt or Agent conversation is no longer available."))
        do {
            guard isCurrentAgentExcerptRoute(route), let account,
                  let card = sharedCards[target.chatID]?.card else { throw changed }
            let service = FriendsTransport(http: http, origin: account.origin)
            try await route.verify(destination: {
                async let friends = service.state(account.token)
                let guest = try await viewSharedCard(card, account: account)
                let state = try await friends
                guard state.agentExcerptDrafts == true, state.auth?.signedIn == true, state.profile?.code == account.profile.code,
                      state.directMessageAccess(for: target.ownerCode) == .accepted(version: target.relationshipVersion),
                      guest.conversation.id == target.conversationID, guest.access == "allowed", guest.shareExpired != true,
                      guest.expiresAt == target.expiresAt else { throw changed }
            }, source: {
                // Check paired-device access after the Friends reads finish.
                guard isCurrentAgentExcerptRoute(route), let source = source(origin.sourceID) else { throw changed }
                let reply = try await source.call(SourceThread.self, "threads/\(origin.threadID)")
                guard isCurrentAgentExcerptRoute(route), isCurrentSource(source),
                      reply.thread?.id == origin.threadID, reply.thread?.agentId == origin.agentID,
                      reply.thread?.messages?.contains(where: {
                          $0.id == origin.messageID && $0.role == "assistant" && Self.fingerprint($0.text) == origin.contentDigest
                      }) == true else { throw changed }
            })
        } catch let error as RoomServerError where [401, 403, 404, 409].contains(error.status) {
            if accountSessionID == origin.sessionID, !Task.isCancelled { rejectedAgentExcerpt = route.id }
            throw changed
        }
    }

    func pendingTextAttachmentDraft(in chat: RoomChat, scope: RoomOwnedTextAttachmentScope) -> RoomOwnedTextAttachmentDraft? {
        guard let item = pendingTextAttachments[chat.id], item.scope == scope,
              ownedTextAttachmentScope(in: chat) == scope else { return nil }
        return item.draft
    }

    func retainPendingTextAttachments(_ draft: RoomOwnedTextAttachmentDraft, in chat: RoomChat, scope: RoomOwnedTextAttachmentScope) {
        guard draft.pending != nil, ownedTextAttachmentScope(in: chat) == scope else { return }
        pendingTextAttachments[chat.id] = (scope, draft)
    }

    func finishPendingTextAttachments(_ id: String, in chat: RoomChat) {
        if pendingTextAttachments[chat.id]?.draft.pending?.clientId == id { pendingTextAttachments.removeValue(forKey: chat.id) }
    }

    func sendOwnedTextAttachments(_ request: RoomOwnedTextAttachmentSend, chat: RoomChat,
                                  scope: RoomOwnedTextAttachmentScope) async throws {
        try Task.checkCancellation()
        guard canSendOwnedTextAttachments(in: chat, scope: scope), let transport = source(scope.sourceID) else {
            throw RoomOwnedTextAttachmentError.unavailable
        }
        guard !busy, receipts["message/" + chat.id] == nil else {
            throw RoomOwnedTextAttachmentError.unavailable
        }
        busy = true
        defer { busy = false }
        let proof = try await transport.proof()
        try Task.checkCancellation()
        guard isCurrentSource(transport), canSendOwnedTextAttachments(in: chat, scope: scope) else {
            throw RoomOwnedTextAttachmentError.unavailable
        }
        let result = try await http.call(RoomOwnedTextAttachmentResponse.self, origin: transport.source.url, path: "api/mobile/v1/threads",
            token: proof.proof, deviceToken: transport.source.deviceToken,
            body: ["text": request.text, "clientId": request.clientId], objectListFields: ["attachments": request.attachmentFields],
            pathComponents: [scope.threadID, "messages"])
        try Task.checkCancellation()
        guard isCurrentSource(transport), ownedTextAttachmentScope(in: chat) == scope else { throw CancellationError() }
        guard let thread = result.confirmedThread(for: request, threadID: scope.threadID) else {
            throw RoomOwnedTextAttachmentError.unconfirmed
        }
        _ = retain(thread, sourceId: scope.sourceID)
    }

    func sendAgentExcerpt(_ submission: RoomAgentExcerptSubmission, isActive: () -> Bool) async -> RoomAgentExcerptSendOutcome {
        let route = submission.route
        let text = submission.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isActive(), (1...RoomAgentExcerptDraft.maximumDraftLength).contains(text.utf16.count),
              let current = account, let card = sharedCards[route.target.chatID]?.card else { return .notSent }
        return await perform(default: RoomAgentExcerptSendOutcome.notSent, reportError: { message in
            if !Task.isCancelled, self.accountSessionID == route.origin.sessionID { self.errorMessage = message }
        }) {
            try await self.verifyAgentExcerptRoute(route)
            try Task.checkCancellation()
            guard isActive(), self.isCurrentAgentExcerptRoute(route), self.account?.token == current.token else { return .notSent }
            let result: RoomSharedConversation
            do {
                result = try await FriendsTransport(http: self.http, origin: current.origin)
                    .action(RoomSharedConversation.self, "card-send", token: current.token,
                            fields: ["token": card.token, "conversationId": route.target.conversationID,
                                     "clientId": submission.clientID, "text": text],
                            objects: ["excerptScope": route.target.sendFields(actorCode: current.profile.code)])
            } catch let failure as RoomServerError
                where RoomAgentExcerptSendOutcome.isConfirmedRejection(status: failure.status, code: failure.code) {
                if self.accountSessionID == route.origin.sessionID,
                   [400, 401, 403, 404].contains(failure.status) || failure.code == "card_conversation_changed" {
                    self.rejectedAgentExcerpt = route.id
                }
                throw failure
            } catch let failure as URLError where [.badURL, .unsupportedURL, .cannotFindHost, .notConnectedToInternet].contains(failure.code) {
                throw failure
            } catch {
                return .unconfirmed
            }
            guard self.accountSessionID == route.origin.sessionID, self.account?.token == current.token,
                  result.conversation.id == card.conversationId else { return .unconfirmed }
            if isActive(), !Task.isCancelled, self.isCurrentAgentExcerptRoute(route) {
                self.retainSharedMessages(result, card: card)
            }
            return .sent
        }
    }

    private func friendsTextAccountBinding(_ account: AccountCredentials) -> String {
        Self.fingerprint(account.origin.absoluteString + "\n" + account.profile.code)
    }

    private func saveFriendsTextOutbox(_ next: [String: FriendsTextSubmission]) throws {
        try RoomKeychain.save(next, key: "friends-text-outbox")
        friendsTextOutbox = next
    }

    private func confirmFriendsText(_ requestIDs: [String], chatKey: String, account: AccountCredentials) {
        let binding = friendsTextAccountBinding(account)
        var next = friendsTextOutbox
        for id in requestIDs {
            let key = chatKey.hasPrefix("group/") ? UUID(uuidString: id)?.uuidString : id
            guard let key, let item = next[key], item.attempted,
                  item.accountBinding == binding, item.chatKey == chatKey else { continue }
            next.removeValue(forKey: key)
        }
        if next.count != friendsTextOutbox.count { try? saveFriendsTextOutbox(next) }
    }

    func pendingFriendsText(in chat: RoomChat) -> [PendingFriendsText] {
        guard let account, let scope = friendsConversationScope(in: chat), messages[chat.id] != nil else { return [] }
        let binding = friendsTextAccountBinding(account)
        return friendsTextOutbox.compactMap { id, submission in
            guard submission.chatKey == chat.preferenceKey, submission.accountBinding == binding else { return nil }
            return PendingFriendsText(id: id, submission: submission, isSending: sendingFriendsText[id] != nil,
                                      requiresReview: submission.accessScope != scope)
        }.sorted { $0.submission.position < $1.submission.position }
    }

    func queueFriendsText(_ text: String, in chat: RoomChat, targetAgentID: String?, replyTo: String?) -> Bool {
        let span = syncSignposts.beginInterval("Friends send enqueue")
        defer { syncSignposts.endInterval("Friends send enqueue", span) }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let current = account, let scope = friendsConversationScope(in: chat),
              replyTo == nil || supportsFriendReplies else { return false }
        if let targetAgentID, chat.kind != .group || !canTargetGroupAgent(targetAgentID, in: chat.id) { return false }
        do {
            let legacyKey = (replyTo == nil ? "message/" : "message-reply/") + chat.id
            let previous = receipts[legacyKey]
            var parts = [trimmed]
            if chat.kind == .group { parts.append(targetAgentID ?? "") }
            if let replyTo { parts.append(replyTo) }
            let material = chat.kind == .friend && replyTo == nil ? trimmed
                : String(decoding: try JSONEncoder().encode(parts), as: UTF8.self)
            let fingerprint = Self.fingerprint(material)
            guard previous == nil || previous?.fingerprint == fingerprint else {
                throw RoomServerError(status: 0, message: "The previous request is unconfirmed. Retry the same request first.")
            }
            let submission = FriendsTextSubmission(text: trimmed, replyTo: replyTo, targetAgentID: targetAgentID,
                accountBinding: friendsTextAccountBinding(current), chatKey: chat.preferenceKey,
                position: (pendingFriendsText(in: chat).last?.submission.position ?? 0) + 1, createdAt: Date(),
                accessScope: scope, attempted: previous != nil)
            let requestID = previous?.requestId ?? UUID().uuidString
            var next = friendsTextOutbox
            if next[requestID] == nil {
                next[requestID] = submission
                try saveFriendsTextOutbox(next)
            }
            if previous != nil { finishReceipt(legacyKey) }
            startFriendsText(in: chat, retryID: previous == nil ? nil : requestID)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    func startFriendsText(in chat: RoomChat, retryID: String? = nil) {
        guard let pending = pendingFriendsText(in: chat).first, !pending.isSending, pending.submission.rejection == nil,
              (!pending.requiresReview && !pending.submission.attempted) || pending.id == retryID,
              let current = account, let scope = friendsConversationScope(in: chat) else { return }
        var next = friendsTextOutbox
        next[pending.id]?.attempted = true
        next[pending.id]?.accessScope = scope
        do {
            try saveFriendsTextOutbox(next)
        } catch {
            errorMessage = error.localizedDescription
            return
        }
        transmitFriendsText(pending.submission, in: chat, scope: scope, requestID: pending.id,
                            account: current, firstAttempt: !pending.submission.attempted)
    }

    @discardableResult
    func removePendingFriendsText(in chat: RoomChat, id: String) -> FriendsTextSubmission? {
        guard let pending = pendingFriendsText(in: chat).first(where: { $0.id == id }), !pending.isSending else { return nil }
        var next = friendsTextOutbox
        next.removeValue(forKey: id)
        do {
            try saveFriendsTextOutbox(next)
            startFriendsText(in: chat)
            return pending.submission
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }

    private func transmitFriendsText(_ submission: FriendsTextSubmission, in chat: RoomChat,
                                     scope: RoomFriendsHistoryContext.Scope, requestID: String,
                                     account current: AccountCredentials, firstAttempt: Bool) {
        let sessionID = accountSessionID
        let operation = UUID()
        sendingFriendsText[requestID] = operation
        Task {
            defer {
                if sendingFriendsText[requestID] == operation { sendingFriendsText.removeValue(forKey: requestID) }
            }
            @MainActor func isCurrent() -> Bool {
                accountSessionID == sessionID && account?.token == current.token
                    && friendsConversationScope(in: chat) == scope && sendingFriendsText[requestID] == operation
                    && friendsTextOutbox[requestID] != nil
            }

            guard isCurrent() else { return }
            let service = FriendsTransport(http: http, origin: current.origin)
            let receiptRequired = contactState?.messageReceiptVersion == 1
            let receiptFields = receiptRequired ? ["receiptVersion": 1] : [:]
            let content: [String: [String: any Sendable]] = receiptRequired
                ? ["content": ["version": 1, "parts": [["type": "text", "text": submission.text]]]] : [:]
            var fields = receiptRequired ? [:] : ["text": submission.text]
            if let replyTo = submission.replyTo {
                fields["replyTo"] = replyTo
                fields["actorCode"] = current.profile.code
            }
            do {
                var message: RoomMessage
                let needsReadback: Bool
                if chat.kind == .group {
                    fields["groupId"] = chat.id
                    fields["clientId"] = requestID.lowercased()
                    fields["targetAgentId"] = submission.targetAgentID
                    let result = try await service.action(SentGroupMessage.self, "group-send", token: current.token,
                                                          fields: fields, numbers: receiptFields, objects: content)
                    guard isCurrent() else { return }
                    guard result.message.from == current.profile.code, result.message.agentId == nil,
                          result.confirms(requestID.lowercased(), messageID: result.message.id, required: receiptRequired) else { return }
                    needsReadback = groupLoads.removeValue(forKey: chat.id) != nil
                    message = groupMessage(result.message, agents: groupDetails[chat.id]?.agents ?? [], account: current)
                } else {
                    fields["code"] = chat.id
                    fields["clientId"] = requestID
                    let result = try await service.action(SentMessage.self, "send", token: current.token, fields: fields, numbers: receiptFields, objects: content)
                    guard isCurrent() else { return }
                    guard result.message.from == current.profile.code,
                          result.confirms(requestID, messageID: result.message.id, required: receiptRequired) else { return }
                    needsReadback = friendLoads.removeValue(forKey: chat.id) != nil
                    message = friendMessage(result.message, chat: chat, account: current)
                }
                message.outgoingClientID = requestID
                if messages[chat.id]?.contains(where: { $0.id == message.id }) != true {
                    let time = message.time ?? .distantFuture
                    let index = messages[chat.id]?.firstIndex { ($0.time ?? .distantPast) > time }
                        ?? messages[chat.id]?.endIndex ?? 0
                    messages[chat.id, default: []].insert(message, at: index)
                }
                confirmFriendsText([requestID], chatKey: chat.preferenceKey, account: current)
                persistLocalTimeline(chat, account: current)
                rebuild()
                startFriendsText(in: chat)
                if needsReadback { await loadMessages(chat: chat) }
            } catch {
                guard isCurrent() else { return }
                // A previous attempt might have committed before its response was lost.
                if firstAttempt, let status = (error as? RoomServerError)?.status,
                   (400...499).contains(status), status != 408, status != 429 {
                    var next = friendsTextOutbox
                    next[requestID]?.rejection = error.localizedDescription
                    try? saveFriendsTextOutbox(next)
                }
            }
        }
    }

    func pendingAgentMessage(in chat: RoomChat) -> RoomMessage? {
        guard chat.kind == .agent, let account, let session, messages[chat.id] != nil,
              sharedReadOnlyNotice(chat) == nil,
              let receipt = receipts["message/" + chat.id], let submission = receipt.agentText,
              submission.accountBinding == friendsTextAccountBinding(account) else { return nil }
        return RoomMessage(id: receipt.requestId, text: submission.text, sender: session.name, isMine: true,
                           time: submission.createdAt, outgoingClientID: receipt.requestId)
    }

    func prepareAgentMessage(chat: RoomChat, text: String) -> RoomMessage? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard chat.kind == .agent, !trimmed.isEmpty, let account, messages[chat.id] != nil,
              sharedReadOnlyNotice(chat) == nil else { return nil }
        let key = "message/" + chat.id
        let previous = receipts[key]
        let fingerprint = Self.fingerprint(trimmed)
        guard previous == nil || previous?.fingerprint == fingerprint && previous?.agentText == nil else {
            errorMessage = String(localized: "The previous request is unconfirmed. Retry the same request first.")
            return nil
        }
        let submission = AgentTextSubmission(text: trimmed, accountBinding: friendsTextAccountBinding(account), createdAt: .now)
        let receipt = Receipt(fingerprint: fingerprint, requestId: previous?.requestId ?? UUID().uuidString, agentText: submission)
        var next = receipts
        next[key] = receipt
        do {
            try RoomKeychain.save(next, key: "receipts")
            receipts = next
            return pendingAgentMessage(in: chat)
        } catch {
            errorMessage = String(localized: "Couldn’t save the pending message. Your draft is still here.")
            return nil
        }
    }

    func discardAgentMessage(in chat: RoomChat, id: String) {
        guard pendingAgentMessage(in: chat)?.id == id else { return }
        finishReceipt("message/" + chat.id)
    }

    func sendAgentMessage(chat: RoomChat, text: String, proposedID: String) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard chat.kind == .agent, !trimmed.isEmpty, let current = account,
              pendingAgentMessage(in: chat)?.id == proposedID else { return false }
        let shared = sharedCards[chat.id].flatMap { $0.canRead ? $0 : nil }
        guard !chat.id.hasPrefix("shared/") || (shared != nil && sharedReadOnlyNotice(chat) == nil) else { return false }
        let sharedRevision = sharedCardRevision
        let key = "message/" + chat.id
        return await perform(default: false, receiptKey: key) {
            let receipt = try self.receipt(key, material: trimmed, proposedID: proposedID)
            if let shared {
                let card = shared.card
                let result = try await FriendsTransport(http: self.http, origin: current.origin)
                    .action(RoomSharedConversation.self, "card-send", token: current.token,
                            fields: ["token": card.token, "conversationId": card.conversationId, "clientId": receipt, "text": trimmed])
                guard self.account?.token == current.token else { return false }
                if self.isCurrentSharedCard(chat.id, version: shared.version, revision: sharedRevision),
                   result.conversation.id == card.conversationId {
                    self.agentDetailLoads.removeValue(forKey: chat.id)
                    self.retainSharedMessages(result, card: card, outgoingClientID: receipt)
                }
            } else {
                let relay = self.accountWorkspaceThreadRoute(chat.id)
                if let route = self.threadRoutes[chat.id], let transport = self.source(route.sourceId),
                   self.onlineSources.contains(route.sourceId) || relay == nil {
                    let epoch = self.sourceHistoryEpochs[route.sourceId]
                    let result = try await transport.call(SourceThread.self, "threads/\(route.value)/messages",
                        body: ["text": trimmed, "clientId": receipt])
                    guard self.isCurrentSource(transport), self.sourceHistoryEpochs[route.sourceId] == epoch,
                          let thread = result.thread, thread.id == route.value else { return false }
                    self.agentDetailLoads.removeValue(forKey: chat.id)
                    _ = self.retain(thread, sourceId: route.sourceId, outgoingClientID: receipt)
                } else if let relay {
                    let thread = try await self.accountWorkspaceThread(.send(threadID: relay.threadID, clientID: receipt, text: trimmed),
                                                                       route: relay.agent, account: current)
                    guard self.accountWorkspaceThreadRoute(chat.id)?.agent == relay.agent else { return false }
                    self.agentDetailLoads.removeValue(forKey: chat.id)
                    _ = self.retainAccountWorkspaceThread(thread, route: relay.agent, outgoingClientID: receipt)
                } else {
                    throw RoomServerError(status: 0, message: "The workspace is unavailable. Your draft is still here.")
                }
            }
            self.finishReceipt(key)
            return true
        }
    }

    func previewInvite(_ input: String) async -> RoomInvitePreview? {
        guard let current = account else { return nil }
        pendingInvite = nil
        return await perform(default: nil) {
            let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
            let service = FriendsTransport(http: self.http, origin: current.origin)
            let inviteToken = Self.inviteToken(value, origin: current.origin)
            let result: FriendPreview
            if let inviteToken {
                let preview = try await service.action(FriendPreview.self, "preview", token: current.token,
                                                       fields: ["token": inviteToken])
                result = try await service.action(FriendPreview.self, "lookup", token: current.token,
                                                  fields: ["code": preview.person.code])
            } else if let url = URL(string: value), let code = RoomContactShareLink.code(in: url, origin: current.origin) {
                result = try await service.action(FriendPreview.self, "lookup", token: current.token, fields: ["code": code])
            } else if value.range(of: #"^AR(?:-?[0-9A-F]{4}){3}$"#, options: [.regularExpression, .caseInsensitive]) != nil {
                result = try await service.action(FriendPreview.self, "lookup", token: current.token, fields: ["code": value])
            } else {
                throw RoomServerError(status: 0, message: "Use a friend code or an invitation from your Pile In service.")
            }
            guard self.account?.token == current.token else { return nil }
            guard result.person.code != current.profile.code else {
                throw RoomServerError(status: 0, message: "This is your own Pile In profile.")
            }
            guard result.relationship?.state != "accepted" else {
                throw RoomServerError(status: 0, message: "This person is already in your friends.")
            }
            self.pendingInvite = PendingInvite(person: result.person, token: inviteToken, relationship: result.relationship)
            let detail = result.relationship?.state == "pending" ? "Friend request pending" : result.person.code
            return RoomInvitePreview(name: result.person.name, detail: detail, code: result.person.code)
        }
    }

    func acceptInvite(_ preview: RoomInvitePreview) async -> Bool {
        guard let current = account, let invite = pendingInvite, invite.person.code == preview.code else { return false }
        let completed = await perform(default: false) {
            let service = FriendsTransport(http: self.http, origin: current.origin)
            let version = invite.relationship?.version ?? 0
            if invite.relationship?.state == "pending" {
                if invite.relationship?.direction == "incoming" {
                    _ = try await service.action(Success.self, "respond", token: current.token,
                                                 fields: ["code": preview.code, "decision": "accept"], numbers: ["version": version])
                }
            } else if let token = invite.token {
                _ = try await service.action(Success.self, "join", token: current.token, fields: ["token": token], numbers: ["version": version])
            } else {
                _ = try await service.action(Success.self, "request", token: current.token,
                                             fields: ["code": preview.code], numbers: ["version": version])
            }
            guard self.account?.token == current.token else { return false }
            self.pendingInvite = nil
            self.incomingInvite = nil
            return true
        }
        if completed { await refresh() }
        return completed
    }

    func friendInviteURL() async -> URL? {
        guard let current = account else { return nil }
        return await perform(default: nil) {
            let service = FriendsTransport(http: self.http, origin: current.origin)
            let state = try await service.state(current.token)
            let key = "friend-invite"
            let id: String
            if let invitation = state.invitation, invitation.revealable == true { id = invitation.id }
            else { id = try self.receipt(key, material: current.profile.code) }
            let result = try await service.action(LinkReply.self, "invite", token: current.token, fields: ["clientId": id])
            guard self.account?.token == current.token, Self.inviteToken(result.link.url.absoluteString, origin: current.origin) != nil else { return nil }
            self.finishReceipt(key)
            return result.link.url
        }
    }

    func canShareAgent(_ agent: RoomAgent) -> Bool {
        agents.first { $0.id == agent.id }?.canShare == true
    }

    func agentOwnerShareURL(_ agent: RoomAgent) -> URL? {
        guard let account, let current = agents.first(where: { $0.id == agent.id }) else { return nil }
        if !current.isShared {
            return RoomContactShareLink.make(code: account.profile.code, origin: account.origin)
        }
        guard let code = sharedCards[current.id]?.card.ownerCode else { return nil }
        return RoomContactShareLink.make(code: code, origin: account.origin)
    }

    func supportsEmailSharing(_ agent: RoomAgent) -> Bool {
        agents.first { $0.id == agent.id }?.explicitShareAudience == true
    }

    func supportsShareExpiration(_ agent: RoomAgent) -> Bool {
        contactState?.cardShareExpiration == true && agents.first { $0.id == agent.id }?.shareExpiration == true
    }

    func supportsShareOnboarding(_ agent: RoomAgent) -> Bool {
        contactState?.cardShareOnboarding == true && agents.first { $0.id == agent.id }?.shareOnboarding == true
    }

    func supportsShareApproval(_ agent: RoomAgent) -> Bool {
        contactState?.cardShareApproval == true && agents.first { $0.id == agent.id }?.shareApproval == true
    }

    var groupShareOptions: [RoomChat] {
        chats.filter { $0.kind == .group && groupSummaries[$0.id]?.membership == "joined" }.sorted {
            let order = $0.title.localizedStandardCompare($1.title)
            return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
        }
    }

    func canManageGroupShares(_ agent: RoomAgent) -> Bool {
        contactState?.mobileGroupAgentSharing == true && agents.first { $0.id == agent.id }?.groupSharing == true
    }

    func canShareToGroup(_ agent: RoomAgent) -> Bool {
        canManageGroupShares(agent) && agents.first { $0.id == agent.id }?.canShareToGroup == true
    }

    func readGroupShareReview(_ groupId: String, for agent: RoomAgent,
                              reportError: @escaping (String) -> Void) async -> (FriendGroupDetail, [RoomGroupAgentShare])? {
        await perform(default: nil, reportError: reportError) {
            let (route, transport) = try self.sharingSource(agent)
            let account = transport.account
            let service = FriendsTransport(http: self.http, origin: account.origin)
            let detail = try await service.action(FriendGroupDetail.self, "group-view", token: account.token,
                fields: ["groupId": groupId, "actorCode": account.profile.code])
            guard self.isCurrentSource(transport), detail.room.id == groupId, detail.room.membership == "joined" else { return nil }
            let list = try await transport.call(GroupAgentShares.self, "agents/\(route.value)/group-shares")
            guard self.isCurrentSource(transport) else { return nil }
            let prefix = "group-share/\(agent.id)/\(groupId)/"
            let confirmed = Set(list.shares.filter { share in
                !share.pendingRemove && detail.agents.contains(where: { $0.id == share.agentId })
            }
                .map(\.agentId))
            let retiredKeys = self.receipts.filter { $0.key.hasPrefix(prefix) && confirmed.contains($0.value.requestId.lowercased()) }.map(\.key)
            for key in retiredKeys { self.finishReceipt(key) }
            return (detail, list.shares.filter { $0.groupId == groupId })
        }
    }

    func shareAgentInGroup(_ agent: RoomAgent, groupId: String, audience: String,
                           reportError: @escaping (String) -> Void) async -> Bool {
        guard canShareToGroup(agent) else { return false }
        let key = "group-share/\(agent.id)/\(groupId)/\(audience)"
        return await perform(default: false, receiptKey: key, reportError: reportError) {
            let (route, transport) = try self.sharingSource(agent)
            let attempt = try self.receipt(key, material: audience).lowercased()
            let reply: GroupAgentShareReceipt
            do {
                reply = try await transport.call(GroupAgentShareReceipt.self, "agents/\(route.value)/group-shares",
                    body: ["groupId": groupId, "audienceVersion": audience, "clientId": attempt])
            } catch let error as RoomServerError where error.status == 409 && error.code == "group_state_changed" {
                if self.isCurrentSource(transport) { self.finishReceipt(key) }
                throw error
            }
            guard self.isCurrentSource(transport) else { return false }
            guard reply.agentId == attempt else {
                throw RoomServerError(status: 0, message: String(localized: "Could not confirm group sharing. Retry the same request."))
            }
            self.finishReceipt(key)
            return true
        }
    }

    func revokeGroupAgentShare(_ item: RoomGroupAgentShare, for agent: RoomAgent,
                               reportError: @escaping (String) -> Void) async -> Bool {
        await perform(default: false, reportError: reportError) {
            let (route, transport) = try self.sharingSource(agent)
            let reply = try await transport.call(GroupAgentShareReceipt.self, "agents/\(route.value)/group-shares/\(item.agentId)/revoke",
                body: ["groupId": item.groupId])
            guard self.isCurrentSource(transport), reply.agentId == item.agentId else { return false }
            let prefix = "group-share/\(agent.id)/\(item.groupId)/"
            let revokedKeys = self.receipts.filter { $0.key.hasPrefix(prefix) && $0.value.requestId.lowercased() == item.agentId }.map(\.key)
            for key in revokedKeys { self.finishReceipt(key) }
            return true
        }
    }

    func sharedOnboarding(in chat: RoomChat) -> RoomShareOnboarding? {
        guard hasFreshReadTimeline(in: chat), sharedReadOnlyNotice(chat) == nil else { return nil }
        return sharedCards[chat.id]?.card.onboarding
    }

    func isExpiredSharedChat(_ chat: RoomChat) -> Bool { sharedAccess[chat.id] == "expired" }

    func sharedReadOnlyNotice(_ chat: RoomChat) -> String? {
        switch sharedAccess[chat.id] {
        case "expired": String(localized: "This share expired. You can still read the conversation.")
        case "pending": String(localized: "Waiting for the Agent owner to approve your message.")
        case "denied": String(localized: "The Agent owner did not approve this request.")
        default: nil
        }
    }

    func pendingSharedRequest(in chat: RoomChat) -> String? {
        sharedAccess[chat.id] == "pending" ? pendingSharedRequests[chat.id] : nil
    }

    func withdrawSharedRequest(_ requestId: String, in chat: RoomChat) async {
        guard pendingSharedRequest(in: chat) == requestId, let current = account,
              let cached = sharedCards[chat.id], cached.canRead else { return }
        let revision = sharedCardRevision
        let card = cached.card
        let _: Bool = await perform(default: false) {
            do {
                let result = try await FriendsTransport(http: self.http, origin: current.origin)
                    .action(RoomSharedConversation.self, "card-withdraw", token: current.token,
                            fields: ["token": card.token, "conversationId": card.conversationId, "requestId": requestId])
                guard self.account?.token == current.token, result.conversation.id == card.conversationId else { return false }
                if let live = self.invalidateSharedMessageReads(chat.id, matching: card) {
                    if live.version == cached.version && self.sharedCardRevision == revision {
                        self.retainSharedMessages(result, card: live.card)
                    } else {
                        await self.loadSharedMessages(chat.id, account: current)
                    }
                }
                return true
            } catch let error as RoomServerError where error.status == 409 || Self.sharedCardUnavailable(error) {
                guard self.account?.token == current.token else { return false }
                if self.invalidateSharedMessageReads(chat.id, matching: card) != nil {
                    await self.loadSharedMessages(chat.id, account: current)
                }
                throw error
            }
        }
    }

    private func invalidateSharedMessageReads(_ id: String, matching card: RoomSharedCard) -> CachedSharedCard? {
        guard let current = sharedCards[id], current.canRead,
              current.card.token == card.token, current.card.conversationId == card.conversationId else { return nil }
        sharedCards[id] = CachedSharedCard(card: current.card, verification: current.verification)
        return current
    }

    func canManageShares(_ agent: RoomAgent) -> Bool {
        // A binding change can prevent new links while existing links remain revocable.
        agents.contains { $0.id == agent.id } && agentRoutes[agent.id] != nil
    }

    private func shareReceiptKey(_ agent: RoomAgent, target: RoomShareTarget) -> String {
        "share/\(agent.id)/\(target.audience.rawValue)/" + Self.fingerprint(target.recipient ?? "")
    }

    func pendingShareDraft(_ agent: RoomAgent, target: RoomShareTarget) -> RoomAgentShareDraft? {
        receipts[shareReceiptKey(agent, target: target)]?.shareCreate
    }

    func needsLegacyShareDraft(_ agent: RoomAgent, target: RoomShareTarget) -> Bool {
        receipts[shareReceiptKey(agent, target: target)].map { $0.shareCreate == nil } ?? false
    }

    func canRetryEarlierShare(_ agent: RoomAgent, target: RoomShareTarget) -> Bool {
        target.audience != .email && receipts[shareReceiptKey(agent, target: target)] == nil &&
            receipts["share/" + agent.id] != nil
    }

    func shareAgent(
        _ agent: RoomAgent, target: RoomShareTarget, name: String, description: String, shareDuration: String? = nil, requireApproval: Bool = false,
        onboarding: RoomShareOnboarding? = nil, retryEarlierShare: Bool = false,
        reportError: @escaping (String) -> Void
    ) async -> RoomShare? {
        let audience = target.audience
        let recipient = target.recipient
        let legacyKey = "share/" + agent.id
        let scopedKey = shareReceiptKey(agent, target: target)
        let draft = pendingShareDraft(agent, target: target) ?? RoomAgentShareDraft(
            name: name, description: description, duration: shareDuration, requireApproval: requireApproval, onboarding: onboarding)
        let (name, description, shareDuration, requireApproval) = (draft.name, draft.description, draft.duration, draft.requireApproval)
        let legacyMaterial = [recipient ?? "", name, description].joined(separator: "\u{1f}")
        // Replay an unfinished receipt from before explicit audiences when the submitted fields match.
        let legacyMatch = draft.onboarding == nil && !requireApproval && shareDuration == nil && audience != .email && receipts[legacyKey]?.fingerprint == Self.fingerprint(legacyMaterial)
        let key = legacyMatch ? legacyKey : scopedKey
        return await perform(default: nil, receiptKey: key, reportError: reportError) {
            if retryEarlierShare && !legacyMatch {
                throw RoomServerError(status: 0, message: String(localized: "Retry the previous link using its original recipient and card details."))
            }
            guard self.canShareAgent(agent) else {
                throw RoomServerError(status: 0, message: String(localized: "Sharing is unavailable on the source Mac."))
            }
            let (route, transport) = try self.sharingSource(agent)
            if case .friend(let friend) = target, !self.acceptedFriends.contains(where: { $0.id == friend.id }) {
                throw RoomServerError(status: 400, message: String(localized: "Choose a current friend."))
            }
            let explicitAudience = self.supportsEmailSharing(agent)
            if shareDuration != nil && !self.supportsShareExpiration(agent) {
                throw RoomServerError(status: 0, message: String(localized: "Link expiration is unavailable on the source Mac."))
            }
            if draft.onboarding != nil && !self.supportsShareOnboarding(agent) {
                throw RoomServerError(status: 0, message: String(localized: "Update the source Mac and Friends service to share onboarding details."))
            }
            if requireApproval && !self.supportsShareApproval(agent) {
                throw RoomServerError(status: 0, message: String(localized: "First-message approval is unavailable on the source Mac."))
            }
            if case .email(let email) = target {
                guard explicitAudience else {
                    throw RoomServerError(status: 0, message: String(localized: "Update the source Mac to share by email."))
                }
                guard RoomShareTarget.normalizedEmail(email) == email else {
                    throw RoomServerError(status: 400, message: String(localized: "Enter a valid email address."))
                }
            }
            var shareFields = [audience.rawValue, recipient ?? "", name, description]
            if let shareDuration { shareFields.append(shareDuration) }
            if requireApproval { shareFields.append("require-owner-approval") }
            let encoder = JSONEncoder()
            encoder.outputFormatting = .sortedKeys
            if let onboarding = draft.onboarding {
                shareFields.append(String(decoding: try encoder.encode(onboarding), as: UTF8.self))
            }
            let material = legacyMatch ? legacyMaterial : String(decoding: try encoder.encode(shareFields), as: UTF8.self)
            var body = ["name": name, "description": description, "clientId": try self.receipt(key, material: material, shareCreate: draft)]
            // Older sources deterministically map a friend code to a friend link and omission to a public link.
            if explicitAudience { body["audience"] = audience.rawValue }
            body["recipient"] = recipient
            body["shareDuration"] = shareDuration
            let response: AgentShareReply
            do {
                response = try await transport.call(AgentShareReply.self, "agents/\(route.value)/share", body: body,
                                                    flags: requireApproval ? ["requireApproval": true] : [:],
                                                    objects: draft.onboarding.map { ["onboarding": $0.fields] } ?? [:])
            } catch let error as RoomServerError where error.status == 409 && error.code == "card_share_revoked" {
                guard self.isCurrentSource(transport) else { return nil }
                self.finishReceipt(key)
                throw RoomServerError(status: 409, message: String(localized: "The previous link was revoked. You can create a new one."))
            } catch let error as RoomServerError where error.status == 400 && name.utf16.count > 64 {
                throw RoomServerError(status: 400, message: String(localized: "Update the source Mac and Friends service to share this Agent’s full name."))
            }
            guard self.isCurrentSource(transport) else { return nil }
            guard !requireApproval || response.requiresApproval == true else {
                throw RoomServerError(status: 0, message: String(localized: "Could not verify the share approval rule. Retry the same request."))
            }
            guard draft.onboarding == nil || response.onboarding == draft.onboarding else {
                throw RoomServerError(status: 0, message: String(localized: "Could not verify the share guide. Retry the same request."))
            }
            guard Self.serviceLink(response.url, origin: transport.account.origin, field: "card") != nil else {
                throw RoomServerError(status: 0, message: String(localized: "Could not verify the share link. Retry the same request."))
            }
            self.finishReceipt(key)
            return RoomShare(id: response.cardId, url: response.url, name: name, recipient: recipient, audience: audience.rawValue,
                             expiresAt: response.expiresAt, expired: response.expired, requiresApproval: response.requiresApproval,
                             management: nil, renewable: nil)
        }
    }

    func listShares(_ agent: RoomAgent, reportError: @escaping (String) -> Void) async -> [RoomShare]? {
        await perform(default: nil, reportError: reportError) {
            let (route, transport) = try self.sharingSource(agent)
            let result = try await transport.call(AgentSharesReply.self, "agents/\(route.value)/shares")
            guard self.isCurrentSource(transport) else { return nil }
            return result.shares.filter { share in
                Self.serviceLink(share.url, origin: transport.account.origin, field: "card") != nil
            }
        }
    }

    func revokeShare(_ share: RoomShare, agent: RoomAgent, reportError: @escaping (String) -> Void) async -> Bool {
        await perform(default: false, reportError: reportError) {
            let (route, transport) = try self.sharingSource(agent)
            _ = try await transport.call(Success.self, "agents/\(route.value)/shares/\(share.id)/revoke", body: [:])
            return self.isCurrentSource(transport)
        }
    }

    func hasPendingShareRenewal(_ share: RoomShare, agent: RoomAgent) -> Bool {
        receipts[shareRenewalKey(share, agent: agent)]?.shareRenewal != nil
    }

    private func shareRenewalKey(_ share: RoomShare, agent: RoomAgent) -> String {
        "share-renew/\(agent.id)/\(share.id)"
    }

    func renewShare(_ share: RoomShare, agent: RoomAgent, duration: RoomShareRenewalDuration?,
                    reportError: @escaping (String) -> Void) async -> Bool {
        let key = shareRenewalKey(share, agent: agent)
        return await perform(default: false, reportError: reportError) {
            let (route, transport) = try self.sharingSource(agent)
            let intent: ShareRenewalIntent
            let clientId: String
            if let previous = self.receipts[key], let pending = previous.shareRenewal {
                intent = pending
                clientId = previous.requestId
            } else {
                guard share.renewable == true, let previous = share.expiresAt, let duration else { return false }
                let deadline = Int((previous.timeIntervalSince1970 * 1000).rounded())
                intent = ShareRenewalIntent(deadline: deadline, duration: duration)
                clientId = UUID().uuidString
                var next = self.receipts
                next[key] = Receipt(fingerprint: Self.fingerprint("\(deadline)/\(duration.rawValue)"),
                                    requestId: clientId, shareRenewal: intent)
                try RoomKeychain.save(next, key: "receipts")
                self.receipts = next
            }
            let response: AgentShareRenewalReply
            do {
                response = try await transport.call(AgentShareRenewalReply.self,
                    "agents/\(route.value)/shares/\(share.id)/renew",
                    body: ["clientId": clientId, "shareDuration": intent.duration.rawValue],
                    numbers: ["expectedExpiresAt": intent.deadline])
            } catch let error as RoomServerError where
                ["card_share_changed", "card_share_revoked", "card_share_not_renewable"].contains(error.code ?? "") {
                guard self.isCurrentSource(transport) else { return false }
                self.finishReceipt(key)
                throw error
            }
            guard self.isCurrentSource(transport) else { return false }
            let receipt = response.renewal
            guard receipt.cardId == share.id, receipt.previousExpiresAt == intent.deadline,
                  receipt.expiresAt == intent.deadline + intent.duration.days * 86_400_000 else {
                throw RoomServerError(status: 0, message: String(localized: "Could not confirm the link extension. Retry the same request."))
            }
            self.finishReceipt(key)
            return true
        }
    }

    private func sharingSource(_ agent: RoomAgent) throws -> (SourceRoute, SourceTransport) {
        guard let route = agentRoutes[agent.id], let transport = source(route.sourceId) else {
            throw RoomServerError(status: 0, message: String(localized: "Sharing is unavailable on the source Mac."))
        }
        return (route, transport)
    }

    func ownedAgentCard(_ agent: RoomAgent) async -> RoomAgentCardProfile? {
        guard let (route, transport) = try? sharingSource(agent),
              let result = try? await transport.call(OwnedAgentCardReply.self, "agents/\(route.value)/card"),
              isCurrentSource(transport), !Task.isCancelled else { return nil }
        return result.profile
    }

    func avatar(for chat: RoomChat) -> RoomAvatarContent {
        switch chat.kind {
        case .friend: return .init(personID: chat.id)
        case .group: return .init(members: (chats.first { $0.id == chat.id } ?? chat).avatarMembers)
        case .agent: return chat.agentID.map { agentAvatar($0) } ?? .init()
        }
    }

    func agentAvatar(_ id: String) -> RoomAvatarContent {
        if let cached = sharedCards[id], cached.canRead, let profile = cached.card.avatarProfile {
            return .init(profile: profile, request: profile.avatar.map { avatar in
                .init(sessionID: accountSessionID, route: .shared(id, cached.card.invitationID), avatar: avatar)
            })
        }
        guard let appearance = agents.first(where: { $0.id == id })?.appearance else { return .init() }
        return .init(profile: appearance.cardProfile, request: appearance.hasImage
            ? .init(sessionID: accountSessionID, route: .workspace(id), avatar: appearance.avatar, revision: appearance.photo)
            : nil)
    }

    func groupAgentAvatar(_ id: String, groupID: String) -> RoomAvatarContent {
        guard let appearance = groupDetails[groupID]?.agents.first(where: { $0.id == id })?.appearance else { return .init() }
        return .init(profile: appearance.cardProfile, request: appearance.hasImage
            ? .init(sessionID: accountSessionID, route: .group(groupID, id), avatar: appearance.avatar, revision: appearance.photo)
            : nil)
    }

    func invitationAvatar(_ invitation: RoomReceivedAgentInvitation) -> RoomAvatarContent {
        let profile = invitation.agent.profile
        return .init(profile: profile, request: profile?.avatar.map { avatar in
            .init(sessionID: accountSessionID, route: .received(invitation.id), avatar: avatar)
        })
    }

    func avatar(for message: RoomMessage, in chat: RoomChat) -> RoomAvatarContent {
        if message.isMine { return .init(personID: session?.code) }
        if chat.kind == .agent { return avatar(for: chat) }
        if chat.kind == .group, message.isAgent, let id = message.senderId {
            return groupAgentAvatar(id, groupID: chat.id)
        }
        return .init(personID: message.senderId ?? (chat.kind == .friend ? chat.id : nil))
    }

    func canLoadPortrait(_ request: RoomPortraitRequest) -> Bool {
        guard account != nil, request.sessionID == accountSessionID else { return false }
        switch request.route {
        case .workspace(let id): return agentAvatar(id).request == request
        case .group(let groupID, let id): return groupAgentAvatar(id, groupID: groupID).request == request
        case .shared(let id, _): return agentAvatar(id).request == request
        case .received(let id):
            return receivedAgentInvitations.first(where: { $0.id == id }).map { invitationAvatar($0).request == request } == true
        }
    }

    func loadPortrait(_ request: RoomPortraitRequest) async -> UIImage? {
        guard canLoadPortrait(request) else { return nil }
        if let image = portraitCache[request] { return image }
        if let loading = portraitLoads[request] {
            let image = await loading.value
            return canLoadPortrait(request) ? image : nil
        }
        let loading = Task { await fetchPortrait(request) }
        portraitLoads[request] = loading
        let image = await loading.value
        portraitLoads.removeValue(forKey: request)
        guard canLoadPortrait(request), let image else { return nil }
        if portraitCache.count >= 96, let first = portraitCache.keys.first { portraitCache.removeValue(forKey: first) }
        portraitCache[request] = image
        return image
    }

    private func fetchPortrait(_ request: RoomPortraitRequest) async -> UIImage? {
        guard let current = account, canLoadPortrait(request) else { return nil }
        let service = FriendsTransport(http: http, origin: current.origin)
        let actor = current.profile.code
        let reply: AgentCardPortraitReply?
        switch request.route {
        case .workspace(let id):
            let parts = id.split(separator: "/", maxSplits: 1).map(String.init)
            guard parts.count == 2, parts.allSatisfy({ $0.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil }) else { return nil }
            let paired = source(parts[0])
            if let paired, onlineSources.contains(parts[0]),
               let result = try? await paired.call(AgentCardPortraitReply.self, "agents/\(parts[1])/portrait", maximumResponseBytes: 44_000),
               isCurrentSource(paired), let image = RoomPortraitImage.decode(result.portraitPng) {
                return image
            }
            reply = try? await service.action(AgentCardPortraitReply.self, "mobile-source-portrait", token: current.token,
                fields: ["actorCode": actor, "sourceId": parts[0], "agentId": parts[1]], maximumResponseBytes: 44_000)
        case .group(let groupID, let id):
            reply = try? await service.action(AgentCardPortraitReply.self, "group-agent-portrait", token: current.token,
                fields: ["actorCode": actor, "groupId": groupID, "agentId": id], maximumResponseBytes: 44_000)
        case .received(let id), .shared(_, .some(let id)):
            reply = try? await service.action(AgentCardPortraitReply.self, "card-received-portrait", token: current.token,
                fields: ["actorCode": actor, "cardId": id], maximumResponseBytes: 44_000)
        case .shared(let id, nil):
            guard let card = sharedCards[id]?.card else { return nil }
            let result = try? await service.action(SharedPreviewReply.self, "card-preview", token: current.token,
                fields: ["token": card.token], flags: ["nativePortrait": true], maximumResponseBytes: 48_000)
            return RoomPortraitImage.decode(result?.card.profile?.portraitPng)
        }
        return RoomPortraitImage.decode(reply?.portraitPng)
    }

    func approvalConsent(for approval: RoomApproval, choice: RoomApprovalChoice) -> RoomApprovalConsent? {
        guard account != nil, approvals.first(where: { $0.id == approval.id }) == approval,
              let scope = approvalScope(approval) else { return nil }
        return RoomApprovalConsent(sessionID: accountSessionID, approval: approval, choice: choice, scope: scope)
    }

    func isCurrentApprovalConsent(_ consent: RoomApprovalConsent) -> Bool {
        guard account != nil, consent.sessionID == accountSessionID,
              let approval = approvals.first(where: { $0.id == consent.approval.id }) else { return false }
        return consent.matches(sessionID: accountSessionID, approval: approval, scope: approvalScope(approval))
    }

    private func approvalScope(_ approval: RoomApproval) -> RoomApprovalConsent.Scope? {
        if let groupID = approval.threadId, approval.id == "group-invite/" + groupID {
            return groupSummaries[groupID]?.membership == "invited" ? .group(groupID) : nil
        }
        if let request = friendRequests[approval.id], request.version == approval.version {
            return .friend(request.person.code)
        }
        guard let route = decisionRoutes[approval.id], route.version == approval.version,
              onlineSources.contains(route.source.sourceId), let transport = source(route.source.sourceId) else { return nil }
        return .source(id: route.source.sourceId, origin: transport.source.url,
                       deviceDigest: Self.fingerprint(transport.source.deviceToken), requestID: route.source.value)
    }

    func decide(_ consent: RoomApprovalConsent) async -> RoomApprovalSubmissionResult {
        guard isCurrentApprovalConsent(consent), let current = account else { return .changed }
        let approval = consent.approval
        let choice = consent.choice.id
        let key = "decision/\(approval.id)/\(approval.version ?? -1)"
        var changed = false
        let completed = await perform(default: false, reportError: { message in
            if !changed, self.accountSessionID == consent.sessionID, !Task.isCancelled { self.errorMessage = message }
        }) {
            do {
                try Task.checkCancellation()
                guard self.isCurrentApprovalConsent(consent) else { throw Self.staleApproval() }
                switch consent.scope {
                case .group(let groupID):
                    let service = FriendsTransport(http: self.http, origin: current.origin)
                    let result = try await service.action(GroupReply.self, "group-answer", token: current.token,
                        fields: ["groupId": groupID, "decision": choice])
                    guard self.account?.token == current.token, result.room.id == groupID,
                          result.room.membership == (choice == "join" ? "joined" : "declined") else { return false }
                    if result.room.membership == "joined" {
                        self.groupAccess.verifyJoined(groupID)
                    } else {
                        self.invalidateGroup(groupID)
                    }
                    self.groupSummaries[groupID] = result.room
                    self.rebuild()
                case .friend(let code):
                    guard let version = approval.version else { throw Self.staleApproval() }
                    let service = FriendsTransport(http: self.http, origin: current.origin)
                    let result = try await service.action(FriendDecisionReply.self, "respond", token: current.token,
                        fields: ["code": code, "decision": choice], numbers: ["version": version])
                    guard self.accountSessionID == consent.sessionID, self.account?.token == current.token else { return false }
                    guard result.relationship.confirmsDecision(peer: code, version: version, choice: choice) else {
                        throw RoomServerError(status: 502, message: String(localized: "Could not confirm the friend request decision."))
                    }
                    if var next = self.contactState, next.applyDecision(result.relationship, peer: code, version: version, choice: choice) {
                        self.friendDecisionRevision += 1
                        self.discardChangedFriendTimelines(from: self.contactState, to: next)
                        self.contactState = next
                        self.rebuild()
                    }
                case .source(let sourceID, _, _, _):
                    guard let submission = consent.sourceSubmission(accountOrigin: current.origin, accountCode: current.profile.code),
                          let transport = self.source(sourceID) else { throw Self.staleApproval() }
                    let proof = try await transport.proof()
                    try Task.checkCancellation()
                    guard self.isCurrentApprovalConsent(consent), self.isCurrentSource(transport) else { throw Self.staleApproval() }
                    let snapshot = try await self.http.call(SourceState.self, origin: transport.source.url, path: "api/mobile/v1/state",
                        token: proof.proof, deviceToken: transport.source.deviceToken)
                    try Task.checkCancellation()
                    guard self.isCurrentApprovalConsent(consent), self.isCurrentSource(transport), consent.matchesSourceSnapshot(snapshot)
                    else { throw Self.staleApproval() }
                    let (receipt, hadReceipt) = try self.sourceApprovalReceipt(key, reviewed: submission,
                        choices: approval.choices, supportsLegacyReplacement: snapshot.approvalConsentLegacyReplacement == true)
                    guard let pending = receipt.sourceApproval else { throw Self.staleApproval() }
                    let result: RoomSourceDecisionReply
                    do {
                        result = try await self.http.call(RoomSourceDecisionReply.self, origin: transport.source.url, path: "api/mobile/v1/decisions",
                            token: proof.proof, deviceToken: transport.source.deviceToken, body: pending.fields(clientID: receipt.requestId),
                            numberFields: ["version": pending.version], pathComponents: [pending.binding.requestID])
                    } catch let error as RoomServerError {
                        let reviewedDetailsChanged = error.status == 409 && error.code == "mobile_approval_consent_changed"
                        let legacyAlreadyRecorded = error.status == 409 && error.code == "mobile_approval_legacy_attempt_recorded"
                        let firstAttemptRejected = !hadReceipt && (400...499).contains(error.status) && error.status != 408 && error.status != 429
                        if (reviewedDetailsChanged || legacyAlreadyRecorded || firstAttemptRejected),
                           self.accountSessionID == consent.sessionID, self.isCurrentSource(transport),
                           self.receipts[key]?.requestId == receipt.requestId, self.receipts[key]?.sourceApproval == pending {
                            self.rejectSourceApprovalReceipt(key, submission: pending)
                        }
                        throw error
                    } catch is DecodingError {
                        throw Self.unconfirmedSourceDecision()
                    }
                    guard self.isCurrentSource(transport) else { return false }
                    guard consent.matchesSourceReceipt(result) else { throw Self.unconfirmedSourceDecision() }
                    if let thread = result.thread { _ = self.retain(thread, sourceId: sourceID) }
                    self.finishReceipt(key)
                }
                return self.accountSessionID == consent.sessionID && self.account?.token == current.token
            } catch let error as RoomServerError where [401, 403, 404, 409].contains(error.status) {
                changed = true
                throw error
            }
        }
        if accountSessionID == consent.sessionID, !Task.isCancelled {
            if case .friend = consent.scope {
                Task {
                    guard accountSessionID == consent.sessionID else { return }
                    await refreshFriendsState(current)
                }
            } else {
                await refresh()
            }
        }
        return completed ? .recorded : changed ? .changed : .failed
    }

    func handleIncomingURL(_ url: URL) async {
        guard let origin = RoomHTTP.origin(serviceAddress) else { return }
        let invite = Self.serviceLink(url, origin: origin, field: "invite") != nil
        let contact = RoomContactShareLink.code(in: url, origin: origin)
        let shared = Self.serviceLink(url, origin: origin, field: "card") != nil
        guard invite || contact != nil || shared else { return }
        guard session != nil else { deferredInviteURL = url; return }
        deferredInviteURL = nil
        let sessionID = accountSessionID
        if let contact {
            let route = RoomContactRoute(code: contact, sessionID: sessionID)
            if contactProfile(for: route) != nil {
                incomingContact = route
                return
            }
        }
        if invite || contact != nil {
            let preview = await previewInvite(url.absoluteString)
            if accountSessionID == sessionID { incomingInvite = preview }
        } else {
            let preview = await previewSharedCard(url.absoluteString)
            if accountSessionID == sessionID { incomingSharedCard = preview }
        }
    }

    func clearIncomingInvite() { incomingInvite = nil }
    func clearIncomingContact() { incomingContact = nil }
    func clearIncomingSharedCard() { incomingSharedCard = nil }

    func previewSharedCard(_ address: String, reportError: ((String) -> Void)? = nil) async -> RoomSharedPreview? {
        guard let current = account, let url = URL(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
              let token = Self.serviceLink(url, origin: current.origin, field: "card") else {
            let message = String(localized: "Use an Agent link from your Pile In service.")
            if let reportError { reportError(message) }
            else { errorMessage = message }
            return nil
        }
        return await perform(default: nil, reportError: reportError) {
            let service = FriendsTransport(http: self.http, origin: current.origin)
            let result: SharedPreviewReply
            do {
                result = try await service.action(SharedPreviewReply.self, "card-preview",
                    token: current.token, fields: ["token": token], flags: ["nativePortrait": true])
            } catch let error as RoomServerError where error.status == 400 {
                result = try await service.action(SharedPreviewReply.self, "card-preview",
                    token: current.token, fields: ["token": token])
            }
            guard !Task.isCancelled, self.account?.token == current.token else { return nil }
            return RoomSharedPreview(url: url, name: result.card.name, description: result.card.description,
                ownerName: result.card.ownerName, profile: result.card.profile, canOpenNatively: result.eligible && result.card.audience != "public",
                isPublic: result.card.audience == "public", declined: result.declined == true,
                requiresApproval: result.card.requiresApproval == true, onboarding: result.card.onboarding)
        }
    }

    func openSharedCard(_ preview: RoomSharedPreview) async -> RoomChat? {
        guard preview.canOpenNatively, let current = account,
              let token = Self.serviceLink(preview.url, origin: current.origin, field: "card") else { return nil }
        let revision = sharedCardRevision
        let previousVersion = sharedCards.values.first(where: { $0.card.token == token })?.version
        return await perform(default: nil) {
            let service = FriendsTransport(http: self.http, origin: current.origin)
            let result = try await service.action(RoomSharedConversation.self, "card-open",
                token: current.token, fields: ["token": token])
            guard self.account?.token == current.token else { return nil }
            let entry = RoomSharedCard(conversationId: result.conversation.id, token: token, name: preview.name,
                                      description: preview.description, ownerName: preview.ownerName, avatarProfile: preview.profile?.metadata, onboarding: preview.onboarding)
            return try await self.retainOpenedSharedCard(result, card: entry, account: current,
                previousVersion: previousVersion, revision: revision)
        }
    }

    func refreshReceivedAgents(more: Bool = false) async {
        guard let current = account, session?.code == current.profile.code else { return }
        await loadReceivedAgents(current, more: more)
    }

    private func loadReceivedAgents(_ current: AccountCredentials, more: Bool) async {
        guard account?.token == current.token, receivedAgentInvitationLoad == nil,
              !more || receivedAgentInvitationCursor != nil else { return }
        let request = UUID()
        let mutation = receivedAgentMutation
        receivedAgentInvitationLoad = request
        receivedAgentLastAttempt = Date()
        defer {
            if receivedAgentInvitationLoad == request { receivedAgentInvitationLoad = nil }
        }

        let service = FriendsTransport(http: http, origin: current.origin)
        let observedDenials = sharedCardDenialGeneration
        do {
            var page = try await service.receivedAgents(current, before: more ? receivedAgentInvitationCursor : nil)
            guard account?.token == current.token, !Task.isCancelled else { return }
            let targetPageCount = max(1, receivedAgentPageCount + (more ? 1 : 0))
            var pageCount = 1
            var invitations = page.invitations
            if more && page.revision == receivedAgentRevision {
                pageCount = targetPageCount
                invitations = receivedAgentInvitations + page.invitations
            } else {
                if more {
                    page = try await service.receivedAgents(current)
                    invitations = page.invitations
                }
                let revision = page.revision
                while pageCount < targetPageCount, let cursor = page.nextCursor {
                    guard account?.token == current.token, !Task.isCancelled else { return }
                    page = try await service.receivedAgents(current, before: cursor)
                    guard page.revision == revision else { throw Self.receivedAgentChanged() }
                    invitations += page.invitations
                    pageCount += 1
                }
            }
            guard account?.token == current.token, receivedAgentMutation == mutation, !Task.isCancelled else { return }
            var seen = Set<String>()
            receivedAgentInvitations = invitations.filter { seen.insert($0.id).inserted }
            receivedAgentInvitationCursor = page.nextCursor
            receivedAgentRevision = page.revision
            receivedAgentPageCount = pageCount
            receivedAgentInvitationError = nil
            _ = observeSharedCardRevision(page.revision)
            hydrateReceivedConversations(receivedAgentInvitations, revision: page.revision,
                                         observedDenials: observedDenials, account: current)
            rebuild()
            await verifySharedCards(current, using: service)
        } catch {
            guard account?.token == current.token, receivedAgentMutation == mutation, !Task.isCancelled else { return }
            receivedAgentInvitationError = String(localized: "Couldn’t load Agent invitations.")
        }
    }

    private func applyContactPreferences(_ state: FriendState) {
        guard let preferences = state.contactPreferences, let revision = state.revision,
              revision >= contactPreferencesRevision else { return }
        let explicit = state.contactLabelsSet.map { Set($0) }
        let hydrated = preferences.map { preference in
            var value = preference
            value.labelsSet = (explicit?.contains(value.code) ?? value.labelsSet) == true || !value.labels.isEmpty
            return (value.code, value)
        }
        contactPreferences = Dictionary(hydrated, uniquingKeysWith: { _, latest in latest })
        contactPreferencesRevision = revision
    }

    private func applyConversationPreferences(_ state: FriendState) {
        guard let revision = state.revision, revision >= conversationPreferencesRevision else { return }
        conversationPreferences = state.conversationPreferences.map {
            Dictionary($0.map { ($0.key, $0) }, uniquingKeysWith: { _, latest in latest })
        }
        supportsConversationMute = state.conversationMute == true
        conversationPreferencesRevision = revision
    }

    private struct ConversationReadReply: Decodable, Sendable {
        let read: RoomConversationRead
        let revision: Int
    }

    struct AgentReadTail: Hashable {
        let messageID: String
        let sequence: Int
        var baseline: Int? = nil
    }

    private struct SharedReadHead: Equatable {
        var sequence: Int
        var baseline: Int
    }

    private func applyConversationReads(_ state: FriendState) {
        guard let revision = state.revision, revision >= conversationReadsRevision else { return }
        conversationReads = state.conversationReads.map {
            Dictionary($0.map { ($0.key, $0) }, uniquingKeysWith: { _, latest in latest })
        }
        conversationReadHeads = Dictionary((state.conversationReadHeads ?? []).map { ($0.key, $0) },
                                           uniquingKeysWith: { _, latest in latest })
        conversationReadsRevision = revision
    }

    private func canUseConversationRead(_ chat: RoomChat) -> Bool {
        guard conversationReads != nil else { return false }
        switch chat.kind {
        case .friend:
            return canObserveFriendsRead(chat)
        case .group:
            return groupAccess.scope(for: chat.id) != nil
        case .agent:
            if chat.id.hasPrefix("shared/") {
                guard let shared = sharedCards[chat.id], shared.canRead else { return false }
                return shared.card.ownerCode != session?.code
            }
            return organization(of: chat) != nil
        }
    }

    func manualUnreadAtOpen(_ chat: RoomChat) -> RoomConversationOpenRead? {
        guard canUseConversationRead(chat) else { return nil }
        return RoomConversationOpenRead(read: conversationReads?[chat.preferenceKey], sessionID: accountSessionID)
    }

    func canClearManualUnread(_ opened: RoomConversationOpenRead, in chat: RoomChat) -> Bool {
        opened.key == chat.preferenceKey && opened.matches(conversationReads?[opened.key], sessionID: accountSessionID)
            && canUseConversationRead(chat)
    }

    func clearManualUnread(_ opened: RoomConversationOpenRead, in chat: RoomChat) async {
        guard canClearManualUnread(opened, in: chat) else { return }
        await changeConversationRead(.init(key: opened.key, operation: .open, sessionID: opened.sessionID,
                                           version: opened.version))
    }

    func conversationReadAction(for chat: RoomChat, operation: RoomConversationRead.Operation) -> RoomConversationReadAction? {
        guard canUseConversationRead(chat), !pendingConversationReadActions.contains(chat.preferenceKey) else { return nil }
        let key = chat.preferenceKey
        var action = RoomConversationReadAction(key: key, operation: operation, sessionID: accountSessionID,
                                                version: conversationReads?[key]?.version ?? 0)
        if operation == .markRead {
            action.messageId = conversationReadHeads[key]?.messageId ?? friendsReadTailID(in: chat)
            if chat.kind == .agent, let sequence = chat.readSequence, sequence > 0 { action.sequence = sequence }
        }
        return action
    }

    func agentReadTail(in chat: RoomChat) -> AgentReadTail? {
        guard chat.kind == .agent, hasFreshReadTimeline(in: chat), canUseConversationRead(chat),
              let tail = renderedAgentReadTails[chat.id],
              tail.sequence > lastReadSequence(in: chat.id) else { return nil }
        return tail
    }

    func observeAgentRead(_ chat: RoomChat, tail: AgentReadTail, sessionID: UUID) {
        guard sessionID == accountSessionID, let current = account, agentReadTail(in: chat) == tail else { return }
        let key = chat.preferenceKey
        if let pending = pendingAgentReads[key] {
            guard pending.sequence < tail.sequence else { return }
            pending.task.cancel()
        }
        let action = RoomConversationReadAction(key: key, operation: .observe, sessionID: sessionID, sequence: tail.sequence)
        // The timeline already displayed this reply. The publishing index may still be catching up after it closes.
        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.accountSessionID == sessionID, self.pendingAgentReads[key]?.sequence == tail.sequence {
                    self.pendingAgentReads.removeValue(forKey: key)
                }
            }
            let delays: [Duration] = [.zero, .milliseconds(750), .seconds(2), .seconds(4), .seconds(8)]
            for delay in delays {
                if delay > .zero {
                    do { try await Task.sleep(for: delay) } catch { return }
                }
                guard !Task.isCancelled, self.accountSessionID == sessionID, self.account?.token == current.token,
                      self.canUseConversationRead(chat), tail.sequence > (self.conversationReads?[key]?.sequence ?? 0) else { return }
                do {
                    try await self.submitConversationRead(action, account: current)
                    return
                } catch let error as RoomServerError
                    where key.hasPrefix("workspace/") && error.status == 409 && error.code == "friend_state_changed" {
                    continue
                } catch {
                    return
                }
            }
        }
        pendingAgentReads[key] = (tail.sequence, task)
    }

    func changeConversationRead(_ action: RoomConversationReadAction) async {
        guard !Task.isCancelled, accountSessionID == action.sessionID, let current = account,
              conversationReads != nil else { return }
        let explicit = action.operation == .markRead || action.operation == .markUnread
        if explicit, !pendingConversationReadActions.insert(action.key).inserted { return }
        defer {
            if explicit, accountSessionID == action.sessionID { pendingConversationReadActions.remove(action.key) }
        }
        do {
            try await submitConversationRead(action, account: current)
        } catch {
            guard explicit, !Task.isCancelled, accountSessionID == action.sessionID else { return }
            _ = await refreshFriendsState(current)
            guard !Task.isCancelled, accountSessionID == action.sessionID else { return }
            errorMessage = (error as? RoomServerError)?.status == 409
                ? String(localized: "This chat changed on another device. Review the latest state and try again.")
                : error.localizedDescription
        }
    }

    private func submitConversationRead(_ action: RoomConversationReadAction, account current: AccountCredentials) async throws {
        let service = FriendsTransport(http: http, origin: current.origin)
        var fields = ["actorCode": current.profile.code, "key": action.key, "operation": action.operation.rawValue]
        fields["messageId"] = action.messageId
        var numbers: [String: Int] = [:]
        numbers["version"] = action.version
        numbers["sequence"] = action.sequence
        let result = try await service.action(ConversationReadReply.self, "conversation-read", token: current.token,
                                              fields: fields, numbers: numbers)
        guard !Task.isCancelled, accountSessionID == action.sessionID, account?.token == current.token,
              result.read.key == action.key, result.revision >= conversationReadsRevision else { return }
        conversationReads?[action.key] = result.read
        conversationReadsRevision = result.revision
        if action.operation == .markRead, action.messageId != nil {
            _ = await refreshFriendsState(current)
        } else {
            rebuild()
        }
    }

    func organization(of chat: RoomChat) -> RoomConversationPreference? {
        guard let preferences = conversationPreferences else { return nil }
        let key = chat.preferenceKey
        if chat.kind == .agent, !chat.id.hasPrefix("shared/"), accountWorkspaceIndex[chat.id] == nil {
            guard let route = threadRoutes[chat.id], accountSources.contains(where: { $0.id == route.sourceId }) else { return nil }
            if let saved = preferences[key] { return saved }
            guard sourceStates[route.sourceId]?.indexedThreadIds?.contains(route.value) == true else { return nil }
        }
        return preferences[key] ?? .init(key: key, version: 0, pinned: false, archived: false, muted: nil)
    }

    enum DirectoryEntry {
        case agent(String)
        case encryptedContact(RoomMatrixAccount, peer: String)

        var key: String {
            switch self {
            case .agent(let id):
                "agent:" + id
            case .encryptedContact(let account, let peer):
                "matrix-contact:" + account.homeserver.absoluteString + "\n" + account.userId + "\n" + peer
            }
        }
    }

    func organization(of entry: DirectoryEntry) -> RoomDirectoryOrganization {
        directoryOrganization[Self.fingerprint(entry.key)] ?? .init()
    }

    func organize(_ entry: DirectoryEntry, action: RoomDirectoryOrganization.Action, sessionID: UUID) {
        guard accountSessionID == sessionID, let account else { return }
        if case .agent(let id) = entry, !agents.contains(where: { $0.id == id }) { return }
        let key = Self.fingerprint(entry.key)
        let previous = organization(of: entry)
        var updated = previous
        updated.apply(action)
        guard updated != previous else { return }
        var next = directoryOrganization
        next[key] = updated == RoomDirectoryOrganization() ? nil : updated
        do {
            try RoomKeychain.save(next, key: Self.directoryOrganizationKey(account))
            directoryOrganization = next
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private static func directoryOrganizationKey(_ account: AccountCredentials) -> String {
        "directory-organization-" + fingerprint(account.origin.absoluteString + "\n" + account.profile.code)
    }

    func draftAccess(in chat: RoomChat) -> RoomDraftAccess? {
        guard contactState?.conversationDrafts == true, let account, organization(of: chat) != nil,
              chats.contains(where: { $0.id == chat.id }) else { return nil }
        let localID = Self.fingerprint("\(account.origin.absoluteString)\n\(account.profile.code)\n\(chat.preferenceKey)")
        return .init(chatID: chat.id, key: chat.preferenceKey, sessionID: accountSessionID, localID: localID)
    }

    func readDraft(_ access: RoomDraftAccess) async throws -> RoomAccountDraftValue {
        try await requestDraft(access, pending: nil)
    }

    func writeDraft(_ draft: RoomAccountDraftValue, access: RoomDraftAccess) async throws -> RoomAccountDraftValue {
        try await requestDraft(access, pending: draft)
    }

    private func requestDraft(_ access: RoomDraftAccess, pending: RoomAccountDraftValue?) async throws -> RoomAccountDraftValue {
        struct Reply: Decodable {
            struct Draft: Decodable {
                let key: String
                let version: Int
                let text: String
            }
            let draft: Draft
        }
        guard let current = account, access.sessionID == accountSessionID,
              let chat = chats.first(where: { $0.id == access.chatID }),
              draftAccess(in: chat) == access, !Task.isCancelled else { throw CancellationError() }
        let service = FriendsTransport(http: http, origin: current.origin)
        var fields = ["actorCode": current.profile.code, "key": access.key]
        if let pending { fields["text"] = pending.text }
        let reply = try await service.action(Reply.self, pending == nil ? "conversation-draft" : "conversation-draft-set",
            token: current.token, fields: fields, numbers: pending.map { ["version": $0.version] } ?? [:])
        guard accountSessionID == access.sessionID, account?.token == current.token,
              let currentChat = chats.first(where: { $0.id == access.chatID }),
              draftAccess(in: currentChat) == access, reply.draft.key == access.key,
              reply.draft.version >= 0, !Task.isCancelled else { throw CancellationError() }
        return .init(version: reply.draft.version, text: reply.draft.text)
    }

    func canMute(_ chat: RoomChat) -> Bool {
        supportsConversationMute && (chat.kind == .friend || chat.kind == .group)
    }

    func organizationPending(for chat: RoomChat) -> Bool {
        pendingConversationPreferences.contains(chat.preferenceKey)
    }

    var hasArchivedConversations: Bool {
        conversationPreferences?.values.contains(where: \.archived) == true
    }

    func organize(_ chat: RoomChat, field: RoomConversationPreference.Field, value: Bool, sessionID: UUID) async {
        guard accountSessionID == sessionID, let current = account, let previous = organization(of: chat),
              field != .muted || canMute(chat),
              chats.contains(where: { $0.id == chat.id }),
              pendingConversationPreferences.insert(previous.key).inserted else { return }
        defer {
            if accountSessionID == sessionID { pendingConversationPreferences.remove(previous.key) }
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        do {
            let result = try await service.action(ConversationPreferenceReply.self, "conversation-preferences-set",
                token: current.token, fields: ["actorCode": current.profile.code, "key": previous.key, "field": field.rawValue],
                numbers: ["version": previous.version], flags: ["value": value])
            guard accountSessionID == sessionID, result.preference.key == previous.key,
                  result.revision >= conversationPreferencesRevision else { return }
            conversationPreferences?[previous.key] = result.preference
            conversationPreferencesRevision = result.revision
        } catch {
            guard accountSessionID == sessionID, !Task.isCancelled else { return }
            _ = await refreshFriendsState(current)
            guard accountSessionID == sessionID, !Task.isCancelled else { return }
            errorMessage = (error as? RoomServerError)?.status == 409
                ? String(localized: "This chat changed on another device. Review the latest state and try again.")
                : error.localizedDescription
        }
    }

    func saveContactPreference(_ preference: RoomContactPreference, expectedSessionID: UUID) async throws {
        guard accountSessionID == expectedSessionID, !Task.isCancelled else { throw CancellationError() }
        guard let current = account, contactPreferences != nil else {
            throw RoomServerError(status: 401, message: String(localized: "Sign in again to edit this contact."))
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        var flags = ["favorite": preference.favorite, "hidden": preference.hidden]
        if contactState?.contactLabelOverrides == true {
            flags["labelsSet"] = preference.labelsSet == true || !preference.labels.isEmpty
        }
        do {
            let result = try await service.action(ContactPreferenceReply.self, "contact-preferences-set", token: current.token,
                fields: ["actorCode": current.profile.code, "code": preference.code, "alias": preference.alias, "note": preference.note],
                numbers: ["version": preference.version],
                flags: flags,
                lists: ["labels": preference.labels])
            guard accountSessionID == expectedSessionID, !Task.isCancelled,
                  result.contactPreference.code == preference.code else { throw CancellationError() }
            if (contactPreferences?[preference.code]?.version ?? 0) <= result.contactPreference.version {
                var latest = result.contactPreference
                latest.labelsSet = (result.labelsSet ?? latest.labelsSet) == true || !latest.labels.isEmpty
                contactPreferences?[preference.code] = latest
            }
            contactPreferencesRevision = max(contactPreferencesRevision, result.revision)
        } catch let problem as RoomServerError where problem.status == 409 {
            guard accountSessionID == expectedSessionID, !Task.isCancelled else { throw CancellationError() }
            await refresh()
            guard accountSessionID == expectedSessionID, !Task.isCancelled else { throw CancellationError() }
            throw RoomServerError(status: 409, message: String(localized: "This contact changed on another device. Reopen the editor to update it."))
        }
    }

    func answerReceivedAgent(_ id: String, from route: RoomContactRoute, decision: RoomReceivedAgentInvitation.Decision) async {
        guard !Task.isCancelled, accountSessionID == route.sessionID, let current = account,
              let invitation = receivedAgentInvitations.first(where: { $0.id == id && $0.owner.code == route.code }),
              invitation.status == .pending, receivedAgentInvitationActions.insert(id).inserted else { return }
        defer {
            if accountSessionID == route.sessionID { receivedAgentInvitationActions.remove(id) }
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        do {
            let answer = try await service.action(ReceivedAgentReply.self, "card-received-answer", token: current.token,
                fields: ["actorCode": current.profile.code, "cardId": id, "decision": decision.rawValue])
            guard accountSessionID == route.sessionID else { return }
            guard answer.invitation.id == id, answer.invitation.owner.code == invitation.owner.code,
                  answer.invitation.status != .pending else { throw Self.receivedAgentChanged() }
            receivedAgentMutation += 1
            if let index = receivedAgentInvitations.firstIndex(where: { $0.id == id }) {
                receivedAgentInvitations[index] = answer.invitation
            }
        } catch {
            guard accountSessionID == route.sessionID, !Task.isCancelled else { return }
            errorMessage = String(localized: "Couldn’t update this Agent invitation. Refresh and try again.")
            await loadReceivedAgents(current, more: false)
        }
    }

    func sentAgentRequests(sessionID: UUID, query: String, status: RoomSentAgentRequest.Status?,
                           before: RoomReceivedAgentPage.Cursor?) async throws -> RoomSentAgentRequestsPage {
        guard accountSessionID == sessionID, let current = account else { throw CancellationError() }
        var fields = ["actorCode": current.profile.code, "query": String(decoding: query.utf16.prefix(80), as: UTF16.self)]
        fields["status"] = status?.rawValue
        var objects: [String: [String: any Sendable]] = [:]
        if let before { objects["before"] = ["createdAt": before.createdAt, "id": before.id] }
        let result = try await FriendsTransport(http: http, origin: current.origin)
            .action(RoomSentAgentRequestsPage.self, "card-sent-requests", token: current.token, fields: fields, objects: objects)
        guard accountSessionID == sessionID, !Task.isCancelled else { throw CancellationError() }
        return result
    }

    func withdrawSentAgentRequest(_ item: RoomSentAgentRequest, sessionID: UUID) async throws {
        guard accountSessionID == sessionID, let current = account else { throw CancellationError() }
        _ = try await FriendsTransport(http: http, origin: current.origin)
            .action(Success.self, "card-sent-request-withdraw", token: current.token,
                    fields: ["actorCode": current.profile.code, "requestId": item.id])
        guard accountSessionID == sessionID, !Task.isCancelled else { throw CancellationError() }
    }

    func openSentAgentRequest(_ item: RoomSentAgentRequest, sessionID: UUID) async throws -> RoomChat? {
        struct Destination: Decodable, Sendable { let conversationId: String; let url: URL }

        guard accountSessionID == sessionID, let current = account else { return nil }
        let service = FriendsTransport(http: http, origin: current.origin)
        let destination = try await service.action(Destination.self, "card-sent-request-open", token: current.token,
            fields: ["actorCode": current.profile.code, "requestId": item.id])
        guard accountSessionID == sessionID, !Task.isCancelled else { return nil }
        guard destination.conversationId == item.conversationId,
              let token = Self.serviceLink(destination.url, origin: current.origin, field: "card") else {
            throw Self.receivedAgentChanged()
        }
        let previousVersion = sharedCards["shared/" + item.conversationId]?.version
        let revision = sharedCardRevision
        let result = try await service.action(RoomSharedConversation.self, "card-view", token: current.token,
            fields: ["token": token, "conversationId": item.conversationId])
        guard accountSessionID == sessionID, !Task.isCancelled else { return nil }
        let card = RoomSharedCard(conversationId: item.conversationId, token: token, name: item.agentName,
                                  description: "", ownerName: item.owner.name, ownerCode: item.owner.code)
        return try await retainOpenedSharedCard(result, card: card, account: current,
                                                previousVersion: previousVersion, revision: revision)
    }

    func openReceivedAgent(_ id: String, from route: RoomContactRoute) async -> RoomChat? {
        guard !Task.isCancelled, accountSessionID == route.sessionID, let current = account,
              let invitation = receivedAgentInvitations.first(where: { $0.id == id && $0.owner.code == route.code }),
              let conversationId = invitation.conversationId, let url = invitation.url,
              receivedAgentInvitationActions.insert(id).inserted else { return nil }
        defer {
            if accountSessionID == route.sessionID { receivedAgentInvitationActions.remove(id) }
        }
        let chatId = "shared/" + conversationId
        let previousVersion = sharedCards[chatId]?.version
        let revision = sharedCardRevision
        let service = FriendsTransport(http: http, origin: current.origin)
        do {
            guard let token = Self.serviceLink(url, origin: current.origin, field: "card") else { throw Self.receivedAgentChanged() }
            let result = try await service.action(RoomSharedConversation.self, "card-view", token: current.token,
                fields: ["token": token, "conversationId": conversationId])
            guard !Task.isCancelled, accountSessionID == route.sessionID,
                  receivedAgentInvitations.contains(where: {
                      $0.id == id && $0.owner.code == route.code && $0.conversationId == conversationId && $0.url == url
                  }) else { return nil }
            guard result.conversation.id == conversationId else { throw Self.receivedAgentChanged() }
            let card = RoomSharedCard(conversationId: conversationId, token: token, name: invitation.agent.name,
                description: invitation.agent.description, ownerName: contactProfile(for: route)?.person.name ?? invitation.owner.name,
                avatarProfile: invitation.agent.profile?.metadata, invitationID: invitation.id, ownerCode: invitation.owner.code, onboarding: invitation.agent.onboarding)
            return try await retainOpenedSharedCard(result, card: card, account: current,
                previousVersion: previousVersion, revision: revision)
        } catch {
            guard accountSessionID == route.sessionID, !Task.isCancelled else { return nil }
            if Self.sharedCardUnavailable(error), let previousVersion,
               isCurrentSharedCard(chatId, version: previousVersion, revision: revision) {
                discardSharedCards([chatId], account: current)
                rebuild()
            }
            errorMessage = String(localized: "Couldn’t open this shared conversation. Refresh and try again.")
            await loadReceivedAgents(current, more: false)
            return nil
        }
    }

    func requestNotifications() async -> Bool {
        guard Self.pushConfigured else {
            errorMessage = "Notifications are unavailable in this build."
            return false
        }
        do {
            let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
            if granted { UIApplication.shared.registerForRemoteNotifications() }
            return granted
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    func restoreNotificationRegistration() async {
        guard account != nil, Self.pushConfigured else { return }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        if settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func updatePushToken(_ token: String) async {
        guard let current = account, Self.pushConfigured, registeredPushToken != token else { return }
        let service = FriendsTransport(http: http, origin: current.origin)
        do {
            do {
                _ = try await service.action(Success.self, "mobile-push-register", token: current.token,
                                             fields: ["token": token], numbers: ["groupMessages": 1])
            } catch let error as RoomServerError where error.status == 400 && error.code == "invalid_input"
                && account?.token == current.token {
                // Older Friends servers accept only the device token.
                _ = try await service.action(Success.self, "mobile-push-register", token: current.token, fields: ["token": token])
            }
            if account?.token == current.token { registeredPushToken = token }
        } catch {
            if account?.token == current.token { errorMessage = error.localizedDescription }
        }
    }

    func openNotice(_ notice: RoomPushNotice) async {
        guard let current = noticeAccount(notice) else { return }
        let sessionID = accountSessionID
        openingNotice = notice.presentationId
        noticeApprovalAuthority = nil
        var approvalAuthority: RoomApprovalNoticeAuthority?
        if notice.kind == "friend" {
            guard let state = await refreshFriendsState(current), !Task.isCancelled, accountSessionID == sessionID,
                  account?.token == current.token, openingNotice == notice.presentationId,
                  let access = state.directMessageAccess(for: notice.id),
                  let chat = chats.first(where: { $0.kind == .friend && $0.id == notice.id }) else { return }
            let request = RoomDirectNoticeRequest(presentationID: notice.presentationId,
                actorCode: current.profile.code, peerCode: notice.id, access: access)
            guard await loadFriendMessages(chat, account: current, notification: request),
                  contactState?.directMessageAccess(for: notice.id) == request.access else { return }
        } else if notice.kind == "group" {
            if session == nil { await refreshFriendsState(current) }
            guard account?.token == current.token, session?.code == current.profile.code,
                  await loadGroupMessages(notice.id, account: current, notification: notice.presentationId) else { return }
        } else {
            guard let target = notice.approvalTarget else { return }
            let expected = approvalNoticeAuthority(for: target)
            guard expected != nil || !didRestoreAccountCaches else { return }
            // A cold start restores pairing credentials only after Friends confirms the account.
            guard await refreshFriendsState(current) != nil, isOpeningNotice(notice, sessionID: sessionID, account: current),
                  let active = approvalNoticeAuthority(for: target), expected == nil || expected == active,
                  let transport = source(target.sourceID) else { return }
            let fresh = await refreshPairedSource(transport, forNotice: true) {
                self.isOpeningNotice(notice, sessionID: sessionID, account: current)
            }
            guard isOpeningNotice(notice, sessionID: sessionID, account: current) else { return }
            rebuild()
            guard fresh, approval(for: target, expected: active) != nil else { return }
            approvalAuthority = active
        }
        guard isOpeningNotice(notice, sessionID: sessionID, account: current) else { return }
        noticeApprovalAuthority = approvalAuthority
        noticeFocus = notice
    }

    private func isOpeningNotice(_ notice: RoomPushNotice, sessionID: UUID, account current: AccountCredentials) -> Bool {
        !Task.isCancelled && openingNotice == notice.presentationId && accountSessionID == sessionID
            && account?.token == current.token && session?.code == current.profile.code
    }

    func claimNoticeFocus(_ notice: RoomPushNotice) -> Bool {
        guard noticeFocus?.presentationId == notice.presentationId else { return false }
        defer {
            noticeFocus = nil
            noticeApprovalAuthority = nil
        }
        guard openingNotice == notice.presentationId else { return false }
        if notice.kind == "approval" {
            guard noticeAccount(notice) != nil, let target = notice.approvalTarget, let authority = noticeApprovalAuthority,
                  approval(for: target, expected: authority) != nil else { return false }
        }
        return true
    }

    func approval(for notice: RoomPushNotice) -> RoomApproval? {
        guard noticeAccount(notice) != nil, let target = notice.approvalTarget else { return nil }
        return approval(for: target)
    }

    private func approvalNoticeAuthority(for target: RoomApprovalNoticeTarget) -> RoomApprovalNoticeAuthority? {
        guard let transport = source(target.sourceID) else { return nil }
        return .init(accountSessionID: accountSessionID, accountFingerprint: Self.fingerprint(transport.account.token),
                     sourceOrigin: transport.source.url, deviceFingerprint: Self.fingerprint(transport.source.deviceToken))
    }

    private func approval(for target: RoomApprovalNoticeTarget, expected: RoomApprovalNoticeAuthority? = nil) -> RoomApproval? {
        guard onlineSources.contains(target.sourceID), let active = approvalNoticeAuthority(for: target),
              let route = decisionRoutes[target.approvalID] else { return nil }
        let observed = RoomApprovalNoticeTarget(sourceID: route.source.sourceId, requestID: route.source.value)
        return target.approval(in: approvals, observedTarget: observed, expected: expected ?? active, active: active)
    }

    func chat(for notice: RoomPushNotice) -> RoomChat? {
        guard noticeAccount(notice) != nil, notice.kind == "group" || notice.kind == "friend" else { return nil }
        let kind: RoomChatKind = notice.kind == "group" ? .group : .friend
        return chats.first { $0.kind == kind && $0.id == notice.id }
    }

    private func noticeAccount(_ notice: RoomPushNotice) -> AccountCredentials? {
        guard let current = account, ["friend", "group", "approval"].contains(notice.kind),
              notice.recipientCode.map({ $0 == current.profile.code }) ?? (notice.kind != "group") else { return nil }
        if let fingerprint = notice.recipientService {
            guard notice.recipientCode == current.profile.code,
                  var origin = URLComponents(url: current.origin, resolvingAgainstBaseURL: false) else { return nil }
            if origin.port == (origin.scheme == "https" ? 443 : 80) { origin.port = nil }
            origin.path = ""
            guard let normalized = origin.url?.absoluteString else { return nil }
            let active = SHA256.hash(data: Data(normalized.utf8)).map { String(format: "%02x", $0) }.joined()
            guard active == fingerprint else { return nil }
        }
        return current
    }

    private static var pushConfigured: Bool {
        let environment = Bundle.main.object(forInfoDictionaryKey: "AgentRoomPushEnvironment") as? String
        return environment == "development" || environment == "production"
    }

    private func source(_ id: String) -> SourceTransport? {
        guard !retiredSourceIds.contains(id), let account,
              let credentials = sourceCredentials.first(where: { $0.sourceId == id }) else { return nil }
        return SourceTransport(http: http, account: account, source: credentials)
    }

    private func restoreAccountSources(_ current: AccountCredentials, restoreLegacySharedCards: Bool = false) {
        directoryOrganization = RoomKeychain.data([String: RoomDirectoryOrganization].self,
                                                   key: Self.directoryOrganizationKey(current)) ?? [:]
        let stored = RoomKeychain.data([SourceCredentials].self, key: "sources") ?? []
        sourceCredentials = stored.filter { $0.accountCode == current.profile.code && $0.accountOrigin == current.origin }
        receipts = RoomKeychain.data([String: Receipt].self, key: "receipts") ?? [:]
        friendsTextOutbox = RoomKeychain.data([String: FriendsTextSubmission].self, key: "friends-text-outbox") ?? [:]
        let savedCards: [String: RoomSharedCard]
        var needsMigration = false
        if let cached = RoomKeychain.data(SavedSharedCards.self, key: "shared-cards"),
           cached.origin == current.origin, cached.accountCode == current.profile.code {
            savedCards = cached.cards
        } else if restoreLegacySharedCards,
                  let legacy = RoomKeychain.data([String: RoomSharedCard].self, key: "shared-cards") {
            savedCards = legacy
            needsMigration = true
        } else {
            savedCards = [:]
            RoomKeychain.remove("shared-cards")
        }
        sharedCards = savedCards.filter { id, card in
            id == "shared/" + card.conversationId
                && UUID(uuidString: card.conversationId)?.uuidString.lowercased() == card.conversationId
        }.mapValues { CachedSharedCard(card: $0, verification: .unverified) }
        if savedCards.count != sharedCards.count || needsMigration {
            try? saveSharedCards(sharedCards, account: current)
        }
        friendRead = RoomKeychain.data([String: String].self, key: "friend-read") ?? [:]
        didRestoreAccountCaches = true
    }

    private func clearAccount() {
        for load in portraitLoads.values { load.cancel() }
        portraitLoads.removeAll()
        portraitCache.removeAll()
        startingAgentRunActivity = nil
        stopAgentRunActivity()
        if let current = account {
            let partition = localPartition(current)
            queueHistoryWrite { history in try? await history.remove(partition: partition) }
        }
        preloadTask?.cancel()
        preloadTask = nil
        preloadedTimeline = [:]
        lastCachedTimelines = [:]
        lastCachedAgents = nil
        needsSourceDirectoryRefresh = false
        cachedWorkspaceAgents = []
        loadedDirectory = false
        restoredLocalDirectory = false
        inboxRevision = nil
        groupPreviews = [:]
        account = nil
        didRestoreAccountCaches = false
        session = nil
        signInMethods = .loading
        errorMessage = nil
        challenge = nil
        providerLink = nil
        pendingInvite = nil
        incomingInvite = nil
        incomingContact = nil
        incomingSharedCard = nil
        sharedCards = [:]
        sharedCardRevision = nil
        sharedCardVerification = nil
        sharedCardsFallbackCheckedAt = nil
        sharedAccess = [:]
        pendingSharedRequests = [:]
        sentAgentRequestsRevision = nil
        ownedShareStatusesRevision = nil
        receivedAgentInvitations = []
        receivedAgentInvitationCursor = nil
        receivedChatCursor = nil
        receivedChatPageRevision = nil
        loadingMoreReceivedChats = false
        sharedCardDenials.removeAll()
        sharedCardDenialGeneration = 0
        receivedAgentInvitationLoad = nil
        receivedAgentInvitationActions = []
        receivedAgentInvitationError = nil
        receivedAgentRevision = nil
        receivedAgentPageCount = 0
        receivedAgentMutation = 0
        receivedAgentLastAttempt = nil
        refreshTask?.cancel()
        refreshTask = nil
        refreshID = nil
        friendsRefreshTask?.cancel()
        friendsRefreshTask = nil
        friendsRefreshID = nil
        friendsWatchRevision = nil
        friendsMetadataTask?.cancel()
        friendsMetadataTask = nil
        friendsMetadataNeedsRefresh = false
        deferredInviteURL = nil
        contactState = nil
        supportsFriendReplies = false
        supportsFriendReactions = false
        supportsFriendImageWrites = false
        friendImageEligibility.removeAll()
        supportsSourceRetirement = false
        supportsPrivateReadPositions = false
        supportsGroupReadPositions = false
        directoryOrganization = [:]
        contactPreferences = nil
        contactPreferencesRevision = 0
        conversationPreferences = nil
        supportsConversationMute = false
        conversationPreferencesRevision = 0
        pendingConversationPreferences.removeAll()
        conversationReads = nil
        conversationReadsRevision = 0
        conversationReadHeads = [:]
        pendingConversationReadActions = []
        for pending in pendingAgentReads.values { pending.task.cancel() }
        pendingAgentReads.removeAll()
        renderedAgentReadTails = [:]
        sharedReadHeads = [:]
        friendPreviews = [:]
        loadedChatPreviews = [:]
        nextChatPreviewRead = [:]
        activeChatPreviewReads = []
        friendRead = [:]
        confirmedFriendsRead = [:]
        pendingFriendsRead = [:]
        friendLoads = [:]
        deniedDirectHistory = [:]
        friendsMessageHistory = [:]
        groupSummaries = [:]
        groupDetails = [:]
        groupAccess = RoomFriendsGroupAccess()
        groupOutsideDirectory = nil
        groupLoads = [:]
        sourceCredentials = []
        sourceStates = [:]
        sourceStateReads = .init()
        registeredPushToken = nil
        noticeFocus = nil
        noticeApprovalAuthority = nil
        accountSources = []
        accountWorkspaceRoutes = [:]
        accountWorkspaceIndex = [:]
        accountWorkspaceRecent = [:]
        agentDetailLoads = [:]
        deniedWorkspaceHistory = []
        sourceHistoryEpochs = [:]
        removedPairedThreads = []
        discoveredMatrixConnections = []
        retiredSourceIds = []
        messages = [:]
        receipts = [:]
        pendingTextAttachments = [:]
        pendingPhotos = [:]
        friendsTextOutbox = [:]
        sendingFriendsText = [:]
        friendReactionWrites.removeAll()
        onlineSources = []
        for key in ["account", "sources", "receipts", "shared-cards", "friend-read"] { RoomKeychain.remove(key) }
        rebuild()
    }

    private static func inviteToken(_ value: String, origin: URL) -> String? {
        guard let url = URL(string: value) else { return nil }
        return serviceLink(url, origin: origin, field: "invite")
    }

    private static func serviceLink(_ url: URL, origin: URL, field: String) -> String? {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.path == "/friends", parts.query == nil,
              let fragment = parts.fragment, fragment.hasPrefix(field + "=") else { return nil }
        let token = String(fragment.dropFirst(field.count + 1))
        guard token.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else { return nil }
        parts.path = ""
        parts.fragment = nil
        guard let rawOrigin = parts.url, RoomHTTP.origin(rawOrigin.absoluteString) == origin else { return nil }
        return token
    }

    private func discardSourceState(_ sourceId: String) {
        if agentRunActivities.route?.sourceID == sourceId { stopAgentRunActivity() }
        sourceStates.removeValue(forKey: sourceId)
        onlineSources.remove(sourceId)
        discardSourceMessages(sourceId)
    }

    private func discardSourceMessages(_ sourceId: String) {
        sourceHistoryEpochs[sourceId] = UUID()
        let prefix = "workspace/" + sourceId + "/"
        let affected = Set(messages.keys).union(friendsMessageHistory.keys).union(agentDetailLoads.keys)
            .union(lastCachedTimelines.keys).filter { $0.hasPrefix(prefix) }
        for key in affected {
            messages.removeValue(forKey: key)
            friendsMessageHistory.removeValue(forKey: key)
            agentDetailLoads.removeValue(forKey: key)
            lastCachedTimelines.removeValue(forKey: key)
        }
        if let account {
            let partition = localPartition(account)
            queueHistoryWrite { history in try? await history.remove(partition: partition, keyPrefix: "timeline/" + prefix) }
        }
    }

    private func discardGroup(_ id: String) {
        groupLoads.removeValue(forKey: id)
        groupDetails.removeValue(forKey: id)
        discardGroupHistory(id)
        removeLocalTimeline("group/" + id)
    }

    private func discardGroupHistory(_ id: String) {
        friendsMessageHistory.removeValue(forKey: id)
        messages.removeValue(forKey: id)
        confirmedFriendsRead.removeValue(forKey: id)
        pendingFriendsRead.removeValue(forKey: id)
    }

    private func invalidateGroup(_ id: String) {
        groupAccess.revoke(id)
        if groupOutsideDirectory == id { groupOutsideDirectory = nil }
        groupSummaries.removeValue(forKey: id)
        discardGroup(id)
    }

    private func denyDirectHistory(_ id: String) {
        deniedDirectHistory[id] = UUID()
        discardFriendTimeline(id)
    }

    private func denyPairedThread(_ chatID: String, sourceID: String) {
        sourceHistoryEpochs[sourceID] = UUID()
        removedPairedThreads.insert(chatID)
        threadRoutes.removeValue(forKey: chatID)
        accountWorkspaceIndex.removeValue(forKey: chatID)
        accountWorkspaceRecent.removeValue(forKey: chatID)
        handleWorkspaceHistoryDenial(404, chatID: chatID)
    }

    private func handleWorkspaceHistoryDenial(_ status: Int, chatID: String) {
        if status == 401 {
            clearAccount()
            errorMessage = String(localized: "Your account session expired. Sign in again to continue.")
            return
        }
        deniedWorkspaceHistory.insert(chatID)
        agentDetailLoads.removeValue(forKey: chatID)
        messages.removeValue(forKey: chatID)
        removeLocalTimeline(chatID)
        rebuild()
    }

    private func discardFriendTimeline(_ id: String) {
        guard messages[id] != nil || friendsMessageHistory[id] != nil || friendLoads[id] != nil else { return }
        removeLocalTimeline("direct/" + id)
        friendLoads.removeValue(forKey: id)
        friendImageEligibility.removeValue(forKey: id)
        friendsMessageHistory.removeValue(forKey: id)
        messages.removeValue(forKey: id)
        confirmedFriendsRead.removeValue(forKey: id)
        pendingFriendsRead.removeValue(forKey: id)
    }

    private func discardChangedFriendTimelines(from previous: FriendState?, to current: FriendState) {
        let versions: (FriendState?) -> [String: Int] = { state in
            Dictionary((state?.relationships ?? []).filter { $0.state == "accepted" }.map { ($0.person.code, $0.version) },
                       uniquingKeysWith: { _, latest in latest })
        }
        let old = versions(previous)
        let active = versions(current)
        let readable = Set(active.keys).union((current.socialContacts ?? []).filter(\.canMessage).map(\.person.code))
        for id in Set(friends.map(\.id)).union(friendLoads.keys)
            where !readable.contains(id) || old[id] != active[id] {
            discardFriendTimeline(id)
        }
    }

    private func groupMessage(_ message: FriendGroupMessage, agents: [FriendGroupDetail.Agent], account: AccountCredentials) -> RoomMessage {
        let isAgent = message.agentId != nil
        let target = message.targetAgentId.map { id in agents.first { $0.id == id }?.name ?? String(localized: "Group Agent") }
        return RoomMessage(id: message.id, text: message.text, sender: message.name, isMine: !isAgent && message.from == account.profile.code,
                           time: message.createdAt, outgoingClientID: isAgent || message.from != account.profile.code ? nil :
                               RoomFriendSendReceipt.outgoingID(receipt: message.receipt, legacyID: message.outgoingClientId,
                                                                messageID: message.id, required: contactState?.messageReceiptVersion == 1),
                           isAgent: isAgent, senderId: message.agentId ?? message.from,
                           targetAgentName: target, agentJobState: message.jobState, replyTo: message.replyTo,
                           friendReactions: message.reactions ?? [], friendWebLink: message.content?.link, friendMedia: message.content?.files)
    }

    private func friendMessage(_ message: FriendMessage, chat: RoomChat, account: AccountCredentials) -> RoomMessage {
        let mine = message.from == account.profile.code
        return RoomMessage(id: message.id, text: message.text, sender: mine ? account.profile.name : chat.title,
                           isMine: mine, time: message.createdAt, outgoingClientID: mine ?
                               RoomFriendSendReceipt.outgoingID(receipt: message.receipt, legacyID: message.outgoingClientId,
                                                                messageID: message.id, required: contactState?.messageReceiptVersion == 1) : nil,
                           senderId: message.from, replyTo: message.replyTo,
                           friendImage: message.image?.isSupported == true ? message.image : nil,
                           friendReactions: message.reactions ?? [], friendWebLink: message.content?.link, friendMedia: message.content?.files)
    }

    private func sharedChat(_ card: RoomSharedCard) -> RoomChat {
        let id = "shared/" + card.conversationId
        let last = messages[id]?.last
        let sequence = [sharedReadHeads[id]?.sequence, conversationReadHeads[id]?.sequence].compactMap { $0 }.max()
        return RoomChat(id: id, title: card.name, summary: last?.chatPreview ?? "",
                        kind: .agent, time: last?.time ?? card.lastActivityAt,
                        unreadCount: (sequence ?? 0) > lastReadSequence(in: id) ? 1 : 0,
                        agentID: id, readSequence: sequence, manualUnread: conversationReads?[id]?.manualUnread == true)
    }

    private func hydrateReceivedConversations(
        _ invitations: [RoomReceivedAgentInvitation], revision: Int, observedDenials: Int, account current: AccountCredentials
    ) {
        guard account?.token == current.token, sharedCardRevision.map({ revision >= $0 }) ?? true else { return }
        var cards = sharedCards
        for invitation in invitations {
            guard let id = invitation.conversationId, let url = invitation.url,
                  let token = Self.serviceLink(url, origin: current.origin, field: "card") else { continue }
            let key = "shared/" + id
            if let existing = cards[key] {
                guard existing.card.token == token else { continue }
                rememberSharedReadHead(sequence: invitation.readSequence, baseline: invitation.readBaseline, for: key)
                guard existing.card.invitationID == nil || existing.card.avatarProfile == nil || existing.card.ownerCode == nil else { continue }
                var card = existing.card
                card.avatarProfile = invitation.agent.profile?.metadata ?? card.avatarProfile
                card.invitationID = invitation.id
                card.ownerCode = invitation.owner.code
                if card.avatarProfile != existing.card.avatarProfile || card.invitationID != existing.card.invitationID
                    || card.ownerCode != existing.card.ownerCode {
                    cards[key] = CachedSharedCard(card: card, verification: existing.verification)
                }
                continue
            }
            if let denial = sharedCardDenials[key],
               observedDenials < denial.generation || revision <= denial.revision { continue }
            sharedCardDenials.removeValue(forKey: key)
            rememberSharedReadHead(sequence: invitation.readSequence, baseline: invitation.readBaseline, for: key)
            let card = RoomSharedCard(conversationId: id, token: token, name: invitation.agent.name,
                description: invitation.agent.description, ownerName: invitation.owner.name, lastActivityAt: invitation.conversationUpdatedAt,
                avatarProfile: invitation.agent.profile?.metadata, invitationID: invitation.id, ownerCode: invitation.owner.code, onboarding: invitation.agent.onboarding)
            cards[key] = CachedSharedCard(card: card, verification: .verified)
        }
        if cards.count != sharedCards.count || cards.contains(where: { sharedCards[$0.key]?.version != $0.value.version }) {
            sharedCards = cards
            try? saveSharedCards(cards, account: current)
        }
    }

    private func applyReceivedChatIndex(_ page: RoomReceivedAgentPage, observedDenials: Int, account current: AccountCredentials) {
        guard sharedCardRevision.map({ page.revision >= $0 }) ?? true else { return }
        _ = observeSharedCardRevision(page.revision)
        if receivedChatPageRevision != page.revision {
            receivedChatPageRevision = page.revision
            receivedChatCursor = page.nextCursor
        }
        hydrateReceivedConversations(page.invitations, revision: page.revision, observedDenials: observedDenials, account: current)
    }

    func loadMoreReceivedChats() async {
        guard let current = account, let cursor = receivedChatCursor, let revision = receivedChatPageRevision,
              !loadingMoreReceivedChats else { return }
        let sessionID = accountSessionID
        let observedDenials = sharedCardDenialGeneration
        loadingMoreReceivedChats = true
        defer {
            if accountSessionID == sessionID { loadingMoreReceivedChats = false }
        }
        let service = FriendsTransport(http: http, origin: current.origin)
        do {
            let page = try await service.receivedAgents(current, before: cursor, conversationsOnly: true)
            guard accountSessionID == sessionID, receivedChatPageRevision == revision, !Task.isCancelled else { return }
            guard page.revision == revision else { _ = await refreshFriendsState(current); return }
            hydrateReceivedConversations(page.invitations, revision: revision, observedDenials: observedDenials, account: current)
            receivedChatCursor = page.nextCursor
            rebuild()
        } catch {
            if accountSessionID == sessionID, !Task.isCancelled { errorMessage = error.localizedDescription }
        }
    }

    private func saveSharedCards(_ cards: [String: CachedSharedCard], account: AccountCredentials) throws {
        try RoomKeychain.save(SavedSharedCards(origin: account.origin, accountCode: account.profile.code, cards: cards.mapValues(\.card)),
                              key: "shared-cards")
    }

    private func retainOpenedSharedCard(
        _ result: RoomSharedConversation, card: RoomSharedCard, account current: AccountCredentials,
        previousVersion: UUID?, revision: Int?
    ) async throws -> RoomChat? {
        let id = "shared/" + card.conversationId
        let latestRevision = sharedCardRevision
        let latestVersion = sharedCards[id]?.version
        let opened: RoomSharedConversation
        if latestRevision != revision || latestVersion != previousVersion {
            opened = try await viewSharedCard(card, account: current)
        } else {
            opened = result
        }
        guard account?.token == current.token, !Task.isCancelled,
              latestRevision == sharedCardRevision, latestVersion == sharedCards[id]?.version,
              opened.conversation.id == card.conversationId else { return nil }
        var next = sharedCards
        var retained = card
        if retained.ownerCode == nil, let cached = next[id]?.card, cached.token == card.token {
            retained.ownerCode = cached.ownerCode
        }
        next[id] = CachedSharedCard(card: retained, verification: .verified)
        try saveSharedCards(next, account: current)
        sharedCardDenials.removeValue(forKey: id)
        if sharedCards.isEmpty { sharedCardsFallbackCheckedAt = Date() }
        sharedCards = next
        retainSharedMessages(opened, card: card)
        return sharedChat(card)
    }

    private func discardSharedCards(_ ids: [String], account: AccountCredentials) {
        guard !ids.isEmpty else { return }
        sharedCardDenialGeneration += 1
        let revision = max(sharedCardRevision ?? 0, contactState?.revision ?? 0)
        for id in ids {
            sharedCardDenials[id] = (max(sharedCardDenials[id]?.revision ?? 0, revision), sharedCardDenialGeneration)
            sharedCards.removeValue(forKey: id)
            sharedAccess.removeValue(forKey: id)
            pendingSharedRequests.removeValue(forKey: id)
            messages.removeValue(forKey: id)
            renderedAgentReadTails.removeValue(forKey: id)
            sharedReadHeads.removeValue(forKey: id)
        }
        try? saveSharedCards(sharedCards, account: account)
    }

    private static func sharedCardUnavailable(_ error: Error) -> Bool {
        guard let status = (error as? RoomServerError)?.status else { return false }
        return status == 403 || status == 404
    }

    private func isCurrentSharedCard(_ id: String, version: UUID, revision: Int?) -> Bool {
        sharedCardRevision == revision && sharedCards[id]?.version == version && sharedCards[id]?.canRead == true
    }

    @discardableResult
    private func loadSharedMessages(_ id: String, account current: AccountCredentials) async -> Bool {
        guard let cached = sharedCards[id], cached.canRead else { return false }
        let revision = sharedCardRevision
        let card = cached.card
        let readID = UUID()
        agentDetailLoads[id] = readID
        defer {
            if agentDetailLoads[id] == readID { agentDetailLoads.removeValue(forKey: id) }
        }
        do {
            let result = try await viewSharedCard(card, account: current)
            guard account?.token == current.token, !Task.isCancelled, agentDetailLoads[id] == readID,
                  isCurrentSharedCard(id, version: cached.version, revision: revision),
                  result.conversation.id == card.conversationId else { return false }
            retainSharedMessages(result, card: card)
            return true
        } catch {
            guard account?.token == current.token, !Task.isCancelled, agentDetailLoads[id] == readID,
                  isCurrentSharedCard(id, version: cached.version, revision: revision), Self.sharedCardUnavailable(error) else { return false }
            discardSharedCards([id], account: current)
            rebuild()
            return false
        }
    }

    private func viewSharedCard(_ card: RoomSharedCard, account current: AccountCredentials) async throws -> RoomSharedConversation {
        try await FriendsTransport(http: http, origin: current.origin)
            .action(RoomSharedConversation.self, "card-view", token: current.token,
                    fields: ["token": card.token, "conversationId": card.conversationId])
    }

    private func observeSharedCardRevision(_ revision: Int?) -> Bool {
        guard let revision, sharedCardRevision.map({ $0 < revision }) ?? true else { return false }
        sharedCardRevision = revision
        markSharedCardsForVerification()
        return true
    }

    private func markSharedCardsForVerification() {
        for id in sharedCards.keys where sharedCards[id]?.verification == .verified {
            sharedCards[id]?.verification = .revalidating
        }
    }

    private func verifySharedCards(_ current: AccountCredentials, using service: FriendsTransport) async {
        guard account?.token == current.token, sharedCardVerification == nil,
              sharedCards.values.contains(where: { $0.verification != .verified }) else { return }
        let cards = sharedCards.sorted { $0.key < $1.key }
        let observedRevision = sharedCardRevision
        let request = UUID()
        sharedCardVerification = request
        defer { if sharedCardVerification == request { sharedCardVerification = nil } }

        var snapshotRevision: Int?
        var legacy = false
        var valid = Set<String>()
        do {
            for start in stride(from: 0, to: cards.count, by: 80) {
                let chunk = cards[start..<min(start + 80, cards.count)]
                let ids = chunk.map { $0.value.card.conversationId }
                guard account?.token == current.token, !Task.isCancelled else { return }
                if !legacy {
                    let page: RoomReceivedAgentPage?
                    do {
                        page = try await service.receivedAgents(current, verifyConversationIds: ids)
                    } catch let error as RoomServerError where [400, 404].contains(error.status) {
                        page = nil
                    }
                    if let page, let confirmed = page.validConversationIds {
                        guard account?.token == current.token, !Task.isCancelled else { return }
                        _ = observeSharedCardRevision(page.revision)
                        guard (snapshotRevision == nil || snapshotRevision == page.revision),
                              sharedCardRevision == page.revision, Set(confirmed).isSubset(of: Set(ids)) else { return }
                        snapshotRevision = page.revision
                        valid.formUnion(confirmed)
                        continue
                    }
                    guard snapshotRevision == nil else { return }
                    legacy = true
                }
                // Older servers can still authorize the individual private link.
                for (_, cached) in chunk {
                    guard account?.token == current.token, !Task.isCancelled else { return }
                    do {
                        let result = try await viewSharedCard(cached.card, account: current)
                        guard result.conversation.id == cached.card.conversationId else { return }
                        valid.insert(result.conversation.id)
                    } catch where Self.sharedCardUnavailable(error) {}
                }
            }
        } catch {
            return
        }
        guard account?.token == current.token, !Task.isCancelled else { return }
        guard sharedCardRevision == (snapshotRevision ?? observedRevision) else { return }
        sharedCardsFallbackCheckedAt = legacy ? Date() : nil

        var unauthorized: [String] = []
        // A direct open may have authorized a newer version while this request was in flight.
        for (id, cached) in cards where sharedCards[id]?.version == cached.version {
            if valid.contains(cached.card.conversationId) {
                if sharedCards[id]?.verification != .verified {
                    sharedCards[id] = CachedSharedCard(card: cached.card, verification: .verified)
                }
            } else {
                unauthorized.append(id)
            }
        }
        discardSharedCards(unauthorized, account: current)
        rebuild()
    }

    private func retainSharedMessages(_ result: RoomSharedConversation, card: RoomSharedCard, outgoingClientID: String? = nil) {
        let key = sharedChat(card).id
        if result.shareExpired == true || sharedAccess[key] != "expired" {
            sharedAccess[key] = result.shareExpired == true ? "expired" : result.access
        }
        pendingSharedRequests[key] = result.pendingRequestId
        let previousHead = sharedReadHeads[key]
        rememberSharedReadHead(sequence: result.readSequence, baseline: result.readBaseline, for: key)
        if let reply = result.messages.last(where: { $0.role == "agent" }), let sequence = reply.readSequence {
            renderedAgentReadTails[key] = .init(messageID: reply.id, sequence: sequence)
        } else {
            renderedAgentReadTails[key] = nil
        }
        let rows = result.messages.map { message in
            RoomMessage(id: message.id, text: message.text, sender: message.role == "visitor" ? session?.name ?? "You" : card.name,
                        isMine: message.role == "visitor", time: message.createdAt,
                        outgoingClientID: message.role == "visitor" && message.id == result.sentMessageId ? outgoingClientID : nil,
                        sharedRequestWithdrawn: message.status == "withdrawn")
        }
        if setTimeline(rows, chatID: key) || sharedReadHeads[key] != previousHead { rebuild() }
    }

    private func rememberSharedReadHead(sequence: Int?, baseline: Int?, for key: String) {
        guard sequence != nil || baseline != nil else { return }
        let previous = sharedReadHeads[key]
        sharedReadHeads[key] = .init(sequence: max(previous?.sequence ?? 0, sequence ?? 0),
                                     baseline: max(previous?.baseline ?? 0, baseline ?? 0))
    }

    private func accountWorkspaceOnline(_ sourceID: String) -> Bool {
        accountSources.first(where: { $0.id == sourceID })?.webChat?.online == true
    }

    private func workspaceReadSequence(chatID: String, reported: Int?) -> Int? {
        [reported, accountWorkspaceIndex[chatID]?.readSequence, renderedAgentReadTails[chatID]?.sequence,
         conversationReadHeads[chatID]?.sequence].compactMap { $0 }.max()
    }

    private func lastReadSequence(in chatID: String, reportedBaseline: Int? = nil) -> Int {
        max(reportedBaseline ?? 0, accountWorkspaceIndex[chatID]?.readBaseline ?? 0,
            renderedAgentReadTails[chatID]?.baseline ?? 0, sharedReadHeads[chatID]?.baseline ?? 0,
            conversationReads?[chatID]?.sequence ?? 0)
    }

    private func workspaceUnreadCount(chatID: String, sequence: Int?, baseline: Int?) -> Int {
        guard conversationReads != nil else { return 0 }
        return max(0, (sequence ?? 0) - lastReadSequence(in: chatID, reportedBaseline: baseline))
    }

    private func roomChat(_ thread: SourceState.Thread, sourceId: String) -> RoomChat {
        let relayAvailable = accountWorkspaceRoutes[sourceId + "/" + thread.agentId] != nil && accountWorkspaceOnline(sourceId)
        let id = "workspace/" + sourceId + "/" + thread.id
        let sequence = workspaceReadSequence(chatID: id, reported: thread.readSequence)
        let last = thread.messages?.last
        let preview = last.map { message in
            message.text.contains(where: { !$0.isWhitespace }) ? message.text : message.textAttachments.first?.name ?? ""
        } ?? (thread.messages == nil ? messages[id]?.last?.chatPreview : nil) ?? ""
        return RoomChat(id: id, title: thread.title, summary: preview,
                        kind: .agent, time: thread.updatedAt,
                        unreadCount: workspaceUnreadCount(chatID: id, sequence: sequence, baseline: thread.readBaseline),
                        agentID: sourceId + "/" + thread.agentId, workspaceOnline: onlineSources.contains(sourceId) || relayAvailable,
                        readSequence: sequence, manualUnread: conversationReads?[id]?.manualUnread == true)
    }

    private func relayChat(_ thread: AccountWorkspaceThread, preview: String? = nil) -> RoomChat {
        let sequence = workspaceReadSequence(chatID: thread.chatID, reported: thread.readSequence)
        return RoomChat(id: thread.chatID, title: thread.title, summary: preview ?? messages[thread.chatID]?.last?.chatPreview ?? "", kind: .agent,
                        time: thread.updatedAt,
                        unreadCount: workspaceUnreadCount(chatID: thread.chatID, sequence: sequence, baseline: thread.readBaseline),
                        agentID: thread.sourceId + "/" + thread.agentId, workspaceOnline: accountWorkspaceOnline(thread.sourceId),
                        readSequence: sequence, manualUnread: conversationReads?[thread.chatID]?.manualUnread == true)
    }

    private func retainAccountWorkspaceThread(_ thread: SourceState.Thread, route: AccountWorkspaceAgentRoute,
                                              outgoingClientID: String? = nil) -> RoomChat {
        let chatID = "workspace/" + route.sourceID + "/" + thread.id
        let activity = [thread.updatedAt, thread.messages?.last?.createdAt, accountWorkspaceIndex[chatID]?.updatedAt,
                        accountWorkspaceRecent[chatID]?.updatedAt].compactMap { $0 }.max()
        let record = AccountWorkspaceThread(sourceId: route.sourceID, id: thread.id, agentId: route.agentID,
                                            title: thread.title, updatedAt: activity ?? Date(), readSequence: thread.readSequence,
                                            readBaseline: thread.readBaseline)
        accountWorkspaceRecent[chatID] = record
        let chat = relayChat(record, preview: thread.messages?.last?.text ?? "")
        retainWorkspaceTimeline(thread, chat: chat, outgoingClientID: outgoingClientID)
        return chat
    }

    private func retain(_ thread: SourceState.Thread, sourceId: String, outgoingClientID: String? = nil) -> RoomChat {
        let chat = roomChat(thread, sourceId: sourceId)
        threadRoutes[chat.id] = SourceRoute(sourceId: sourceId, value: thread.id)
        retainWorkspaceTimeline(thread, chat: chat, outgoingClientID: outgoingClientID)
        return chat
    }

    private func workspaceMessages(_ thread: SourceState.Thread, outgoingClientID: String?) -> [RoomMessage] {
        var runsByMessage: [String: RoomAgentRunStatus] = [:]
        for run in thread.trackedRuns ?? [] {
            if let id = run.messageId, runsByMessage[id] == nil { runsByMessage[id] = run }
        }
        return (thread.messages ?? []).map { item in
            let mine = ["owner", "user", "human"].contains(item.role)
            return RoomMessage(id: item.id, text: item.text, sender: mine ? session?.name ?? "You" : thread.title,
                               isMine: mine, time: item.createdAt,
                               outgoingClientID: mine && item.id == thread.sentMessageId ? outgoingClientID : nil,
                               trackableRun: mine ? runsByMessage[item.id] : nil, textAttachments: item.textAttachments,
                               ownedAgentReplyID: item.role == "assistant" ? thread.agentId : nil)
        }
    }

    private func retainWorkspaceTimeline(_ thread: SourceState.Thread, chat: RoomChat, outgoingClientID: String?) {
        if let details = thread.messages {
            deniedWorkspaceHistory.remove(chat.id)
            if let reply = details.last(where: { $0.role == "assistant" }), let sequence = thread.readSequence {
                renderedAgentReadTails[chat.id] = .init(messageID: reply.id, sequence: sequence, baseline: thread.readBaseline)
            } else {
                renderedAgentReadTails[chat.id] = nil
            }
            retainFriendsLatest(workspaceMessages(thread, outgoingClientID: outgoingClientID), chatID: chat.id,
                                cursor: thread.historyCursor, generation: 0)
            if let account { persistLocalTimeline(chat, account: account) }
        }
        if let index = chats.firstIndex(where: { $0.id == chat.id }) {
            if chats[index] != chat {
                var updated = chats
                updated[index] = chat
                publishChats(updated)
            }
        } else {
            publishChats(chats + [chat])
        }
    }

    private func rebuild() {
        var contacts: [String: RoomAccount] = [:]
        var times: [String: Date] = [:]
        var todo: [RoomApproval] = []
        friendRequests = [:]
        for relationship in contactState?.relationships ?? [] {
            let person = relationship.person
            if relationship.state == "accepted" {
                contacts[person.code] = person
                times[person.code] = relationship.updatedAt
            } else if relationship.state == "pending", relationship.direction == "incoming" {
                let id = "request/" + person.code
                friendRequests[id] = relationship
                todo.append(RoomApproval(id: id, title: String(localized: "Friend request"), summary: person.name,
                                         source: String(localized: "Friends"),
                                         choices: [.init(id: "accept", title: String(localized: "Accept")),
                                                   .init(id: "decline", title: String(localized: "Decline"))],
                                         state: "pending", version: relationship.version))
            }
        }
        let nextAcceptedFriends = contacts.values.sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
            .map { RoomFriend(id: $0.code, name: $0.name, summary: $0.code) }
        if acceptedFriends != nextAcceptedFriends { acceptedFriends = nextAcceptedFriends }
        for contact in contactState?.socialContacts ?? [] where contact.canMessage {
            contacts[contact.person.code] = contact.person
            if let time = contact.lastMessageAt { times[contact.person.code] = time }
        }
        let nextFriends = contacts.values.sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
            .map { RoomFriend(id: $0.code, name: $0.name, summary: $0.code) }
        if friends != nextFriends { friends = nextFriends }
        let directInbox = contactState?.friendInbox.map {
            Dictionary($0.direct.map { ($0.code, $0) }, uniquingKeysWith: { first, _ in first })
        }
        let unreadGroups = Set(contactState?.friendInbox?.groupUnread ?? [])
        var rows = friends.map { friend in
            let last = messages[friend.id]?.last
            let latestPreview = friendPreviews[friend.id].flatMap { preview in
                (preview.createdAt ?? .distantPast) >= (last?.time ?? .distantPast) ? preview : nil
            }
            let unread: Bool
            if let directInbox {
                unread = directInbox[friend.id]?.unread == true
            } else if let preview = latestPreview, preview.from != session?.code {
                unread = if supportsPrivateReadPositions {
                    preview.id != preview.readMessageId && preview.id != confirmedFriendsRead[friend.id]
                } else {
                    preview.id != friendRead[friend.id]
                }
            } else {
                unread = false
            }
            let summary: String
            if let latestPreview, latestPreview.id != last?.id {
                summary = latestPreview.text.isEmpty ? String(localized: "Photo") : latestPreview.text
            } else {
                summary = last?.chatPreview ?? ""
            }
            let previewTime = latestPreview == nil ? last?.time ?? times[friend.id] : latestPreview?.createdAt
            let time = [previewTime, directInbox?[friend.id]?.lastMessageAt].compactMap { $0 }.max()
            return RoomChat(id: friend.id, title: friend.name, summary: summary, kind: .friend,
                            time: time, unreadCount: unread ? 1 : 0,
                            manualUnread: conversationReads?["direct/" + friend.id]?.manualUnread == true)
        }

        for group in groupSummaries.values.sorted(by: { $0.id < $1.id }) {
            switch group.membership {
            case "joined":
                let last = messages[group.id]?.last
                let preview = groupPreviews[group.id].flatMap { entry in
                    entry.id != last?.id && (entry.createdAt ?? .distantPast) >= (last?.time ?? .distantPast) ? entry : nil
                }
                rows.append(RoomChat(id: group.id, title: group.title, summary: preview?.text ?? last?.chatPreview ?? "",
                                     kind: .group, time: preview?.createdAt ?? last?.time, unreadCount: unreadGroups.contains(group.id) ? 1 : 0,
                                     avatarMembers: group.avatarMembers ?? groupDetails[group.id]?.people.map(\.code) ?? [],
                                     manualUnread: conversationReads?["group/" + group.id]?.manualUnread == true))
            case "invited":
                let inviter = contactState?.relationships?.first { $0.person.code == group.owner }?.person.name ?? group.owner
                todo.append(RoomApproval(id: "group-invite/" + group.id, title: group.title,
                    summary: String(localized: "\(inviter) invited you to a group"), source: String(localized: "Group invitation"),
                    choices: [.init(id: "join", title: String(localized: "Join")), .init(id: "decline", title: String(localized: "Decline"))],
                    state: "pending", threadId: group.id))
            default:
                break
            }
        }

        var nextAgents: [RoomAgent] = []
        agentRoutes = [:]
        threadRoutes = [:]
        decisionRoutes = [:]
        var nextSources = sourceCredentials.map { source in
            let online = onlineSources.contains(source.sourceId)
            if let state = sourceStates[source.sourceId] {
                nextAgents += state.agents.map { agent in
                    let id = state.sourceId + "/" + agent.id
                    agentRoutes[id] = SourceRoute(sourceId: state.sourceId, value: agent.id)
                    return RoomAgent(id: id, name: agent.name, summary: agent.description,
                                     source: state.sourceName, status: online ? agent.status : "offline",
                                     canShare: online && agent.canShare == true,
                                     explicitShareAudience: state.explicitShareAudience == true,
                                     shareExpiration: state.shareExpiration == true, shareApproval: state.shareApproval == true,
                                     shareOnboarding: state.shareOnboarding == true,
                                     groupSharing: online && state.groupAgentSharing == true,
                                     canShareToGroup: online && agent.canShareToGroup == true,
                                     appearance: agent.appearance)
                }
                rows += state.threads.compactMap { thread in
                    let chat = roomChat(thread, sourceId: state.sourceId)
                    guard !removedPairedThreads.contains(chat.id) else { return nil }
                    threadRoutes[chat.id] = SourceRoute(sourceId: state.sourceId, value: thread.id)
                    return chat
                }
                if online {
                    todo += state.phoneApprovals.map { approval in
                        let id = state.sourceId + "/" + approval.id
                        decisionRoutes[id] = DecisionRoute(source: SourceRoute(sourceId: state.sourceId, value: approval.id),
                                                           version: approval.version)
                        return state.roomApproval(approval)
                    }
                }
            }
            let relayAvailable = accountWorkspaceOnline(source.sourceId)
            return RoomSource(id: source.sourceId, name: source.sourceName, status: online || relayAvailable ? "online" : "offline",
                              accountWorkspace: relayAvailable)
        }
        let paired = Set(sourceCredentials.map(\.sourceId))
        var listedAgents = Set(nextAgents.map(\.id))
        for published in accountSources {
            let relay = published.webChat
            let pairingOrigin = published.origin.flatMap { RoomHTTP.origin($0.absoluteString) }
            if !paired.contains(published.id) {
                nextSources.append(.init(id: published.id, name: published.name, status: published.connectionStatus,
                                     pairingOrigin: pairingOrigin, paired: false, accountWorkspace: relay != nil))
            }
            guard !paired.contains(published.id) || relay != nil else { continue }
            for agent in published.agents {
                let id = published.id + "/" + agent.id
                let connectionStatus = published.connectionStatus
                let status = connectionStatus == "online" && !agent.status.isEmpty && agent.status != "ready"
                    ? agent.status : connectionStatus
                let row = RoomAgent(id: id, name: agent.name, summary: agent.description, source: published.name,
                                    status: status, workspaceToPair: relay == nil ? pairingOrigin : nil,
                                    discoveredWithoutConnection: relay == nil && pairingOrigin == nil,
                                    accountWorkspaceOnline: relay?.online, appearance: agent.appearance)
                if listedAgents.insert(id).inserted {
                    nextAgents.append(row)
                } else if relay?.online == true, !onlineSources.contains(published.id),
                          let index = nextAgents.firstIndex(where: { $0.id == id }) {
                    nextAgents[index] = row
                }
            }
        }
        if !loadedDirectory {
            nextAgents += cachedWorkspaceAgents.filter { agent in
                !retiredSourceIds.contains { agent.id.hasPrefix($0 + "/") } && listedAgents.insert(agent.id).inserted
            }
        }
        var listedChats = Set(rows.map(\.id))
        let accountThreads = accountWorkspaceIndex.merging(accountWorkspaceRecent) { _, recent in recent }
        rows += accountThreads.values.filter { listedChats.insert($0.chatID).inserted }.map { relayChat($0) }
        for (id, cached) in sharedCards where cached.canRead {
            let card = cached.card
            nextAgents.append(.init(id: id, name: card.name, summary: card.description,
                                source: card.ownerName ?? "Shared with you", status: sharedAccess[id] ?? "shared", isShared: true))
            rows.append(sharedChat(card))
        }
        if agents != nextAgents { agents = nextAgents }
        if sources != nextSources { sources = nextSources }
        publishChats(rows)
        if approvals != todo { approvals = todo }
    }

    private static func staleApproval() -> RoomServerError {
        RoomServerError(status: 409, message: "This request has changed. Reopen it to review the current details.")
    }

    private static func receivedAgentChanged() -> RoomServerError {
        RoomServerError(status: 409, message: String(localized: "This Agent invitation changed. Refresh and try again."))
    }

    private static func fingerprint(_ material: String) -> String {
        SHA256.hash(data: Data(material.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private static func unconfirmedSourceDecision() -> RoomServerError {
        RoomServerError(status: 0, message: String(localized: "The previous request is unconfirmed. Retry the same request first."))
    }

    private static func checkLegacySourceDecision() -> RoomServerError {
        RoomServerError(status: 0, message: String(localized: "Check the previous decision on the source Mac."))
    }

    private func sourceApprovalReceipt(_ key: String, reviewed: RoomSourceApprovalSubmission, choices: [RoomApprovalChoice],
                                        supportsLegacyReplacement: Bool) throws -> (Receipt, hadReceipt: Bool) {
        let selected: (submission: RoomSourceApprovalSubmission, requestID: String, hadReceipt: Bool)
        if let saved = receipts[key] {
            guard saved.reaction == nil else { throw Self.unconfirmedSourceDecision() }
            let pending: RoomSourceApprovalSubmission
            if let stored = saved.sourceApproval {
                pending = stored
            } else {
                // Older receipts retained a fingerprint of the choice rather than the choice itself.
                guard let original = choices.first(where: { Self.fingerprint("\(reviewed.version)/\($0.id)") == saved.fingerprint })
                else { throw reviewed.consentDigest == nil ? Self.unconfirmedSourceDecision() : Self.checkLegacySourceDecision() }
                pending = reviewed.legacySubmission(choice: original.id)
            }
            if !supportsLegacyReplacement,
               pending.legacyReplacement != nil || (pending.consentDigest == nil && reviewed.consentDigest != nil) {
                throw Self.checkLegacySourceDecision()
            }
            guard saved.fingerprint == Self.fingerprint(pending.receiptMaterial),
                  let reconciled = pending.reconciled(with: reviewed, savedID: saved.requestId,
                                                       supportsLegacyReplacement: supportsLegacyReplacement) else {
                throw Self.unconfirmedSourceDecision()
            }
            if reconciled.hadReceipt && saved.sourceApproval != nil { return (saved, true) }
            selected = reconciled
        } else {
            selected = (reviewed, UUID().uuidString, false)
        }
        let value = try saveSourceApprovalReceipt(key, requestID: selected.requestID, submission: selected.submission)
        return (value, selected.hadReceipt)
    }

    private func saveSourceApprovalReceipt(_ key: String, requestID: String, submission: RoomSourceApprovalSubmission) throws -> Receipt {
        let value = Receipt(fingerprint: Self.fingerprint(submission.receiptMaterial), requestId: requestID, sourceApproval: submission)
        var next = receipts
        next[key] = value
        try RoomKeychain.save(next, key: "receipts")
        receipts = next
        return value
    }

    private func rejectSourceApprovalReceipt(_ key: String, submission: RoomSourceApprovalSubmission) {
        if let legacy = submission.replacedLegacySubmission {
            // A rejected replacement leaves the old request available to fence again. Keep the
            // guarded receipt intact if the local credential store cannot save that identity.
            _ = try? saveSourceApprovalReceipt(key, requestID: legacy.requestID, submission: legacy.submission)
        } else {
            finishReceipt(key)
        }
    }

    private func receipt(_ key: String, material: String, shareCreate: RoomAgentShareDraft? = nil,
                         proposedID: String? = nil) throws -> String {
        let fingerprint = Self.fingerprint(material)
        if let receipt = receipts[key] {
            if receipt.fingerprint != fingerprint {
                throw RoomServerError(status: 0, message: "The previous request is unconfirmed. Retry the same request first.")
            }
            return receipt.requestId
        }
        let value = Receipt(fingerprint: fingerprint, requestId: proposedID ?? UUID().uuidString, shareCreate: shareCreate)
        var next = receipts
        next[key] = value
        try RoomKeychain.save(next, key: "receipts")
        receipts = next
        return value.requestId
    }

    private func finishReceipt(_ key: String) {
        receipts.removeValue(forKey: key)
        try? RoomKeychain.save(receipts, key: "receipts")
    }

    private func perform<Value>(
        default fallback: Value, receiptKey: String? = nil, reportError: ((String) -> Void)? = nil,
        _ run: () async throws -> Value
    ) async -> Value {
        guard !busy else {
            reportError?(String(localized: "Pile In is busy. Try again."))
            return fallback
        }
        busy = true
        let priorReceipt = receiptKey.flatMap { receipts[$0] }
        defer { busy = false }
        do { return try await run() }
        catch is CancellationError { return fallback }
        catch {
            if priorReceipt == nil, let receiptKey, let status = (error as? RoomServerError)?.status,
               (400...499).contains(status), status != 408, status != 429 {
                finishReceipt(receiptKey)
            }
            if let reportError { reportError(error.localizedDescription) }
            else { errorMessage = error.localizedDescription }
            return fallback
        }
    }
}
