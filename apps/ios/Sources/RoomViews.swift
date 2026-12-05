import SwiftUI
import UIKit

struct RoomRootView: View {
    let store: RoomStore

    @Environment(\.scenePhase) private var scenePhase
    @State private var tab: RoomTab = .chats
    @State private var sheet: RoomSheet?
    @State private var chatPath: [RoomWorkspaceDestination] = []
    @State private var inboxPath: [RoomInboxDestination] = []
    @State private var friendPath: [RoomWorkspaceDestination] = []
    @State private var openedChats: [String: RoomChat] = [:]
    @State private var drafts = RoomDraftEditor()
    @State private var agentExcerptDraft: RoomAgentExcerptDraft?
    @State private var matrix = RoomMatrixTransport()

    var body: some View {
        Group {
            if store.isRestoringAccount {
                RoomRestoringView()
            } else if store.session == nil {
                RoomLoginView(store: store)
                    .id(store.serviceAddress)
            } else {
                TimelineView(.explicit(inboxRefreshDates)) { context in
                    workspace(at: context.date)
                }
            }
        }
        .tint(RoomTheme.accent)
        .task(id: store.session?.code) {
            guard store.session != nil else { return }
            await store.refresh()
        }
        .task(id: store.matrixOwner) {
            await matrix.restore(owner: store.matrixOwner)
        }
        .onChange(of: store.accountSessionID) { _, _ in
            matrix.closeTextFilePreview()
            sheet = nil
            chatPath.removeAll()
            inboxPath.removeAll()
            friendPath.removeAll()
            openedChats.removeAll()
            drafts.reset()
            agentExcerptDraft = nil
            tab = .chats
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                matrix.closeTextFilePreview()
                if agentExcerptDraft?.submission == nil { agentExcerptDraft = nil }
            }
        }
        .onChange(of: agentExcerptDraft.map { draft in
            store.isCurrentAgentExcerptRoute(draft.route) && (draft.submission != nil || isExcerptVisible(draft.route))
        }) { _, current in
            if current == false { agentExcerptDraft = nil }
        }
        .task(id: agentExcerptDraft?.route.id) {
            guard let route = agentExcerptDraft?.route else { return }
            do {
                try await Task.sleep(for: .seconds(max(0, route.target.validUntil.timeIntervalSinceNow)))
                clearExcerptDraft(route)
            } catch {}
        }
        .onChange(of: store.incomingContact, initial: true) { _, route in
            guard let route, store.accountSessionID == route.sessionID else { return }
            store.clearIncomingContact()
            sheet = nil
            friendPath = [.contact(route)]
            tab = .friends
        }
        .onChange(of: store.incomingInvite, initial: true) { _, invite in
            if let invite { sheet = .incomingInvite(invite) }
        }
        .onChange(of: store.incomingSharedCard, initial: true) { _, preview in
            if let preview { sheet = .sharedCard(preview) }
        }
        .onOpenURL { url in
            Task {
                if let routeID = AgentRunActivityAttributes.routeID(for: url) {
                    if let chat = await store.openAgentRunActivity(routeID) { showChat(chat) }
                } else if store.session != nil, RoomMatrixFriendAddress.peer(in: url.absoluteString) != nil {
                    sheet = .matrixInvite(url.absoluteString)
                } else {
                    await store.handleIncomingURL(url)
                }
            }
        }
        .onChange(of: store.noticeFocus, initial: true) { _, notice in
            if let notice, store.claimNoticeFocus(notice) { showNotice(notice) }
        }
        .alert("Pile In", isPresented: Binding(
            get: { store.errorMessage != nil },
            set: { if !$0 { store.errorMessage = nil } }
        )) {
            Button("OK", role: .cancel) { store.errorMessage = nil }
        } message: {
            Text(store.errorMessage ?? "")
        }
    }

    private var inboxRefreshDates: [Date] {
        let now = Date()
        let pendingExpiry = store.receivedAgentInvitations
            .filter { $0.status == .pending }
            .compactMap(\.shareExpiresAt)
            .filter { $0 > now }
        return [now] + Set(pendingExpiry).sorted()
    }

    private func workspace(at now: Date) -> some View {
        let pendingRequests = store.approvals.filter(\.isRoomPending)
        let invitationCount = store.pendingReceivedAgentCount(at: now)
        return TabView(selection: $tab) {
            Tab("Chats", systemImage: "bubble.left.and.bubble.right", value: RoomTab.chats) {
                NavigationStack(path: $chatPath) {
                    RoomChatList(store: store, matrix: matrix, isActive: tab == .chats && chatPath.isEmpty,
                                 compose: { sheet = .compose },
                                 openEncryptedChats: { chatPath.append(.encryptedChats($0)) })
                    .toolbar {
                        RoomHeaderActions(compose: { sheet = .compose }, scan: { sheet = .scan }, account: { sheet = .account })
                    }
                    .navigationDestination(for: RoomWorkspaceDestination.self) { destination in
                        workspaceDestination(destination, in: .chats, path: $chatPath)
                    }
                }
            }
            Tab("Agents", systemImage: "sparkles", value: RoomTab.agents) {
                NavigationStack {
                    RoomAgentList(store: store, openChat: showChat, addSource: { sheet = .source })
                    .toolbar {
                        RoomHeaderActions(openAgentLink: { sheet = .sharedCard(nil) }, account: { sheet = .account })
                    }
                }
            }
            Tab("Inbox", systemImage: "tray", value: RoomTab.inbox) {
                NavigationStack(path: $inboxPath) {
                    RoomInboxView(store: store, pendingRequests: pendingRequests, invitationCount: invitationCount) {
                        friendPath.removeAll()
                        tab = .friends
                    }
                        .toolbar {
                            RoomHeaderActions(account: { sheet = .account })
                        }
                        .navigationDestination(for: RoomInboxDestination.self) { destination in
                            switch destination {
                            case .request(let approval):
                                RoomApprovalView(store: store, initialApproval: approval, openChat: showChat)
                            case .history:
                                RoomInboxHistoryView(store: store)
                            case .sentRequests:
                                RoomSentAgentRequestsView(store: store, sessionID: store.accountSessionID, openChat: showChat)
                                    .id(store.accountSessionID)
                            }
                        }
                }
            }
            .badge(pendingRequests.count + invitationCount)
            Tab("Friends", systemImage: "person.2", value: RoomTab.friends) {
                NavigationStack(path: $friendPath) {
                    RoomFriendsList(store: store, matrix: matrix, openChat: showChat,
                                    openContact: { friendPath.append(.contact($0)) })
                        .toolbar {
                            RoomHeaderActions(addFriend: { sheet = .addFriend }, scan: { sheet = .scan },
                                              friendCode: { sheet = .friendCode }, account: { sheet = .account })
                        }
                        .navigationDestination(for: RoomWorkspaceDestination.self) { destination in
                            workspaceDestination(destination, in: .friends, path: $friendPath)
                        }
                }
            }
        }
        .accessibilityIdentifier("room-tabs")
        .sheet(item: $sheet) { target in
            switch target {
            case .compose:
                RoomNewChatView(store: store, openChat: showChat, addFriend: { sheet = .addFriend },
                                addSource: { sheet = .source }, createGroup: { sheet = .createGroup })
            case .createGroup:
                RoomCreateGroupView(store: store, openChat: showChat)
            case .account:
                RoomAccountView(store: store, matrix: matrix, openChat: showChat)
            case .addFriend:
                RoomAddFriendView(store: store, matrix: matrix, openMatrixContact: showMatrixContact)
            case .scan:
                RoomAddFriendView(store: store, matrix: matrix, opensScanner: true, openMatrixContact: showMatrixContact)
            case .matrixInvite(let address):
                RoomAddFriendView(store: store, matrix: matrix, initialInput: address, openMatrixContact: showMatrixContact)
            case .friendCode:
                RoomFriendCodeView(store: store) { sheet = nil }
            case .incomingInvite(let invite):
                RoomIncomingInviteView(store: store, invite: invite)
            case .source:
                RoomSourceView(store: store, openChat: showChat)
            case .sharedCard(let preview):
                RoomSharedCardView(store: store, initialPreview: preview, openChat: showChat)
            }
        }
    }

    @ViewBuilder
    private func workspaceDestination(_ destination: RoomWorkspaceDestination, in owner: RoomTab,
                                      path: Binding<[RoomWorkspaceDestination]>) -> some View {
        let isActive = tab == owner && path.wrappedValue.last == destination
        switch destination {
        case .chat(let visit):
            let id = visit.chatID
            if let chat = chatForDestination(id) {
                let contact = RoomContactRoute(code: id, sessionID: store.accountSessionID)
                let excerpt = agentExcerptDraft.flatMap { $0.route.target.chatID == id ? $0.route : nil }
                let draftAccess = excerpt == nil ? store.draftAccess(in: chat) : nil
                let activeDraft = isActive && scenePhase == .active ? draftAccess : nil
                let draftRefresh = DraftRefresh(access: activeDraft, revision: store.friendsTimelineGeneration)
                let canOpenContact = chat.kind == .friend && store.contactProfile(for: contact)?.relationship.canMessage == true
                RoomChatView(store: store, chat: chat, isActiveChat: isActive,
                             allowReadObservation: isActive && sheet == nil && store.errorMessage == nil,
                             manualUnreadAtOpen: visit.manualUnread,
                             openContact: canOpenContact ? {
                                 guard tab == owner, path.wrappedValue.last == destination,
                                       store.contactProfile(for: contact)?.relationship.canMessage == true else { return }
                                 follow(.contact(contact), in: path)
                             } : nil,
                             stageForward: { target, text in
                                 guard tab == owner, path.wrappedValue.last == destination, sheet == nil,
                                       scenePhase == .active, agentExcerptDraft?.route.target.chatID != target.id,
                                       store.canStageForward(to: target) else { return false }
                                 openedChats[target.id] = target
                                 let access = store.draftAccess(in: target)
                                 drafts.append(text, chatID: target.id, access: access, store: store)
                                 follow(.chat(.init(target, store: store)), in: path)
                                 return true
                             },
                             excerpt: excerpt,
                             stageExcerpt: { route, text in
                                 guard tab == owner, path.wrappedValue.last == destination, sheet == nil,
                                       scenePhase == .active, agentExcerptDraft == nil,
                                       route.origin.chatID == id, store.isCurrentAgentExcerptRoute(route),
                                       let target = chatForDestination(route.target.chatID),
                                       let prepared = RoomAgentExcerptDraft(route: route, excerpt: text,
                                           previousDraft: drafts.draft(for: route.target.chatID).text) else { return false }
                                 agentExcerptDraft = prepared
                                 path.wrappedValue.append(.chat(.init(target, store: store)))
                                 return true
                             },
                             isExcerptActive: { route in
                                 tab == owner && path.wrappedValue.last == destination && isExcerptVisible(route)
                             },
                             clearExcerpt: clearExcerptDraft,
                             excerptSubmission: Binding(
                                get: { excerpt != nil && agentExcerptDraft?.route == excerpt ? agentExcerptDraft?.submission : nil },
                                set: { if excerpt != nil && agentExcerptDraft?.route == excerpt { agentExcerptDraft?.submission = $0 } }
                             ),
                             draftActions: drafts.actions(for: id, access: draftAccess, store: store),
                             draft: draftBinding(for: id, excerpt: excerpt))
                    .id(visit)
                    .task(id: draftRefresh) {
                        if let activeDraft { drafts.refresh(activeDraft, store: store) }
                    }
            } else {
                ContentUnavailableView("Chat unavailable", systemImage: "bubble.left")
            }
        case .contact(let route):
            RoomContactAgentsView(store: store, route: route, isActive: isActive) { chat in
                guard tab == owner, path.wrappedValue.last == destination,
                      store.contactProfile(for: route) != nil else { return }
                openedChats[chat.id] = chat
                follow(.chat(.init(chat, store: store)), in: path)
            } openFeaturedAgent: { url, relationship in
                @MainActor func isCurrent() -> Bool {
                    !Task.isCancelled && tab == owner && path.wrappedValue.last == destination && sheet == nil &&
                        scenePhase == .active && store.contactProfile(for: route)?.relationship == relationship
                }
                guard isCurrent() else { return }
                let preview = await store.previewSharedCard(url.absoluteString, reportError: { message in
                    if isCurrent() { store.errorMessage = message }
                })
                if let preview, preview.isPublic, isCurrent() { sheet = .sharedCard(preview) }
            }
        case .encryptedChats(let owner):
            if store.matrixOwner == owner, matrix.owner == owner, matrix.account != nil {
                RoomMatrixRoomList(matrix: matrix, owner: owner, store: store)
            } else {
                ContentUnavailableView("Encrypted chats unavailable", systemImage: "lock")
            }
        case .matrixContact(let peer, let owner, let sessionID):
            if store.accountSessionID == sessionID, store.matrixOwner == owner,
               let room = matrix.verifiedContact(for: peer, owner: owner) {
                RoomMatrixContactView(store: store, matrix: matrix, owner: owner, room: room)
            } else {
                ContentUnavailableView("Contact unavailable", systemImage: "person.crop.circle")
            }
        }
    }

    private func follow(_ destination: RoomWorkspaceDestination, in path: Binding<[RoomWorkspaceDestination]>) {
        // The contact's Message button (or the DM's Contact details) can return to the adjacent screen.
        let previous = path.wrappedValue.dropLast().last
        if previous == destination || (destination.chatID != nil && previous?.chatID == destination.chatID) {
            path.wrappedValue.removeLast()
        } else {
            path.wrappedValue.append(destination)
        }
    }

    private func showChat(_ chat: RoomChat) {
        openedChats[chat.id] = chat
        chatPath = [.chat(.init(chat, store: store))]
        sheet = nil
        tab = .chats
    }

    private func showMatrixContact(_ peer: String) {
        guard let owner = store.matrixOwner, matrix.verifiedContact(for: peer, owner: owner) != nil else { return }
        friendPath = [.matrixContact(peer, owner: owner, sessionID: store.accountSessionID)]
        sheet = nil
        tab = .friends
    }

    private func chatForDestination(_ id: String) -> RoomChat? {
        if let chat = store.chats.first(where: { $0.id == id }) { return chat }
        if store.friends.contains(where: { $0.id == id }) { return openedChats[id] }
        return nil
    }

    private func showNotice(_ notice: RoomPushNotice) {
        guard store.session != nil else { return }
        switch notice.kind {
        case "approval":
            guard let approval = store.approval(for: notice) else { return }
            sheet = nil
            tab = .inbox
            inboxPath = [.request(approval)]
        case "friend", "group":
            sheet = nil
            tab = .chats
            chatPath.removeAll()
            if let chat = store.chat(for: notice) { showChat(chat) }
        default:
            break
        }
    }

    private func clearExcerptDraft(_ route: RoomAgentExcerptRoute) {
        if agentExcerptDraft?.route == route { agentExcerptDraft = nil }
    }

    private func isExcerptVisible(_ route: RoomAgentExcerptRoute) -> Bool {
        let active = tab == .chats ? chatPath.last : tab == .friends ? friendPath.last : nil
        return agentExcerptDraft?.route == route && active?.chatID == route.target.chatID &&
            sheet == nil && scenePhase == .active && store.isCurrentAgentExcerptRoute(route)
    }

    private struct DraftRefresh: Hashable {
        let access: RoomDraftAccess?
        let revision: Int
    }

    private func draftBinding(for id: String, excerpt: RoomAgentExcerptRoute?) -> Binding<String> {
        Binding(
            get: {
                guard let excerpt else {
                    return agentExcerptDraft?.route.target.chatID == id ? "" : drafts.draft(for: id).text
                }
                guard isExcerptVisible(excerpt) else { return "" }
                return agentExcerptDraft?.text ?? ""
            },
            set: { value in
                guard let excerpt else {
                    if agentExcerptDraft?.route.target.chatID != id {
                        drafts.edit(value, chatID: id, access: chatForDestination(id).flatMap { store.draftAccess(in: $0) }, store: store)
                    }
                    return
                }
                guard isExcerptVisible(excerpt) else { return }
                if value.isEmpty { clearExcerptDraft(excerpt) }
                else { agentExcerptDraft?.text = value }
            }
        )
    }
}

private struct RoomChatVisit: Hashable {
    let chatID: String
    let manualUnread: RoomConversationOpenRead?

    @MainActor
    init(_ chat: RoomChat, store: RoomStore) {
        chatID = chat.id
        manualUnread = store.manualUnreadAtOpen(chat)
    }
}

private enum RoomWorkspaceDestination: Hashable {
    case chat(RoomChatVisit)
    case contact(RoomContactRoute)
    case encryptedChats(RoomMatrixOwner)
    case matrixContact(String, owner: RoomMatrixOwner, sessionID: UUID)

    var chatID: String? {
        if case .chat(let visit) = self { return visit.chatID }
        return nil
    }
}

private enum RoomInboxDestination: Hashable {
    case request(RoomApproval)
    case history
    case sentRequests
}

private enum RoomTab: Hashable {
    case chats
    case agents
    case inbox
    case friends
}

private enum RoomSheet: Identifiable {
    case compose
    case createGroup
    case account
    case addFriend
    case scan
    case matrixInvite(String)
    case friendCode
    case incomingInvite(RoomInvitePreview)
    case sharedCard(RoomSharedPreview?)
    case source

    var id: String {
        switch self {
        case .compose: "compose"
        case .createGroup: "createGroup"
        case .account: "account"
        case .addFriend: "addFriend"
        case .scan: "scan"
        case .matrixInvite(let address): "matrix-invite-\(address)"
        case .friendCode: "friendCode"
        case .incomingInvite(let invite): "invite-\(invite.code)"
        case .source: "source"
        case .sharedCard: "sharedCard"
        }
    }
}

private struct RoomHeaderActions: ToolbarContent {
    var compose: (() -> Void)?
    var addFriend: (() -> Void)?
    var scan: (() -> Void)?
    var friendCode: (() -> Void)?
    var openAgentLink: (() -> Void)?
    let account: () -> Void

    var body: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            if let compose {
                Button("New chat", systemImage: "square.and.pencil", action: compose)
                    .accessibilityIdentifier("room-compose")
            }
            if let addFriend {
                Button("Add a friend", systemImage: "person.badge.plus", action: addFriend)
                    .accessibilityIdentifier("room-add-friend")
            }
            Menu("More actions", systemImage: "ellipsis") {
                if let scan {
                    Button("Scan", systemImage: "qrcode.viewfinder", action: scan)
                        .accessibilityIdentifier("room-scan")
                }
                if let friendCode {
                    Button("My friend code", systemImage: "qrcode", action: friendCode)
                        .accessibilityIdentifier("room-my-qr")
                }
                if let openAgentLink {
                    Button("Open an Agent link", systemImage: "link.badge.plus", action: openAgentLink)
                }
                Button("Settings", systemImage: "gearshape", action: account)
                    .accessibilityIdentifier("room-account")
            }
            .accessibilityIdentifier("room-tab-more")
        }
    }
}

private enum RoomChatFilter: String, CaseIterable, Identifiable {
    case all = "All"
    case unread = "Unread"
    case agents = "Agents"
    case people = "People"

    var id: Self { self }

    func includes(_ chat: RoomChat) -> Bool {
        switch self {
        case .all: true
        case .unread: chat.isUnread
        case .agents: chat.isRoomAgent
        case .people: !chat.isRoomAgent
        }
    }
}

private struct RoomChatList: View {
    let store: RoomStore
    let matrix: RoomMatrixTransport
    let isActive: Bool
    let compose: () -> Void
    let openEncryptedChats: (RoomMatrixOwner) -> Void

    @State private var search = ""
    @State private var filter: RoomChatFilter = .all
    @State private var showsArchived = false
    @State private var share: Share?

    private enum Share: Identifiable {
        case agent(RoomAgent)
        case contact(String, URL)

        var id: String {
            switch self {
            case .agent(let agent): agent.id
            case .contact(_, let url): url.absoluteString
            }
        }
    }

    private var matrixContactOwner: RoomMatrixOwner? {
        guard let owner = store.matrixOwner, matrix.owner == owner, matrix.account != nil else { return nil }
        return owner
    }

    private var results: [RoomChat] {
        store.chats.filter { chat in
            showsArchived == (store.organization(of: chat)?.archived == true) &&
                filter.includes(chat) && (search.isEmpty ||
                chat.title.localizedStandardContains(search) || chat.summary.localizedStandardContains(search) ||
                store.directoryWorkspace(for: chat)?.localizedStandardContains(search) == true)
        }.sorted { first, second in
            let firstTime = first.time ?? .distantPast
            let secondTime = second.time ?? .distantPast
            if firstTime != secondTime { return firstTime > secondTime }
            return first.id < second.id
        }
    }

    var body: some View {
        let chats = results
        let pinned = !showsArchived && search.isEmpty && filter == .all
            ? chats.filter { store.organization(of: $0)?.pinned == true }.sorted {
                let order = $0.title.localizedStandardCompare($1.title)
                return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
            }
            : []
        let pinnedIDs = Set(pinned.map(\.id))
        List {
            RoomDirectoryHeading(title: showsArchived ? "Archived chats" : "Chats")
                .roomDirectoryHeadingRow()
            if !pinned.isEmpty {
                RoomPinnedStrip {
                    ForEach(pinned) { chat in
                        NavigationLink(value: RoomWorkspaceDestination.chat(.init(chat, store: store))) {
                            RoomPinnedIdentity(name: chat.title, unread: chat.readAccessibilityValue, unreadCount: chat.unreadBadgeCount,
                                               presence: chat.directoryPresence) {
                                RoomAvatar(name: chat.title, kind: chat.avatarKind, size: RoomDirectoryMetrics.pinnedPortraitSize,
                                           content: store.avatar(for: chat), store: store)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("room-chat-pinned-\(chat.id)")
                        .roomRowMenu(chatActions(chat))
                    }
                }
                .accessibilityIdentifier("room-chat-pinned")
                .roomPinnedListRow()
            }
            Group {
                if chats.isEmpty {
                    empty
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                } else {
                    ForEach(chats.filter { !pinnedIDs.contains($0.id) }) { chat in
                        chatRow(chat)
                    }
                }
                if store.receivedChatCursor != nil {
                    Button {
                        Task { await store.loadMoreReceivedChats() }
                    } label: {
                        if store.loadingMoreReceivedChats {
                            ProgressView().frame(minHeight: RoomDirectoryMetrics.rowHeight)
                        } else {
                            RoomDirectoryActionLabel(title: "More shared chats", symbol: "arrow.down")
                        }
                    }
                    .disabled(store.loadingMoreReceivedChats)
                    .roomDirectoryListRow()
                    .accessibilityIdentifier("room-shared-chats-more")
                }
            }
        }
        .roomList()
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, placement: .toolbar, prompt: "Search chats")
        .searchToolbarBehavior(.minimize)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { chatFilterMenu }
        }
        .refreshable { await store.refresh() }
        .sheet(item: $share) { selection in
            switch selection {
            case .agent(let agent): RoomAgentSharingView(store: store, agent: agent)
            case .contact(let name, let url): RoomContactSharingView(name: name, url: url, encrypted: false)
            }
        }
        .onChange(of: store.accountSessionID) {
            share = nil
            filter = .all
            showsArchived = false
            search = ""
        }
        .accessibilityIdentifier("room-chat-list")
    }

    private var chatFilterMenu: some View {
        let label = showsArchived ? "Archived chats" : filter.rawValue
        return RoomDirectoryFilterMenu(active: showsArchived || filter != .all,
                                       value: String(localized: String.LocalizationValue(label))) {
            Picker("Chat type", selection: $filter) {
                ForEach(RoomChatFilter.allCases) { option in
                    Text(LocalizedStringKey(option.rawValue)).tag(option)
                        .accessibilityIdentifier("room-chat-scope-\(option.rawValue.lowercased())")
                }
            }
            if store.hasArchivedConversations || showsArchived {
                Button {
                    showsArchived.toggle()
                    filter = .all
                    search = ""
                } label: {
                    Label(LocalizedStringKey(showsArchived ? "All chats" : "Archived chats"),
                          systemImage: showsArchived ? "tray" : "archivebox")
                }
                .accessibilityIdentifier("room-chat-archive")
            }
            if let owner = matrixContactOwner {
                Button("Encrypted chats", systemImage: "lock") {
                    if matrixContactOwner == owner { openEncryptedChats(owner) }
                }
                .accessibilityIdentifier("room-matrix-chats")
            }
        }
        .accessibilityIdentifier("room-chat-filter")
    }

    private func chatRow(_ chat: RoomChat) -> some View {
        let preference = store.organization(of: chat)
        let previewRequest = isActive ? store.chatPreviewRequest(for: chat) : nil
        return NavigationLink(value: RoomWorkspaceDestination.chat(.init(chat, store: store))) {
            RoomChatRow(chat: chat, store: store, pinned: preference?.pinned == true, muted: preference?.muted == true)
        }
        .roomDirectoryListRow()
        .accessibilityValue([chat.readAccessibilityValue, chat.directoryPresence?.label].compactMap { $0 }.formatted(.list(type: .and)))
        .accessibilityIdentifier("room-chat-\(chat.id)")
        .roomRowActions(chatActions(chat))
        .task(id: previewRequest) {
            if let previewRequest { await store.loadChatPreview(previewRequest) }
        }
    }

    private func chatActions(_ chat: RoomChat) -> [RoomRowAction] {
        let sessionID = store.accountSessionID
        var actions: [RoomRowAction] = []
        if let preference = store.organization(of: chat), !store.organizationPending(for: chat) {
            actions.append(.pin("room-chat-pin", pinned: preference.pinned) {
                Task { await store.organize(chat, field: .pinned, value: !preference.pinned, sessionID: sessionID) }
            })
            actions.append(.archive("room-chat-archive-action", title: preference.archived ? "Restore chat" : "Archive chat",
                                    archived: preference.archived) {
                Task { await store.organize(chat, field: .archived, value: !preference.archived, sessionID: sessionID) }
            })
            if store.canMute(chat) {
                let muted = preference.muted == true
                actions.append(.init(id: "room-chat-mute", title: muted ? "Unmute chat" : "Mute chat",
                                     symbol: muted ? "bell" : "bell.slash", position: .trailing) {
                    Task { await store.organize(chat, field: .muted, value: !muted, sessionID: sessionID) }
                })
            }
        }
        let operation: RoomConversationRead.Operation = chat.isUnread ? .markRead : .markUnread
        if let action = store.conversationReadAction(for: chat, operation: operation) {
            actions.append(.init(id: chat.isUnread ? "room-chat-mark-read" : "room-chat-mark-unread",
                                 title: chat.isUnread ? "Mark as read" : "Mark as unread",
                                 symbol: chat.isUnread ? "envelope.open" : "envelope.badge") {
                Task { await store.changeConversationRead(action) }
            })
        } else if chat.isUnread && store.canMarkRead(chat) {
            actions.append(.init(id: "room-chat-mark-read", title: "Mark as read", symbol: "envelope.open") {
                Task { await store.markRead(chat, sessionID: sessionID) }
            })
        }
        if let id = chat.agentID, let agent = store.agents.first(where: { $0.id == id }) {
            actions.append(.init(id: "room-chat-share", title: "Share Agent", symbol: "square.and.arrow.up") {
                if store.accountSessionID == sessionID { share = .agent(agent) }
            })
        } else if chat.kind == .friend {
            let route = RoomContactRoute(code: chat.id, sessionID: sessionID)
            if store.contactShareURL(route) != nil {
                actions.append(.init(id: "room-chat-share", title: "Share contact", symbol: "square.and.arrow.up") {
                    if let url = store.contactShareURL(route) { share = .contact(chat.title, url) }
                })
            }
        }
        return actions
    }

    @ViewBuilder
    private var empty: some View {
        if !search.isEmpty {
            ContentUnavailableView.search(text: search)
        } else if showsArchived {
            RoomEmptyView(title: "No archived chats", symbol: "archivebox", detail: "Archived conversations will appear here.")
        } else if store.busy && store.chats.isEmpty {
            RoomLoadingView(title: "Loading chats")
        } else if filter == .unread {
            ContentUnavailableView("No unread chats", systemImage: "envelope.open")
        } else if store.chats.isEmpty {
            RoomEmptyView(
                title: "Start a conversation",
                symbol: "bubble.left.and.bubble.right",
                detail: "Send a message to a friend or an Agent.",
                actionTitle: "New chat",
                action: compose
            )
        } else {
            RoomEmptyView(title: "No chats here", symbol: "bubble.left", detail: "New conversations will appear here.")
        }
    }
}

private struct RoomChatRow: View {
    let chat: RoomChat
    let store: RoomStore
    var pinned = false
    var muted = false

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let workspace = store.directoryWorkspace(for: chat)
        let preview = chat.listPreview
        let accessibilitySize = dynamicTypeSize.isAccessibilitySize
        let layout = accessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(spacing: 12))

        RoomDirectoryRowLayout(presence: chat.directoryPresence) {
            RoomAvatar(name: chat.title, kind: chat.avatarKind, size: RoomDirectoryMetrics.portraitSize,
                       content: store.avatar(for: chat), store: store)
        } details: {
            layout {
                VStack(alignment: .leading, spacing: 3) {
                    Text(chat.title)
                        .font(.body.weight(chat.isUnread ? .bold : .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(accessibilitySize ? nil : 1)
                    if let workspace, !workspace.isEmpty, workspace != preview {
                        Text(workspace)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(RoomTheme.accent)
                            .lineLimit(accessibilitySize ? 2 : 1)
                    }
                    if !preview.isEmpty {
                        Text(preview)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .lineLimit(accessibilitySize ? 2 : 1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if chat.time != nil || pinned || muted || chat.isUnread {
                    metadata
                        .fixedSize(horizontal: !accessibilitySize, vertical: false)
                }
            }
        }
    }

    private var metadata: some View {
        VStack(alignment: dynamicTypeSize.isAccessibilitySize ? .leading : .trailing, spacing: 3) {
            if let time = chat.time {
                Text(Calendar.current.isDateInToday(time)
                    ? time.formatted(date: .omitted, time: .shortened)
                    : time.formatted(date: .abbreviated, time: .omitted))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            if chat.isUnread || pinned || muted {
                HStack(spacing: 6) {
                    if pinned {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel("Pinned")
                    }
                    if muted {
                        Image(systemName: "bell.slash.fill")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel("Muted")
                    }
                    if chat.isUnread {
                        RoomChatUnreadIndicator(count: chat.unreadBadgeCount)
                            .accessibilityHidden(true)
                    }
                }
            }
        }
    }
}

private struct RoomAgentList: View {
    let store: RoomStore
    let openChat: (RoomChat) -> Void
    let addSource: () -> Void

    @State private var search = ""
    @State private var filter = RoomAgentDirectoryFilter()
    @State private var agentToShare: RoomAgent?
    @State private var removal: Removal?

    private struct Removal {
        let agent: RoomAgent
        let sessionID: UUID
    }

    private var statuses: [String] {
        let available = store.agents.map(\.status).filter { !$0.isEmpty }
        return Set(available + [filter.status].compactMap { $0 }).sorted {
            RoomAgent.directoryStatusTitle($0).localizedStandardCompare(RoomAgent.directoryStatusTitle($1)) == .orderedAscending
        }
    }

    var body: some View {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let results = store.agents.filter {
            filter.includes($0, matching: query, visibility: organization($0).visibility)
        }.sorted {
            let order = $0.name.localizedStandardCompare($1.name)
            return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
        }
        let pinned = query.isEmpty && filter == RoomAgentDirectoryFilter()
            ? results.filter { organization($0).pinned } : []
        let pinnedIDs = Set(pinned.map(\.id))
        let listed = results.filter { !pinnedIDs.contains($0.id) }
        let mine = listed.filter { !$0.isShared }
        let shared = listed.filter(\.isShared)
        List {
            RoomDirectoryHeading(title: "Agents")
                .roomDirectoryHeadingRow()
            if !pinned.isEmpty {
                RoomPinnedStrip {
                    ForEach(pinned) { agent in
                        NavigationLink {
                            RoomAgentDetailView(store: store, agent: agent, openChat: openChat)
                        } label: {
                            RoomPinnedIdentity(name: agent.name, presence: RoomDirectoryPresence(rawValue: agent.status)) {
                                avatar(agent, size: RoomDirectoryMetrics.pinnedPortraitSize)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("room-agent-pinned-\(agent.id)")
                        .roomRowMenu(agentActions(agent))
                    }
                }
                .accessibilityIdentifier("room-agent-pinned")
                .roomPinnedListRow()
            }
            Group {
                if results.isEmpty {
                    if store.busy && store.agents.isEmpty {
                        RoomLoadingView(title: "Loading Agents")
                            .listRowBackground(Color.clear)
                    } else if filter != RoomAgentDirectoryFilter() {
                        RoomEmptyView(title: "No matching Agents", symbol: "sparkles",
                                      detail: "Try a different search or filter.", actionTitle: "Clear filters") {
                            filter = RoomAgentDirectoryFilter()
                        }
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .accessibilityIdentifier("room-agent-filter-empty")
                    } else if !query.isEmpty {
                        ContentUnavailableView.search(text: query)
                            .listRowBackground(Color.clear)
                    } else {
                        RoomEmptyView(
                            title: "Your Agents",
                            symbol: "sparkles",
                            detail: store.sources.isEmpty ? "Sign in to Pile In on your Mac with the same account to see your Agents here." : "Agents available to this device will appear here.",
                            actionTitle: store.sources.isEmpty ? "Pair a workspace" : nil,
                            action: addSource
                        )
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                    }
                } else {
                    if !mine.isEmpty {
                        if shared.isEmpty { agentRows(mine) }
                        else {
                            Section("My agents") { agentRows(mine) }
                                .listSectionSeparator(.hidden)
                        }
                    }
                    if !shared.isEmpty {
                        Section("Shared with me") { agentRows(shared) }
                            .listSectionSeparator(.hidden)
                    }
                }
            }
        }
        .roomList()
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, placement: .toolbar, prompt: "Search Agents")
        .searchToolbarBehavior(.minimize)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { filterMenu }
        }
        .refreshable { await store.refresh() }
        .sheet(item: $agentToShare) { agent in RoomAgentSharingView(store: store, agent: agent) }
        .alert("Remove Agent?", isPresented: Binding(
            get: { removal != nil },
            set: { if !$0 { removal = nil } }
        )) {
            if let removal {
                Button("Remove Agent", role: .destructive) {
                    store.organize(.agent(removal.agent.id), action: .remove, sessionID: removal.sessionID)
                }
                .accessibilityIdentifier("room-agent-confirm-remove")
            }
            Button("Cancel", role: .cancel) {}
                .accessibilityIdentifier("room-agent-cancel-remove")
        } message: {
            Text("The Agent will move to Removed Agents on this iPhone. You can restore it from the filter.")
        }
        .onChange(of: store.accountSessionID) {
            agentToShare = nil
            removal = nil
            filter = RoomAgentDirectoryFilter()
            search = ""
        }
        .accessibilityIdentifier("room-agent-list")
    }

    private var filterMenu: some View {
        let active = filter != RoomAgentDirectoryFilter()
        return RoomDirectoryFilterMenu(active: active, value: agentFilterDescription) {
            Picker("Agent ownership", selection: $filter.scope) {
                ForEach(RoomAgentDirectoryFilter.Scope.allCases, id: \.self) { scope in
                    Text(LocalizedStringKey(scope.rawValue)).tag(scope)
                        .accessibilityIdentifier("room-agent-scope-\(scope)")
                }
            }
            if !statuses.isEmpty {
                Picker("Status", selection: $filter.status) {
                    Text("Any status").tag(nil as String?)
                    ForEach(statuses, id: \.self) { status in
                        Text(RoomAgent.directoryStatusTitle(status)).tag(Optional(status))
                            .accessibilityIdentifier("room-agent-status-\(status)")
                    }
                }
            }
            if filter.visibility != .active || store.agents.contains(where: { organization($0).visibility != .active }) {
                Picker("Agent directory", selection: $filter.visibility) {
                    Text("Active Agents").tag(RoomDirectoryOrganization.Visibility.active)
                        .accessibilityIdentifier("room-agent-view-active")
                    Text("Archived Agents").tag(RoomDirectoryOrganization.Visibility.archived)
                        .accessibilityIdentifier("room-agent-view-archived")
                    Text("Removed Agents").tag(RoomDirectoryOrganization.Visibility.removed)
                        .accessibilityIdentifier("room-agent-view-removed")
                }
            }
            if active {
                Button("Clear filters", systemImage: "xmark.circle") { filter = RoomAgentDirectoryFilter() }
                    .accessibilityIdentifier("room-agent-filter-reset")
            }
        }
        .accessibilityIdentifier("room-agent-filter")
    }

    private var agentFilterDescription: String {
        let scope: String = switch filter.visibility {
        case .active: String(localized: String.LocalizationValue(filter.scope.rawValue))
        case .archived: String(localized: "Archived Agents")
        case .removed: String(localized: "Removed Agents")
        }
        return [scope, filter.status.map(RoomAgent.directoryStatusTitle)].compactMap { $0 }.formatted(.list(type: .and))
    }

    private func agentRows(_ agents: [RoomAgent]) -> some View {
        ForEach(agents) { agent in
            let presence = RoomDirectoryPresence(rawValue: agent.status)
            NavigationLink {
                RoomAgentDetailView(store: store, agent: agent, openChat: openChat)
            } label: {
                RoomDirectoryRowLayout(presence: presence) {
                    avatar(agent, size: RoomDirectoryMetrics.portraitSize)
                } details: {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(agent.name).font(.headline).foregroundStyle(.primary)
                            if organization(agent).pinned {
                                Image(systemName: "pin.fill")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .accessibilityLabel("Pinned")
                            }
                        }
                        if !agent.summary.isEmpty, agent.summary != agent.source {
                            Text(agent.summary).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                        }
                        if !agent.source.isEmpty {
                            Text(agent.source)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                        if presence == nil, !agent.status.isEmpty {
                            Text(RoomAgent.directoryStatusTitle(agent.status))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(RoomTheme.accent)
                                .lineLimit(2)
                        }
                    }
                }
            }
            .roomDirectoryListRow()
            .accessibilityValue(presence?.label ?? "")
            .accessibilityIdentifier("room-agent-\(agent.id)")
            .roomRowActions(agentActions(agent))
        }
    }

    private func avatar(_ agent: RoomAgent, size: CGFloat) -> some View {
        RoomAvatar(name: agent.name, kind: .agent, size: size, content: store.agentAvatar(agent.id), store: store)
    }

    private func organization(_ agent: RoomAgent) -> RoomDirectoryOrganization {
        store.organization(of: .agent(agent.id))
    }

    private func agentActions(_ agent: RoomAgent) -> [RoomRowAction] {
        let preference = organization(agent)
        let active = preference.visibility == .active
        let sessionID = store.accountSessionID
        let entry = RoomStore.DirectoryEntry.agent(agent.id)
        var actions: [RoomRowAction] = []
        if active {
            actions.append(.pin("room-agent-row-pin", pinned: preference.pinned) {
                store.organize(entry, action: .pin, sessionID: sessionID)
            })
        }
        actions.append(.archive("room-agent-row-archive", title: active ? "Archive Agent" : "Restore Agent", archived: !active) {
            store.organize(entry, action: active ? .archive : .restore, sessionID: sessionID)
        })
        if preference.visibility != .removed {
            actions.append(.init(id: "room-agent-row-share", title: "Share Agent", symbol: "square.and.arrow.up") {
                if store.accountSessionID == sessionID, store.agents.contains(where: { $0.id == agent.id }) {
                    agentToShare = agent
                }
            })
            actions.append(.init(id: "room-agent-row-remove", title: "Remove from Agents", symbol: "trash",
                                 position: .trailing, role: .destructive) {
                removal = Removal(agent: agent, sessionID: sessionID)
            })
        }
        return actions
    }
}

private struct RoomInboxView: View {
    let store: RoomStore
    let pendingRequests: [RoomApproval]
    let invitationCount: Int
    let showAgentInvitations: () -> Void

    private var hasInvitations: Bool {
        invitationCount > 0 || store.receivedAgentInvitationCursor != nil || store.receivedAgentInvitationError != nil
    }

    private var hasHistory: Bool {
        store.approvals.contains { !$0.isRoomPending }
    }

    var body: some View {
        List {
            if !pendingRequests.isEmpty || hasInvitations {
                Section("Needs your attention") {
                    if hasInvitations { agentInvitations }
                    ForEach(pendingRequests) { RoomInboxRequestRow(approval: $0) }
                }
            } else {
                if store.busy && !hasHistory {
                    RoomLoadingView(title: "Loading requests")
                        .listRowBackground(Color.clear)
                } else {
                    RoomEmptyView(title: "You're all caught up", symbol: "checkmark.circle",
                                  detail: "New requests and invitations will appear here.")
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                        .accessibilityIdentifier("room-inbox-empty")
                }
            }
            if store.sentAgentRequestsRevision != nil || hasHistory {
                Section {
                    if store.sentAgentRequestsRevision != nil {
                        NavigationLink(value: RoomInboxDestination.sentRequests) {
                            Label("Sent Agent requests", systemImage: "paperplane")
                        }
                        .listRowBackground(Color.clear)
                        .accessibilityIdentifier("room-sent-agent-requests")
                    }
                    if hasHistory {
                        NavigationLink(value: RoomInboxDestination.history) {
                            Label("Request history", systemImage: "clock.arrow.circlepath")
                        }
                        .listRowBackground(Color.clear)
                        .accessibilityIdentifier("room-inbox-history")
                    }
                }
            }
        }
        .roomList()
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await store.refresh() }
        .accessibilityIdentifier("room-approval-list")
    }

    private var agentInvitations: some View {
        Button(action: showAgentInvitations) {
            LabeledContent {
                if invitationCount > 0 { Text(invitationCount.formatted()) }
            } label: {
                Label("Agent invitations", systemImage: "sparkles")
            }
        }
        .listRowBackground(Color.clear)
        .accessibilityIdentifier("room-received-agent-inbox")
    }
}

private struct RoomInboxHistoryView: View {
    let store: RoomStore

    var body: some View {
        List {
            let history = store.approvals.filter { !$0.isRoomPending }
            if history.isEmpty {
                RoomEmptyView(title: "No request history available", symbol: "clock", detail: "")
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
            }
            ForEach(history) { RoomInboxRequestRow(approval: $0) }
        }
        .roomList()
        .navigationTitle("Request history")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await store.refresh() }
    }
}

private struct RoomInboxRequestRow: View {
    let approval: RoomApproval

    var body: some View {
        NavigationLink(value: RoomInboxDestination.request(approval)) {
            RoomIdentityRow(name: approval.displayTitle, detail: approval.summary, kind: .inbox,
                            status: approval.isRoomPending ? approval.source : "\(approval.source) · \(approval.roomStateTitle)")
        }
        .listRowBackground(Color.clear)
        .accessibilityIdentifier("room-approval-\(approval.id)")
    }
}

private struct RoomSentAgentRequestsView: View {
    let store: RoomStore
    let sessionID: UUID
    let openChat: (RoomChat) -> Void

    @State private var query = ""
    @State private var status: RoomSentAgentRequest.Status?
    @State private var before: RoomReceivedAgentPage.Cursor?
    @State private var page: RoomSentAgentRequestsPage?
    @State private var refreshVersion = 0
    @State private var problem: String?
    @State private var busy = false

    private struct Load: Equatable {
        let revision: Int?
        let query: String
        let status: RoomSentAgentRequest.Status?
        let cursor: RoomReceivedAgentPage.Cursor?
        let refreshVersion: Int
    }

    var body: some View {
        let load = Load(revision: store.sentAgentRequestsRevision, query: query, status: status, cursor: before, refreshVersion: refreshVersion)
        List {
            if store.accountSessionID == sessionID {
                Picker("Status", selection: $status) {
                    Text("All").tag(nil as RoomSentAgentRequest.Status?)
                    ForEach(RoomSentAgentRequest.Status.allCases, id: \.self) { value in
                        Text(value.title).tag(Optional(value))
                    }
                }
                .accessibilityIdentifier("room-sent-agent-status-filter")
                if let problem { Text(problem).foregroundStyle(.secondary) }
                if let loadedPage = page {
                    if loadedPage.requests.isEmpty {
                        RoomEmptyView(title: "No matching requests", symbol: "paperplane", detail: "")
                            .listRowSeparator(.hidden)
                    }
                    ForEach(loadedPage.requests) { item in requestRow(item) }
                    if before != nil {
                        Button("Back to latest") { pageReset() }
                    }
                    if let cursor = loadedPage.nextCursor {
                        Button("Show earlier requests") { before = cursor; page = nil }
                            .accessibilityIdentifier("room-sent-agent-more")
                    }
                } else if problem == nil {
                    RoomLoadingView(title: "Loading requests")
                }
            }
        }
        .roomList()
        .navigationTitle("Sent Agent requests")
        .searchable(text: $query, prompt: "Agent or sender")
        .onChange(of: query) { _, _ in pageReset() }
        .onChange(of: status) { _, _ in pageReset() }
        .refreshable { await read(load) }
        .task(id: load) {
            if !load.query.isEmpty {
                do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
            }
            while !Task.isCancelled && store.accountSessionID == sessionID {
                await read(load)
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
        .accessibilityIdentifier("room-sent-agent-list")
    }

    private func requestRow(_ item: RoomSentAgentRequest) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            RoomIdentityRow(name: item.agentName, detail: item.owner.name, kind: .agent)
            if let summary = item.summary {
                Text(summary).font(.subheadline).lineLimit(2)
            }
            Text(item.status.title)
                .font(.subheadline.weight(.medium))
                .accessibilityIdentifier("room-sent-agent-status-\(item.id)")
            Text(item.requestedAt.formatted(date: .abbreviated, time: .shortened))
                .font(.caption)
                .foregroundStyle(.secondary)
            if let expiresAt = item.expiresAt {
                Text("Access until \(expiresAt.formatted(date: .abbreviated, time: .shortened))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if item.canOpen {
                Button {
                    Task { await act(item, withdraw: false) }
                } label: {
                    Text("Open original conversation").frame(minHeight: 44).contentShape(Rectangle())
                }
                .accessibilityIdentifier("room-sent-agent-open-\(item.id)")
                if item.status == .pending {
                    Button {
                        Task { await act(item, withdraw: true) }
                    } label: {
                        Text("Withdraw request").frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("room-sent-agent-withdraw-\(item.id)")
                }
            } else {
                Text("Conversation access ended")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .buttonStyle(.borderless)
        .disabled(busy)
    }

    private func pageReset() {
        before = nil
        page = nil
        refreshVersion += 1
    }

    private func read(_ load: Load) async {
        do {
            let result = try await store.sentAgentRequests(sessionID: sessionID, query: load.query, status: load.status, before: load.cursor)
            guard !Task.isCancelled, store.accountSessionID == sessionID, load.query == query, load.status == status,
                  load.cursor == before, load.refreshVersion == refreshVersion, load.revision == store.sentAgentRequestsRevision else { return }
            page = result
            problem = nil
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled, store.accountSessionID == sessionID else { return }
            problem = error.localizedDescription
        }
    }

    private func act(_ item: RoomSentAgentRequest, withdraw: Bool) async {
        guard !busy, store.accountSessionID == sessionID else { return }
        busy = true
        defer { busy = false }
        do {
            if withdraw {
                try await store.withdrawSentAgentRequest(item, sessionID: sessionID)
                refreshVersion += 1
            } else if let chat = try await store.openSentAgentRequest(item, sessionID: sessionID) {
                openChat(chat)
            }
        } catch is CancellationError {
        } catch {
            guard store.accountSessionID == sessionID else { return }
            problem = error.localizedDescription
            if let status = (error as? RoomServerError)?.status, [404, 409].contains(status) { refreshVersion += 1 }
        }
    }
}

private struct RoomFriendsList: View {
    let store: RoomStore
    let matrix: RoomMatrixTransport
    let openChat: (RoomChat) -> Void
    let openContact: (RoomContactRoute) -> Void

    @State private var search = ""
    @State private var filter = RoomContactDirectoryFilter()
    @State private var sheet: Sheet?
    @State private var removing: Removal?

    private enum Sheet: Identifiable {
        case edit(RoomContactRoute, RoomContactPreference)
        case editMatrix(RoomMatrixContactPreferenceTarget, RoomContactPreference, sessionID: UUID)
        case share(String, URL, encrypted: Bool)

        var id: String {
            switch self {
            case .edit(let route, _): "edit-\(route.code)"
            case .editMatrix(let target, _, _): "edit-matrix-\(target.room.id)"
            case .share(_, let url, _): url.absoluteString
            }
        }
    }

    private struct Removal {
        let route: RoomContactRoute
        let version: Int
    }

    private struct Contact: Identifiable {
        let id: String
        let name: String
        let canMessage: Bool
        let preference: RoomContactPreference?
        let agentNames: [String]

        var displayName: String {
            if let alias = preference?.alias, !alias.isEmpty { return alias }
            return name
        }

        func matches(_ query: String) -> Bool {
            query.isEmpty || ([name, id, preference?.alias ?? ""] + agentNames).contains {
                $0.localizedStandardContains(query)
            }
        }
    }

    private struct EncryptedContact: Identifiable {
        let room: RoomMatrixRoom
        let preference: RoomContactPreference

        var id: String { room.id }
        var displayName: String { preference.alias.isEmpty ? room.contactDisplayName : preference.alias }

        func matches(_ query: String) -> Bool {
            query.isEmpty || ([room.title, preference.code, preference.alias] + preference.labels).contains {
                $0.localizedStandardContains(query)
            }
        }
    }

    private var contacts: [Contact] {
        let friends = Dictionary((store.friends + store.socialDirectoryContacts).map { ($0.id, $0) },
                                 uniquingKeysWith: { current, _ in current })
        let canMessage = Set(store.friends.map(\.id))
        let invitations = Dictionary(grouping: store.receivedAgentInvitations, by: \.owner.code)
        return Set(friends.keys).union(invitations.keys).compactMap { id in
            let friend = friends[id]
            let shares = invitations[id] ?? []
            guard let name = friend?.name ?? shares.first?.owner.name else { return nil }
            return Contact(id: id, name: name, canMessage: canMessage.contains(id), preference: store.contactPreferences?[id],
                           agentNames: shares.map(\.agent.name))
        }.sorted { lhs, rhs in
            let order = lhs.displayName.localizedStandardCompare(rhs.displayName)
            return order == .orderedSame ? lhs.id < rhs.id : order == .orderedAscending
        }
    }

    private var matrixContacts: [EncryptedContact] {
        guard let owner = store.matrixOwner, matrix.owner == owner else { return [] }
        var shown = Set<Data>()
        return matrix.rooms.compactMap { room in
            guard let preference = store.matrixContactPreference(room, owner: owner, matrix: matrix),
                  shown.insert(Data(preference.code.utf8)).inserted else { return nil }
            return EncryptedContact(room: room, preference: preference)
        }.sorted { lhs, rhs in
            let order = lhs.displayName.localizedStandardCompare(rhs.displayName)
            return order == .orderedSame ? lhs.id < rhs.id : order == .orderedAscending
        }
    }

    var body: some View {
        let allContacts = contacts
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let matrixAccount = matrix.owner == store.matrixOwner ? matrix.account : nil
        let allEncrypted = matrixContacts
        let encryptedContacts = allEncrypted.filter { contact in
            let preference = contact.preference
            let organization = RoomDirectoryOrganization(pinned: preference.favorite, visibility: preference.hidden ? .archived : .active)
            return contact.matches(query) && filter.includesEncrypted(organization, labels: preference.labels)
        }
        let labels = Dictionary(((filter.scope == .encrypted ? [] : allContacts.flatMap { $0.preference?.labels ?? [] })
            + allEncrypted.flatMap { $0.preference.labels })
            .map { (RoomContactPreference.labelKey($0), $0) }, uniquingKeysWith: { first, _ in first })
        let visible = allContacts.filter { filter.includes($0.preference) && $0.matches(query) }
        let hasArchived = allContacts.contains { $0.preference?.hidden == true } || allEncrypted.contains { $0.preference.hidden }
        let showsPins = query.isEmpty && filter == RoomContactDirectoryFilter()
        let pins = showsPins ? visible.filter { $0.preference?.favorite == true } : []
        let encryptedPins = showsPins ? encryptedContacts.filter { $0.preference.favorite } : []
        let pinIDs = Set(pins.map(\.id))
        let encryptedPinIDs = Set(encryptedPins.map(\.id))
        let rows = visible.filter { !pinIDs.contains($0.id) }
        let encryptedRows = encryptedContacts.filter { !encryptedPinIDs.contains($0.id) }
        let setupOwner = store.matrixOwner.flatMap { owner in
            matrix.owner == owner && matrix.account == nil && !matrix.isBusy ? owner : nil
        }
        List {
            RoomDirectoryHeading(title: "Friends")
                .roomDirectoryHeadingRow()
            if !pins.isEmpty || !encryptedPins.isEmpty {
                RoomPinnedStrip {
                    ForEach(pins) { contact in
                        let route = route(for: contact)
                        Button { open(contact, route: route) } label: {
                            RoomPinnedIdentity(name: contact.displayName) {
                                RoomAvatar(name: contact.displayName, kind: .person, size: RoomDirectoryMetrics.pinnedPortraitSize,
                                           content: .init(personID: contact.id))
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("room-contact-pinned-\(contact.id)")
                        .roomRowMenu(contactActions(contact))
                    }
                    if let owner = store.matrixOwner, let matrixAccount {
                        ForEach(encryptedPins) { contact in
                            matrixContactLink(contact.room, owner: owner) {
                                RoomPinnedIdentity(name: contact.displayName) {
                                    RoomMatrixAvatarView(matrix: matrix, owner: owner, room: contact.room, size: RoomDirectoryMetrics.pinnedPortraitSize)
                                }
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("room-contact-pinned-matrix-\(contact.id)")
                            .roomRowMenu(matrixActions(contact, owner: owner, account: matrixAccount))
                        }
                    }
                }
                .accessibilityIdentifier("room-contact-pinned")
                .roomPinnedListRow()
            }
            Group {
                if visible.isEmpty && encryptedContacts.isEmpty && !(filter.scope == .encrypted && setupOwner != nil) {
                    if allContacts.isEmpty && (store.busy || store.receivedAgentInvitationLoad != nil) && filter.scope != .encrypted {
                        RoomLoadingView(title: "Loading friends")
                            .listRowBackground(Color.clear)
                    } else if filter != RoomContactDirectoryFilter() {
                        RoomEmptyView(title: "No matching contacts", symbol: "person.crop.circle.badge.questionmark",
                                      detail: "Try a different search or filter.", actionTitle: "Clear filters") {
                            filter = RoomContactDirectoryFilter()
                        }
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .accessibilityIdentifier("room-contact-filter-empty")
                    } else if !query.isEmpty {
                        ContentUnavailableView.search(text: query)
                            .listRowBackground(Color.clear)
                    } else if !allContacts.isEmpty || !allEncrypted.isEmpty {
                        RoomEmptyView(title: "No visible contacts", symbol: "person.2", detail: "Your contacts are hidden.",
                                      actionTitle: "Show archived contacts") { filter.showHidden = true }
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    } else {
                        RoomEmptyView(title: "Find your people", symbol: "person.2", detail: "Add friends with a code or invite link.")
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                } else {
                    ForEach(rows) { contact in
                        contactRow(contact)
                            .roomDirectoryListRow()
                            .roomRowActions(contactActions(contact))
                    }
                    if !encryptedRows.isEmpty, let owner = store.matrixOwner, let matrixAccount {
                        Section("Encrypted contacts") {
                            ForEach(encryptedRows) { contact in
                                matrixContactLink(contact.room, owner: owner) {
                                    RoomDirectoryRow(name: contact.displayName,
                                                     detail: contact.preference.labels.first ?? "",
                                                     status: contact.preference.hidden ? String(localized: "Archived contact") : "",
                                                     pinned: contact.preference.favorite) {
                                        RoomMatrixAvatarView(matrix: matrix, owner: owner, room: contact.room, size: RoomDirectoryMetrics.portraitSize)
                                    }
                                }
                                .roomDirectoryListRow()
                                .accessibilityIdentifier("room-friend-matrix-\(contact.id)")
                                .roomRowActions(matrixActions(contact, owner: owner, account: matrixAccount))
                            }
                        }
                        .listSectionSeparator(.hidden)
                    }
                }
                if filter.scope == .all && query.isEmpty && (hasArchived || filter.showHidden)
                    && (!visible.isEmpty || !encryptedContacts.isEmpty) {
                    Button {
                        filter.showHidden.toggle()
                    } label: {
                        RoomDirectoryActionLabel(title: filter.showHidden ? "Hide archived contacts" : "Show archived contacts",
                                                 symbol: "archivebox")
                    }
                    .roomDirectoryListRow()
                    .accessibilityIdentifier("room-contacts-archive")
                }
                if filter.includesEncrypted, filter.scope != .favorites, query.isEmpty, let owner = setupOwner {
                    Section {
                        NavigationLink {
                            RoomMatrixAccountView(store: store, matrix: matrix, owner: owner)
                        } label: {
                            RoomDirectoryActionLabel(title: "Connect encrypted contacts", symbol: "lock")
                        }
                        .roomDirectoryListRow()
                        .accessibilityIdentifier("room-friends-connect-matrix")
                    }
                    .listSectionSeparator(.hidden)
                }
                RoomReceivedAgentListControls(store: store, separatorVisibility: .hidden)
            }
        }
        .roomList()
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, placement: .toolbar, prompt: "Search contacts or Agents")
        .searchToolbarBehavior(.minimize)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                filterMenu(labels: labels, hasHidden: hasArchived)
            }
        }
        .refreshable {
            let owner = store.matrixOwner
            let sessionID = store.accountSessionID
            await store.refresh()
            guard store.accountSessionID == sessionID, !Task.isCancelled else { return }
            if store.receivedAgentInvitationError != nil { await store.refreshReceivedAgents() }
            if let owner, store.matrixOwner == owner { await matrix.refreshContacts(owner: owner) }
        }
        .sheet(item: $sheet) { item in
            switch item {
            case .edit(let route, let preference):
                RoomContactPreferencesEditor(store: store, preference: preference, accountSessionID: route.sessionID)
            case .editMatrix(let target, let preference, let sessionID):
                RoomContactPreferencesEditor(store: store, preference: preference, accountSessionID: sessionID, matrixTarget: target)
            case .share(let name, let url, let encrypted):
                RoomContactSharingView(name: name, url: url, encrypted: encrypted)
            }
        }
        .confirmationDialog("Remove friend?", isPresented: Binding(
            get: { removing != nil },
            set: { if !$0 { removing = nil } }
        ), titleVisibility: .visible) {
            if let removing {
                Button("Remove friend", role: .destructive) {
                    Task { await store.removeFriend(removing.route, version: removing.version) }
                }
                .accessibilityIdentifier("room-contact-confirm-remove")
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This ends the friendship and its Agent access. You can send a new friend request later.")
        }
        .onChange(of: store.accountSessionID) {
            sheet = nil
            removing = nil
            filter = RoomContactDirectoryFilter()
            search = ""
        }
        .accessibilityIdentifier("room-friend-list")
    }

    private func filterMenu(labels: [String: String], hasHidden: Bool) -> some View {
        let active = filter != RoomContactDirectoryFilter()
        let scope = String(localized: String.LocalizationValue(filter.scope.rawValue))
        let label = filter.label.map { labels[$0] ?? $0 }
        let hidden = filter.showHidden ? String(localized: "Showing hidden contacts") : nil
        let tags = Set(labels.keys).union([filter.label].compactMap { $0 }).sorted {
            (labels[$0] ?? $0).localizedStandardCompare(labels[$1] ?? $1) == .orderedAscending
        }
        return RoomDirectoryFilterMenu(active: active, value: [scope, label, hidden].compactMap { $0 }.formatted(.list(type: .and))) {
            Picker("Contact type", selection: $filter.scope) {
                ForEach(RoomContactDirectoryFilter.Scope.allCases, id: \.self) { scope in
                    Text(LocalizedStringKey(scope.rawValue)).tag(scope)
                        .accessibilityIdentifier("room-contact-scope-\(scope)")
                }
            }
            if !tags.isEmpty {
                Picker("Contact tags", selection: $filter.label) {
                    Text("Any tag").tag(nil as String?)
                    ForEach(tags, id: \.self) { key in
                        Text(labels[key] ?? key).tag(Optional(key))
                            .accessibilityIdentifier("room-contact-tag-\(key)")
                    }
                }
                .accessibilityIdentifier("room-contact-tag-filter")
            }
            if hasHidden || filter.showHidden {
                Toggle("Show archived contacts", isOn: $filter.showHidden)
                    .accessibilityIdentifier("room-show-hidden-contacts")
            }
            if active {
                Button("Clear filters", systemImage: "xmark.circle") { filter = RoomContactDirectoryFilter() }
                    .accessibilityIdentifier("room-contact-filter-reset")
            }
        }
        .accessibilityIdentifier("room-contact-filter")
    }

    private func route(for contact: Contact) -> RoomContactRoute {
        RoomContactRoute(code: contact.id, sessionID: store.accountSessionID)
    }

    private func open(_ contact: Contact, route: RoomContactRoute) {
        guard store.accountSessionID == route.sessionID else { return }
        if contact.canMessage {
            Task {
                if let chat = await store.openContactMessage(route), store.accountSessionID == route.sessionID {
                    openChat(chat)
                }
            }
        } else {
            openContact(route)
        }
    }

    private func contactRow(_ contact: Contact) -> some View {
        let route = route(for: contact)
        let status: String
        if contact.preference?.hidden == true {
            status = String(localized: "Archived contact")
        } else if !contact.canMessage {
            switch store.contactProfile(for: route)?.relationship {
            case .following: status = String(localized: "Following")
            case .follower: status = String(localized: "Follows you")
            case .shareOnly: status = String(localized: "Shared Agents")
            default: status = ""
            }
        } else {
            status = ""
        }
        return HStack(spacing: 6) {
            Button { open(contact, route: route) } label: {
                RoomDirectoryRow(name: contact.displayName,
                                 detail: contact.preference?.labels.first ?? "",
                                 status: status, pinned: contact.preference?.favorite == true) {
                    RoomAvatar(name: contact.displayName, kind: .person, size: RoomDirectoryMetrics.portraitSize,
                               content: .init(personID: contact.id))
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier(contact.canMessage ? "room-friend-\(contact.id)" : "room-agent-owner-\(contact.id)")
            if contact.canMessage {
                Button { openContact(route) } label: {
                    Image(systemName: "info.circle")
                        .font(.body)
                        .foregroundStyle(RoomTheme.accent)
                        .frame(width: 32, height: 32)
                        .background(RoomTheme.secondarySurface, in: .circle)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Contact details for \(contact.displayName)")
                .accessibilityIdentifier("room-agent-owner-\(contact.id)")
                .padding(.trailing, 4)
            }
        }
    }

    private func contactActions(_ contact: Contact) -> [RoomRowAction] {
        let route = route(for: contact)
        let preference = store.contactPreferences?[contact.id] ?? RoomContactPreference(code: contact.id)
        var actions: [RoomRowAction] = []
        if store.contactPreferences != nil {
            actions.append(.pin("room-contact-pin-action", pinned: preference.favorite) {
                var updated = preference
                updated.favorite.toggle()
                updatePreference(updated, route: route)
            })
            actions.append(.archive("room-contact-archive-action",
                                    title: preference.hidden ? "Restore contact" : "Archive contact",
                                    archived: preference.hidden) {
                var updated = preference
                updated.hidden.toggle()
                updatePreference(updated, route: route)
            })
        }
        if store.contactShareURL(route) != nil {
            actions.append(.init(id: "room-contact-share-action", title: "Share contact",
                                 symbol: "square.and.arrow.up", position: .trailing) {
                if let url = store.contactShareURL(route) { sheet = .share(contact.name, url, encrypted: false) }
            })
        }
        if contact.canMessage {
            actions.append(.init(id: "room-contact-details-action", title: "Contact details", symbol: "info.circle") {
                if store.accountSessionID == route.sessionID { openContact(route) }
            })
        }
        if store.contactPreferences != nil {
            actions.append(.init(id: "room-contact-tags-action", title: "Edit tags", symbol: "tag") {
                if store.accountSessionID == route.sessionID { sheet = .edit(route, preference) }
            })
        }
        if let chat = store.chats.first(where: { $0.kind == .friend && $0.id == contact.id && $0.isUnread }), store.canMarkRead(chat) {
            actions.append(.init(id: "room-contact-mark-read", title: "Mark as read", symbol: "envelope.open") {
                Task { await store.markRead(chat, sessionID: route.sessionID) }
            })
        }
        if let version = store.removableFriendVersion(route) {
            actions.append(.init(id: "room-contact-remove-action", title: "Remove friend",
                                 symbol: "person.crop.circle.badge.minus", role: .destructive) {
                removing = Removal(route: route, version: version)
            })
        }
        return actions
    }

    private func matrixContactLink<Label: View>(_ contact: RoomMatrixRoom, owner: RoomMatrixOwner,
                                               @ViewBuilder label: () -> Label) -> some View {
        NavigationLink {
            RoomMatrixContactView(store: store, matrix: matrix, owner: owner, room: contact)
        } label: {
            label()
        }
    }

    private func matrixActions(_ contact: EncryptedContact, owner: RoomMatrixOwner, account: RoomMatrixAccount) -> [RoomRowAction] {
        let preference = contact.preference
        let target = RoomMatrixContactPreferenceTarget(matrix: matrix, owner: owner, account: account, room: contact.room)
        let sessionID = store.accountSessionID
        @MainActor func isCurrent() -> Bool {
            store.accountSessionID == sessionID && store.matrixOwner == owner
                && matrix.permitsContactPreferences(contact.room, owner: owner, account: account)
        }
        @MainActor func update(_ field: WritableKeyPath<RoomContactPreference, Bool>, value: Bool) {
            guard isCurrent(), let original = store.matrixContactPreference(contact.room, owner: owner, matrix: matrix) else { return }
            var updated = original
            updated[keyPath: field] = value
            Task {
                do {
                    try await matrix.saveContactPreference(updated, original: original, room: contact.room,
                        owner: owner, account: account, isCurrent: isCurrent)
                } catch is CancellationError {
                    return
                } catch {
                    if isCurrent() { store.errorMessage = error.localizedDescription }
                }
            }
        }
        return [
            .pin("room-matrix-contact-pin-action", pinned: preference.favorite) { update(\.favorite, value: !preference.favorite) },
            .archive("room-matrix-contact-archive-action", title: preference.hidden ? "Restore contact" : "Archive contact",
                     archived: preference.hidden) { update(\.hidden, value: !preference.hidden) },
            .init(id: "room-matrix-contact-edit-action", title: "Edit contact", symbol: "pencil") {
                if isCurrent(), let current = store.matrixContactPreference(contact.room, owner: owner, matrix: matrix) {
                    sheet = .editMatrix(target, current, sessionID: sessionID)
                }
            },
            .init(id: "room-matrix-contact-share-action", title: "Share contact", symbol: "square.and.arrow.up",
                  position: .trailing) {
                if isCurrent() {
                    shareMatrixContact(contact, owner: owner)
                }
            }
        ].filter { !preference.hidden || $0.position != .leading }
    }

    private func shareMatrixContact(_ contact: EncryptedContact, owner: RoomMatrixOwner) {
        let componentCharacters = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        let peer = contact.preference.code
        guard store.matrixOwner == owner, matrix.owner == owner,
              let encoded = peer.addingPercentEncoding(withAllowedCharacters: componentCharacters),
              let url = URL(string: "https://matrix.to/#/" + encoded) else { return }
        sheet = .share(contact.displayName, url, encrypted: true)
    }

    private func updatePreference(_ preference: RoomContactPreference, route: RoomContactRoute) {
        Task {
            do {
                try await store.saveContactPreference(preference, expectedSessionID: route.sessionID)
            } catch {
                guard store.accountSessionID == route.sessionID, !Task.isCancelled else { return }
                store.errorMessage = error.localizedDescription
            }
        }
    }
}

private struct RoomContactSharingView: View {
    let name: String
    let url: URL
    let encrypted: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    RoomIdentityRow(name: name, detail: "", kind: .person)
                        .listRowBackground(Color.clear)
                }
                Section {
                    RoomLinkShareActions(url: url, name: name)
                } footer: {
                    if encrypted {
                        Text("This link opens the Matrix profile. Your encrypted chats stay private.")
                    } else {
                        Text("People with the link can look up this contact and send their own friend request.")
                    }
                }
            }
            .roomList()
            .navigationTitle("Share contact")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }.accessibilityIdentifier("room-contact-share-done")
                }
            }
        }
    }
}

struct RoomNewChatView: View {
    let store: RoomStore
    let openChat: (RoomChat) -> Void
    let addFriend: () -> Void
    let addSource: () -> Void
    let createGroup: () -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    var body: some View {
        NavigationStack {
            List {
                if !store.groupInvitees.isEmpty, search.isEmpty {
                    Button(action: createGroup) {
                        Label("New group", systemImage: "person.2.badge.plus")
                    }
                    .accessibilityIdentifier("room-group-create")
                    .listRowBackground(RoomTheme.surface)
                }
                if people.isEmpty && agents.isEmpty {
                    if search.isEmpty {
                        ContentUnavailableView {
                            Label("No contacts yet", systemImage: "person.crop.circle.badge.plus")
                        } actions: {
                            RoomPrimaryButton(title: "Add a friend", action: addFriend)
                            Button("Pair a workspace", action: addSource)
                                .frame(minHeight: 44)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 30)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                    } else {
                        ContentUnavailableView.search(text: search)
                            .listRowBackground(Color.clear)
                    }
                }
                if !people.isEmpty {
                    Section("Friends") {
                        ForEach(people, id: \.id) { friend in
                            Button {
                                Task {
                                    if let chat = await store.openFriend(friend) { openChat(chat) }
                                }
                            } label: {
                                RoomIdentityRow(name: friend.name, detail: friend.summary, kind: .person, avatar: .init(personID: friend.id))
                            }
                            .buttonStyle(.plain)
                            .listRowBackground(Color.clear)
                        }
                    }
                }
                if !agents.isEmpty {
                    Section("Agents") {
                        ForEach(agents, id: \.id) { agent in
                            if agent.workspaceToPair != nil || agent.discoveredWithoutConnection || agent.accountWorkspaceOnline == false {
                                NavigationLink {
                                    RoomAgentDetailView(store: store, agent: agent, openChat: openChat)
                                } label: {
                                    RoomIdentityRow(name: agent.name, detail: agent.summary, kind: .agent, status: agent.status, avatar: store.agentAvatar(agent.id), store: store)
                                }
                                .listRowBackground(Color.clear)
                            } else {
                                Button {
                                    Task {
                                        if let chat = await store.openAgent(agent) { openChat(chat) }
                                    }
                                } label: {
                                    RoomIdentityRow(name: agent.name, detail: agent.summary, kind: .agent)
                                }
                                .buttonStyle(.plain)
                                .listRowBackground(Color.clear)
                            }
                        }
                    }
                }
            }
            .roomList()
            .navigationTitle("New chat")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $search, prompt: "Search contacts")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", role: .cancel) { dismiss() } }
            }
        }
    }

    private var people: [RoomFriend] {
        store.friends.filter { search.isEmpty || $0.name.localizedStandardContains(search) }
    }

    private var agents: [RoomAgent] {
        store.agents.filter { search.isEmpty || $0.name.localizedStandardContains(search) }
    }
}

private struct RoomDirectoryFilterMenu<Content: View>: View {
    let active: Bool
    let value: String
    @ViewBuilder let content: () -> Content

    var body: some View {
        Menu(content: content) {
            Label("Filter", systemImage: active ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
                .labelStyle(.iconOnly)
        }
        .accessibilityValue(value)
    }
}

struct RoomIdentityRow: View {
    let name: String
    let detail: String
    let kind: RoomAvatar.Kind
    var status: String? = nil
    var avatar = RoomAvatarContent()
    var store: RoomStore? = nil

    var body: some View {
        HStack(spacing: 13) {
            RoomAvatar(name: name, kind: kind, content: avatar, store: store)
            VStack(alignment: .leading, spacing: 4) {
                Text(name)
                    .font(.headline)
                    .foregroundStyle(.primary)
                if !detail.isEmpty {
                    Text(detail)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                if let status, !status.isEmpty {
                    Text(status)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}



struct RoomEmptyView: View {
    let title: LocalizedStringKey
    let symbol: String
    let detail: LocalizedStringKey
    var actionTitle: LocalizedStringKey? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(detail)
        } actions: {
            if let actionTitle, let action {
                RoomPrimaryButton(title: actionTitle, action: action)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 30)
    }
}

struct RoomLoadingView: View {
    let title: LocalizedStringKey

    var body: some View {
        ProgressView(title)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 50)
    }
}

struct RoomPrimaryButton: View {
    let title: LocalizedStringKey
    var systemImage: String? = nil
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                if let systemImage {
                    Image(systemName: systemImage).accessibilityHidden(true)
                }
                Text(title)
            }
            .font(.headline)
            .frame(minHeight: 34)
            .padding(.horizontal, 9)
        }
        .roomProminentButtonStyle()
    }
}

enum RoomTheme {
    static let page = adaptive(light: 0xF2F3F8, dark: 0x11131E)
    static let surface = adaptive(light: 0xFFFFFF, dark: 0x1B1E2C)
    static let secondarySurface = adaptive(light: 0xEAECF5, dark: 0x292D40)
    static let avatarSurface = adaptive(light: 0xE8E9FF, dark: 0x343756)
    static let accent = adaptive(light: 0x433BC4, dark: 0xB8B4FF)
    static let primaryButtonTint = adaptive(light: 0x433BC4, dark: 0x5350B3)
    static let actionFill = adaptive(light: 0x433BC4, dark: 0xB8B4FF)
    static let onAccent = adaptive(light: 0xFFFFFF, dark: 0x1B1938)
    static let outgoing = adaptive(light: 0xE2E4FF, dark: 0x32375D)
    static let outgoingOutline = adaptive(light: 0xCFD2F0, dark: 0x4C527B)
    static let incomingOutline = adaptive(light: 0xE1E4EE, dark: 0x34384A)
    static let profileTint = adaptive(light: 0xDFE4FF, dark: 0x272A4F)
    static let online = adaptive(light: 0x147858, dark: 0x73DDB6)

    private static func adaptive(light: UInt32, dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((rgb >> 16) & 0xFF) / 255,
                green: CGFloat((rgb >> 8) & 0xFF) / 255,
                blue: CGFloat(rgb & 0xFF) / 255,
                alpha: 1
            )
        })
    }
}

extension View {
    func roomList() -> some View {
        listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(RoomTheme.page.ignoresSafeArea())
    }

    @ViewBuilder
    func roomProminentButtonStyle() -> some View {
        if #available(iOS 26, *) {
            buttonStyle(.glassProminent)
                .tint(RoomTheme.primaryButtonTint)
        } else {
            buttonStyle(.borderedProminent)
        }
    }
}

extension RoomChat {
    fileprivate var directoryPresence: RoomDirectoryPresence? {
        workspaceOnline.map { $0 ? .online : .offline }
    }

    var avatarKind: RoomAvatar.Kind {
        switch kind {
        case .agent: .agent
        case .friend: .person
        case .group: .group
        }
    }

    var isRoomAgent: Bool {
        if case .agent = kind { return true }
        return false
    }
}

extension RoomStore {
    func directoryWorkspace(for chat: RoomChat) -> String? {
        guard let agentID = chat.agentID else { return nil }
        return agents.first(where: { $0.id == agentID })?.source
    }
}

extension RoomAgent {
    static func directoryStatusTitle(_ status: String) -> String {
        switch status {
        case "ready": String(localized: "Ready")
        case "unavailable": String(localized: "Unavailable")
        case "unknown": String(localized: "Unknown")
        case "online": String(localized: "Online")
        case "offline": String(localized: "Offline")
        case "login_required": String(localized: "Sign-in required")
        case "not_installed": String(localized: "Not installed")
        case "unsupported": String(localized: "Unsupported")
        case "configuration_required": String(localized: "Setup required")
        case "disconnected": String(localized: "Disconnected")
        case "pairing required": String(localized: "Pairing required")
        case "setup required on Mac": String(localized: "Mac setup needed")
        case "shared": String(localized: "Shared")
        case "allowed": String(localized: "Access granted")
        case "pending": String(localized: "Pending")
        case "denied": String(localized: "Access denied")
        case "expired": String(localized: "Access expired")
        default: status
        }
    }
}
