import CoreImage.CIFilterBuiltins
import UIKit
import XCTest

final class AgentRoomAcceptanceTests: XCTestCase {
    private struct Contract: Decodable {
        let run: String
        let email: String
        let peerCode: String
        let messageReplies: Bool?
        let invitation: String
        let friendsOrigin: String
        let sourceOrigin: String
        let pairingCode: String
        let agentThreadID: String
        let agentName: String?
        let inference: InferenceContract?
        let alternateEmail: String
        let liveActivity: LiveActivityContract?
        let matrix: MatrixContract?
        let groupTimeline: Bool?
        let draftSync: Bool?
        let accountWorkspace: Bool?
        let legacyInbox: Bool?
    }

    private struct InferenceContract: Decodable {
        struct Turn: Decodable {
            let prompt: String
            let reply: String
        }

        let agentId: String
        let owned: Turn
        let shared: Turn
        let group: Turn
        let visitor: Turn
    }

    private struct MatrixContract: Decodable {
        let homeserver: String
        let userId: String
        let federatedPeerUserId: String?
        let password: String
        let roomId: String
        let recoveryKey: String?
        let legacyContactRoomId: String?
    }

    private struct MatrixImageEvents: Decodable {
        let encryptedImageId: String
        let clearAttachmentId: String
        let plaintextImageId: String
    }

    private struct MatrixTextFileEvent: Decodable {
        let eventId: String
        let clearAttachmentId: String
        let plaintextFileId: String
    }

    private struct MatrixReplyEvents: Decodable {
        let originalId: String
        let replyId: String
    }

    private struct MatrixUnsupportedAttachmentEvents: Decodable {
        let videoId: String
        let audioId: String
        let binaryId: String
        let clearId: String
        let plaintextId: String
    }

    private struct LiveActivityContract: Decodable {
        let blockerPrompt: String
        let targetPrompt: String
        let legacyPrompt: String
        let result: String
    }

    private struct QueuedRun: Decodable {
        let blockerId: String
        let runId: String
    }

    private struct Code: Decodable { let code: String? }
    private struct Status: Decodable { let ok: Bool }
    private struct ShareExpiry: Decodable { let id: String; let expiresAt: Int64 }
    private struct SourceIdentity: Decodable { let sourceId: String }
    private struct Group: Decodable { let ok: Bool; let id: String; let agentId: String }
    private struct GroupSharingFixture: Decodable { let ok: Bool; let id: String }
    private struct GroupSharingReceipt: Decodable { let ok: Bool; let agentId: String }
    private struct GroupTimelineFixture: Decodable {
        let ok: Bool
        let id: String
        let messageIDs: [String]
    }
    private struct ReceivedAgents: Decodable {
        let ownerCode: String
        let accepted: String
        let repeated: String
        let declined: String
        let revocable: String
        let alternate: String
    }
    private struct SharedChat: Decodable {
        let conversationId: String
        let revocableConversationId: String?
        let hasMessage: Bool
    }

    @MainActor
    func testSignInStartsOnlyAfterAccountStateIsKnown() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = UUID().uuidString
        defer { app.terminate() }

        let email = app.textFields["room-login-email"]
        let apple = app.buttons["room-login-apple"]
        let google = app.buttons["room-login-google"]
        let chats = identified("room-chat-list", in: app)
        let held: Status = try await read("hold-account-state", at: endpoint)
        XCTAssertTrue(held.ok)
        app.launch()
        let discovery: Status = try await read("account-state-arrived", at: endpoint)
        XCTAssertTrue(discovery.ok)
        XCTAssertFalse(email.exists, "The email form should wait for sign-in methods.")
        let discovered: Status = try await read("release-account-state", at: endpoint)
        XCTAssertTrue(discovered.ok)
        wait(apple)
        wait(google)
        XCTAssertFalse(email.exists)
        tap(app.buttons["room-login-email-option"])
        wait(email)
        XCTAssertFalse(apple.exists)
        XCTAssertFalse(google.exists)
        tap(app.buttons["room-login-methods"])
        wait(apple)
        wait(google)
        XCTAssertFalse(email.exists)
        tap(app.buttons["room-login-email-option"])
        try await signIn(fixture, at: endpoint, in: app)
        wait(chats)

        app.terminate()
        let restore: Status = try await read("hold-account-state", at: endpoint,
                                             queryItems: [.init(name: "authenticated", value: "1")])
        XCTAssertTrue(restore.ok)
        app.launch()
        let verification: Status = try await read("account-state-arrived", at: endpoint)
        XCTAssertTrue(verification.ok)
        XCTAssertFalse(app.buttons["room-login-settings"].exists, "Saved accounts should skip the sign-in screen.")
        XCTAssertFalse(email.exists)
        XCTAssertFalse(chats.exists, "The workspace should wait for account verification.")
        let verified: Status = try await read("release-account-state", at: endpoint)
        XCTAssertTrue(verified.ok)
        wait(chats)

        app.terminate()
        let expired: Status = try await read("expire-account-sessions", at: endpoint)
        XCTAssertTrue(expired.ok)
        app.launch()
        let notice = app.alerts.firstMatch
        wait(notice)
        tap(notice.buttons.firstMatch)
        wait(apple)
        wait(google)
        XCTAssertFalse(email.exists)
        XCTAssertFalse(chats.exists)
    }

    @MainActor
    func testRequestedWorkspacePairingAgentAndApproval() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        guard fixture.accountWorkspace == true else {
            throw XCTSkip("Start the fixture with AGENTROOM_IOS_ACCOUNT_WORKSPACE=1.")
        }
        let identity: SourceIdentity = try await read("source-identity", at: endpoint)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        wait(prefix("room-chat-workspace/", ending: "/" + fixture.agentThreadID, in: app))
        tap(tab("Agents", in: app))
        let agentID = fixture.inference?.agentId ?? "agent_pi"
        let unpairedAgent = identified("room-agent-" + identity.sourceId + "/" + agentID, in: app)
        wait(unpairedAgent)
        unpairedAgent.press(forDuration: 1)
        tap(identified("room-agent-row-share", in: app))
        wait(identified("room-agent-share-identity", in: app))
        XCTAssertFalse(identified("room-create-agent-share", in: app).exists)
        capture("Agent profile sharing before pairing", in: app)
        tap(identified("room-agent-share-done", in: app))
        tapTabAction("room-account", in: app)
        let sourceRow = identified("room-source-workspace-" + identity.sourceId, in: app)
        tapListItem(sourceRow, in: app)
        tap(app.buttons["room-source-request"])
        let input = identified("room-source-code", in: app)
        wait(input)
        let prompt: Code = try await read("pairing-prompt", at: endpoint)
        let code = try XCTUnwrap(prompt.code)
        XCTAssertEqual(code.count, 6)
        enterFixtureText(code, into: input)
        wait(identified("room-paired-workspace", in: app))
        tap(identified("room-workspace-agent-" + identity.sourceId + "/" + agentID, in: app))
        tap(app.buttons["room-open-agent-chat"])
        wait(identified("room-chat-detail", in: app))
        send(fixture.inference?.owned.prompt ?? "Continue the source conversation.", in: app)
        wait(message(fixture.inference?.owned.reply ?? "Confirmed on the source Agent.", in: app),
             timeout: fixture.inference == nil ? 25 : 125)
        let original: Status = try await read("read-paired-source", at: endpoint)
        XCTAssertTrue(original.ok)

        let visitor: Status = try await read("pairing-visitor-request", at: endpoint)
        XCTAssertTrue(visitor.ok)
        back(in: app)
        tap(tab("Agents", in: app))
        tapTabAction("room-account", in: app)
        tapListItem(sourceRow, in: app)
        let approval = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "room-workspace-approval-" + identity.sourceId + "/card_"
        )).firstMatch
        tapListItem(approval, in: app)
        wait(app.staticTexts[fixture.inference?.visitor.prompt ?? "May I talk with this Agent?"])
        tap(app.buttons["room-choice-once"])
        tap(app.sheets.buttons["room-confirm-choice"].firstMatch)
        wait(identified("room-approval-resolved-state", in: app))
        let decided: Status = try await read("check-approval", at: endpoint)
        XCTAssertTrue(decided.ok)
    }

    @MainActor
    func testInboxSkipsLegacyInternalApprovals() async throws {
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        guard fixture.legacyInbox == true else {
            throw XCTSkip("Start the fixture with AGENTROOM_IOS_TEST_LEGACY_INBOX=1.")
        }
        let identity: SourceIdentity = try await read("source-identity", at: endpoint)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        pairWorkspace(fixture, in: app)
        let inbox = tab("Inbox", in: app)
        tap(inbox)
        wait(identified("room-inbox-empty", in: app))
        capture("Inbox with legacy cards filtered", in: app)
        XCTAssertFalse(identified("room-inbox-history", in: app).exists)

        let visitor: Status = try await read("pairing-visitor-request", at: endpoint)
        XCTAssertTrue(visitor.ok)
        let request = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH %@", "room-approval-" + identity.sourceId + "/card_"
        )).firstMatch
        wait(request)
        capture("Inbox with one guest access request", in: app)
        XCTAssertTrue(inbox.isSelected)
        XCTAssertFalse(identified("room-inbox-empty", in: app).exists)
        tap(request)
        wait(app.staticTexts["May I talk with this Agent?"])
        tap(app.buttons["room-choice-once"])
        tap(app.sheets.buttons["room-confirm-choice"].firstMatch)
        wait(identified("room-approval-resolved-state", in: app))
        let decided: Status = try await read("check-approval", at: endpoint)
        XCTAssertTrue(decided.ok)

        back(in: app)
        wait(identified("room-inbox-empty", in: app))
        tap(identified("room-inbox-history", in: app))
        wait(request)
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Legacy internal card")).firstMatch.exists)
        tap(request)
        wait(identified("room-approval-resolved-state", in: app))
    }

    @MainActor
    func testFriendsTextAppearsBeforeReceipt() async throws {
        continueAfterFailure = false
        let (app, endpoint) = try await openIMFixture()
        defer { app.terminate() }
        let action = [URLQueryItem(name: "action", value: "send")]
        let held: Status = try await read("hold-im", at: endpoint, queryItems: action)
        XCTAssertTrue(held.ok)

        send("Hello from the iPhone account.", in: app)
        wait(identified("room-friends-text-sending", in: app), timeout: 4)
        let composer = identified("room-message-composer", in: app)
        XCTAssertNotEqual(composer.value as? String, "Hello from the iPhone account.")
        composer.typeText("Queued follow-up")
        tap(app.buttons["room-message-send"])
        wait(identified("room-friends-text-queued", in: app), timeout: 4)
        composer.typeText("Next draft")

        let released: Status = try await read("release-im", at: endpoint, queryItems: action)
        XCTAssertTrue(released.ok)
        wait(message("Hello from the iPhone account.", in: app), timeout: 8)
        wait(message("Queued follow-up", in: app), timeout: 8)
        XCTAssertEqual(composer.value as? String, "Next draft")
        composer.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: "Next draft".count))
        XCTAssertNotEqual(composer.value as? String, "Next draft")
        let received: Status = try await read("read-friend", at: endpoint)
        XCTAssertTrue(received.ok)
    }

    @MainActor
    func testFriendsTimelineRefreshesWhileInboxPreviewWaits() async throws {
        continueAfterFailure = false
        let (app, endpoint) = try await openIMFixture()
        defer { app.terminate() }
        let action = [URLQueryItem(name: "action", value: "mobile-inbox")]
        let held: Status = try await read("hold-im", at: endpoint, queryItems: action)
        XCTAssertTrue(held.ok)
        let sent: Status = try await read("live-friend-message", at: endpoint)
        XCTAssertTrue(sent.ok)
        wait(message("Desktop followed up while the chat was open.", in: app), timeout: 5)
        let released: Status = try await read("release-im", at: endpoint, queryItems: action)
        XCTAssertTrue(released.ok)
    }

    @MainActor
    func testConversationUnreadMenusAndExistingOpenChat() async throws {
        struct UnreadGroup: Decodable { let groupId: String }
        struct Incoming: Decodable { let messageId: String }

        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        guard fixture.accountWorkspace == true else {
            throw XCTSkip("Start the fixture with AGENTROOM_IOS_ACCOUNT_WORKSPACE=1.")
        }
        let prepared: Status = try await read("prepare-im", at: endpoint)
        XCTAssertTrue(prepared.ok)
        let group: UnreadGroup = try await read("prepare-conversation-unread", at: endpoint)
        let source: SourceIdentity = try await read("source-identity", at: endpoint)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = UUID().uuidString
        app.launch()
        defer { app.terminate() }
        try await signIn(fixture, at: endpoint, in: app)

        let filter = identified("room-chat-filter", in: app)
        let direct = identified("room-chat-" + fixture.peerCode, in: app)
        let directKey = "direct/" + fixture.peerCode
        func waitForMark(_ key: String, _ value: Bool, seen incoming: String? = nil) async throws {
            var query = [URLQueryItem(name: "key", value: key), URLQueryItem(name: "manual", value: value ? "true" : "false")]
            if let incoming { query.append(URLQueryItem(name: "messageId", value: incoming)) }
            let readback: Status = try await read("wait-conversation-unread", at: endpoint, queryItems: query)
            XCTAssertTrue(readback.ok)
        }
        func mark(_ row: XCUIElement, unread: Bool) {
            wait(row)
            row.press(forDuration: 1)
            tap(identified(unread ? "room-chat-mark-unread" : "room-chat-mark-read", in: app))
        }

        mark(direct, unread: true)
        try await waitForMark(directKey, true)
        tap(filter)
        tap(identified("room-chat-scope-unread", in: app))
        wait(direct)
        mark(direct, unread: false)
        try await waitForMark(directKey, false)
        XCTAssertTrue(direct.waitForNonExistence(timeout: 10))
        tap(filter)
        tap(identified("room-chat-scope-all", in: app))

        let otherChats = [("room-chat-" + group.groupId, "group/" + group.groupId),
                          ("room-chat-workspace/" + source.sourceId + "/" + fixture.agentThreadID,
                           "workspace/" + source.sourceId + "/" + fixture.agentThreadID)]
        for (id, key) in otherChats {
            let row = identified(id, in: app)
            mark(row, unread: true)
            try await waitForMark(key, true)
            mark(row, unread: false)
            try await waitForMark(key, false)
        }

        tap(direct)
        wait(identified("room-message-composer", in: app))
        let incoming: Incoming = try await read("mark-conversation-unread-while-open", at: endpoint)
        wait(message("A new reply while iPhone was open.", in: app))
        try await waitForMark(directKey, true, seen: incoming.messageId)
        back(in: app)
        tap(direct)
        wait(message("A new reply while iPhone was open.", in: app))
        try await waitForMark(directKey, false)
    }

    @MainActor
    func testFriendsTimelineConfirmsCommittedTextBeforeSendResponse() async throws {
        continueAfterFailure = false
        let (app, endpoint) = try await openIMFixture()
        defer { app.terminate() }
        let action = [URLQueryItem(name: "action", value: "send"), URLQueryItem(name: "phase", value: "response")]
        let held: Status = try await read("hold-im", at: endpoint, queryItems: action)
        XCTAssertTrue(held.ok)
        let text = "Committed before the response"
        send(text, in: app)
        wait(message(text, in: app), timeout: 8)
        XCTAssertFalse(identified("room-friends-text-sending", in: app).exists)
        let delivered: Status = try await read("count-im", at: endpoint, queryItems: [.init(name: "text", value: text)])
        XCTAssertTrue(delivered.ok)
        let released: Status = try await read("release-im", at: endpoint, queryItems: action)
        XCTAssertTrue(released.ok)

        struct FriendLink: Decodable { let id: String }
        let incoming: FriendLink = try await read("send-friend-link", at: endpoint)
        tap(identified("room-friend-link-open-" + incoming.id, in: app))
        let opened: Status = try await read("check-opened-friend-link", at: endpoint)
        XCTAssertTrue(opened.ok)
    }

    @MainActor
    func testFriendsAttachmentOpensOriginal() async throws {
        struct FileReceipt: Decodable { let id: String; let name: String }
        continueAfterFailure = false
        let (app, endpoint) = try await openIMFixture()
        defer { app.terminate() }

        let incoming: FileReceipt = try await read("send-friend-file", at: endpoint)
        tap(identified("room-friend-media-open-" + incoming.id, in: app))
        wait(app.textViews["The original file arrived from the desktop account."], timeout: 18)
        capture("Original Friends attachment", in: app)
    }

    @MainActor
    func testFriendsHistorySurvivesRelaunchBeforeConversationNetworkReply() async throws {
        continueAfterFailure = false
        let (app, endpoint) = try await openIMFixture()
        defer { app.terminate() }
        let fixture: Contract = try await read("contract", at: endpoint)
        let sent: Status = try await read("live-friend-message", at: endpoint)
        XCTAssertTrue(sent.ok)
        let cached = "Desktop followed up while the chat was open."
        wait(message(cached, in: app))
        app.terminate()

        let fields = [URLQueryItem(name: "action", value: "messages")]
        let held: Status = try await read("hold-im", at: endpoint, queryItems: fields)
        XCTAssertTrue(held.ok)
        app.launch()
        wait(identified("room-chat-list", in: app))
        tap(identified("room-chat-" + fixture.peerCode, in: app))
        wait(message(cached, in: app), timeout: 6)
        let released: Status = try await read("release-im", at: endpoint, queryItems: fields)
        XCTAssertTrue(released.ok, "The chat should already be readable while its latest network request is held.")
    }

    @MainActor
    func testFriendsQuoteLoadsEarlierHistoryInPlace() async throws {
        continueAfterFailure = false
        let (app, _) = try await openIMFixture(preparation: "prepare-im-older-quote")
        defer { app.terminate() }

        wait(message("A recent reply to the earlier original.", in: app))
        let load = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "room-reply-load-")).firstMatch
        tap(load)
        let quote = app.buttons["room-reply-quote"]
        wait(quote)
        XCTAssertFalse(load.exists)
        tap(quote)
        wait(message("An original outside the latest Friends history page.", in: app))
    }

    @MainActor
    private func openIMFixture(preparation: String = "prepare-im") async throws -> (XCUIApplication, URL) {
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        let prepared: Status = try await read(preparation, at: endpoint)
        XCTAssertTrue(prepared.ok)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = UUID().uuidString
        app.launch()
        try await signIn(fixture, at: endpoint, in: app)
        tap(tab("Friends", in: app))
        tap(identified("room-friend-" + fixture.peerCode, in: app))
        wait(identified("room-message-composer", in: app))
        wait(identified("room-chat-dictation", in: app))
        return (app, endpoint)
    }

    @MainActor
    func testFriendConfirmationDoesNotWaitForAccountRefresh() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        let request: Status = try await read("request-friend-on-iphone", at: endpoint)
        XCTAssertTrue(request.ok)
        tap(tab("Inbox", in: app))
        tap(identified("room-approval-request/" + fixture.peerCode, in: app))
        tap(app.buttons["room-choice-accept"])
        let held: Status = try await read("hold-account-state", at: endpoint,
                                          queryItems: [.init(name: "authenticated", value: "1")])
        XCTAssertTrue(held.ok)
        tap(app.sheets.buttons["room-confirm-choice"].firstMatch)
        let refreshing: Status = try await read("account-state-arrived", at: endpoint)
        XCTAssertTrue(refreshing.ok)
        wait(app.staticTexts["Friend added"], timeout: 5)
        let accepted: Status = try await read("iphone-friend-accepted", at: endpoint)
        XCTAssertTrue(accepted.ok)
        let released: Status = try await read("release-account-state", at: endpoint)
        XCTAssertTrue(released.ok)
        tap(tab("Friends", in: app))
        wait(identified("room-friend-" + fixture.peerCode, in: app))
    }

    @MainActor
    func testFriendsAndSourceJourney() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)

        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer {
            app.terminate()
        }

        try await signIn(fixture, at: endpoint, in: app)
        let signedIn: Status = try await read("check-login", at: endpoint)
        XCTAssertTrue(signedIn.ok)
        capture("Chats after sign-in", in: app)

        let received: ReceivedAgents = try await read("publish-received", at: endpoint)
        let sharedConversationId = try await runReceivedAgentsJourney(received, inference: fixture.inference?.shared,
                                                                      at: endpoint, in: app)
        try await verifyRemoteCardRevocation(received, at: endpoint, in: app)

        tap(tab("Friends", in: app))
        tapTabAction("room-my-qr", in: app)
        let displayedFriendCode = identified("room-displayed-friend-code", in: app)
        wait(displayedFriendCode)
        tap(identified("room-friend-code-done", in: app))
        XCTAssertTrue(displayedFriendCode.waitForNonExistence(timeout: 8))

        tap(identified("room-add-friend", in: app))
        let query = app.textFields["room-friend-query"]
        wait(query)
        wait(identified("room-pick-friend-code-photo", in: app))
        let decoded = try qrInvite(fixture.invitation)
        enterFixtureText(decoded, into: query)
        tap(app.buttons["room-friend-lookup"])
        wait(identified("room-friend-preview", in: app))
        tap(app.buttons["room-send-friend-request"])
        wait(app.staticTexts["Request sent"])
        let accepted: Status = try await read("accept-friend", at: endpoint)
        XCTAssertTrue(accepted.ok)
        tap(app.buttons["Done"].firstMatch)

        tap(identified("room-friend-" + fixture.peerCode, in: app))
        wait(message("Hello from the desktop account.", in: app))
        tap(identified("room-chat-contact", in: app))
        checkContactDetails(code: fixture.peerCode, in: app)
        tap(identified("room-agent-owner-message", in: app))
        wait(message("Hello from the desktop account.", in: app))
        send("Hello from the iPhone account.", in: app)
        wait(message("Hello from the iPhone account.", in: app))
        let crossed: Status = try await read("read-friend", at: endpoint)
        XCTAssertTrue(crossed.ok)
        if fixture.messageReplies == true {
            message("Hello from the desktop account.", in: app).press(forDuration: 0.8)
            tap(identified("room-message-reply", in: app))
            wait(identified("room-reply-preview", in: app))
            send("Reply from the iPhone.", in: app)
            wait(identified("room-reply-quote", in: app))
            let reply: Status = try await read("read-friend-reply", at: endpoint)
            XCTAssertTrue(reply.ok)
        }
        let live: Status = try await read("live-friend-message", at: endpoint)
        XCTAssertTrue(live.ok)
        XCTAssertTrue(message("Desktop followed up while the chat was open.", in: app).waitForExistence(timeout: 8))
        back(in: app)

        if fixture.inference != nil {
            let prepared: Status = try await read("prepare-group-outsider", at: endpoint)
            XCTAssertTrue(prepared.ok)
        }
        tap(identified("room-compose", in: app))
        tap(app.buttons["room-group-create"])
        let title = app.textFields["room-group-title"]
        wait(title)
        title.tap()
        title.typeText("iPhone acceptance group")
        tap(app.buttons["room-group-member-" + fixture.peerCode])
        if fixture.inference != nil { tap(app.buttons["room-group-member-" + received.ownerCode]) }
        let createGroup = app.buttons["room-group-create-submit"]
        XCTAssertTrue(createGroup.isEnabled)
        tap(createGroup)
        wait(identified("room-chat-detail", in: app))
        let group: Group = try await read("accept-group", at: endpoint)
        XCTAssertTrue(group.ok)
        XCTAssertTrue(group.id.hasPrefix("fg_"))
        wait(message("Desktop joined the group.", in: app))
        send("iPhone joined the conversation.", in: app)
        wait(message("iPhone joined the conversation.", in: app))
        let groupReceipt: Status = try await read("read-group", at: endpoint)
        XCTAssertTrue(groupReceipt.ok)
        tap(identified("room-group-agent-picker", in: app))
        tap(identified("room-group-agent-" + group.agentId, in: app))
        let groupPrompt = fixture.inference?.group.prompt ?? "Please reply in this group."
        send(groupPrompt, in: app)
        wait(message(groupPrompt, in: app))
        if let inference = fixture.inference {
            wait(message(inference.group.reply, in: app), timeout: 125)
            let receipt: Status = try await read("check-group-agent", at: endpoint)
            XCTAssertTrue(receipt.ok)
        } else {
            let receipt: Status = try await read("finish-group-agent", at: endpoint)
            XCTAssertTrue(receipt.ok)
            wait(message("Confirmed on the Desktop Group Agent.", in: app))
        }
        capture("Group chat with Agent reply", in: app)
        if fixture.inference != nil {
            let audience: Status = try await read("check-group-audience-change", at: endpoint)
            XCTAssertTrue(audience.ok)
        }
        back(in: app)

        pairWorkspace(fixture, in: app)
        let agent = prefix("room-agent-", ending: "/" + (fixture.inference?.agentId ?? "agent_pi"), in: app)
        tap(agent)
        tap(app.buttons["room-open-agent-chat"])
        wait(identified("room-chat-detail", in: app))
        send(fixture.inference?.owned.prompt ?? "Continue the source conversation.", in: app)
        wait(message(fixture.inference?.owned.reply ?? "Confirmed on the source Agent.", in: app),
             timeout: fixture.inference == nil ? 25 : 125)
        let sourceReceipt: Status = try await read("read-source", at: endpoint)
        XCTAssertTrue(sourceReceipt.ok)
        capture("Original Mac Agent chat", in: app)
        back(in: app)

        tap(tab("Agents", in: app))
        if !app.buttons["room-share-agent"].exists { tap(agent) }
        if fixture.inference != nil {
            let shared: GroupSharingFixture = try await read("prepare-phone-group-sharing", at: endpoint)
            XCTAssertTrue(shared.ok)
            tap(app.buttons["room-agent-group-sharing"])
            tap(identified("room-group-sharing-select-" + shared.id, in: app))
            let confirm = app.buttons["room-group-sharing-confirm"]
            wait(confirm)
            capture("Reviewing group Agent access", in: app)
            tap(confirm)
            let revoke = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "room-group-sharing-revoke-")).firstMatch
            wait(revoke)
            let called: GroupSharingReceipt = try await read("call-phone-shared-group", at: endpoint, timeout: 125)
            XCTAssertTrue(called.ok)
            XCTAssertEqual(revoke.identifier, "room-group-sharing-revoke-" + called.agentId)
            let changed: Status = try await read("check-phone-group-audience", at: endpoint)
            XCTAssertTrue(changed.ok)
            tap(revoke)
            tap(app.sheets.buttons["room-group-sharing-confirm-revoke"].firstMatch)
            XCTAssertTrue(revoke.waitForNonExistence(timeout: 25))
            let stopped: Status = try await read("check-phone-group-revoked", at: endpoint)
            XCTAssertTrue(stopped.ok)
            tap(app.buttons["Done"].firstMatch)
        }
        tap(app.buttons["room-share-agent"])
        let createShare = app.buttons["room-create-agent-share"]
        wait(createShare)
        XCTAssertFalse(createShare.isEnabled)
        tap(identified("room-agent-share-choose-friend", in: app))
        tap(app.buttons["room-agent-share-friend-" + fixture.peerCode])
        tap(createShare)
        wait(identified("room-agent-share-link", in: app))
        let friendReceipt = identified("room-agent-share-receipt-friend", in: app)
        wait(friendReceipt)
        XCTAssertTrue(friendReceipt.label.contains(fixture.peerCode))
        capture("Agent shared to a specific friend", in: app)
        tap(app.buttons["Done"].firstMatch)

        tap(app.buttons["room-share-agent"])
        tap(app.buttons["room-agent-share-audience-email"])
        let shareEmail = app.textFields["room-agent-share-email"]
        tap(shareEmail)
        shareEmail.typeText("GUEST")
        XCTAssertFalse(createShare.isEnabled)
        shareEmail.typeText("@example.test")
        let approvalSwitch = app.switches["room-agent-share-require-approval"].firstMatch
        reveal(approvalSwitch, in: app)
        XCTAssertEqual(approvalSwitch.value as? String, "0")
        // SwiftUI exposes the whole row as a switch. Its trailing control changes the value.
        approvalSwitch.coordinate(withNormalizedOffset: CGVector(dx: 0.94, dy: 0.5)).tap()
        let approvalValue = approvalSwitch.value as? String
        if approvalValue != "1" { capture("First-message approval switch did not turn on", in: app) }
        XCTAssertEqual(approvalValue, "1")
        tap(identified("room-agent-share-duration", in: app))
        tap(app.buttons["1 day"].firstMatch)
        let interceptCreation: Status = try await read("lose-next-share-reply", at: endpoint)
        XCTAssertTrue(interceptCreation.ok)
        tap(createShare)
        let retryShare = app.buttons.matching(NSPredicate(format: "identifier == %@ AND label == %@ AND enabled == YES",
            "room-create-agent-share", "Retry link")).firstMatch
        wait(retryShare)
        let committedShare: ShareExpiry = try await read("directed-share-expiry", at: endpoint)
        tap(retryShare)
        wait(identified("room-agent-share-link", in: app))
        let emailReceipt = identified("room-agent-share-receipt-email", in: app)
        wait(emailReceipt)
        XCTAssertTrue(emailReceipt.label.contains("guest@example.test"))
        XCTAssertTrue(emailReceipt.label.contains("First message requires owner approval"))
        let initialShare: ShareExpiry = try await read("directed-share-expiry", at: endpoint)
        XCTAssertEqual(initialShare.id, committedShare.id)
        XCTAssertEqual(initialShare.expiresAt, committedShare.expiresAt)
        tap(app.buttons["Done"].firstMatch)

        tap(app.buttons["room-share-agent"])
        tap(app.buttons["room-agent-share-audience-public"])
        tap(createShare)
        wait(identified("room-agent-share-link", in: app))
        wait(identified("room-agent-share-receipt-public", in: app))
        let visitor: Status = try await read("visitor-request", at: endpoint)
        XCTAssertTrue(visitor.ok)
        tap(app.buttons["Done"].firstMatch)

        tap(tab("Inbox", in: app))
        let approval = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH %@ AND identifier CONTAINS %@", "room-approval-", "/card_"))
            .firstMatch
        tap(approval)
        wait(app.staticTexts[fixture.inference?.visitor.prompt ?? "May I talk with this Agent?"])
        capture("Pending Agent access approval", in: app)
        if fixture.inference != nil {
            let pending: Status = try await read("check-visitor-pending", at: endpoint)
            XCTAssertTrue(pending.ok)
        }
        tap(app.buttons["room-choice-once"])
        let confirm = app.sheets.buttons["room-confirm-choice"].firstMatch
        tap(confirm)
        wait(identified("room-approval-resolved-state", in: app))
        capture("Agent access approval receipt", in: app)
        let decided: Status = try await read("check-approval", at: endpoint)
        XCTAssertTrue(decided.ok)
        if fixture.inference != nil {
            let receipt: Status = try await read("check-visitor-reply", at: endpoint, timeout: 125)
            XCTAssertTrue(receipt.ok)
        }

        tap(tab("Agents", in: app))
        tap(app.buttons["room-manage-shares"])
        for audience in ["friend", "email", "public"] {
            let share = app.descendants(matching: .any)
                .matching(NSPredicate(format: "identifier BEGINSWITH %@", "room-agent-share-active-" + audience + "-"))
                .firstMatch
            wait(share)
            if audience == "email" {
                XCTAssertTrue(share.label.contains("Invitation unclaimed"))
            }
        }
        let shareIdentifier = "room-agent-share-active-email-" + initialShare.id
        let renewedShareRow = identified(shareIdentifier, in: app)
        let priorShareLabel = renewedShareRow.label
        tap(app.buttons["room-renew-share-" + initialShare.id])
        let intercept: Status = try await read("lose-next-renewal-reply", at: endpoint)
        XCTAssertTrue(intercept.ok)
        tap(app.sheets.buttons["room-confirm-share-renew-1d"].firstMatch)
        let retryExtension = app.buttons["room-retry-share-renew-" + initialShare.id]
        wait(app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier == %@ AND label != %@", shareIdentifier, priorShareLabel)).firstMatch)
        wait(retryExtension)
        tap(app.buttons["Done"].firstMatch)
        tap(app.buttons["room-manage-shares"])
        tap(retryExtension)
        XCTAssertTrue(retryExtension.waitForNonExistence(timeout: 25))
        let replay: Status = try await read("check-replayed-renewal", at: endpoint)
        XCTAssertTrue(replay.ok, "Retry returns the successful receipt for the original extension")
        let renewedShare: ShareExpiry = try await read("directed-share-expiry", at: endpoint)
        XCTAssertEqual(renewedShare.id, initialShare.id)
        XCTAssertEqual(renewedShare.expiresAt, initialShare.expiresAt + 86_400_000)
        capture("Original Agent sharing link extended", in: app)
        let revoke = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "room-revoke-share-")).firstMatch
        wait(revoke)
        let revokedID = revoke.identifier
        revoke.tap()
        tap(app.sheets.buttons["room-confirm-share-revoke"].firstMatch)
        XCTAssertTrue(app.buttons[revokedID].waitForNonExistence(timeout: 25))
        tap(app.buttons["Done"].firstMatch)
        if let matrix = fixture.matrix {
            tap(tab("Inbox", in: app))
            back(in: app)
            try await runMatrixJourney(matrix, at: endpoint, in: app)
            back(in: app)
            back(in: app)
        } else {
            back(in: app)
        }
        try await retireWorkspace(at: endpoint, in: app)
        try await verifyAccountSwitch(fixture.alternateEmail, received: received, previousChat: sharedConversationId, at: endpoint, in: app)
    }

    @MainActor
    func testMatrixRecoveryAndMessages() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        guard let matrix = fixture.matrix else {
            throw XCTSkip("Start the fixture with Matrix federation enabled.")
        }

        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        try await runMatrixJourney(matrix, at: endpoint, in: app)
    }

    @MainActor
    func testFriendsDirectoryLongPressAndShare() async throws {
        struct DirectoryContacts: Decodable { let favorite: String; let hidden: String; let other: String }
        struct FollowedContact: Decodable { let code: String }

        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        let contacts: DirectoryContacts = try await read("prepare-directories", at: endpoint)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = UUID().uuidString
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        tap(tab("Friends", in: app))
        let friend = identified("room-contact-pinned-" + contacts.favorite, in: app)
        let archivedFriend = identified("room-friend-" + contacts.favorite, in: app)
        wait(friend)
        let following: FollowedContact = try await read("follow-directory-contact", at: endpoint)
        let followed = identified("room-agent-owner-" + following.code, in: app)
        tap(followed)
        wait(identified("room-contact-identity", in: app))
        XCTAssertFalse(identified("room-agent-owner-message", in: app).exists)
        back(in: app)

        wait(friend)
        friend.press(forDuration: 1)
        wait(identified("room-contact-tags-action", in: app))
        wait(identified("room-contact-pin-action", in: app))
        wait(identified("room-contact-remove-action", in: app))
        capture("Friends lifted contact menu", in: app)
        tap(identified("room-contact-share-action", in: app))
        tap(identified("room-share-copy", in: app))
        XCTAssertEqual(identified("room-share-copy", in: app).label, "Link copied")
        tap(identified("room-share-qr", in: app))
        wait(identified("room-share-qr-image", in: app))
        capture("Friends contact QR code", in: app)
        tap(identified("room-share-qr-done", in: app))
        tap(identified("room-contact-share-done", in: app))

        wait(friend)
        friend.press(forDuration: 1)
        tap(identified("room-contact-archive-action", in: app))
        XCTAssertTrue(friend.waitForNonExistence(timeout: 15))
        let archive = identified("room-contacts-archive", in: app)
        tap(archive)
        wait(archivedFriend)
        archivedFriend.press(forDuration: 1)
        let restore = identified("room-contact-archive-action", in: app)
        wait(restore)
        XCTAssertEqual(restore.label, "Restore contact")
        tap(restore)
        tap(archive)
        wait(friend)
    }

    @MainActor
    func testMessengerDirectoryGestures() async throws {
        struct DirectoryContacts: Decodable { let favorite: String; let other: String }

        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        let contacts: DirectoryContacts = try await read("prepare-directories", at: endpoint)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = UUID().uuidString
        app.launch()
        defer { app.terminate() }
        try await signIn(fixture, at: endpoint, in: app)

        let chat = identified("room-chat-" + contacts.other, in: app)
        wait(chat)
        chat.swipeRight(velocity: .slow)
        tap(identified("room-chat-pin", in: app))
        let pinnedChat = identified("room-chat-pinned-" + contacts.other, in: app)
        wait(pinnedChat)
        capturePinned("Chats with pinned conversation", pin: pinnedChat, in: app)
        pinnedChat.press(forDuration: 1)
        tap(identified("room-chat-pin", in: app))
        wait(chat)
        chat.swipeLeft(velocity: .slow)
        tap(identified("room-chat-archive-action", in: app))
        XCTAssertTrue(chat.waitForNonExistence(timeout: 15))
        let chatFilter = identified("room-chat-filter", in: app)
        tap(chatFilter)
        tap(identified("room-chat-archive", in: app))
        wait(chat)
        chat.press(forDuration: 1)
        tap(identified("room-chat-archive-action", in: app))
        tap(chatFilter)
        tap(identified("room-chat-archive", in: app))
        wait(chat)
        chat.press(forDuration: 1)
        tap(identified("room-chat-share", in: app))
        tap(identified("room-contact-share-done", in: app))

        tap(tab("Friends", in: app))
        let friend = identified("room-friend-" + contacts.other, in: app)
        let firstPinnedFriend = identified("room-contact-pinned-" + contacts.favorite, in: app)
        wait(firstPinnedFriend)
        wait(friend)
        XCTAssertTrue(friend.isHittable)
        XCTAssertLessThan(firstPinnedFriend.frame.maxY, friend.frame.minY)
        XCTAssertLessThan(friend.frame.minY, app.frame.midY)
        friend.swipeRight(velocity: .slow)
        tap(identified("room-contact-pin-action", in: app))
        let pinnedFriend = identified("room-contact-pinned-" + contacts.other, in: app)
        wait(pinnedFriend)
        capturePinned("Friends with pinned contacts", pin: pinnedFriend, in: app)
        pinnedFriend.press(forDuration: 1)
        tap(identified("room-contact-pin-action", in: app))
        wait(friend)
        XCTAssertTrue(firstPinnedFriend.exists)
        friend.swipeLeft(velocity: .slow)
        tap(identified("room-contact-archive-action", in: app))
        XCTAssertTrue(friend.waitForNonExistence(timeout: 15))
        tap(identified("room-contacts-archive", in: app))
        wait(friend)
        friend.press(forDuration: 1)
        tap(identified("room-contact-archive-action", in: app))
        tap(identified("room-contacts-archive", in: app))

        pairWorkspace(fixture, in: app)
        tap(tab("Agents", in: app))
        let agent = prefix("room-agent-", ending: "/agent_pi", in: app)
        wait(agent)
        agent.press(forDuration: 1)
        tap(identified("room-agent-row-share", in: app))
        wait(identified("room-create-agent-share", in: app))
        tap(identified("room-agent-share-done", in: app))

        agent.swipeRight(velocity: .slow)
        tap(identified("room-agent-row-pin", in: app))
        let pinnedAgent = prefix("room-agent-pinned-", ending: "/agent_pi", in: app)
        wait(pinnedAgent)
        capturePinned("Agents with pinned profile", pin: pinnedAgent, in: app)
        app.terminate()
        app.launch()
        tap(tab("Agents", in: app))
        wait(pinnedAgent)
        pinnedAgent.press(forDuration: 1)
        tap(identified("room-agent-row-pin", in: app))
        wait(agent)
        agent.swipeLeft(velocity: .slow)
        tap(identified("room-agent-row-archive", in: app))
        XCTAssertTrue(agent.waitForNonExistence(timeout: 15))
        let filter = identified("room-agent-filter", in: app)
        tap(filter)
        tap(identified("room-agent-view-archived", in: app))
        wait(agent)
        agent.press(forDuration: 1)
        tap(identified("room-agent-row-archive", in: app))
        tap(filter)
        tap(identified("room-agent-view-active", in: app))
        wait(agent)
        agent.swipeLeft(velocity: .slow)
        tap(identified("room-agent-row-remove", in: app))
        tap(identified("room-agent-cancel-remove", in: app))
        wait(agent)
        agent.press(forDuration: 1)
        tap(identified("room-agent-row-remove", in: app))
        tap(identified("room-agent-confirm-remove", in: app))
        XCTAssertTrue(agent.waitForNonExistence(timeout: 15))
        tap(filter)
        tap(identified("room-agent-view-removed", in: app))
        wait(agent)
        agent.press(forDuration: 1)
        tap(identified("room-agent-row-archive", in: app))
        tap(filter)
        tap(identified("room-agent-view-active", in: app))
        tap(agent)
        wait(identified("room-open-agent-chat", in: app))
    }

    @MainActor
    func testCompactDirectoryFilters() async throws {
        struct DirectoryContacts: Decodable { let favorite: String; let hidden: String; let other: String }

        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        let contacts: DirectoryContacts = try await read("prepare-directories", at: endpoint,
            queryItems: [URLQueryItem(name: "preview", value: "1")])
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = UUID().uuidString
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        pairWorkspace(fixture, in: app)
        let agent = prefix("room-agent-", ending: "/" + (fixture.inference?.agentId ?? "agent_pi"), in: app)
        wait(agent)
        tap(tab("Chats", in: app))
        XCTAssertFalse(app.navigationBars.staticTexts["Chats"].exists)
        wait(identified("room-compose", in: app))
        let chatFilter = identified("room-chat-filter", in: app)
        let agentChat = prefix("room-chat-", ending: "/" + fixture.agentThreadID, in: app)
        let personChat = identified("room-chat-" + contacts.other, in: app)
        wait(agentChat)
        wait(personChat)
        let latestPreview = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@",
            "Latest message with a second line"), object: personChat)
        await fulfillment(of: [latestPreview], timeout: 15)
        XCTAssertFalse(personChat.label.contains("This earlier message"))
        XCTAssertEqual(agentChat.value as? String, "Online")
        XCTAssertFalse((personChat.value as? String ?? "").contains("Online"))
        XCTAssertGreaterThanOrEqual(agentChat.frame.height, 56)
        XCTAssertLessThan(agentChat.frame.height, 64)
        capture("Chats with a compact toolbar", in: app)
        tap(personChat)
        wait(identified("room-chat-detail", in: app))
        back(in: app)

        tap(chatFilter)
        tap(identified("room-chat-scope-agents", in: app))
        XCTAssertTrue(personChat.waitForNonExistence(timeout: 10))
        wait(agentChat)
        XCTAssertEqual(chatFilter.value as? String, "Agents")

        tap(chatFilter)
        tap(identified("room-chat-scope-people", in: app))
        XCTAssertTrue(agentChat.waitForNonExistence(timeout: 10))
        wait(personChat)
        XCTAssertEqual(chatFilter.value as? String, "People")

        tap(chatFilter)
        tap(identified("room-chat-scope-all", in: app))
        wait(agentChat)
        wait(personChat)
        XCTAssertEqual(chatFilter.value as? String, "All")

        tap(tab("Friends", in: app))
        let favorite = identified("room-friend-" + contacts.favorite, in: app)
        let hidden = identified("room-friend-" + contacts.hidden, in: app)
        let other = identified("room-friend-" + contacts.other, in: app)
        let pinnedFavorite = identified("room-contact-pinned-" + contacts.favorite, in: app)
        wait(pinnedFavorite)
        wait(other)
        XCTAssertFalse(favorite.exists)
        XCTAssertFalse(hidden.exists)
        XCTAssertGreaterThanOrEqual(other.frame.height, 56)
        XCTAssertLessThan(other.frame.height, 80)
        let add = identified("room-add-friend", in: app)
        let detail = identified("room-agent-owner-" + contacts.other, in: app)
        XCTAssertTrue(add.isHittable)
        XCTAssertFalse(app.navigationBars.staticTexts["Friends"].exists)
        XCTAssertFalse(identified("room-my-qr", in: app).exists)
        XCTAssertLessThan(pinnedFavorite.frame.minY - add.frame.maxY, 110)
        XCTAssertGreaterThan(detail.frame.maxX, app.frame.maxX - 30)
        capture("Compact Friends list", in: app)
        tap(detail)
        wait(identified("room-contact-identity", in: app))
        back(in: app)
        wait(pinnedFavorite)

        let contactFilter = identified("room-contact-filter", in: app)
        tap(contactFilter)
        tap(identified("room-contact-scope-favorites", in: app))
        XCTAssertTrue(other.waitForNonExistence(timeout: 5))
        wait(favorite)
        tap(contactFilter)
        tap(identified("room-show-hidden-contacts", in: app))
        wait(hidden)
        XCTAssertFalse(other.exists)
        capture("Favorite and hidden contacts", in: app)
        tap(contactFilter)
        tap(identified("room-contact-filter-reset", in: app))
        wait(other)
        XCTAssertTrue(hidden.waitForNonExistence(timeout: 5))

        tap(pinnedFavorite)
        wait(identified("room-chat-detail", in: app))
        let chatTitle = identified("room-chat-contact", in: app)
        wait(chatTitle)
        XCTAssertEqual(chatTitle.label, "Avery Chen")
        XCTAssertEqual(chatTitle.value as? String, "View contact details")
        XCTAssertFalse(app.staticTexts["Send a message to get started."].exists)
        capture("Direct chat title opens contact details", in: app)
        tap(chatTitle)
        wait(identified("room-contact-identity", in: app))
        back(in: app)
        back(in: app)

        tap(tab("Agents", in: app))
        wait(agent)
        XCTAssertFalse(app.navigationBars.staticTexts["Agents"].exists)
        XCTAssertEqual(agent.value as? String, "Ready")
        XCTAssertFalse(agent.label.contains("Ready"))
        capture("Compact Agent list", in: app)
        let agentFilter = identified("room-agent-filter", in: app)
        tap(agentFilter)
        tap(identified("room-agent-scope-shared", in: app))
        wait(identified("room-agent-filter-empty", in: app))
        XCTAssertFalse(agent.exists)
        tap(agentFilter)
        tap(identified("room-agent-filter-reset", in: app))
        wait(agent)
        tap(agent)
        wait(identified("room-open-agent-chat", in: app))
        back(in: app)

        guard fixture.accountWorkspace != true else { return }
        addTeardownBlock {
            let (_, response) = try await URLSession.shared.data(from: endpoint.appending(path: "reconnect-source"))
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        }
        let disconnected: Status = try await read("disconnect-source", at: endpoint)
        XCTAssertTrue(disconnected.ok)
        app.swipeDown(velocity: .slow)
        let offlineAgent = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Offline"), object: agent)
        await fulfillment(of: [offlineAgent], timeout: 20)
        XCTAssertFalse(agent.label.contains("Offline"))
        capture("Agent directory with an offline portrait", in: app)

        tap(tab("Chats", in: app))
        wait(agentChat)
        XCTAssertEqual(agentChat.value as? String, "Offline")
        XCTAssertFalse(agentChat.label.contains("Workspace unavailable"))
    }

    @MainActor
    func testFriendCodeSheetDismisses() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        tap(tab("Friends", in: app))
        tapTabAction("room-my-qr", in: app)
        let displayedFriendCode = identified("room-displayed-friend-code", in: app)
        wait(displayedFriendCode)
        tap(identified("room-friend-code-done", in: app))
        XCTAssertTrue(displayedFriendCode.waitForNonExistence(timeout: 8))
        XCTAssertTrue(identified("room-add-friend", in: app).isHittable)
    }

    @MainActor
    func testGuestApprovalPresentation() async throws {
        continueAfterFailure = false
        let raw = try XCTUnwrap(Bundle(for: Self.self).object(forInfoDictionaryKey: "AgentRoomFixtureURL") as? String)
        let endpoint = try XCTUnwrap(URL(string: raw))
        XCTAssertEqual(endpoint.host, "127.0.0.1")
        let fixture: Contract = try await read("contract", at: endpoint)

        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        pairWorkspace(fixture, in: app)
        let agentID = fixture.inference?.agentId ?? "agent_pi"
        tap(prefix("room-agent-", ending: "/" + agentID, in: app))
        tap(app.buttons["room-share-agent"])
        tap(app.buttons["room-agent-share-audience-public"])
        let welcome = identified("room-share-agent-welcome", in: app)
        reveal(welcome, in: app)
        enterFixtureText("Bring your notes.", into: welcome)
        let starter = identified("room-share-agent-starter-0", in: app)
        reveal(starter, in: app)
        enterFixtureText("Summarize these notes.", into: starter)
        tap(app.buttons["room-create-agent-share"])
        wait(identified("room-agent-share-receipt-public", in: app))
        let guide: Status = try await read("published-share-guide", at: endpoint)
        XCTAssertTrue(guide.ok)
        let visitor: Status = try await read("visitor-request", at: endpoint)
        XCTAssertTrue(visitor.ok)
        tap(app.buttons["Done"].firstMatch)

        tap(tab("Inbox", in: app))
        let approval = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH %@ AND identifier CONTAINS %@", "room-approval-", "/card_"))
            .firstMatch
        tap(approval)
        let title = app.staticTexts["room-approval-title"]
        wait(title)
        let agentName = try XCTUnwrap(fixture.agentName)
        XCTAssertEqual(title.label, "Request to chat with \(agentName)")
        wait(app.staticTexts[fixture.inference?.visitor.prompt ?? "May I talk with this Agent?"])
        let allow = app.buttons["room-choice-once"]
        let decline = app.buttons["room-choice-deny"]
        wait(allow)
        wait(decline)
        XCTAssertEqual(allow.label, "Allow this conversation")
        XCTAssertEqual(decline.label, "Decline")
        XCTAssertTrue(allow.isHittable)
        XCTAssertTrue(decline.isHittable)
        capture("Guest request with localized approval and decline", in: app)

        let confirmation = app.sheets.buttons["room-confirm-choice"].firstMatch
        tap(decline)
        wait(confirmation)
        XCTAssertEqual(confirmation.label, "Decline")
        let cancel = app.sheets.buttons["Cancel"].firstMatch
        if cancel.exists && cancel.isHittable {
            tap(cancel)
        } else {
            // The compact confirmation can present an anchored popover without a Cancel button.
            let dismissRegion = app.otherElements["PopoverDismissRegion"].firstMatch
            let popover = app.sheets["Confirm your decision"].firstMatch
            wait(dismissRegion)
            wait(popover)
            let appFrame = app.frame
            let region = dismissRegion.frame.intersection(appFrame)
            let popoverFrame = popover.frame
            let top = max(region.minY, popoverFrame.maxY) + 44
            let bottom = region.maxY - 44
            guard !popoverFrame.isEmpty, !region.isEmpty, top < bottom else {
                XCTFail("Expected a tappable dismissal region below the guest approval popover.")
                return
            }
            let offset = CGVector(dx: region.midX - appFrame.minX, dy: (top + bottom) / 2 - appFrame.minY)
            app.coordinate(withNormalizedOffset: .zero).withOffset(offset).tap()
        }
        XCTAssertTrue(confirmation.waitForNonExistence(timeout: 8))
        if fixture.inference != nil {
            let pending: Status = try await read("check-visitor-pending", at: endpoint)
            XCTAssertTrue(pending.ok, "Dismissing Decline should leave the original guest request pending.")
        }

        tap(app.buttons["room-approval-duration"])
        let day = app.buttons["room-choice-1d"]
        wait(day)
        XCTAssertEqual(day.label, "Allow for up to 1 day")
        tap(day)
        wait(confirmation)
        XCTAssertEqual(confirmation.label, "Allow for up to 1 day")
        tap(confirmation)
        wait(identified("room-approval-resolved-state", in: app))
        let decided: Status = try await read("check-visitor-one-day-approval", at: endpoint)
        XCTAssertTrue(decided.ok)
        if fixture.inference != nil {
            let receipt: Status = try await read("check-visitor-reply", at: endpoint, timeout: 125)
            XCTAssertTrue(receipt.ok)
        }
    }

    @MainActor
    func testOwnedAgentMarkdownBlocks() async throws {
        continueAfterFailure = false
        let raw = try XCTUnwrap(Bundle(for: Self.self).object(forInfoDictionaryKey: "AgentRoomFixtureURL") as? String)
        let endpoint = try XCTUnwrap(URL(string: raw))
        XCTAssertEqual(endpoint.host, "127.0.0.1")
        let fixture: Contract = try await read("contract", at: endpoint)
        guard let inference = fixture.inference else {
            throw XCTSkip("Set AGENTROOM_IOS_REAL_MODEL and use a fresh fixture for this journey.")
        }

        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        pairWorkspace(fixture, in: app)
        tap(prefix("room-agent-", ending: "/" + inference.agentId, in: app))
        tap(app.buttons["room-open-agent-chat"])
        wait(identified("room-chat-detail", in: app))
        send("Reply in Markdown with four blocks. Give a level-two heading with the words Orbit and Relay joined by a space, one bullet item, one Markdown block quote, and one fenced sh code block with 20 lines, each printing its line number with printf. Return only these four blocks.", in: app)

        let heading = identified("room-agent-markdown-heading", in: app)
        wait(heading, timeout: 125)
        XCTAssertTrue(heading.label.contains("Orbit Relay"))
        wait(identified("room-agent-markdown-list-item", in: app))
        wait(identified("room-agent-markdown-quote", in: app))
        let code = identified("room-agent-markdown-code", in: app)
        wait(code)
        XCTAssertTrue(code.label.contains("printf"))
        let timeline = identified("room-chat-detail", in: app)
        let latest = app.buttons["room-chat-latest"]
        for _ in 0..<4 where !latest.isHittable || !heading.isHittable {
            timeline.swipeDown()
        }
        XCTAssertTrue(heading.isHittable)
        XCTAssertTrue(latest.isHittable)
        capture("Agent reply with heading, list, quote and code", in: app)
        tap(latest)
        XCTAssertTrue(latest.waitForNonExistence(timeout: 10))
        capture("End of the Agent reply after jumping to latest", in: app)
    }

    @MainActor
    func testAccountWorkspaceOpensWithoutPairing() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        guard fixture.accountWorkspace == true else {
            throw XCTSkip("Start the fixture with AGENTROOM_IOS_ACCOUNT_WORKSPACE=1.")
        }

        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = UUID().uuidString
        app.launch()
        defer { app.terminate() }
        try await signIn(fixture, at: endpoint, in: app)

        // The conversation already created on the Mac is visible before any pairing.
        wait(prefix("room-chat-workspace/", ending: "/" + fixture.agentThreadID, in: app))
        tap(tab("Agents", in: app))
        tap(prefix("room-agent-", ending: "/" + (fixture.inference?.agentId ?? "agent_pi"), in: app))
        XCTAssertFalse(identified("room-agent-pair-workspace", in: app).exists)
        tap(app.buttons["room-open-agent-chat"])
        wait(identified("room-chat-detail", in: app))
        let prompt = fixture.inference?.owned.prompt ?? "Continue the source conversation."
        send(prompt, in: app)
        wait(message(prompt, in: app))
        wait(message(fixture.inference?.owned.reply ?? "Confirmed on the source Agent.", in: app),
             timeout: fixture.inference == nil ? 25 : 125)
        let receipt: Status = try await read("read-source", at: endpoint)
        XCTAssertTrue(receipt.ok, "Expected the original Mac thread to record one send and have zero paired devices")
    }

    @MainActor
    func testExactRunLiveActivity() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        guard let activity = fixture.liveActivity else {
            throw XCTSkip("Start the fixture with AGENTROOM_IOS_TEST_LIVE_ACTIVITY=1.")
        }

        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = UUID().uuidString
        app.launch()
        let stop = app.buttons["room-stop-tracking-run"]
        defer {
            if app.state == .runningForeground, stop.exists, stop.isHittable { stop.tap() }
            app.terminate()
        }
        try await signIn(fixture, at: endpoint, in: app)
        pairWorkspace(fixture, in: app)
        tap(prefix("room-agent-", ending: "/agent_pi", in: app))
        tap(app.buttons["room-open-agent-chat"])
        wait(identified("room-chat-detail", in: app))

        send(activity.blockerPrompt, in: app)
        wait(message(activity.blockerPrompt, in: app))
        let trackButtons = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "room-track-run-"))
        // The first Track button comes from a loaded owner-run projection.
        XCTAssertTrue(trackButtons.firstMatch.waitForExistence(timeout: 25),
                      "Enable Live Activities on the signed simulator and check the source run projection.")
        send(activity.targetPrompt, in: app)
        let targetMessage = message(activity.targetPrompt, in: app)
        wait(targetMessage)
        let queued: QueuedRun = try await read("live-activity-queued", at: endpoint)
        XCTAssertNotEqual(queued.blockerId, queued.runId)
        let track = app.buttons["room-track-run-" + queued.runId]
        tap(track)
        wait(stop)
        XCTAssertFalse(track.exists)
        XCTAssertFalse(app.buttons["room-track-run-" + queued.blockerId].exists)
        let advanced: Status = try await read("live-activity-release-blocker", at: endpoint)
        XCTAssertTrue(advanced.ok)

        XCUIDevice.shared.press(.home)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let exposed = springboard.staticTexts["Agent run"].firstMatch.waitForExistence(timeout: 2)
        XCTContext.runActivity(named: exposed ? "SpringBoard exposed the Agent run label" :
            "SpringBoard did not expose a Live Activity label on this simulator") { _ in }
        app.activate()

        tap(stop)
        XCTAssertTrue(stop.waitForNonExistence(timeout: 5))
        wait(track)
        let legacy: Status = try await read("live-activity-legacy-source", at: endpoint)
        XCTAssertTrue(legacy.ok)
        wait(message(activity.legacyPrompt, in: app))
        XCTAssertTrue(targetMessage.exists)
        XCTAssertFalse(track.exists)
        XCTAssertFalse(trackButtons.firstMatch.exists)

        let released: Status = try await read("live-activity-release-target", at: endpoint)
        XCTAssertTrue(released.ok)
        wait(message(activity.result, in: app))
    }

    @MainActor
    func testOwnedAgentDraftSync() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        guard fixture.draftSync == true, let inference = fixture.inference else {
            throw XCTSkip("Use a fresh draft-sync fixture with real Codex.")
        }

        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        pairWorkspace(fixture, in: app)
        tap(prefix("room-agent-", ending: "/" + inference.agentId, in: app))
        tap(app.buttons["room-open-agent-chat"])
        let composer = identified("room-message-composer", in: app)
        wait(composer)
        let prepared: Status = try await read("seed-browser-draft", at: endpoint, timeout: 20)
        XCTAssertTrue(prepared.ok)

        let prefix = String(inference.owned.prompt.dropLast())
        let restored = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", prefix), object: composer)
        await fulfillment(of: [restored], timeout: 25)
        let pause: Status = try await read("pause-native-draft-writes", at: endpoint)
        XCTAssertTrue(pause.ok)
        composer.tap()
        composer.typeKey(.downArrow, modifierFlags: .command)
        composer.typeText(String(inference.owned.prompt.suffix(1)))
        XCTAssertEqual(composer.value as? String, inference.owned.prompt)
        let attempted: Status = try await read("wait-native-draft-write", at: endpoint, timeout: 15)
        XCTAssertTrue(attempted.ok)
        app.terminate()
        app.launch()
        wait(tab("Agents", in: app))
        tap(tab("Agents", in: app))
        tap(self.prefix("room-agent-", ending: "/" + inference.agentId, in: app))
        tap(app.buttons["room-open-agent-chat"])
        let offline = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", inference.owned.prompt), object: composer)
        await fulfillment(of: [offline], timeout: 25)
        let unchanged: Status = try await read("read-seeded-browser-draft", at: endpoint)
        XCTAssertTrue(unchanged.ok)
        let resume: Status = try await read("resume-native-draft-writes", at: endpoint)
        XCTAssertTrue(resume.ok)
        let phoneDraft: Status = try await read("read-browser-draft", at: endpoint, timeout: 20)
        XCTAssertTrue(phoneDraft.ok)

        tap(app.buttons["room-message-send"])
        wait(message(inference.owned.reply, in: app), timeout: 125)
        let source: Status = try await read("read-source", at: endpoint)
        XCTAssertTrue(source.ok)
        let cleared: Status = try await read("read-cleared-browser-draft", at: endpoint, timeout: 20)
        XCTAssertTrue(cleared.ok)
        capture("Owned Agent conversation resumed from a synchronized draft", in: app)
    }

    @MainActor
    func testOwnedChatVisuals() async throws {
        continueAfterFailure = false
        let raw = try XCTUnwrap(Bundle(for: Self.self).object(forInfoDictionaryKey: "AgentRoomFixtureURL") as? String)
        let endpoint = try XCTUnwrap(URL(string: raw))
        XCTAssertEqual(endpoint.host, "127.0.0.1")
        let fixture: Contract = try await read("contract", at: endpoint)
        guard let inference = fixture.inference else {
            throw XCTSkip("Set AGENTROOM_IOS_REAL_MODEL for this journey.")
        }

        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        pairWorkspace(fixture, in: app)
        tap(prefix("room-agent-", ending: "/" + inference.agentId, in: app))
        tap(app.buttons["room-open-agent-chat"])
        wait(identified("room-chat-detail", in: app))

        send(inference.owned.prompt, in: app)
        wait(message(inference.owned.reply, in: app), timeout: 125)
        let sourceReceipt: Status = try await read("read-source", at: endpoint)
        XCTAssertTrue(sourceReceipt.ok)
        capture("Own Agent conversation with message times", in: app)

        send("Write a brief Markdown status update. Begin with a heading combining Orbit and Relay using a space. Include a bullet list, a short shell code block, and a block quote. End with the words Evidence, ready, and today, joined by spaces.", in: app)
        let ending = app.descendants(matching: .any).matching(NSPredicate(
            format: "(identifier BEGINSWITH %@ OR identifier BEGINSWITH %@) AND label CONTAINS %@",
            "room-message-", "room-agent-markdown-", "Evidence ready today")).firstMatch
        wait(ending, timeout: 125)
        capture("Markdown reply and surrounding conversation", in: app)
    }

    @MainActor
    func testFriendsGroupMessageTimes() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        guard fixture.groupTimeline == true else {
            throw XCTSkip("Set AGENTROOM_IOS_GROUP_TIMELINE=1 and use a fresh fixture for this journey.")
        }
        let group: GroupTimelineFixture = try await read("send-group-timeline-messages", at: endpoint)
        XCTAssertTrue(group.ok)
        XCTAssertEqual(group.messageIDs.count, 4)

        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = UUID().uuidString
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        tap(tab("Chats", in: app))
        tap(identified("room-chat-" + group.id, in: app))
        let messages = try group.messageIDs.map { id in
            let bubble = identified("room-message-" + id, in: app)
            wait(bubble)
            XCTAssertTrue(bubble.isHittable, "All four bubbles must be visible in the screenshot.")
            let timestamp = try XCTUnwrap(bubble.value as? String)
            XCTAssertTrue(timestamp.contains("Message time"))
            return timestamp
        }
        XCTAssertEqual(messages[0], messages[1])
        XCTAssertNotEqual(messages[2], messages[3])
        XCTAssertNotEqual(messages[1], messages[2])
        let dividers = app.descendants(matching: .any).matching(identifier: "room-chat-time-divider")
        XCTAssertEqual(dividers.count, 2, "A change of sender or a short gap must not create a divider.")
        capture("Conversation time separators", in: app)

        let latest = identified("room-message-" + group.messageIDs[3], in: app)
        let composer = app.textViews["room-message-composer"]
        wait(identified("room-chat-dictation", in: app))
        let unfocusedY = latest.frame.minY
        tap(composer)
        wait(app.keyboards.firstMatch)
        XCTAssertTrue(latest.isHittable)
        XCTAssertLessThan(latest.frame.maxY, composer.frame.minY)
        XCTAssertLessThan(latest.frame.minY, unfocusedY)
        capture("Latest message above the software keyboard", in: app)

        composer.typeText("Sent with the keyboard")
        wait(app.buttons["room-message-send"])
        composer.typeText("\n")
        let sent = message("Sent with the keyboard", in: app)
        wait(sent)
        wait(identified("room-chat-dictation", in: app))
        XCTAssertTrue(sent.isHittable)
        sent.press(forDuration: 0.8)
        wait(identified("room-message-react", in: app))
        wait(identified("room-message-copy", in: app))
        wait(identified("room-message-share", in: app))
        tap(identified("room-message-reply", in: app))
        wait(identified("room-reply-preview", in: app))
        tap(identified("room-cancel-reply", in: app))

        tap(identified("room-chat-add", in: app))
        wait(identified("room-chat-add-contact", in: app))
        tap(identified("room-chat-add-contact", in: app))
        wait(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "room-chat-insert-contact-")).firstMatch)
        tap(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "room-chat-insert-contact-")).firstMatch)
        wait(app.buttons["room-message-send"])
        XCTAssertTrue((composer.value as? String)?.contains("#contact=") == true)
        let groupTitle = identified("room-group-roster-button", in: app)
        wait(groupTitle)
        XCTAssertEqual(groupTitle.value as? String, "View group members")
        tap(groupTitle)
        wait(identified("room-group-roster", in: app))
    }

    @MainActor
    func testGroupAgentPortraitFollowsTheSharingAccount() async throws {
        continueAfterFailure = false
        let endpoint = try fixtureEndpoint()
        let fixture: Contract = try await read("contract", at: endpoint)
        guard fixture.groupTimeline == true else {
            throw XCTSkip("Set AGENTROOM_IOS_GROUP_TIMELINE=1 and use a fresh fixture for this journey.")
        }
        let group: Group = try await read("prepare-group-avatar", at: endpoint)
        XCTAssertTrue(group.ok)
        let app = XCUIApplication()
        app.launchArguments = ["-friends-origin", fixture.friendsOrigin, "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launchEnvironment["AGENTROOM_UI_TEST_SCOPE"] = fixture.run
        app.launch()
        defer { app.terminate() }

        try await signIn(fixture, at: endpoint, in: app)
        tap(identified("room-chat-" + group.id, in: app))
        tap(identified("room-group-roster-button", in: app))
        wait(identified("room-group-roster", in: app))
        let first: Status = try await read("wait-native-group-portrait", at: endpoint, queryItems: [.init(name: "count", value: "1")])
        XCTAssertTrue(first.ok)
        capture("Group roster with shared Agent portrait", in: app)
        let updated: Group = try await read("update-group-avatar", at: endpoint)
        XCTAssertEqual(updated.agentId, group.agentId)
        let second: Status = try await read("wait-native-group-portrait", at: endpoint, queryItems: [.init(name: "count", value: "2")])
        XCTAssertTrue(second.ok)
        capture("Group roster after the owner changes the portrait", in: app)
    }

    private func fixtureEndpoint() throws -> URL {
        let raw = try XCTUnwrap(Bundle(for: Self.self).object(forInfoDictionaryKey: "AgentRoomFixtureURL") as? String)
        let endpoint = try XCTUnwrap(URL(string: raw))
        XCTAssertEqual(endpoint.host, "127.0.0.1")
        return endpoint
    }

    @MainActor
    private func signIn(_ fixture: Contract, at endpoint: URL, in app: XCUIApplication) async throws {
        let email = app.textFields["room-login-email"]
        tap(email)
        email.typeText(fixture.email)
        tap(app.buttons["room-login-submit"])
        let codeField = identified("room-login-code", in: app)
        wait(codeField)
        let verification: Code = try await read("code", at: endpoint)
        enterFixtureText(try XCTUnwrap(verification.code), into: codeField)
        tap(app.buttons["room-login-submit"])
        wait(tab("Chats", in: app))
    }

    @MainActor
    private func pairWorkspace(_ fixture: Contract, in app: XCUIApplication) {
        tap(tab("Agents", in: app))
        tapTabAction("room-account", in: app)
        tap(identified("room-pair-workspace", in: app))
        let source = app.textFields["room-source-address"]
        tap(source)
        source.typeText(fixture.sourceOrigin)
        enterFixtureText(fixture.pairingCode, into: identified("room-source-code", in: app))
        tap(app.buttons["room-source-submit"])
        wait(identified("room-pair-workspace", in: app))
        tap(app.buttons["Done"].firstMatch)
    }

    @MainActor
    private func tapTabAction(_ id: String, in app: XCUIApplication) {
        tap(identified("room-tab-more", in: app))
        tap(identified(id, in: app))
    }

    @MainActor
    private func checkContactDetails(code: String, in app: XCUIApplication) {
        let more = identified("room-contact-more", in: app)
        let friendCode = identified("room-contact-friend-code", in: app)
        let service = identified("room-contact-service", in: app)
        wait(more)
        XCTAssertFalse(friendCode.exists)
        XCTAssertFalse(service.exists)
        tap(more)
        wait(friendCode)
        XCTAssertTrue(friendCode.label.contains(code))
        wait(service)
        tap(identified("room-contact-details-done", in: app))
        XCTAssertTrue(friendCode.waitForNonExistence(timeout: 8))
        XCTAssertFalse(service.exists)
    }

    @MainActor
    private func runReceivedAgentsJourney(_ received: ReceivedAgents, inference: InferenceContract.Turn?,
                                          at endpoint: URL, in app: XCUIApplication) async throws -> String {
        tap(tab("Inbox", in: app))
        tap(identified("room-received-agent-inbox", in: app))
        tap(identified("room-agent-owner-" + received.ownerCode, in: app))
        wait(identified("room-contact-identity", in: app))
        checkContactDetails(code: received.ownerCode, in: app)
        reveal(identified("room-received-agent-accept-" + received.accepted, in: app), in: app)
        let researchCards = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "room-received-agent-card-", "Research Agent"
        ))
        wait(researchCards.firstMatch)
        XCTAssertEqual(researchCards.count, 1)
        declineReceivedInvitation(received.repeated, in: app)
        reveal(identified("room-received-agent-accept-" + received.accepted, in: app), in: app)
        if inference != nil { wait(identified("room-received-agent-approval-policy", in: app)) }
        capture("Received Agents under their owner", in: app)
        tapListItem(identified("room-edit-contact", in: app), in: app)
        enterFixtureText("Source collaborator", into: identified("room-contact-alias", in: app))
        let newTag = app.textFields["room-contact-new-tag"]
        enterFixtureText("Research partners", into: newTag)
        newTag.typeText("\n")
        wait(app.staticTexts["Research partners"])
        tap(identified("room-contact-favorite", in: app))
        let save = app.buttons["room-contact-save"]
        XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 8))
        tap(save)
        reveal(identified("room-contact-private-alias", in: app), in: app)
        tapListItem(identified("room-edit-contact", in: app), in: app)
        XCTAssertEqual(identified("room-contact-alias", in: app).value as? String, "Source collaborator")
        tap(identified("room-contact-cancel", in: app))
        declineReceivedInvitation(received.declined, in: app)
        tapListItem(identified("room-received-agent-accept-" + received.accepted, in: app), in: app)
        let accessExpiry = identified("room-received-agent-expiry-" + received.accepted, in: app)
        let open = identified("room-received-agent-open-" + received.accepted, in: app)
        reveal(open, in: app)
        if inference != nil {
            let accepted = identified("room-received-agent-status-" + received.accepted, in: app)
            XCTAssertTrue(accepted.wait(for: \.label, toEqual: "Invitation accepted", timeout: 25))
            wait(identified("room-received-agent-approval-policy", in: app))
            XCTAssertFalse(accessExpiry.exists)
        } else {
            wait(accessExpiry)
            XCTAssertTrue(accessExpiry.label.contains("Chat available until"))
        }
        tapListItem(open, in: app)
        wait(identified("room-chat-detail", in: app))
        let first: SharedChat = try await read("check-received", at: endpoint)
        XCTAssertFalse(first.hasMessage)
        wait(identified("room-share-welcome", in: app))
        tap(identified("room-share-starter-0", in: app))
        let starterComposer = identified("room-message-composer", in: app)
        XCTAssertEqual(starterComposer.value as? String, "Outline these sources.")
        XCTAssertFalse(message("Outline these sources.", in: app).exists)
        starterComposer.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: "Outline these sources.".count))
        if inference != nil {
            send("Please withdraw this approval request.", in: app)
            let withdraw = identified("room-shared-chat-withdraw-request", in: app)
            wait(withdraw)
            capture("Shared Agent withdrawal action", in: app)
            tap(withdraw)
            XCTAssertTrue(withdraw.waitForNonExistence(timeout: 25))
            wait(message("Request withdrawn", in: app))
            let unchanged: SharedChat = try await read("check-received", at: endpoint)
            XCTAssertEqual(unchanged.conversationId, first.conversationId)
        }
        let prompt = inference?.prompt ?? "Continue this shared conversation."
        send(prompt, in: app)
        wait(message(prompt, in: app))
        if let inference {
            wait(identified("room-shared-chat-approval-state", in: app))
            XCTAssertFalse(identified("room-message-composer", in: app).exists)
            capture("Shared Agent waiting for its owner", in: app)
            let approval: Status = try await read("approve-shared-request", at: endpoint)
            XCTAssertTrue(approval.ok)
            wait(message(inference.reply, in: app), timeout: 125)
            wait(identified("room-message-composer", in: app))
        } else {
            let composer = identified("room-message-composer", in: app)
            tap(composer)
            composer.typeText("Keep this draft")
            let validation: Status = try await read("reply-while-verifying", at: endpoint)
            XCTAssertTrue(validation.ok)
            XCTAssertTrue(identified("room-chat-detail", in: app).exists)
            XCTAssertTrue(message(prompt, in: app).exists)
            composer.typeText(" while checking.")
            XCTAssertEqual(composer.value as? String, "Keep this draft while checking.")
            let released: Status = try await read("release-shared-validation", at: endpoint)
            XCTAssertTrue(released.ok)
            wait(message("Reply from the shared Agent.", in: app))
        }
        back(in: app)
        wait(identified("room-agent-owner-detail", in: app))
        if inference != nil {
            wait(accessExpiry)
            XCTAssertTrue(accessExpiry.label.contains("Chat available until"))
        }
        tap(tab("Chats", in: app))
        wait(identified("room-chat-shared/" + first.conversationId, in: app))

        tap(tab("Friends", in: app))
        tapListItem(open, in: app)
        wait(message(prompt, in: app))
        if let inference { wait(message(inference.reply, in: app)) }
        capture("Reopened shared Agent chat", in: app)
        let resumed: SharedChat = try await read("check-received", at: endpoint)
        XCTAssertEqual(resumed.conversationId, first.conversationId)
        XCTAssertTrue(resumed.hasMessage)
        if inference != nil {
            let receipt: Status = try await read("check-shared-reply", at: endpoint)
            XCTAssertTrue(receipt.ok)
        }
        back(in: app)
        wait(identified("room-agent-owner-detail", in: app))
        tap(tab("Chats", in: app))
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "room-chat-shared/" + first.conversationId).count, 1)
        tap(tab("Friends", in: app))
        back(in: app)
        if let inference {
            tap(tab("Inbox", in: app))
            tap(identified("room-sent-agent-requests", in: app))
            wait(identified("room-sent-agent-list", in: app))
            wait(app.staticTexts["Request withdrawn"].firstMatch)
            wait(app.staticTexts["Request approved"].firstMatch)
            tap(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "room-sent-agent-open-")).firstMatch)
            wait(message(inference.reply, in: app))
            back(in: app)
            tap(tab("Inbox", in: app))
            back(in: app)
            tap(tab("Friends", in: app))
        }
        return first.conversationId
    }

    @MainActor
    private func verifyRemoteCardRevocation(_ received: ReceivedAgents, at endpoint: URL, in app: XCUIApplication) async throws {
        tap(tab("Friends", in: app))
        tap(identified("room-agent-owner-" + received.ownerCode, in: app))
        tap(identified("room-received-agent-accept-" + received.revocable, in: app))
        tap(identified("room-received-agent-open-" + received.revocable, in: app))
        let saved: SharedChat = try await read("check-received", at: endpoint)
        let revokedId = try XCTUnwrap(saved.revocableConversationId)
        send("This preview belongs to the revoked conversation.", in: app)
        wait(message("This preview belongs to the revoked conversation.", in: app))
        back(in: app)

        let revokedChat = identified("room-chat-shared/" + revokedId, in: app)
        let retainedChat = identified("room-chat-shared/" + saved.conversationId, in: app)
        let revokedAgent = identified("room-agent-shared/" + revokedId, in: app)
        tap(tab("Agents", in: app))
        wait(revokedAgent)
        tap(tab("Chats", in: app))
        wait(revokedChat)
        let revoked: Status = try await read("revoke-received", at: endpoint)
        XCTAssertTrue(revoked.ok)
        XCTAssertTrue(revokedChat.waitForNonExistence(timeout: 25))
        wait(retainedChat)
        XCTAssertTrue(revokedChat.waitForNonExistence(timeout: 25))
        tap(tab("Agents", in: app))
        wait(identified("room-agent-shared/" + saved.conversationId, in: app))
        XCTAssertFalse(revokedAgent.exists)

        app.terminate()
        app.launch()
        wait(identified("room-chat-list", in: app))
        XCTAssertFalse(revokedChat.exists)
        wait(retainedChat)
        XCTAssertFalse(revokedChat.exists)
        tap(retainedChat)
        wait(message("Continue this shared conversation.", in: app))
        back(in: app)
    }

    @MainActor
    private func retireWorkspace(at endpoint: URL, in app: XCUIApplication) async throws {
        let identity: SourceIdentity = try await read("source-identity", at: endpoint)
        tap(tab("Agents", in: app))
        tapTabAction("room-account", in: app)
        let source = identified("room-source-workspace-" + identity.sourceId, in: app)
        wait(source)
        source.swipeLeft()
        tap(identified("room-source-revoke-access", in: app))
        let confirm = identified("room-source-revoke-confirm", in: app)
        wait(confirm)
        capture("Account-wide workspace revocation", in: app)
        tap(confirm)
        XCTAssertTrue(source.waitForNonExistence(timeout: 25))
        let retired: Status = try await read("check-source-retired", at: endpoint)
        XCTAssertTrue(retired.ok)
        tap(app.buttons["Done"].firstMatch)
    }

    @MainActor
    private func verifyAccountSwitch(_ email: String, received: ReceivedAgents, previousChat: String, at endpoint: URL, in app: XCUIApplication) async throws {
        tapTabAction("room-account", in: app)
        let signOut = identified("room-sign-out", in: app)
        wait(signOut)
        for _ in 0..<3 where !signOut.isHittable { app.swipeUp() }
        tap(signOut)
        tap(app.sheets.buttons["Sign out"].firstMatch)
        let emailField = app.textFields["room-login-email"]
        tap(emailField)
        emailField.typeText(email)
        tap(app.buttons["room-login-submit"])
        let codeField = identified("room-login-code", in: app)
        wait(codeField)
        let verification: Code = try await read("alternate-code", at: endpoint)
        enterFixtureText(try XCTUnwrap(verification.code), into: codeField)
        tap(app.buttons["room-login-submit"])
        tap(tab("Friends", in: app))
        tap(identified("room-agent-owner-" + received.ownerCode, in: app))
        wait(identified("room-received-agent-accept-" + received.alternate, in: app))
        XCTAssertFalse(identified("room-contact-private-alias", in: app).exists)
        tap(identified("room-edit-contact", in: app))
        XCTAssertNotEqual(identified("room-contact-alias", in: app).value as? String, "Source collaborator")
        tap(identified("room-contact-cancel", in: app))
        XCTAssertFalse(identified("room-received-agent-open-" + received.accepted, in: app).exists)
        XCTAssertFalse(identified("room-received-agent-status-" + received.declined, in: app).exists)
        tap(tab("Chats", in: app))
        wait(identified("room-chat-list", in: app))
        XCTAssertFalse(identified("room-chat-shared/" + previousChat, in: app).exists)
    }

    @MainActor
    private func declineReceivedInvitation(_ id: String, in app: XCUIApplication) {
        let button = app.buttons["room-received-agent-decline-" + id].firstMatch
        let status = identified("room-received-agent-status-" + id, in: app)
        tapListItem(button, in: app)
        // A still-pending card can move as the lazy stack settles after closing a sheet.
        if !button.waitForNonExistence(timeout: 5), button.isEnabled, status.label == "Pending" {
            tapListItem(button, in: app)
        }
        reveal(status, in: app)
        XCTAssertTrue(status.wait(for: \.label, toEqual: "Declined", timeout: 25))
    }

    @MainActor
    private func runMatrixJourney(_ matrix: MatrixContract, at endpoint: URL, in app: XCUIApplication) async throws {
        if let peer = matrix.federatedPeerUserId {
            let phoneAuthority = try XCTUnwrap(matrix.userId.split(separator: ":", maxSplits: 1).dropFirst().first)
            let peerAuthority = try XCTUnwrap(peer.split(separator: ":", maxSplits: 1).dropFirst().first)
            XCTAssertNotEqual(phoneAuthority, peerAuthority)
        }
        tapTabAction("room-account", in: app)
        tap(identified("room-matrix-account", in: app))
        let home = app.textFields["room-matrix-homeserver"]
        tap(home)
        home.typeText(matrix.homeserver)
        let user = app.textFields["room-matrix-user"]
        tap(user)
        user.typeText(matrix.userId)
        enterFixtureText(matrix.password, into: app.secureTextFields["room-matrix-password"])
        tap(app.buttons["room-matrix-login"])
        wait(app.buttons["room-matrix-recover"])
        if let recoveryKey = matrix.recoveryKey {
            enterFixtureText(recoveryKey, into: app.secureTextFields["room-matrix-recovery-key"])
            tap(app.buttons["room-matrix-recover"])
            wait(app.staticTexts["History is syncing"])
        }
        back(in: app)
        tap(app.buttons["Done"].firstMatch)
        if let legacyContactRoomId = matrix.legacyContactRoomId {
            tap(tab("Friends", in: app))
            tap(identified("room-friend-matrix-" + legacyContactRoomId, in: app))
            let history = identified("room-matrix-contact-history", in: app)
            let more = identified("room-matrix-contact-more", in: app)
            let peer = identified("room-matrix-contact-id", in: app)
            let server = identified("room-matrix-contact-server", in: app)
            let unavailable = identified("room-matrix-contact-unavailable", in: app)
            wait(history)
            XCTAssertFalse(peer.exists)
            XCTAssertFalse(server.exists)
            XCTAssertFalse(unavailable.exists)
            tap(more)
            wait(unavailable)
            wait(identified("room-matrix-contact-retry", in: app))
            XCTAssertFalse(peer.exists)
            XCTAssertFalse(server.exists)
            tap(identified("room-matrix-contact-details-done", in: app))
            XCTAssertTrue(unavailable.waitForNonExistence(timeout: 8))
            tap(history)
            wait(app.staticTexts["Recovered text from the existing encrypted contact."])
            back(in: app)
            back(in: app)
        }
        tap(tab("Chats", in: app))
        tap(identified("room-chat-filter", in: app))
        tap(identified("room-matrix-chats", in: app))
        tap(identified("room-matrix-chat-" + matrix.roomId, in: app))
        if matrix.recoveryKey != nil {
            wait(app.staticTexts["Encrypted message from before iPhone login."])
        }

        let peerSent: Status = try await read("matrix-peer-send", at: endpoint)
        XCTAssertTrue(peerSent.ok)
        wait(app.staticTexts["Encrypted message from desktop."])
        let replyEvents: MatrixReplyEvents = try await read("matrix-peer-prepare-native-reply", at: endpoint)
        wait(identified("room-matrix-message-" + replyEvents.replyId, in: app))
        XCTAssertFalse(app.buttons["room-matrix-reply-to-" + replyEvents.replyId].exists)
        let replyButton = app.buttons["room-matrix-reply-to-" + replyEvents.originalId]
        let composer = app.textViews["room-matrix-message-composer"]
        let send = app.buttons["room-matrix-message-send"]
        tap(replyButton)
        wait(identified("room-matrix-reply-draft", in: app))
        tap(composer)
        composer.typeText("Exact iPhone reply.")
        tap(send)
        let verifiedReply: Status = try await read("matrix-peer-verify-native-reply", at: endpoint)
        XCTAssertTrue(verifiedReply.ok)
        XCTAssertTrue(identified("room-matrix-reply-draft", in: app).waitForNonExistence(timeout: 15))

        let quoteJump = app.buttons["room-matrix-reply-jump-" + replyEvents.replyId]
        tapListItem(quoteJump, in: app)
        tapListItem(replyButton, in: app)
        let draft = identified("room-matrix-reply-draft", in: app)
        wait(draft)
        tap(composer)
        composer.typeText("Encrypted message from iPhone.")
        wait(draft)
        XCTAssertTrue(send.isEnabled)
        let removedOriginal: Status = try await read("matrix-peer-redact-native-reply-original", at: endpoint)
        XCTAssertTrue(removedOriginal.ok)
        XCTAssertTrue(replyButton.waitForNonExistence(timeout: 25))
        wait(identified("room-matrix-reply-draft-unavailable", in: app))
        XCTAssertEqual(composer.value as? String, "Encrypted message from iPhone.")
        XCTAssertFalse(send.isEnabled)
        let continueWithoutQuote = app.buttons["room-matrix-reply-draft-remove"]
        XCTAssertEqual(continueWithoutQuote.label, "Continue without quote")
        tap(continueWithoutQuote)
        XCTAssertTrue(send.isEnabled)
        tap(send)
        let verified: Status = try await read("matrix-peer-verify", at: endpoint)
        XCTAssertTrue(verified.ok)

        let images: MatrixImageEvents = try await read("matrix-peer-send-images", at: endpoint)
        let receivedImage = identified("room-matrix-message-" + images.encryptedImageId, in: app)
        wait(receivedImage)
        wait(app.staticTexts["Image attachment"])
        wait(app.staticTexts["federated-image.png"])
        wait(app.staticTexts["A caption from the Matrix peer."])
        XCTAssertFalse(identified("room-matrix-message-" + images.clearAttachmentId, in: app).exists)
        XCTAssertFalse(identified("room-matrix-message-" + images.plaintextImageId, in: app).exists)
        XCTAssertFalse(app.staticTexts["plaintext-outer.png"].exists)
        // SwiftUI versions may apply the sheet identifier to the rendered image.
        let preview = app.images.matching(NSPredicate(
            format: "identifier IN %@ AND label == %@",
            argumentArray: [["room-matrix-preview-image", "room-matrix-image-preview"], "Encrypted image"]
        )).firstMatch
        XCTAssertFalse(preview.exists)
        tap(app.buttons["room-matrix-preview-" + images.encryptedImageId])
        wait(preview)
        let redaction: Status = try await read("matrix-peer-redact-image", at: endpoint)
        XCTAssertTrue(redaction.ok)
        XCTAssertTrue(preview.waitForNonExistence(timeout: 25))
        XCTAssertTrue(receivedImage.waitForNonExistence(timeout: 25))

        let file: MatrixTextFileEvent = try await read("matrix-peer-send-text-file", at: endpoint)
        let fileButton = app.buttons["room-matrix-text-file-" + file.eventId]
        wait(fileButton)
        for eventID in [file.clearAttachmentId, file.plaintextFileId] {
            XCTAssertFalse(identified("room-matrix-message-" + eventID, in: app).exists)
            XCTAssertFalse(app.buttons["room-matrix-text-file-" + eventID].exists)
        }
        XCTAssertFalse(app.staticTexts["plaintext-envelope.md"].exists)
        XCTAssertFalse(app.staticTexts["clear-file.md"].exists)
        let textPreview = identified("room-matrix-text-file-preview", in: app)
        let textContent = identified("room-matrix-text-file-content", in: app)
        XCTAssertFalse(textContent.exists)
        tap(fileButton)
        wait(textContent)
        XCTAssertTrue(textContent.label.contains("# Encrypted notes"))
        XCTAssertTrue(textContent.label.contains("<script>literalFixture()</script>"))
        XCTAssertTrue(textContent.label.contains("End of notes"))
        let redactedFile: Status = try await read("matrix-peer-redact-text-file", at: endpoint)
        XCTAssertTrue(redactedFile.ok)
        XCTAssertTrue(textContent.waitForNonExistence(timeout: 25))
        XCTAssertTrue(textPreview.waitForNonExistence(timeout: 25))
        XCTAssertTrue(fileButton.waitForNonExistence(timeout: 25))

        let unsupported: MatrixUnsupportedAttachmentEvents = try await read("matrix-peer-send-unsupported", at: endpoint)
        let video = identified("room-matrix-unsupported-attachment-" + unsupported.videoId, in: app)
        wait(video)
        wait(identified("room-matrix-unsupported-attachment-" + unsupported.audioId, in: app))
        wait(identified("room-matrix-unsupported-attachment-" + unsupported.binaryId, in: app))
        XCTAssertFalse(identified("room-matrix-message-" + unsupported.clearId, in: app).exists)
        XCTAssertFalse(identified("room-matrix-message-" + unsupported.plaintextId, in: app).exists)
        XCTAssertFalse(app.staticTexts["Private attachment caption"].exists)
        XCTAssertFalse(app.staticTexts["private-attachment.mp4"].exists)
        let removedVideo: Status = try await read("matrix-peer-redact-unsupported", at: endpoint)
        XCTAssertTrue(removedVideo.ok)
        XCTAssertTrue(video.waitForNonExistence(timeout: 25))

        let afterRedaction: MatrixImageEvents = try await read("matrix-peer-send-images", at: endpoint)
        tap(app.buttons["room-matrix-preview-" + afterRedaction.encryptedImageId])
        wait(preview)
        let revoked: Status = try await read("matrix-revoke-preview-device", at: endpoint)
        XCTAssertTrue(revoked.ok)
        XCTAssertTrue(preview.waitForNonExistence(timeout: 40), "The rendered image survived Matrix device revocation.")
    }

    private func qrInvite(_ invitation: String) throws -> String {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(invitation.utf8)
        filter.correctionLevel = "M"
        let image = try XCTUnwrap(filter.outputImage)
        let scaled = image.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        let bounds = scaled.extent.insetBy(dx: -32, dy: -32)
        let background = CIImage(color: .white).cropped(to: bounds)
        let qr = try XCTUnwrap(CIContext().createCGImage(scaled.composited(over: background), from: bounds))
        let data = try XCTUnwrap(UIImage(cgImage: qr).pngData())
        let payload = try RoomQRDecoder.decode(data)
        XCTAssertEqual(payload, invitation)
        return payload
    }

    @MainActor private func read<Value: Decodable>(_ path: String, at endpoint: URL, timeout: TimeInterval = 25,
                                                    queryItems: [URLQueryItem] = []) async throws -> Value {
        let url = endpoint.appending(path: path).appending(queryItems: queryItems)
        let request = URLRequest(url: url, timeoutInterval: timeout)
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, "Fixture operation failed: " + path)
        return try JSONDecoder().decode(Value.self, from: data)
    }

    @MainActor private func identified(_ id: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    @MainActor private func prefix(_ prefix: String, ending suffix: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH %@ AND identifier ENDSWITH %@", prefix, suffix)).firstMatch
    }

    @MainActor private func message(_ text: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "room-message-", text))
            .firstMatch
    }

    @MainActor private func tab(_ label: String, in app: XCUIApplication) -> XCUIElement {
        app.tabBars.buttons[label].firstMatch
    }

    @MainActor private func wait(_ element: XCUIElement, timeout: TimeInterval = 25, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), "Expected UI element to exist", file: file, line: line)
    }

    @MainActor private func tap(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        wait(element, file: file, line: line)
        element.tap()
    }

    @MainActor private func back(in app: XCUIApplication) { tap(app.navigationBars.buttons.firstMatch) }

    @MainActor private func capture(_ name: String, in app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor private func capturePinned(_ name: String, pin: XCUIElement, in app: XCUIApplication,
                                          file: StaticString = #filePath, line: UInt = #line) {
        let frame = pin.frame
        let viewport = app.frame
        let context = CIContext()

        func sample(_ image: CGImage, x: CGFloat) -> [UInt8]? {
            let scale = CGFloat(image.width) / viewport.width
            let rect = CGRect(x: (x - 6) * scale, y: (frame.minY + 16) * scale, width: 12 * scale, height: 12 * scale)
            guard let crop = image.cropping(to: rect.integral) else { return nil }
            let input = CIImage(cgImage: crop)
            let average = CIFilter.areaAverage()
            average.inputImage = input
            average.extent = input.extent
            guard let output = average.outputImage else { return nil }
            var pixel = [UInt8](repeating: 0, count: 4)
            context.render(output, toBitmap: &pixel, rowBytes: 4, bounds: CGRect(x: 0, y: 0, width: 1, height: 1),
                           format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
            return Array(pixel.prefix(3))
        }

        for _ in 0..<12 {
            let screenshot = app.screenshot()
            guard let image = screenshot.image.cgImage, let portrait = sample(image, x: frame.midX),
                  let background = sample(image, x: viewport.maxX - 20),
                  zip(portrait, background).contains(where: { abs(Int($0.0) - Int($0.1)) >= 14 }) else { continue }
            let attachment = XCTAttachment(screenshot: screenshot)
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
            return
        }
        capture(name + " missing portrait", in: app)
        XCTFail("The pinned portrait should be visible against the page background", file: file, line: line)
    }

    @MainActor private func reveal(_ element: XCUIElement, in app: XCUIApplication,
                                   file: StaticString = #filePath, line: UInt = #line) {
        for _ in 0..<4 where !element.isHittable { app.swipeUp() }
        for _ in 0..<4 where !element.isHittable { app.swipeDown() }
        XCTAssertTrue(element.isHittable, "Expected the list item to become visible", file: file, line: line)
    }

    @MainActor private func tapListItem(_ element: XCUIElement, in app: XCUIApplication,
                                        file: StaticString = #filePath, line: UInt = #line) {
        reveal(element, in: app, file: file, line: line)
        tap(element, file: file, line: line)
    }

    @MainActor private func enterFixtureText(_ value: String, into field: XCUIElement) {
        wait(field)
        field.tap()
        field.typeText(value)
    }

    @MainActor private func send(_ text: String, in app: XCUIApplication) {
        let composer = identified("room-message-composer", in: app)
        wait(composer)
        composer.tap()
        composer.typeText(text)
        tap(app.buttons["room-message-send"])
    }
}
