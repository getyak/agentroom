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
                ProgressView("Restoring your session…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(RoomTheme.page.ignoresSafeArea())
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
                agentExcerptDraft = nil
            }
        }
        .onChange(of: agentExcerptDraft.map { isExcerptVisible($0.route) }) { _, current in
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
                } else {
                    await store.handleIncomingURL(url)
                }
            }
        }
        .onChange(of: store.noticeFocus, initial: true) { _, notice in
            if let notice, store.claimNoticeFocus(notice) { showNotice(notice) }
        }
        .alert("AgentRoom", isPresented: Binding(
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
                    RoomChatList(store: store, matrix: matrix, compose: { sheet = .compose },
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
                RoomAddFriendView(store: store)
            case .scan:
                RoomAddFriendView(store: store, opensScanner: true)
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
        case .chat(let id):
            if let chat = chatForDestination(id) {
                let contact = RoomContactRoute(code: id, sessionID: store.accountSessionID)
                let excerpt = agentExcerptDraft.flatMap { $0.route.target.chatID == id ? $0.route : nil }
                let draftAccess = excerpt == nil ? store.draftAccess(in: chat) : nil
                let activeDraft = isActive && scenePhase == .active ? draftAccess : nil
                let draftRefresh = DraftRefresh(access: activeDraft, revision: store.friendsTimelineGeneration)
                let canOpenContact = chat.kind == .friend && store.contactProfile(for: contact)?.relationship.canMessage == true
                RoomChatView(store: store, chat: chat, isActiveChat: isActive,
                             allowReadObservation: isActive && sheet == nil && store.errorMessage == nil,
                             openContact: canOpenContact ? {
                                 guard tab == owner, path.wrappedValue.last == destination,
                                       store.contactProfile(for: contact)?.relationship.canMessage == true else { return }
                                 follow(.contact(contact), in: path)
                             } : nil,
                             excerpt: excerpt,
                             stageExcerpt: { route, text in
                                 guard tab == owner, path.wrappedValue.last == destination, sheet == nil,
                                       scenePhase == .active, agentExcerptDraft == nil,
                                       route.origin.chatID == id, store.isCurrentAgentExcerptRoute(route),
                                       chatForDestination(route.target.chatID) != nil,
                                       let prepared = RoomAgentExcerptDraft(route: route, excerpt: text,
                                           previousDraft: drafts.draft(for: route.target.chatID).text) else { return false }
                                 agentExcerptDraft = prepared
                                 path.wrappedValue.append(.chat(route.target.chatID))
                                 return true
                             },
                             isExcerptActive: { route in
                                 tab == owner && path.wrappedValue.last == destination && isExcerptVisible(route)
                             },
                             clearExcerpt: clearExcerptDraft,
                             draftActions: drafts.actions(for: id, access: draftAccess, store: store),
                             draft: draftBinding(for: id, excerpt: excerpt))
                    .task(id: draftRefresh) {
                        if let activeDraft { drafts.refresh(activeDraft, store: store) }
                    }
            } else {
                ContentUnavailableView("Chat unavailable", systemImage: "bubble.left")
            }
        case .contact(let route):
            RoomContactAgentsView(store: store, route: route) { chat in
                guard tab == owner, path.wrappedValue.last == destination,
                      store.contactProfile(for: route) != nil else { return }
                openedChats[chat.id] = chat
                follow(.chat(chat.id), in: path)
            }
        case .encryptedChats(let owner):
            if store.matrixOwner == owner, matrix.owner == owner, matrix.account != nil {
                RoomMatrixRoomList(matrix: matrix, owner: owner, store: store)
            } else {
                ContentUnavailableView("Encrypted chats unavailable", systemImage: "lock")
            }
        }
    }

    private func follow(_ destination: RoomWorkspaceDestination, in path: Binding<[RoomWorkspaceDestination]>) {
        // The contact's Message button (or the DM's Contact details) can return to the adjacent screen.
        if path.wrappedValue.dropLast().last == destination { path.wrappedValue.removeLast() }
        else { path.wrappedValue.append(destination) }
    }

    private func showChat(_ chat: RoomChat) {
        openedChats[chat.id] = chat
        chatPath = [.chat(chat.id)]
        sheet = nil
        tab = .chats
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
        return agentExcerptDraft?.route == route && active == .chat(route.target.chatID) &&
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

private enum RoomWorkspaceDestination: Hashable {
    case chat(String)
    case contact(RoomContactRoute)
    case encryptedChats(RoomMatrixOwner)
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
                Button("Account", systemImage: "person.crop.circle", action: account)
                    .accessibilityIdentifier("room-account")
            }
            .accessibilityIdentifier("room-tab-more")
        }
    }
}

private enum RoomChatFilter: String, CaseIterable, Identifiable {
    case all = "All"
    case agents = "Agents"
    case people = "People"

    var id: Self { self }

    func includes(_ chat: RoomChat) -> Bool {
        switch self {
        case .all: true
        case .agents: chat.isRoomAgent
        case .people: !chat.isRoomAgent
        }
    }
}

private struct RoomChatList: View {
    let store: RoomStore
    let matrix: RoomMatrixTransport
    let compose: () -> Void
    let openEncryptedChats: (RoomMatrixOwner) -> Void

    @State private var search = ""
    @State private var filter: RoomChatFilter = .all
    @State private var showsArchived = false

    private var matrixContactOwner: RoomMatrixOwner? {
        guard let owner = store.matrixOwner, matrix.owner == owner, matrix.account != nil else { return nil }
        return owner
    }

    private var results: [RoomChat] {
        store.chats.filter { chat in
            showsArchived == (store.organization(of: chat)?.archived == true) &&
                filter.includes(chat) && (search.isEmpty ||
                chat.title.localizedStandardContains(search) || chat.summary.localizedStandardContains(search))
        }.sorted { first, second in
            let firstPinned = store.organization(of: first)?.pinned == true
            let secondPinned = store.organization(of: second)?.pinned == true
            if firstPinned != secondPinned { return firstPinned }
            let firstTime = first.time ?? .distantPast
            let secondTime = second.time ?? .distantPast
            if firstTime != secondTime { return firstTime > secondTime }
            return first.id < second.id
        }
    }

    var body: some View {
        List {
            if results.isEmpty {
                empty
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
            } else {
                ForEach(results, id: \.id) { chat in
                    chatRow(chat)
                }
            }
            if store.receivedChatCursor != nil {
                Button {
                    Task { await store.loadMoreReceivedChats() }
                } label: {
                    if store.loadingMoreReceivedChats { ProgressView() }
                    else { Label("More shared chats", systemImage: "arrow.down") }
                }
                .disabled(store.loadingMoreReceivedChats)
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("room-shared-chats-more")
            }
        }
        .roomList()
        .navigationTitle(LocalizedStringKey(showsArchived ? "Archived chats" : ""))
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, placement: .toolbar, prompt: "Search chats")
        .searchToolbarBehavior(.minimize)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { chatFilterMenu }
        }
        .refreshable { await store.refresh() }
        .onChange(of: store.accountSessionID) {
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
        let row = RoomChatRow(chat: chat, store: store, pinned: preference?.pinned == true, muted: preference?.muted == true)
        return NavigationLink(value: RoomWorkspaceDestination.chat(chat.id)) {
            row
        }
        .listRowBackground(Color.clear)
        .accessibilityIdentifier("room-chat-\(chat.id)")
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            if let preference, !store.organizationPending(for: chat) { pinChat(chat, preference: preference) }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if let preference, !store.organizationPending(for: chat) {
                archiveChat(chat, preference: preference)
                if store.canMute(chat) { muteChat(chat, preference: preference) }
            }
        }
        .contentShape(.contextMenuPreview, .rect(cornerRadius: 14))
        .contextMenu {
            let sessionID = store.accountSessionID
            if chat.unreadCount > 0 && store.canMarkRead(chat) {
                Button("Mark as read", systemImage: "envelope.open") {
                    Task { await store.markRead(chat, sessionID: sessionID) }
                }
                .accessibilityIdentifier("room-chat-mark-read")
            }
            if let preference, !store.organizationPending(for: chat) {
                pinChat(chat, preference: preference)
                archiveChat(chat, preference: preference)
                if store.canMute(chat) { muteChat(chat, preference: preference) }
            }
        } preview: {
            row.roomContextPreview()
        }
    }

    private func pinChat(_ chat: RoomChat, preference: RoomConversationPreference) -> some View {
        Button {
            Task { await store.organize(chat, field: .pinned, value: !preference.pinned) }
        } label: {
            Label(LocalizedStringKey(preference.pinned ? "Unpin" : "Pin"), systemImage: preference.pinned ? "pin.slash" : "pin")
        }
        .tint(RoomTheme.accent)
        .accessibilityIdentifier("room-chat-pin")
    }

    private func archiveChat(_ chat: RoomChat, preference: RoomConversationPreference) -> some View {
        Button {
            Task { await store.organize(chat, field: .archived, value: !preference.archived) }
        } label: {
            Label(LocalizedStringKey(preference.archived ? "Restore chat" : "Archive chat"), systemImage: preference.archived ? "tray.and.arrow.up" : "archivebox")
        }
        .tint(.secondary)
        .accessibilityIdentifier("room-chat-archive-action")
    }

    private func muteChat(_ chat: RoomChat, preference: RoomConversationPreference) -> some View {
        let muted = preference.muted == true
        return Button {
            Task { await store.organize(chat, field: .muted, value: !muted) }
        } label: {
            Label(LocalizedStringKey(muted ? "Unmute chat" : "Mute chat"), systemImage: muted ? "bell" : "bell.slash")
        }
        .tint(RoomTheme.accent)
        .accessibilityIdentifier("room-chat-mute")
    }

    @ViewBuilder
    private var empty: some View {
        if !search.isEmpty {
            ContentUnavailableView.search(text: search)
        } else if showsArchived {
            RoomEmptyView(title: "No archived chats", symbol: "archivebox", detail: "Archived conversations will appear here.")
        } else if store.busy && store.chats.isEmpty {
            RoomLoadingView(title: "Loading chats")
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

    var body: some View {
        HStack(alignment: .center, spacing: 13) {
            RoomAvatar(name: chat.title, kind: chat.avatarKind, content: store.avatar(for: chat), store: store)
            VStack(alignment: .leading, spacing: 5) {
                Text(chat.title)
                    .font(.headline)
                    .foregroundStyle(.primary)
                if !chat.summary.isEmpty {
                    Text(chat.summary)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 5) {
                if let time = chat.time {
                    Text(time.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)))
                        .font(.caption)
                        .foregroundStyle(chat.unreadCount > 0 ? RoomTheme.accent : .secondary)
                        .lineLimit(1)
                }
                if chat.unreadCount > 0 || pinned || muted {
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
                        if chat.unreadCount > 0 {
                            Circle()
                                .fill(RoomTheme.accent)
                                .frame(width: 8, height: 8)
                                .accessibilityLabel("Unread")
                        }
                    }
                }
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }
}

private struct RoomAgentList: View {
    let store: RoomStore
    let openChat: (RoomChat) -> Void
    let addSource: () -> Void

    @State private var search = ""
    @State private var filter = RoomAgentDirectoryFilter()
    @State private var agentToShare: RoomAgent?

    private var statuses: [String] {
        let available = store.agents.map(\.status).filter { !$0.isEmpty }
        return Set(available + [filter.status].compactMap { $0 }).sorted {
            statusTitle($0).localizedStandardCompare(statusTitle($1)) == .orderedAscending
        }
    }

    var body: some View {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let results = store.agents.filter { filter.includes($0, matching: query) }
        let mine = results.filter { !$0.isShared }
        let shared = results.filter(\.isShared)
        List {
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
                        detail: store.sources.isEmpty ? "Sign in to AgentRoom on your Mac with the same account to see your Agents here." : "Agents available to this device will appear here.",
                        actionTitle: store.sources.isEmpty ? "Pair a workspace" : nil,
                        action: addSource
                    )
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                }
            } else {
                if !mine.isEmpty { Section("My agents") { agentRows(mine, matching: query) } }
                if !shared.isEmpty { Section("Shared with me") { agentRows(shared, matching: query) } }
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
        .sheet(item: $agentToShare) { agent in RoomShareAgentView(store: store, agent: agent) }
        .onChange(of: store.accountSessionID) {
            agentToShare = nil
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
                        Text(statusTitle(status)).tag(Optional(status))
                            .accessibilityIdentifier("room-agent-status-\(status)")
                    }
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
        let scope = String(localized: String.LocalizationValue(filter.scope.rawValue))
        return [scope, filter.status.map(statusTitle)].compactMap { $0 }.formatted(.list(type: .and))
    }

    private func statusTitle(_ status: String) -> String {
        switch status {
        case "ready": String(localized: "Ready")
        case "unavailable": String(localized: "Unavailable")
        case "unknown": String(localized: "Unknown")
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

    private func agentRows(_ agents: [RoomAgent], matching query: String) -> some View {
        ForEach(agents) { agent in
            NavigationLink {
                RoomAgentDetailView(store: store, agent: agent, openChat: openChat)
            } label: {
                RoomDirectoryRow(name: agent.name, detail: agent.directoryDetail(matching: query),
                                 kind: .agent, status: statusTitle(agent.status), avatar: store.agentAvatar(agent.id), store: store)
            }
            .roomDirectoryListRow()
            .accessibilityIdentifier("room-agent-\(agent.id)")
            .contentShape(.contextMenuPreview, .rect(cornerRadius: 14))
            .contextMenu {
                if store.canShareAgent(agent) {
                    Button("Share Agent", systemImage: "square.and.arrow.up") { agentToShare = agent }
                        .accessibilityIdentifier("room-agent-row-share")
                }
            } preview: {
                RoomDirectoryRow(name: agent.name, detail: agent.summary, kind: .agent, status: statusTitle(agent.status))
                    .roomContextPreview()
            }
        }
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
        case share(String, URL, encrypted: Bool)

        var id: String {
            switch self {
            case .edit(let route, _): "edit-\(route.code)"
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
        let friend: RoomFriend?
        let canMessage: Bool
        let preference: RoomContactPreference?
        let agentNames: [String]

        func matches(_ query: String) -> Bool {
            query.isEmpty || ([name, id, preference?.alias ?? ""] + agentNames).contains {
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
            return Contact(id: id, name: name, friend: friend, canMessage: canMessage.contains(id), preference: store.contactPreferences?[id],
                           agentNames: shares.map(\.agent.name))
        }.sorted { lhs, rhs in
            let leftFavorite = lhs.preference?.favorite == true
            let rightFavorite = rhs.preference?.favorite == true
            if leftFavorite != rightFavorite { return leftFavorite }
            let order = lhs.name.localizedCompare(rhs.name)
            return order == .orderedSame ? lhs.id < rhs.id : order == .orderedAscending
        }
    }

    private func matrixContacts(matching query: String) -> [RoomMatrixRoom] {
        guard let owner = store.matrixOwner, matrix.owner == owner else { return [] }
        var shown = Set<String>()
        return matrix.rooms.filter { room in
            guard room.kind == .contact, let peer = room.peer,
                  query.isEmpty || room.title.localizedStandardContains(query) || peer.localizedStandardContains(query) else { return false }
            return shown.insert(peer).inserted
        }
    }

    var body: some View {
        let allContacts = contacts
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let encryptedContacts = filter.includesEncrypted ? matrixContacts(matching: query) : []
        let labels = Dictionary(allContacts.flatMap { $0.preference?.labels ?? [] }
            .map { (RoomContactPreference.labelKey($0), $0) }, uniquingKeysWith: { first, _ in first })
        let visible = allContacts.filter { filter.includes($0.preference) && $0.matches(query) }
        let hasArchived = allContacts.contains { $0.preference?.hidden == true }
        let setupOwner = store.matrixOwner.flatMap { owner in
            matrix.owner == owner && matrix.account == nil && !matrix.isBusy ? owner : nil
        }
        List {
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
                } else if !allContacts.isEmpty {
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
                if !visible.isEmpty {
                    Section("Contacts") {
                        ForEach(visible) { contact in
                            contactRow(contact)
                                .roomDirectoryListRow()
                                .contentShape(.contextMenuPreview, .rect(cornerRadius: 14))
                                .contextMenu {
                                    contactMenu(contact)
                                } preview: {
                                    RoomDirectoryRow(name: contact.name, detail: contact.id, kind: .person,
                                                     avatar: .init(personID: contact.id))
                                        .roomContextPreview()
                                }
                        }
                    }
                }
                if !encryptedContacts.isEmpty, let owner = store.matrixOwner {
                    Section("Encrypted contacts") {
                        ForEach(encryptedContacts) { contact in
                            NavigationLink {
                                RoomMatrixContactView(matrix: matrix, owner: owner, room: contact)
                            } label: {
                                HStack(spacing: 10) {
                                    RoomMatrixAvatarView(matrix: matrix, owner: owner, room: contact, size: 32)
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(contact.title).font(.subheadline.weight(.semibold))
                                        if let peer = contact.peer {
                                            Text(peer).font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                }
                            }
                            .roomDirectoryListRow()
                            .accessibilityIdentifier("room-friend-matrix-\(contact.id)")
                            .contentShape(.contextMenuPreview, .rect(cornerRadius: 14))
                            .contextMenu {
                                if let peer = contact.peer {
                                    Button("Share contact", systemImage: "square.and.arrow.up") {
                                        shareMatrixContact(contact, peer: peer, owner: owner)
                                    }
                                    .accessibilityIdentifier("room-matrix-contact-share-action")
                                }
                            } preview: {
                                RoomDirectoryRow(name: contact.title, detail: contact.peer ?? "", kind: .person)
                                    .roomContextPreview()
                            }
                        }
                    }
                }
            }
            if filter.scope == .all && query.isEmpty && (hasArchived || filter.showHidden)
                && (!visible.isEmpty || !encryptedContacts.isEmpty) {
                Button {
                    filter.showHidden.toggle()
                } label: {
                    Label(LocalizedStringKey(filter.showHidden ? "Hide archived contacts" : "Show archived contacts"),
                          systemImage: "archivebox")
                }
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("room-contacts-archive")
            }
            if filter.includesEncrypted, query.isEmpty, let owner = setupOwner {
                Section {
                    NavigationLink {
                        RoomMatrixAccountView(store: store, matrix: matrix, owner: owner)
                    } label: {
                        Label("Connect encrypted contacts", systemImage: "lock")
                    }
                    .accessibilityIdentifier("room-friends-connect-matrix")
                }
                .listRowBackground(RoomTheme.surface)
            }
            RoomReceivedAgentListControls(store: store)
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
        .onChange(of: filter.scope) { _, scope in
            if scope == .encrypted {
                filter.label = nil
                filter.showHidden = false
            }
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
            if filter.scope != .encrypted {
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
                    Toggle("Show hidden contacts", isOn: $filter.showHidden)
                        .accessibilityIdentifier("room-show-hidden-contacts")
                }
            }
            if active {
                Button("Clear filters", systemImage: "xmark.circle") { filter = RoomContactDirectoryFilter() }
                    .accessibilityIdentifier("room-contact-filter-reset")
            }
        }
        .accessibilityIdentifier("room-contact-filter")
    }

    @ViewBuilder
    private func contactRow(_ contact: Contact) -> some View {
        let route = RoomContactRoute(code: contact.id, sessionID: store.accountSessionID)
        let alias = contact.preference.flatMap { $0.alias.isEmpty ? nil : $0.alias }
        let caption = alias ?? contact.friend?.summary ?? contact.id
        let favorite = contact.preference?.favorite == true
        let hidden = contact.preference?.hidden == true ? String(localized: "Hidden contact") : ""
        if contact.canMessage {
            HStack(spacing: 8) {
                Button {
                    Task {
                        if let chat = await store.openContactMessage(route), store.accountSessionID == route.sessionID {
                            openChat(chat)
                        }
                    }
                } label: {
                    RoomDirectoryRow(name: contact.name, detail: caption, kind: .person, status: hidden, favorite: favorite, avatar: .init(personID: contact.id))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("room-friend-\(contact.id)")
                Button { openContact(route) } label: {
                    Image(systemName: "info.circle")
                        .font(.body)
                        .foregroundStyle(RoomTheme.accent)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Contact details for \(contact.name)")
                .accessibilityIdentifier("room-agent-owner-\(contact.id)")
            }
        } else {
            NavigationLink(value: RoomWorkspaceDestination.contact(route)) {
                RoomDirectoryRow(name: contact.name, detail: caption, kind: .person,
                                 status: hidden.isEmpty && contact.friend == nil ? String(localized: "Shared Agents") : hidden,
                                 favorite: favorite, avatar: .init(personID: contact.id))
            }
            .accessibilityIdentifier("room-agent-owner-\(contact.id)")
        }
    }

    @ViewBuilder
    private func contactMenu(_ contact: Contact) -> some View {
        let route = RoomContactRoute(code: contact.id, sessionID: store.accountSessionID)
        let preference = store.contactPreferences?[contact.id] ?? RoomContactPreference(code: contact.id)
        if let chat = store.chats.first(where: { $0.kind == .friend && $0.id == contact.id && $0.unreadCount > 0 }) {
            Button("Mark as read", systemImage: "envelope.open") {
                Task { await store.markRead(chat, sessionID: route.sessionID) }
            }
            .accessibilityIdentifier("room-contact-mark-read")
        }
        if store.contactPreferences != nil {
            Button("Edit tags", systemImage: "tag") { sheet = .edit(route, preference) }
                .accessibilityIdentifier("room-contact-tags-action")
            Button {
                var updated = preference
                updated.favorite.toggle()
                updatePreference(updated, route: route)
            } label: {
                Label(LocalizedStringKey(preference.favorite ? "Unpin contact" : "Pin contact"),
                      systemImage: preference.favorite ? "pin.slash" : "pin")
            }
            .accessibilityIdentifier("room-contact-pin-action")
            Button {
                var updated = preference
                updated.hidden.toggle()
                updatePreference(updated, route: route)
            } label: {
                Label(LocalizedStringKey(preference.hidden ? "Restore contact" : "Archive contact"),
                      systemImage: preference.hidden ? "tray.and.arrow.up" : "archivebox")
            }
            .accessibilityIdentifier("room-contact-archive-action")
        }
        if let url = store.contactShareURL(route) {
            Button("Share contact", systemImage: "square.and.arrow.up") { sheet = .share(contact.name, url, encrypted: false) }
                .accessibilityIdentifier("room-contact-share-action")
        }
        if let version = store.removableFriendVersion(route) {
            Button("Remove friend", systemImage: "person.crop.circle.badge.minus", role: .destructive) {
                removing = Removal(route: route, version: version)
            }
            .accessibilityIdentifier("room-contact-remove-action")
        }
    }

    private func shareMatrixContact(_ contact: RoomMatrixRoom, peer: String, owner: RoomMatrixOwner) {
        let componentCharacters = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        guard store.matrixOwner == owner, matrix.owner == owner,
              matrix.rooms.contains(where: { $0.id == contact.id && $0.peer == peer && $0.contactGeneration == contact.contactGeneration }),
              let encoded = peer.addingPercentEncoding(withAllowedCharacters: componentCharacters),
              let url = URL(string: "https://matrix.to/#/" + encoded) else { return }
        sheet = .share(contact.title, url, encrypted: true)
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

private struct RoomDirectoryRow: View {
    let name: String
    let detail: String
    let kind: RoomAvatar.Kind
    var status = ""
    var favorite = false
    var avatar = RoomAvatarContent()
    var store: RoomStore? = nil

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        HStack(spacing: 10) {
            RoomAvatar(name: name, kind: kind, size: 32, content: avatar, store: store)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Text(name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    if favorite {
                        Image(systemName: "star.fill")
                            .font(.caption2)
                            .foregroundStyle(RoomTheme.accent)
                            .accessibilityLabel("Favorite contact")
                    }
                }
                if !detail.isEmpty {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                }
                if dynamicTypeSize.isAccessibilitySize && !status.isEmpty { statusText }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !dynamicTypeSize.isAccessibilitySize && !status.isEmpty {
                statusText
                    .lineLimit(1)
                    .frame(maxWidth: 112, alignment: .trailing)
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
        .frame(minHeight: 44)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private var statusText: some View {
        Text(status)
            .font(.caption)
            .foregroundStyle(.secondary)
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
            Group {
                if let systemImage {
                    Label(title, systemImage: systemImage)
                } else {
                    Text(title)
                }
            }
            .font(.headline)
            .frame(minHeight: 34)
            .padding(.horizontal, 9)
        }
        .roomProminentButtonStyle()
    }
}

enum RoomTheme {
    static let page = adaptive(light: 0xF7F8F5, dark: 0x111613)
    static let surface = adaptive(light: 0xFFFFFF, dark: 0x1B241E)
    static let secondarySurface = adaptive(light: 0xEBEFEA, dark: 0x253029)
    static let avatarSurface = adaptive(light: 0xE3EDE4, dark: 0x22352A)
    static let accent = adaptive(light: 0x236644, dark: 0xA7D8B7)
    static let primaryButtonTint = adaptive(light: 0x236644, dark: 0x2D6749)
    static let actionFill = adaptive(light: 0x216043, dark: 0xA5D3B0)
    static let onAccent = adaptive(light: 0xFFFFFF, dark: 0x14251B)
    static let outgoing = adaptive(light: 0xDCEBDF, dark: 0x284638)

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
    fileprivate func roomContextPreview() -> some View {
        padding(16)
            .frame(width: 300, alignment: .leading)
            .background(RoomTheme.surface, in: .rect(cornerRadius: 14))
    }

    fileprivate func roomDirectoryListRow() -> some View {
        listRowInsets(EdgeInsets(top: 2, leading: 16, bottom: 2, trailing: 16))
            .listRowBackground(Color.clear)
    }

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
