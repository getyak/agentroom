import SwiftUI

struct RoomCreateGroupView: View {
    let store: RoomStore
    let openChat: (RoomChat) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @State private var selected: Set<String> = []
    @State private var creating = false

    private var canCreate: Bool {
        !creating && (1...80).contains(title.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count) &&
            !selected.isEmpty && selected.isSubset(of: Set(store.groupInvitees.map(\.id)))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Group name", text: $title)
                        .textInputAutocapitalization(.words)
                        .accessibilityIdentifier("room-group-title")
                }
                Section {
                    ForEach(store.groupInvitees) { friend in
                        Button {
                            if selected.contains(friend.id) {
                                selected.remove(friend.id)
                            } else if selected.count < 7 {
                                selected.insert(friend.id)
                            }
                        } label: {
                            HStack(spacing: 12) {
                                RoomIdentityRow(name: friend.name, detail: friend.summary, kind: .person, avatar: .init(personID: friend.id))
                                Spacer(minLength: 0)
                                Image(systemName: selected.contains(friend.id) ? "checkmark.circle.fill" : "circle")
                                    .font(.title3)
                                    .foregroundStyle(selected.contains(friend.id) ? RoomTheme.accent : Color.secondary)
                                    .accessibilityHidden(true)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected.contains(friend.id) ? .isSelected : [])
                        .disabled(creating || (selected.count >= 7 && !selected.contains(friend.id)))
                        .accessibilityIdentifier("room-group-member-\(friend.id)")
                    }
                    if store.groupInvitees.isEmpty {
                        Text("Add a friend before creating a group.")
                            .foregroundStyle(.secondary)
                    }
                } header: {
                    Text("Invite friends")
                } footer: {
                    Text("Choose up to seven friends. Each person can decide whether to join.")
                }
                if creating {
                    ProgressView("Creating group")
                }
            }
            .scrollContentBackground(.hidden)
            .background(RoomTheme.page.ignoresSafeArea())
            .navigationTitle("New group")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", role: .cancel) { dismiss() }
                        .disabled(creating)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create", action: create)
                        .disabled(!canCreate)
                        .accessibilityIdentifier("room-group-create-submit")
                }
            }
            .interactiveDismissDisabled(creating)
        }
    }

    private func create() {
        guard canCreate else { return }
        let chosenTitle = title
        let chosenPeople = selected
        creating = true
        Task {
            let chat = await store.createGroup(title: chosenTitle, people: chosenPeople)
            creating = false
            if let chat { openChat(chat) }
        }
    }
}

struct RoomGroupAgentPicker: View {
    let detail: FriendGroupDetail
    let store: RoomStore
    @Binding var target: String?

    private var availableAgents: [FriendGroupDetail.Agent] {
        detail.agents.filter { $0.canCall != false }
    }

    private var selectedAgent: FriendGroupDetail.Agent? {
        detail.agents.first { $0.id == target }
    }

    var body: some View {
        if !detail.agents.isEmpty || target != nil {
            HStack {
                Menu {
                    Button("Everyone", systemImage: "person.2") { target = nil }
                        .accessibilityIdentifier("room-group-agent-everyone")
                    ForEach(availableAgents) { agent in
                        Button {
                            target = agent.id
                        } label: {
                            Label(agent.name, systemImage: target == agent.id ? "checkmark" : "sparkle")
                        }
                        .accessibilityIdentifier("room-group-agent-\(agent.id)")
                    }
                } label: {
                    HStack(spacing: 6) {
                        if let selectedAgent {
                            RoomAvatar(name: selectedAgent.name, kind: .agent, size: 22,
                                       content: store.groupAgentAvatar(selectedAgent.id, groupID: detail.room.id), store: store)
                            Text(selectedAgent.name)
                        } else if target == nil {
                            Label("Everyone", systemImage: "person.2")
                        } else {
                            Label("Agent unavailable", systemImage: "sparkle")
                        }
                    }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(RoomTheme.accent)
                        .padding(.horizontal, 13)
                        .frame(minHeight: 44)
                        .background(RoomTheme.surface, in: .capsule)
                }
                .accessibilityIdentifier("room-group-agent-picker")
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 17)
        }
    }
}

struct RoomGroupRoster: View {
    let detail: FriendGroupDetail
    let store: RoomStore

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section("Members") {
                    ForEach(detail.people, id: \.code) { person in
                        RoomIdentityRow(name: person.name, detail: person.code, kind: .person,
                                        status: person.code == detail.room.owner ? String(localized: "Group owner") : nil,
                                        avatar: .init(personID: person.code))
                            .listRowBackground(Color.clear)
                    }
                }
                if !detail.agents.isEmpty {
                    Section("Agents") {
                        ForEach(detail.agents) { agent in
                            RoomIdentityRow(name: agent.name, detail: ownerName(agent.owner), kind: .agent,
                                            status: agent.canCall == false ? String(localized: "Sharing paused") : nil,
                                            avatar: store.groupAgentAvatar(agent.id, groupID: detail.room.id), store: store)
                                .listRowBackground(Color.clear)
                        }
                    }
                }
                let available = store.agents.filter(store.canManageGroupShares)
                if !available.isEmpty {
                    Section("Share my Agent") {
                        ForEach(available) { agent in
                            NavigationLink {
                                RoomGroupSharingView(store: store, agent: agent, initialGroupId: detail.room.id)
                            } label: {
                                RoomIdentityRow(name: agent.name, detail: agent.source, kind: .agent, avatar: store.agentAvatar(agent.id), store: store)
                                    .frame(minHeight: 44)
                            }
                            .accessibilityIdentifier("room-roster-share-agent-\(agent.id)")
                            .listRowBackground(RoomTheme.surface)
                        }
                    }
                }
            }
            .roomList()
            .navigationTitle("Group members")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done", role: .cancel) { dismiss() } }
            }
        }
        .accessibilityIdentifier("room-group-roster")
    }

    private func ownerName(_ code: String) -> String {
        detail.people.first { $0.code == code }?.name ?? code
    }
}

struct RoomGroupSharingView: View {
    let store: RoomStore
    let agent: RoomAgent
    let showsDone: Bool
    private let fixedGroupId: String?

    @Environment(\.dismiss) private var dismiss
    @State private var selectedGroupId: String?
    @State private var detail: FriendGroupDetail?
    @State private var shares: [RoomGroupAgentShare] = []
    @State private var revokeReview: RoomGroupAgentShare?
    @State private var error: String?
    @State private var loading = false
    @State private var saving = false

    init(store: RoomStore, agent: RoomAgent, initialGroupId: String? = nil, showsDone: Bool = false) {
        self.store = store
        self.agent = agent
        self.showsDone = showsDone
        fixedGroupId = initialGroupId
        _selectedGroupId = State(initialValue: initialGroupId)
    }

    var body: some View {
        List {
            Section {
                RoomIdentityRow(name: agent.name, detail: agent.source, kind: .agent, avatar: store.agentAvatar(agent.id), store: store)
                    .listRowBackground(RoomTheme.surface)
            }
            if let selectedGroupId {
                Section {
                    LabeledContent("Group", value: detail?.room.title ?? store.groupShareOptions.first { $0.id == selectedGroupId }?.title ?? "")
                        .listRowBackground(RoomTheme.surface)
                    if fixedGroupId == nil {
                        Button("Choose another group") { self.selectedGroupId = nil }
                            .disabled(loading || saving)
                            .frame(minHeight: 44)
                            .listRowBackground(RoomTheme.surface)
                    }
                }
                if let detail {
                    members(detail)
                    grants(detail)
                }
                if loading {
                    ProgressView("Reading group sharing")
                        .listRowBackground(Color.clear)
                }
                if let error {
                    Section {
                        Text(error).foregroundStyle(.red)
                            .accessibilityIdentifier("room-group-sharing-error")
                        Button("Refresh", systemImage: "arrow.clockwise") { Task { await reload() } }
                            .disabled(loading || saving)
                            .frame(minHeight: 44)
                    }
                    .listRowBackground(RoomTheme.surface)
                }
            } else if store.groupShareOptions.isEmpty {
                RoomEmptyView(title: "No joined groups", symbol: "person.3", detail: "Join a group to share this Agent with its members.")
                    .listRowBackground(Color.clear)
            } else {
                Section("Choose a group") {
                    ForEach(store.groupShareOptions, id: \.id) { group in
                        Button {
                            selectedGroupId = group.id
                        } label: {
                            Label(group.title, systemImage: "person.3")
                                .frame(minHeight: 44)
                        }
                        .accessibilityIdentifier("room-group-sharing-select-\(group.id)")
                        .listRowBackground(RoomTheme.surface)
                    }
                }
            }
        }
        .roomList()
        .navigationTitle("Group sharing")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if showsDone {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done", role: .cancel) { dismiss() }.disabled(saving)
                }
            }
        }
        .task(id: selectedGroupId) { await reload() }
        .refreshable { await reload() }
        .onChange(of: store.accountSessionID) { _, _ in
            detail = nil
            shares = []
            revokeReview = nil
            dismiss()
        }
        .confirmationDialog("Stop sharing this Agent?", isPresented: Binding(
            get: { revokeReview != nil }, set: { if !$0 { revokeReview = nil } }
        ), titleVisibility: .visible, presenting: revokeReview) { item in
            Button("Stop sharing", role: .destructive) { revoke(item) }
                .accessibilityIdentifier("room-group-sharing-confirm-revoke")
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("This group loses access, including any results still waiting to be delivered.")
        }
        .interactiveDismissDisabled(saving)
        .accessibilityIdentifier("room-group-sharing")
    }

    private func members(_ detail: FriendGroupDetail) -> some View {
        Section {
            let recipients = Set(detail.shareRecipients ?? [])
            let people = detail.people.filter { recipients.contains($0.code) }
            ForEach(people, id: \.code) { person in
                RoomIdentityRow(name: person.name, detail: person.code, kind: .person, avatar: .init(personID: person.code))
                    .listRowBackground(RoomTheme.surface)
            }
            if people.isEmpty {
                Text("Sharing requires another verified group member.")
                    .foregroundStyle(.secondary)
                    .listRowBackground(RoomTheme.surface)
            }
        } header: {
            Text("Members who can use this Agent")
        } footer: {
            Text("Calls and replies appear in this group. New members need a new confirmation.")
        }
    }

    private func grants(_ detail: FriendGroupDetail) -> some View {
        Section {
            ForEach(shares) { item in
                let active = detail.agents.first { $0.id == item.agentId }?.canCall
                let label: LocalizedStringKey = item.pendingRemove ? "Stopping sharing" : active == true ? "Shared with this group" : "Sharing paused"
                HStack {
                    Label(label, systemImage: active == true ? "checkmark.circle" : "pause.circle")
                    Spacer()
                    Button("Stop sharing", role: .destructive) { revokeReview = item }
                        .buttonStyle(.borderless)
                        .frame(minHeight: 44)
                        .disabled(saving || loading)
                        .accessibilityIdentifier("room-group-sharing-revoke-\(item.agentId)")
                }
                .listRowBackground(RoomTheme.surface)
            }
            if store.canShareToGroup(agent), let audience = detail.shareAudience, detail.shareRecipients?.isEmpty == false,
               shares.allSatisfy({ item in !item.pendingRemove && detail.agents.first { $0.id == item.agentId }?.canCall == false }) {
                let label: LocalizedStringKey = shares.isEmpty ? "Allow group access" : "Approve updated members"
                Button {
                    share(detail.room.id, audience: audience)
                } label: {
                    Label(label, systemImage: "person.3")
                        .frame(minHeight: 44)
                }
                .disabled(loading || saving)
                .accessibilityIdentifier("room-group-sharing-confirm")
                .listRowBackground(RoomTheme.surface)
            }
            if !store.canShareToGroup(agent), detail.shareRecipients?.isEmpty == false {
                Text("This Agent is not ready for group sharing on its source.")
                    .foregroundStyle(.secondary)
                    .listRowBackground(RoomTheme.surface)
            }
        }
    }

    private func reload(keepingError: Bool = false) async {
        guard !loading, !saving else { return }
        detail = nil
        shares = []
        let prior = keepingError ? error : nil
        error = prior
        guard let groupId = selectedGroupId else { return }
        let session = store.accountSessionID
        loading = true
        defer { loading = false }
        let result = await store.readGroupShareReview(groupId, for: agent) { message in
            if store.accountSessionID == session && !Task.isCancelled { error = message }
        }
        guard store.accountSessionID == session, !Task.isCancelled, selectedGroupId == groupId else { return }
        if let result {
            (detail, shares) = result
        } else if error == nil {
            error = String(localized: "Group sharing is temporarily unavailable.")
        }
    }

    private func share(_ groupId: String, audience: String) {
        guard selectedGroupId == groupId, !loading, !saving else { return }
        let session = store.accountSessionID
        saving = true
        error = nil
        Task {
            let ok = await store.shareAgentInGroup(agent, groupId: groupId, audience: audience) { message in
                if store.accountSessionID == session { error = message }
            }
            saving = false
            guard store.accountSessionID == session else { return }
            await reload(keepingError: !ok)
        }
    }

    private func revoke(_ item: RoomGroupAgentShare) {
        guard selectedGroupId == item.groupId, !loading, !saving else { return }
        let session = store.accountSessionID
        saving = true
        error = nil
        Task {
            let ok = await store.revokeGroupAgentShare(item, for: agent) { message in
                if store.accountSessionID == session { error = message }
            }
            saving = false
            guard store.accountSessionID == session else { return }
            await reload(keepingError: !ok)
        }
    }
}
