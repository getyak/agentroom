import SwiftUI
import UIKit

struct RoomChatView: View {
    let store: RoomStore
    let chat: RoomChat
    @Binding var draft: String

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var sending = false
    @State private var nearBottom = true
    @State private var attemptedLoad = false
    @State private var groupTarget: String?
    @State private var showsGroupRoster = false

    private var groupDetail: FriendGroupDetail? { store.groupDetails[chat.id] }

    private var messages: [RoomMessage] {
        store.messages[chat.id] ?? []
    }

    private var pending: [RoomApproval] {
        store.approvals.filter { $0.threadId == chat.id && $0.isRoomPending }
    }

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                LazyVStack(spacing: 10) {
                    if messages.isEmpty && pending.isEmpty {
                        emptyChat
                    }
                    ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
                        messageRow(message, previous: index > 0 ? messages[index - 1] : nil)
                    }
                    ForEach(pending, id: \.id) { approval in
                        NavigationLink {
                            RoomApprovalView(store: store, initialApproval: approval)
                        } label: {
                            RoomIdentityRow(name: approval.title, detail: String(localized: "Review request"), kind: .inbox)
                                .padding(12)
                                .background(RoomTheme.surface, in: .rect(cornerRadius: 20))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("room-chat-approval-\(approval.id)")
                    }
                    Color.clear.frame(height: 1)
                        .id("timeline-bottom")
                        .onScrollVisibilityChange(threshold: 0.5) { nearBottom = $0 }
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 17)
                .padding(.vertical, 16)
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: messages.last?.id) { _, _ in
                if nearBottom || messages.last?.isMine == true {
                    withAnimation(reduceMotion ? nil : .snappy) { scroll.scrollTo("timeline-bottom", anchor: .bottom) }
                }
            }
            .accessibilityIdentifier("room-chat-detail")
            .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        }
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle(chat.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarVisibility(.hidden, for: .tabBar)
        .toolbar {
            if groupDetail != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Group members", systemImage: "person.2") { showsGroupRoster = true }
                        .accessibilityIdentifier("room-group-roster-button")
                }
            }
        }
        .sheet(isPresented: $showsGroupRoster) {
            if let groupDetail { RoomGroupRoster(detail: groupDetail) }
        }
        .refreshable { await store.loadMessages(chat: chat) }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await store.loadMessages(chat: chat)
            attemptedLoad = true
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(3))
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                await store.loadMessages(chat: chat)
            }
        }
    }

    private var emptyChat: some View {
        VStack(spacing: 11) {
            RoomAvatar(name: chat.title, kind: chat.avatarKind, size: 64)
            Text(chat.title)
                .font(.title3.weight(.semibold))
            if store.messages[chat.id] == nil {
                if attemptedLoad {
                    Text("Messages unavailable. Pull down to try again.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                } else {
                    ProgressView()
                        .accessibilityLabel("Loading messages")
                }
            } else {
                Text("Send a message to get started.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 36)
    }

    @ViewBuilder
    private func messageRow(_ message: RoomMessage, previous: RoomMessage?) -> some View {
        let startsGroup = previous?.isMine != message.isMine || previous?.sender != message.sender ||
            previous?.senderId != message.senderId || previous?.isAgent != message.isAgent
        if let time = message.time,
           previous?.time.map({ !Calendar.current.isDate($0, inSameDayAs: time) }) ?? true {
            Text(time, style: .date)
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 9)
        }
        RoomMessageBubble(message: message, showsSender: startsGroup && !message.isMine)
            .accessibilityIdentifier("room-message-\(message.id)")
    }

    private var composer: some View {
        VStack(spacing: 2) {
            if let groupDetail {
                RoomGroupAgentPicker(detail: groupDetail, target: $groupTarget)
                    .disabled(sending)
            }
            messageComposer
        }
    }

    private var messageComposer: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField("Message", text: $draft, axis: .vertical)
                .font(.body)
                .lineLimit(1...6)
                .padding(.leading, 14)
                .padding(.vertical, 10)
                .frame(minHeight: 46)
                .accessibilityIdentifier("room-message-composer")
            Button(action: send) {
                Group {
                    if sending {
                        ProgressView()
                            .tint(RoomTheme.onAccent)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.body.weight(.semibold))
                    }
                }
                .frame(width: 44, height: 44)
                .foregroundStyle(RoomTheme.onAccent)
                .background(RoomTheme.actionFill, in: .circle)
                .opacity(canSend || sending ? 1 : 0.38)
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel("Send")
            .accessibilityIdentifier("room-message-send")
        }
        .padding(5)
        .roomComposerSurface()
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    private var canSend: Bool {
        let targetAvailable = groupTarget.map { store.canTargetGroupAgent($0, in: chat.id) } ?? true
        return !sending && targetAvailable && store.messages[chat.id] != nil &&
            !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func send() {
        guard canSend else { return }
        sending = true
        let outgoing = draft
        let target = groupTarget
        Task {
            let sent = await store.sendMessage(chat: chat, text: outgoing, targetGroupAgentId: target)
            if sent {
                if draft == outgoing { draft = "" }
                if groupTarget == target { groupTarget = nil }
            }
            sending = false
        }
    }
}

private struct RoomMessageBubble: View {
    let message: RoomMessage
    let showsSender: Bool

    @ScaledMetric(relativeTo: .body) private var oppositeInset = 39

    var body: some View {
        HStack {
            if message.isMine { Spacer(minLength: min(oppositeInset, 76)) }
            VStack(alignment: .leading, spacing: 4) {
                if showsSender, !message.sender.isEmpty {
                    if message.isAgent {
                        Label(message.sender, systemImage: "sparkle")
                            .accessibilityLabel("\(message.sender), Agent")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(RoomTheme.accent)
                            .padding(.leading, 3)
                    } else {
                        Text(message.sender)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.leading, 3)
                    }
                }
                if let target = message.targetAgentName {
                    Label(target, systemImage: "at")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(RoomTheme.accent)
                        .accessibilityLabel("Sent to \(target)")
                }
                rendered
                    .font(.body)
                    .multilineTextAlignment(.leading)
                    .textSelection(.enabled)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .background(message.isMine ? RoomTheme.outgoing : RoomTheme.surface, in: .rect(cornerRadius: 17))
                    .contextMenu {
                        Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text }
                        if let time = message.time {
                            Text(time.formatted(date: .abbreviated, time: .shortened))
                        }
                    }
                if let job = message.agentJobState {
                    groupJobLabel(job)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityHint(message.time?.formatted(date: .omitted, time: .shortened) ?? "")
            if !message.isMine { Spacer(minLength: min(oppositeInset, 76)) }
        }
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private func groupJobLabel(_ state: String) -> some View {
        switch state {
        case "queued":
            Text("Agent queued").font(.caption).foregroundStyle(.secondary)
        case "running":
            Text("Agent working").font(.caption).foregroundStyle(.secondary)
        case "failed":
            Text("Agent did not respond").font(.caption).foregroundStyle(.secondary)
        default:
            EmptyView()
        }
    }

    private var rendered: Text {
        let hasMarkdown = message.text.contains(where: { "*_[".contains($0) }) || message.text.utf8.contains(96)
        guard hasMarkdown,
              let markdown = try? AttributedString(
                markdown: message.text,
                options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
              ) else { return Text(message.text) }
        return Text(markdown)
    }
}

private extension View {
    @ViewBuilder
    func roomComposerSurface() -> some View {
        if #available(iOS 26, *) {
            glassEffect(.regular, in: .capsule)
        } else {
            background(.regularMaterial, in: .capsule)
        }
    }
}

struct RoomAgentDetailView: View {
    let store: RoomStore
    let agent: RoomAgent
    let openChat: (RoomChat) -> Void

    @State private var sheet: Sheet?
    @State private var opening = false

    private enum Sheet: String, Identifiable {
        case share
        case manage

        var id: String { rawValue }
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                VStack(spacing: 10) {
                    RoomAvatar(name: agent.name, kind: .agent, size: 78)
                    Text(agent.name)
                        .font(.title.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)
                    if !agent.summary.isEmpty {
                        Text(agent.summary)
                            .multilineTextAlignment(.center)
                            .foregroundStyle(.secondary)
                    }
                }
                if !agent.source.isEmpty || !agent.status.isEmpty {
                    VStack(spacing: 0) {
                        if !agent.source.isEmpty {
                            RoomInfoRow(label: "Workspace", value: agent.source)
                        }
                        if !agent.source.isEmpty && !agent.status.isEmpty {
                            Divider().padding(.horizontal, 16)
                        }
                        if !agent.status.isEmpty {
                            RoomInfoRow(label: "Status", value: agent.status)
                        }
                    }
                    .background(RoomTheme.surface, in: .rect(cornerRadius: 20))
                }
                VStack(spacing: 13) {
                    RoomPrimaryButton(title: "Message", systemImage: "bubble.left") { startChat() }
                        .disabled(opening)
                        .accessibilityIdentifier("room-open-agent-chat")
                    if !agent.isShared {
                        Button("Share Agent", systemImage: "square.and.arrow.up") { sheet = .share }
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("room-share-agent")
                        Button("Manage sharing", systemImage: "person.2.badge.gearshape") { sheet = .manage }
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("room-manage-shares")
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
        }
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle("Agent")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $sheet) { item in
            switch item {
            case .share: RoomShareAgentView(store: store, agent: agent)
            case .manage: RoomManageSharesView(store: store, agent: agent)
            }
        }
    }

    private func startChat() {
        guard !opening else { return }
        opening = true
        Task {
            if let chat = await store.openAgent(agent) { openChat(chat) }
            opening = false
        }
    }
}

struct RoomApprovalView: View {
    let store: RoomStore
    let initialApproval: RoomApproval
    var openChat: ((RoomChat) -> Void)? = nil

    @State private var selected: Submission?
    @State private var submitting = false

    private struct Submission {
        let approval: RoomApproval
        let choice: RoomApprovalChoice
    }

    private var currentApproval: RoomApproval? {
        store.approvals.first { $0.id == initialApproval.id }
    }

    var body: some View {
        ScrollView {
            if let approval = currentApproval {
                approvalContent(approval)
            } else {
                RoomEmptyView(title: "Request unavailable", symbol: "tray", detail: "Refresh when the source is reachable.")
            }
        }
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle("Request")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Confirm your decision", isPresented: Binding(
            get: { selected != nil },
            set: { if !$0 { selected = nil } }
        ), titleVisibility: .visible, presenting: selected) { submission in
            Button(submission.choice.title) {
                submit(submission)
            }
            .accessibilityIdentifier("room-confirm-choice")
            Button("Cancel", role: .cancel) {}
        } message: { submission in
            Text(submission.approval.title)
        }
        .refreshable { await store.refresh() }
        .accessibilityIdentifier("room-approval-detail")
    }

    private func approvalContent(_ approval: RoomApproval) -> some View {
        VStack(alignment: .leading, spacing: 22) {
            VStack(alignment: .leading, spacing: 8) {
                RoomAvatar(name: approval.title, kind: .inbox, size: 54)
                Text(approval.title)
                    .font(.title2.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                if !approval.source.isEmpty {
                    Text(approval.source)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            if !approval.summary.isEmpty {
                Text(approval.summary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
                    .background(RoomTheme.surface, in: .rect(cornerRadius: 17))
                    .textSelection(.enabled)
            }
            if let preview = approval.preview, !preview.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Request details").font(.headline)
                    Text(verbatim: preview).textSelection(.enabled)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
                .background(RoomTheme.surface, in: .rect(cornerRadius: 17))
            }
            if approval.originalAppOnly {
                Label("Continue in the original app", systemImage: "arrow.up.right.square")
                    .font(.subheadline)
            } else if approval.isRoomPending && !approval.choices.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(approval.choices, id: \.id) { choice in
                        Button {
                            selected = Submission(approval: approval, choice: choice)
                        } label: {
                            Text(choice.title)
                                .font(.headline)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                .padding(.horizontal, 13)
                        }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("room-choice-\(choice.id)")
                    }
                }
                .disabled(submitting)
            } else {
                Label(approval.roomStateTitle, systemImage: "info.circle")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("room-approval-resolved-state")
            }
            if !approval.isRoomPending, let execution = approval.executionState {
                LabeledContent("Execution", value: execution.replacingOccurrences(of: "_", with: " ").capitalized)
                    .font(.subheadline)
            }
            if submitting { ProgressView("Recording decision") }
        }
        .padding(24)
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity)
    }

    private func submit(_ submission: Submission) {
        guard !submitting else { return }
        submitting = true
        Task {
            let completed = await store.decide(submission.approval, choice: submission.choice.id)
            submitting = false
            if completed, submission.choice.id == "join", let id = submission.approval.threadId,
               let chat = store.chats.first(where: { $0.id == id && $0.kind == .group }) {
                openChat?(chat)
            }
        }
    }
}

private struct RoomShareAgentView: View {
    let store: RoomStore
    let agent: RoomAgent

    @Environment(\.dismiss) private var dismiss
    @State private var recipientID = ""
    @State private var name = ""
    @State private var description = ""
    @State private var generatedURL: URL?
    @State private var generating = false

    private var recipient: RoomFriend? {
        store.friends.first { $0.id == recipientID }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Who can open the card") {
                    Picker("Audience", selection: $recipientID) {
                        Text("Anyone with the link").tag("")
                        ForEach(store.friends, id: \.id) { friend in
                            Text(friend.name).tag(friend.id)
                        }
                    }
                }
                .disabled(generatedURL != nil)
                Section("Public details") {
                    TextField("Agent name", text: $name)
                        .accessibilityIdentifier("room-share-agent-name")
                    TextField("Description", text: $description, axis: .vertical)
                        .lineLimit(2...6)
                        .accessibilityIdentifier("room-share-agent-description")
                }
                .disabled(generatedURL != nil)
                Section {
                    if let generatedURL {
                        ShareLink(item: generatedURL, subject: Text(name)) {
                            Label("Share link", systemImage: "square.and.arrow.up")
                        }
                        .accessibilityIdentifier("room-agent-share-link")
                    } else {
                        Button {
                            createLink()
                        } label: {
                            if generating {
                                ProgressView("Creating link")
                            } else {
                                Label("Create share link", systemImage: "link")
                            }
                        }
                        .disabled(generating || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (!recipientID.isEmpty && recipient == nil))
                        .accessibilityIdentifier("room-create-agent-share")
                    }
                } footer: {
                    Text("The recipient can request a separate conversation with the Agent. Private chats and workspace files stay in your workspace.")
                }
            }
            .scrollContentBackground(.hidden)
            .background(RoomTheme.page.ignoresSafeArea())
            .navigationTitle("Share Agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done", role: .cancel) { dismiss() } }
            }
        }
        .task {
            name = agent.name
            description = agent.summary
        }
    }

    private func createLink() {
        guard !generating else { return }
        generating = true
        let selectedRecipient = recipient
        let displayName = name
        let displayDescription = description
        Task {
            generatedURL = await store.shareAgent(agent, recipient: selectedRecipient, name: displayName, description: displayDescription)
            generating = false
        }
    }
}

private struct RoomManageSharesView: View {
    let store: RoomStore
    let agent: RoomAgent

    @Environment(\.dismiss) private var dismiss
    @State private var shares: [RoomShare]?
    @State private var toRevoke: RoomShare?
    @State private var revoking = false

    var body: some View {
        NavigationStack {
            List {
                if let shares {
                    if shares.isEmpty {
                        RoomEmptyView(title: "No active shares", symbol: "link", detail: "Links you create for this Agent appear here.")
                            .listRowBackground(Color.clear)
                    } else {
                        ForEach(shares, id: \.id) { share in
                            VStack(alignment: .leading, spacing: 5) {
                                Text(audience(share))
                                    .font(.headline)
                                ShareLink(item: share.url) { Label("Share link", systemImage: "square.and.arrow.up") }
                                Button("Revoke", role: .destructive) { toRevoke = share }
                                    .disabled(revoking)
                                    .accessibilityIdentifier("room-revoke-share-\(share.id)")
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                } else {
                    RoomLoadingView(title: "Loading shares")
                        .listRowBackground(Color.clear)
                }
            }
            .roomList()
            .navigationTitle("Sharing")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done", role: .cancel) { dismiss() } }
            }
            .task { shares = await store.listShares(agent) }
            .refreshable { shares = await store.listShares(agent) }
            .confirmationDialog("Revoke this share?", isPresented: Binding(
                get: { toRevoke != nil },
                set: { if !$0 { toRevoke = nil } }
            ), titleVisibility: .visible, presenting: toRevoke) { share in
                Button("Revoke", role: .destructive) { revoke(share) }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("The link stops granting access to this Agent.")
            }
        }
    }

    private func audience(_ share: RoomShare) -> String {
        guard let recipient = share.recipient else { return String(localized: "Anyone with the link") }
        return store.friends.first(where: { $0.id == recipient })?.name ?? recipient
    }

    private func revoke(_ share: RoomShare) {
        guard !revoking else { return }
        revoking = true
        Task {
            if await store.revokeShare(share, agent: agent) {
                shares?.removeAll { $0.id == share.id }
            }
            revoking = false
        }
    }
}

struct RoomInfoRow: View {
    let label: LocalizedStringKey
    let value: String

    var body: some View {
        LabeledContent {
            Text(value)
                .multilineTextAlignment(.trailing)
                .foregroundStyle(.secondary)
        } label: {
            Text(label)
        }
        .padding(14)
    }
}
