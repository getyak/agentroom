import SafariServices
import SwiftUI

struct RoomContactAgentsView: View {
    let store: RoomStore
    let ownerCode: String
    let openChat: (RoomChat) -> Void

    private struct Editor: Identifiable {
        let id: UUID
        let preference: RoomContactPreference
    }

    @State private var editor: Editor?

    var body: some View {
        let invitations = store.receivedAgentInvitations.filter { $0.owner.code == ownerCode }
        let friend = store.friends.first { $0.id == ownerCode }
        let owner = invitations.first?.owner ?? friend.map { RoomAccount(name: $0.name, code: $0.id) }
        let preference = store.contactPreferences?[ownerCode]
        let accountSessionID = store.accountSessionID
        List {
            if let owner {
                Section {
                    RoomIdentityRow(name: preference?.alias.isEmpty == false ? preference?.alias ?? owner.name : owner.name,
                                    detail: owner.code, kind: .person)
                    if let preference, !preference.labels.isEmpty {
                        Label(preference.labels.joined(separator: " · "), systemImage: "tag")
                            .font(.subheadline)
                    }
                    if let preference, !preference.note.isEmpty {
                        Text(preference.note).font(.subheadline).foregroundStyle(.secondary)
                    }
                    if let friend {
                        Button("Message", systemImage: "bubble.left") {
                            Task {
                                if let chat = await store.openFriend(friend) { openChat(chat) }
                            }
                        }
                        .accessibilityIdentifier("room-agent-owner-message")
                    }
                    if store.contactPreferences != nil {
                        Button("Edit contact", systemImage: "person.crop.circle.badge.checkmark") {
                            guard store.accountSessionID == accountSessionID else { return }
                            editor = Editor(id: accountSessionID, preference: preference ?? .init(code: ownerCode))
                        }
                        .accessibilityIdentifier("room-edit-contact")
                    }
                }
                .listRowBackground(RoomTheme.surface)
                if !invitations.isEmpty {
                    Section("Shared Agents") {
                        let pending = invitations.filter { $0.status == .pending }
                        let resolved = invitations.filter { $0.status != .pending }
                        ForEach(pending + resolved) { invitation in
                            RoomReceivedAgentRow(store: store, invitation: invitation, openChat: openChat)
                                .listRowBackground(Color.clear)
                        }
                    }
                }
            } else {
                ContentUnavailableView("Agent invitations unavailable", systemImage: "sparkles")
                    .listRowBackground(Color.clear)
            }
            RoomReceivedAgentListControls(store: store)
        }
        .roomList()
        .navigationTitle("Contact")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await store.refreshReceivedAgents() }
        .sheet(item: $editor) { draft in
            RoomContactPreferencesEditor(store: store, preference: draft.preference, accountSessionID: draft.id)
        }
        .accessibilityIdentifier("room-agent-owner-detail")
    }
}

private struct RoomContactPreferencesEditor: View {
    let store: RoomStore
    let accountSessionID: UUID

    @State private var preference: RoomContactPreference
    @State private var newLabel = ""
    @State private var saving = false
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    init(store: RoomStore, preference: RoomContactPreference, accountSessionID: UUID) {
        self.store = store
        self.accountSessionID = accountSessionID
        _preference = State(initialValue: preference)
    }

    private var label: String {
        newLabel.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var canAddLabel: Bool {
        !label.isEmpty && label.unicodeScalars.count <= 24 && preference.labels.count < 12 &&
            !preference.labels.contains { RoomContactPreference.labelKey($0) == RoomContactPreference.labelKey(label) }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Contact name", text: $preference.alias)
                        .accessibilityIdentifier("room-contact-alias")
                    TextField("Private note", text: $preference.note, axis: .vertical)
                        .lineLimit(2...5)
                        .accessibilityIdentifier("room-contact-note")
                }
                .listRowBackground(RoomTheme.surface)
                Section("Contact tags") {
                    ForEach(preference.labels, id: \.self) { item in
                        HStack {
                            Text(item)
                            Spacer(minLength: 12)
                            Button(role: .destructive) {
                                preference.labels.removeAll { $0 == item }
                                preference.labelsSet = true
                            } label: {
                                Image(systemName: "minus.circle")
                            }
                            .accessibilityLabel("Remove tag \(item)")
                        }
                    }
                    TextField("New tag", text: $newLabel)
                        .submitLabel(.done)
                        .onSubmit(addLabel)
                        .accessibilityIdentifier("room-contact-new-tag")
                    Button("Add tag", systemImage: "plus", action: addLabel)
                        .disabled(!canAddLabel)
                        .accessibilityIdentifier("room-contact-add-tag")
                }
                .listRowBackground(RoomTheme.surface)
                Section {
                    Toggle("Favorite contact", isOn: $preference.favorite)
                        .accessibilityIdentifier("room-contact-favorite")
                    Toggle("Hide from Contacts", isOn: $preference.hidden)
                        .accessibilityIdentifier("room-contact-hide")
                }
                .listRowBackground(RoomTheme.surface)
                if let error {
                    Text(error).font(.footnote).foregroundStyle(.red)
                        .listRowBackground(RoomTheme.surface)
                }
            }
            .disabled(saving)
            .scrollContentBackground(.hidden)
            .background(RoomTheme.page.ignoresSafeArea())
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Edit contact")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", role: .cancel) { dismiss() }
                        .disabled(saving)
                        .accessibilityIdentifier("room-contact-cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save)
                        .disabled(saving || !label.isEmpty || preference.alias.utf16.count > 64 || preference.note.utf16.count > 500)
                        .accessibilityIdentifier("room-contact-save")
                }
            }
        }
        .interactiveDismissDisabled(saving)
        .onChange(of: store.accountSessionID, initial: true) {
            if store.accountSessionID != accountSessionID { dismiss() }
        }
    }

    private func addLabel() {
        guard canAddLabel else { return }
        preference.labels.append(label)
        preference.labelsSet = true
        newLabel = ""
    }

    private func save() {
        saving = true
        error = nil
        let draft = preference
        Task {
            defer { saving = false }
            do {
                try await store.saveContactPreference(draft, expectedSessionID: accountSessionID)
                dismiss()
            } catch is CancellationError {
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

struct RoomReceivedAgentListControls: View {
    let store: RoomStore

    var body: some View {
        if let error = store.receivedAgentInvitationError {
            VStack(alignment: .leading, spacing: 4) {
                Text(error).font(.subheadline).foregroundStyle(.secondary)
                Button("Try again") { Task { await store.refreshReceivedAgents() } }
                    .frame(minHeight: 44)
                    .disabled(store.receivedAgentInvitationLoad != nil)
                    .accessibilityIdentifier("room-received-agent-retry")
            }
            .listRowBackground(Color.clear)
        }
        if store.receivedAgentInvitationCursor != nil {
            Button("Load more Agent invitations") { Task { await store.refreshReceivedAgents(more: true) } }
                .disabled(store.receivedAgentInvitationLoad != nil)
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("room-received-agent-more")
        }
    }
}

private struct RoomReceivedAgentRow: View {
    let store: RoomStore
    let invitation: RoomReceivedAgentInvitation
    let openChat: (RoomChat) -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            RoomIdentityRow(name: invitation.agent.name, detail: invitation.agent.description, kind: .agent)
            Text(status)
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("room-received-agent-status-\(invitation.id)")
            actions
                .disabled(store.receivedAgentInvitationActions.contains(invitation.id))
        }
        .padding(.vertical, 4)
    }

    private var status: LocalizedStringKey {
        switch invitation.status {
        case .pending: "Pending"
        case .accepted: "Invitation accepted"
        case .declined: "Declined"
        case .awaitingApproval: "Awaiting owner approval"
        case .denied: "Access denied"
        case .expired: "Access expired"
        }
    }

    @ViewBuilder
    private var actions: some View {
        if invitation.status == .pending {
            let layout = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                : AnyLayout(HStackLayout(spacing: 8))
            layout {
                Button {
                    Task { await store.answerReceivedAgent(invitation.id, decision: .accept) }
                } label: {
                    Text("Accept").frame(minHeight: 36)
                }
                .roomProminentButtonStyle()
                .accessibilityIdentifier("room-received-agent-accept-\(invitation.id)")
                Button {
                    Task { await store.answerReceivedAgent(invitation.id, decision: .decline) }
                } label: {
                    Text("Decline").frame(minHeight: 36)
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("room-received-agent-decline-\(invitation.id)")
            }
        } else if invitation.canOpenChat {
            Button {
                Task {
                    if let chat = await store.openReceivedAgent(invitation.id) { openChat(chat) }
                }
            } label: {
                Label("Open chat", systemImage: "bubble.left").frame(minHeight: 36)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("room-received-agent-open-\(invitation.id)")
        }
    }
}

struct RoomSharedCardView: View {
    let store: RoomStore
    let initialPreview: RoomSharedPreview?
    let openChat: (RoomChat) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var preview: RoomSharedPreview?
    @State private var loading = false
    @State private var showWebsite = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let current = preview ?? initialPreview {
                        RoomAvatar(name: current.name, kind: .agent, size: 64)
                        Text(current.name).font(.title2.weight(.semibold))
                        if let owner = current.ownerName { Text(owner).foregroundStyle(.secondary) }
                        if !current.description.isEmpty { Text(current.description).foregroundStyle(.secondary) }
                        if current.declined {
                            Label("You declined this invitation. Ask the owner to share again.", systemImage: "xmark.circle")
                                .foregroundStyle(.secondary)
                        } else if current.canOpenNatively {
                            RoomPrimaryButton(title: "Open conversation", systemImage: "bubble.left") { begin(current) }
                                .disabled(loading)
                        } else if current.isPublic {
                            RoomPrimaryButton(title: "Open web conversation", systemImage: "arrow.up.right.square") {
                                showWebsite = true
                            }
                        } else {
                            Label("Sign in with the invited account to continue.", systemImage: "lock")
                                .foregroundStyle(.secondary)
                        }
                    } else {
                        TextField("Agent link", text: $address)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .padding(15)
                            .background(RoomTheme.surface, in: .rect(cornerRadius: 15))
                        RoomPrimaryButton(title: "Preview", systemImage: "link") {
                            Task {
                                loading = true
                                preview = await store.previewSharedCard(address)
                                loading = false
                            }
                        }
                        .disabled(loading || address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                .padding(24)
                .frame(maxWidth: 560, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .background(RoomTheme.page.ignoresSafeArea())
            .navigationTitle("Shared Agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
            .sheet(isPresented: $showWebsite) {
                if let url = (preview ?? initialPreview)?.url { RoomSharedWebsite(url: url).ignoresSafeArea() }
            }
        }
        .onDisappear { store.clearIncomingSharedCard() }
    }

    private func begin(_ current: RoomSharedPreview) {
        guard !loading else { return }
        loading = true
        Task {
            if let chat = await store.openSharedCard(current) { openChat(chat) }
            loading = false
        }
    }
}

private struct RoomSharedWebsite: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController { SFSafariViewController(url: url) }
    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
