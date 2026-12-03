import SwiftUI
import UIKit

struct RoomRootView: View {
    let store: RoomStore

    @Environment(\.scenePhase) private var scenePhase
    @State private var tab: RoomTab = .chats
    @State private var sheet: RoomSheet?
    @State private var chatPath: [RoomWorkspaceDestination] = []
    @State private var approvalPath: [RoomApproval] = []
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
            approvalPath.removeAll()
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
        TabView(selection: $tab) {
            Tab("Chats", systemImage: "bubble.left.and.bubble.right", value: RoomTab.chats) {
                NavigationStack(path: $chatPath) {
                    RoomChatList(store: store, matrix: matrix) {
                        sheet = .compose
                    }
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
                    RoomAgentList(store: store, openChat: showChat) {
                        sheet = .source
                    }
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) {
                            Button("Open an Agent link", systemImage: "link.badge.plus") { sheet = .sharedCard(nil) }
                        }
                        RoomHeaderActions(account: { sheet = .account })
                    }
                }
            }
            Tab("Inbox", systemImage: "tray", value: RoomTab.inbox) {
                NavigationStack(path: $approvalPath) {
                    RoomApprovalList(store: store, now: now, openChat: showChat) {
                        friendPath.removeAll()
                        tab = .friends
                    }
                        .toolbar {
                            RoomHeaderActions(account: { sheet = .account })
                        }
                        .navigationDestination(for: RoomApproval.self) { approval in
                            RoomApprovalView(store: store, initialApproval: approval, openChat: showChat)
                        }
                }
            }
            .badge(store.approvals.filter(\.isRoomPending).count + store.pendingReceivedAgentCount(at: now))
            Tab("Friends", systemImage: "person.2", value: RoomTab.friends) {
                NavigationStack(path: $friendPath) {
                    RoomFriendsList(store: store, matrix: matrix, openChat: showChat, addFriend: { sheet = .addFriend }, showQR: { sheet = .friendCode })
                        .toolbar {
                            RoomHeaderActions(scan: { sheet = .scan }, account: { sheet = .account })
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
                RoomAccountView(store: store, matrix: matrix)
            case .addFriend:
                RoomAddFriendView(store: store)
            case .scan:
                RoomAddFriendView(store: store, opensScanner: true)
            case .friendCode:
                RoomFriendCodeView(store: store) { sheet = nil }
            case .incomingInvite(let invite):
                RoomIncomingInviteView(store: store, invite: invite)
            case .source:
                RoomSourceView(store: store)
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
                RoomChatView(store: store, chat: chat, isActiveChat: isActive,
                             allowReadObservation: isActive && sheet == nil && store.errorMessage == nil,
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
                    .toolbar {
                        if chat.kind == .friend, store.contactProfile(for: contact)?.relationship.canMessage == true {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button("Contact details", systemImage: "person.crop.circle") {
                                    guard tab == owner, path.wrappedValue.last == destination,
                                          store.contactProfile(for: contact)?.relationship.canMessage == true else { return }
                                    follow(.contact(contact), in: path)
                                }
                                .accessibilityIdentifier("room-chat-contact")
                            }
                        }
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
            approvalPath = [approval]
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
    var scan: (() -> Void)?
    let account: () -> Void

    var body: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            if let scan {
                Button("Scan", systemImage: "qrcode.viewfinder", action: scan)
                    .accessibilityIdentifier("room-scan")
            }
            Button("Account", systemImage: "person.crop.circle", action: account)
                .accessibilityIdentifier("room-account")
            if let compose {
                Button("New chat", systemImage: "square.and.pencil", action: compose)
                    .accessibilityIdentifier("room-compose")
            }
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

    @State private var search = ""
    @State private var filter: RoomChatFilter = .all
    @State private var showsArchived = false

    private var hasArchivedChats: Bool {
        store.hasArchivedConversations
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
            if let owner = store.matrixOwner, matrix.owner == owner, matrix.account != nil {
                NavigationLink {
                    RoomMatrixRoomList(matrix: matrix, owner: owner, store: store)
                } label: {
                    Label("Encrypted chats", systemImage: "lock")
                }
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("room-matrix-chats")
            }
            if hasArchivedChats || showsArchived {
                Button {
                    showsArchived.toggle()
                    filter = .all
                    search = ""
                } label: {
                    Label(LocalizedStringKey(showsArchived ? "All chats" : "Archived chats"), systemImage: showsArchived ? "tray" : "archivebox")
                }
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("room-chat-archive")
            }
            if !store.chats.isEmpty {
                Picker("Chat type", selection: $filter) {
                    ForEach(RoomChatFilter.allCases) { option in
                        Text(LocalizedStringKey(option.rawValue)).tag(option)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.vertical, 6)
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("room-chat-filter")
            }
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
        .navigationTitle(LocalizedStringKey(showsArchived ? "Archived chats" : "Chats"))
        .searchable(text: $search, prompt: "Search chats")
        .refreshable { await store.refresh() }
        .accessibilityIdentifier("room-chat-list")
    }

    private func chatRow(_ chat: RoomChat) -> some View {
        let preference = store.organization(of: chat)
        return NavigationLink(value: RoomWorkspaceDestination.chat(chat.id)) {
            RoomChatRow(chat: chat, pinned: preference?.pinned == true, muted: preference?.muted == true)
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
        .contextMenu {
            if let preference, !store.organizationPending(for: chat) {
                pinChat(chat, preference: preference)
                archiveChat(chat, preference: preference)
                if store.canMute(chat) { muteChat(chat, preference: preference) }
            }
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
    var pinned = false
    var muted = false

    var body: some View {
        HStack(alignment: .center, spacing: 13) {
            RoomAvatar(name: chat.title, kind: chat.avatarKind)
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

    private var results: [RoomAgent] {
        guard !search.isEmpty else { return store.agents }
        return store.agents.filter { agent in
            agent.name.localizedStandardContains(search) || agent.source.localizedStandardContains(search) ||
                agent.summary.localizedStandardContains(search)
        }
    }

    var body: some View {
        List {
            if results.isEmpty {
                if !search.isEmpty {
                    ContentUnavailableView.search(text: search)
                        .listRowBackground(Color.clear)
                } else if store.busy {
                    RoomLoadingView(title: "Loading Agents")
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
                if results.contains(where: { !$0.isShared }) {
                    Section("My agents") { agentRows(results.filter { !$0.isShared }) }
                }
                if results.contains(where: \.isShared) {
                    Section("Shared with me") { agentRows(results.filter(\.isShared)) }
                }
            }
        }
        .roomList()
        .navigationTitle("Agents")
        .searchable(text: $search, prompt: "Search Agents")
        .refreshable { await store.refresh() }
        .accessibilityIdentifier("room-agent-list")
    }
    private func agentRows(_ agents: [RoomAgent]) -> some View {
        ForEach(agents) { agent in
            NavigationLink {
                RoomAgentDetailView(store: store, agent: agent, openChat: openChat)
            } label: {
                RoomIdentityRow(name: agent.name, detail: agent.summary, kind: .agent, status: agent.status)
            }
            .listRowBackground(Color.clear)
            .accessibilityIdentifier("room-agent-\(agent.id)")
        }
    }

}

private struct RoomApprovalList: View {
    let store: RoomStore
    let now: Date
    let openChat: (RoomChat) -> Void
    let showAgentInvitations: () -> Void

    var body: some View {
        List {
            let pending = store.approvals.filter(\.isRoomPending)
            let resolved = store.approvals.filter { !$0.isRoomPending }
            let receivedCount = store.pendingReceivedAgentCount(at: now)
            let hasInvitations = receivedCount > 0 || store.receivedAgentInvitationCursor != nil || store.receivedAgentInvitationError != nil
            if pending.isEmpty && !hasInvitations {
                if store.busy && resolved.isEmpty {
                    RoomLoadingView(title: "Loading requests")
                        .listRowBackground(Color.clear)
                } else {
                    RoomEmptyView(
                        title: "You're all caught up",
                        symbol: "checkmark.circle",
                        detail: "Agent approvals and friend requests appear here."
                    )
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                }
            } else {
                Section("Needs your attention") {
                    if hasInvitations {
                        Button(action: showAgentInvitations) {
                            HStack {
                                Label("Agent invitations", systemImage: "sparkles")
                                Spacer()
                                if receivedCount > 0 {
                                    Text(receivedCount.formatted())
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                        .listRowBackground(Color.clear)
                        .accessibilityIdentifier("room-received-agent-inbox")
                    }
                    approvalRows(pending)
                }
            }
            if store.sentAgentRequestsRevision != nil {
                NavigationLink {
                    RoomSentAgentRequestsView(store: store, sessionID: store.accountSessionID, openChat: openChat)
                        .id(store.accountSessionID)
                } label: {
                    Label("Sent Agent requests", systemImage: "paperplane")
                }
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("room-sent-agent-requests")
            }
            if !resolved.isEmpty {
                Section("History") {
                    approvalRows(resolved)
                }
            }
        }
        .roomList()
        .navigationTitle("Inbox")
        .refreshable { await store.refresh() }
        .accessibilityIdentifier("room-approval-list")
    }

    private func approvalRows(_ approvals: [RoomApproval]) -> some View {
        ForEach(approvals, id: \.id) { approval in
            NavigationLink(value: approval) {
                RoomIdentityRow(
                    name: approval.displayTitle,
                    detail: approval.summary,
                    kind: .inbox,
                    status: approval.isRoomPending ? nil : approval.roomStateTitle
                )
            }
            .listRowBackground(Color.clear)
            .accessibilityIdentifier("room-approval-\(approval.id)")
        }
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
    let addFriend: () -> Void
    let showQR: () -> Void

    @State private var search = ""
    @State private var showHidden = false
    @State private var selectedLabel: String?

    private struct Contact: Identifiable {
        let id: String
        let name: String
        let friend: RoomFriend?
        let preference: RoomContactPreference?
    }

    private var contacts: [Contact] {
        let friends = Dictionary((store.acceptedFriends + store.friends).map { ($0.id, $0) },
                                 uniquingKeysWith: { current, _ in current })
        let invitations = Dictionary(grouping: store.receivedAgentInvitations, by: \.owner.code)
        return Set(friends.keys).union(invitations.keys).compactMap { id in
            let friend = friends[id]
            let shares = invitations[id] ?? []
            guard let name = friend?.name ?? shares.first?.owner.name else { return nil }
            let preference = store.contactPreferences?[id]
            let alias = preference?.alias.isEmpty == false ? preference?.alias : nil
            guard search.isEmpty || name.localizedStandardContains(search) || alias?.localizedStandardContains(search) == true ||
                    id.localizedStandardContains(search) ||
                    shares.contains(where: { $0.agent.name.localizedStandardContains(search) }) else { return nil }
            return Contact(id: id, name: name, friend: friend, preference: preference)
        }.sorted { lhs, rhs in
            let leftFavorite = lhs.preference?.favorite == true
            let rightFavorite = rhs.preference?.favorite == true
            if leftFavorite != rightFavorite { return leftFavorite }
            let order = lhs.name.localizedCompare(rhs.name)
            return order == .orderedSame ? lhs.id < rhs.id : order == .orderedAscending
        }
    }

    private var matrixContacts: [RoomMatrixRoom] {
        guard let owner = store.matrixOwner, matrix.owner == owner else { return [] }
        var shown = Set<String>()
        return matrix.rooms.filter { room in
            guard room.kind == .contact, let peer = room.peer,
                  search.isEmpty || room.title.localizedStandardContains(search) || peer.localizedStandardContains(search) else { return false }
            return shown.insert(peer).inserted
        }
    }

    var body: some View {
        let allContacts = contacts
        let encryptedContacts = matrixContacts
        let labels = Dictionary(allContacts.flatMap { $0.preference?.labels ?? [] }
            .map { (RoomContactPreference.labelKey($0), $0) }, uniquingKeysWith: { first, _ in first })
        let label = selectedLabel.flatMap { labels[$0] == nil ? nil : $0 }
        let hasHidden = allContacts.contains { $0.preference?.hidden == true }
        let visible = allContacts.filter { contact in
            (showHidden || contact.preference?.hidden != true) && (label.map { key in
                contact.preference?.labels.contains { RoomContactPreference.labelKey($0) == key } == true
            } ?? true)
        }
        List {
            Section {
                Button(action: addFriend) {
                    Label("Add a friend", systemImage: "person.badge.plus")
                }
                .accessibilityIdentifier("room-add-friend")
                Button(action: showQR) {
                    Label("My friend code", systemImage: "qrcode")
                }
                .accessibilityIdentifier("room-my-qr")
            }
            .listRowBackground(RoomTheme.surface)
            if !labels.isEmpty || hasHidden {
                Section {
                    if !labels.isEmpty {
                        Menu {
                            Button("All contacts") { selectedLabel = nil }
                            ForEach(labels.keys.sorted(), id: \.self) { key in
                                Button(labels[key] ?? key) { selectedLabel = key }
                            }
                        } label: {
                            Label(label.flatMap { labels[$0] } ?? String(localized: "Contact tags"), systemImage: "tag")
                        }
                        .accessibilityIdentifier("room-contact-tag-filter")
                    }
                    if hasHidden {
                        Toggle("Show hidden contacts", isOn: $showHidden)
                            .accessibilityIdentifier("room-show-hidden-contacts")
                    }
                }
                .listRowBackground(RoomTheme.surface)
            }
            if visible.isEmpty && (label != nil || encryptedContacts.isEmpty) {
                if !allContacts.isEmpty {
                    RoomEmptyView(title: "No matching contacts", symbol: "person.crop.circle.badge.questionmark",
                                  detail: "Change the tag or show hidden contacts.")
                        .listRowBackground(Color.clear)
                } else if !search.isEmpty {
                    ContentUnavailableView.search(text: search)
                        .listRowBackground(Color.clear)
                } else if store.busy || store.receivedAgentInvitationLoad != nil {
                    RoomLoadingView(title: "Loading friends")
                        .listRowBackground(Color.clear)
                } else {
                    RoomEmptyView(title: "Find your people", symbol: "person.2", detail: "Add friends with a code or invite link.")
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
            } else {
                Section("Contacts") {
                    ForEach(visible) { contact in
                        contactRow(contact)
                            .listRowBackground(Color.clear)
                    }
                    if label == nil, let owner = store.matrixOwner, matrix.owner == owner {
                        ForEach(encryptedContacts) { contact in
                            NavigationLink {
                                RoomMatrixContactView(matrix: matrix, owner: owner, room: contact)
                            } label: {
                                RoomIdentityRow(name: contact.title, detail: contact.peer ?? "", kind: .person)
                            }
                            .listRowBackground(Color.clear)
                            .accessibilityIdentifier("room-friend-matrix-\(contact.id)")
                        }
                    }
                }
            }
            if let owner = store.matrixOwner, owner == matrix.owner, matrix.account == nil, !matrix.isBusy {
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
        .navigationTitle("Friends")
        .searchable(text: $search, prompt: "Search contacts or Agents")
        .refreshable {
            await store.refreshReceivedAgents()
            await store.refresh()
        }
        .onChange(of: store.accountSessionID) {
            showHidden = false
            selectedLabel = nil
            search = ""
        }
        .accessibilityIdentifier("room-friend-list")
    }

    @ViewBuilder
    private func contactRow(_ contact: Contact) -> some View {
        let route = RoomContactRoute(code: contact.id, sessionID: store.accountSessionID)
        let alias = contact.preference.flatMap { $0.alias.isEmpty ? nil : $0.alias }
        let caption = alias.map { String(localized: "Private alias: \($0)") } ?? contact.id
        if let friend = contact.friend {
            HStack(spacing: 8) {
                Button {
                    Task {
                        if let chat = await store.openContactMessage(route), store.accountSessionID == route.sessionID {
                            openChat(chat)
                        }
                    }
                } label: {
                    RoomIdentityRow(name: contact.name, detail: alias == nil ? friend.summary : caption, kind: .person)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("room-friend-\(friend.id)")
                NavigationLink(value: RoomWorkspaceDestination.contact(route)) {
                    Image(systemName: "person.crop.circle")
                        .foregroundStyle(RoomTheme.accent)
                        .frame(width: 44, height: 44)
                        .background(RoomTheme.avatarSurface, in: .circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Contact details for \(contact.name)")
                .accessibilityIdentifier("room-agent-owner-\(contact.id)")
            }
        } else {
            NavigationLink(value: RoomWorkspaceDestination.contact(route)) {
                RoomIdentityRow(name: contact.name, detail: caption, kind: .person, status: String(localized: "Shared Agents"))
            }
            .accessibilityIdentifier("room-agent-owner-\(contact.id)")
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
                                RoomIdentityRow(name: friend.name, detail: friend.summary, kind: .person)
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
                                    RoomIdentityRow(name: agent.name, detail: agent.summary, kind: .agent, status: agent.status)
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

struct RoomIdentityRow: View {
    let name: String
    let detail: String
    let kind: RoomAvatar.Kind
    var status: String? = nil

    var body: some View {
        HStack(spacing: 13) {
            RoomAvatar(name: name, kind: kind)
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

struct RoomAvatar: View {
    enum Kind { case person, agent, group, inbox }

    let name: String
    let kind: Kind
    var size: CGFloat = 47

    var body: some View {
        ZStack {
            Circle().fill(kind == .inbox ? RoomTheme.secondarySurface : RoomTheme.avatarSurface)
            switch kind {
            case .person:
                Text(initials)
                    .font(.system(size: size * 0.35, weight: .semibold, design: .rounded))
                    .foregroundStyle(RoomTheme.accent)
            case .agent:
                if name.localizedStandardContains("Roo"), let image = UIImage(named: "Roomie") {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                } else {
                    Image(systemName: "sparkle")
                        .font(.system(size: size * 0.42, weight: .medium))
                        .foregroundStyle(RoomTheme.accent)
                }
            case .group:
                Image(systemName: "person.2.fill")
                    .font(.system(size: size * 0.34, weight: .medium))
                    .foregroundStyle(RoomTheme.accent)
            case .inbox:
                Image(systemName: "tray")
                    .font(.system(size: size * 0.38, weight: .medium))
                    .foregroundStyle(.secondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(.circle)
        .accessibilityHidden(true)
    }

    private var initials: String {
        let words = name.split(whereSeparator: \.isWhitespace)
        if words.count > 1 {
            return words.prefix(2).compactMap(\.first).map(String.init).joined().uppercased()
        }
        let letters = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(2))
        return letters.isEmpty ? "?" : letters.uppercased()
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
