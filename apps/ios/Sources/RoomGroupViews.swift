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
                                RoomIdentityRow(name: friend.name, detail: friend.summary, kind: .person)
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
    @Binding var target: String?

    private var availableAgents: [FriendGroupDetail.Agent] {
        detail.agents.filter { $0.canCall != false }
    }

    private var targetName: String? {
        detail.agents.first { $0.id == target }?.name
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
                    Label(target == nil ? String(localized: "Everyone") : targetName ?? String(localized: "Agent unavailable"),
                          systemImage: target == nil ? "person.2" : "sparkle")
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

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section("Members") {
                    ForEach(detail.people, id: \.code) { person in
                        RoomIdentityRow(name: person.name, detail: person.code, kind: .person,
                                        status: person.code == detail.room.owner ? String(localized: "Group owner") : nil)
                            .listRowBackground(Color.clear)
                    }
                }
                if !detail.agents.isEmpty {
                    Section("Agents") {
                        ForEach(detail.agents) { agent in
                            RoomIdentityRow(name: agent.name, detail: ownerName(agent.owner), kind: .agent,
                                            status: agent.canCall == false ? String(localized: "Sharing paused") : nil)
                                .listRowBackground(Color.clear)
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
