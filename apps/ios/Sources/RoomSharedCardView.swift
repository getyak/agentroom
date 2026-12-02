import SafariServices
import SwiftUI

struct RoomContactAgentsView: View {
    let store: RoomStore
    let ownerCode: String
    let openChat: (RoomChat) -> Void

    var body: some View {
        let invitations = store.receivedAgentInvitations.filter { $0.owner.code == ownerCode }
        List {
            if let owner = invitations.first?.owner {
                Section {
                    RoomIdentityRow(name: owner.name, detail: owner.code, kind: .person)
                    if let friend = store.friends.first(where: { $0.id == ownerCode }) {
                        Button("Message", systemImage: "bubble.left") {
                            Task {
                                if let chat = await store.openFriend(friend) { openChat(chat) }
                            }
                        }
                        .accessibilityIdentifier("room-agent-owner-message")
                    }
                }
                .listRowBackground(RoomTheme.surface)
                Section("Shared Agents") {
                    let pending = invitations.filter { $0.status == .pending }
                    let resolved = invitations.filter { $0.status != .pending }
                    ForEach(pending + resolved) { invitation in
                        RoomReceivedAgentRow(store: store, invitation: invitation, openChat: openChat)
                            .listRowBackground(Color.clear)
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
        .accessibilityIdentifier("room-agent-owner-detail")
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
