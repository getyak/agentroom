import SwiftUI

struct RoomMatrixAccountView: View {
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner

    @State private var homeserver = ""
    @State private var userID = ""
    @State private var password = ""
    @State private var recoveryKey = ""
    @State private var recovered = false
    @State private var confirmSignOut = false

    var body: some View {
        Form {
            if matrix.owner != owner {
                ProgressView()
            } else if let account = matrix.account {
                Section {
                    LabeledContent("Matrix ID", value: account.userId)
                    LabeledContent("Homeserver", value: account.homeserver.host() ?? "")
                }
                Section("Encrypted history") {
                    SecureField("Recovery key", text: $recoveryKey)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("room-matrix-recovery-key")
                    Button("Restore history") {
                        let key = recoveryKey
                        recoveryKey = ""
                        recovered = false
                        Task { recovered = await matrix.recover(key: key, owner: owner) }
                    }
                    .disabled(matrix.isBusy || recoveryKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("room-matrix-recover")
                    if recovered {
                        Label("History is syncing", systemImage: "checkmark.circle")
                            .foregroundStyle(.secondary)
                    }
                }
                Section {
                    Button("Disconnect Matrix", role: .destructive) { confirmSignOut = true }
                        .disabled(matrix.isBusy)
                }
            } else {
                Section {
                    TextField("HTTPS homeserver address", text: $homeserver)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("room-matrix-homeserver")
                    TextField("Matrix ID", text: $userID)
                        .textContentType(.username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("room-matrix-user")
                    SecureField("Matrix password", text: $password)
                        .textContentType(.password)
                        .accessibilityIdentifier("room-matrix-password")
                    Button("Connect Matrix") {
                        let secret = password
                        password = ""
                        Task { _ = await matrix.login(owner: owner, homeserver: homeserver, userId: userID, password: secret) }
                    }
                    .disabled(matrix.isBusy || matrix.hasSavedAccount || homeserver.isEmpty || userID.isEmpty || password.isEmpty)
                    .accessibilityIdentifier("room-matrix-login")
                } footer: {
                    Text("Use the Matrix account from your Mac to add this iPhone as a new device.")
                }
                if matrix.hasSavedAccount {
                    Section {
                        Button("Disconnect Matrix", role: .destructive) { confirmSignOut = true }
                            .disabled(matrix.isBusy)
                    }
                }
            }
            if matrix.isBusy { ProgressView() }
        }
        .navigationTitle("Matrix")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Disconnect this Matrix device?", isPresented: $confirmSignOut) {
            Button("Disconnect Matrix", role: .destructive) { Task { await matrix.signOut(owner: owner) } }
            Button("Cancel", role: .cancel) {}
        }
        .modifier(RoomMatrixErrorAlert(matrix: matrix))
    }
}

struct RoomMatrixRoomList: View {
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner

    private var rooms: [RoomMatrixRoom] { matrix.owner == owner ? matrix.rooms : [] }

    var body: some View {
        List {
            if rooms.isEmpty {
                RoomEmptyView(title: "No encrypted chats yet", symbol: "lock",
                              detail: "Your joined encrypted rooms appear here after syncing.")
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            ForEach(rooms) { room in
                NavigationLink {
                    RoomMatrixChatView(matrix: matrix, owner: owner, room: room)
                } label: {
                    Label(room.title, systemImage: "lock")
                }
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("room-matrix-chat-\(room.id)")
            }
        }
        .roomList()
        .navigationTitle("Encrypted chats")
        .accessibilityIdentifier("room-matrix-room-list")
        .modifier(RoomMatrixErrorAlert(matrix: matrix))
    }
}

private struct RoomMatrixChatView: View {
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner
    let room: RoomMatrixRoom

    @State private var draft = ""
    @State private var sending = false

    private var currentRoom: RoomMatrixRoom? {
        guard matrix.owner == owner else { return nil }
        return matrix.rooms.first { $0.id == room.id }
    }

    private var isAvailable: Bool { currentRoom != nil }

    private var messages: [RoomMatrixMessage] {
        isAvailable ? (matrix.messages[room.id] ?? []) : []
    }

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 10) {
                if !messages.isEmpty && !matrix.historyStartReached {
                    Button("Load earlier messages") {
                        Task { await matrix.loadEarlier(roomId: room.id, owner: owner) }
                    }
                    .font(.footnote)
                    .disabled(matrix.isLoadingEarlier)
                    .accessibilityIdentifier("room-matrix-load-earlier")
                }
                ForEach(messages, id: \.id) { message in
                    VStack(alignment: message.isMine ? .trailing : .leading, spacing: 4) {
                        if !message.isMine {
                            Text(verbatim: message.sender).font(.caption).foregroundStyle(.secondary)
                        }
                        Text(message.text ?? String(localized: "Waiting for a room key"))
                            .textSelection(.enabled)
                            .padding(12)
                            .background(message.isMine ? RoomTheme.accent.opacity(0.16) : RoomTheme.surface,
                                        in: .rect(cornerRadius: 18))
                        if let time = message.time {
                            Text(time, style: .time).font(.caption2).foregroundStyle(.secondary)
                        }
                        if message.state == .failed {
                            Text("Message failed to send").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: message.isMine ? .trailing : .leading)
                    .accessibilityIdentifier("room-matrix-message-\(message.id)")
                }
            }
            .padding()
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle(room.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarVisibility(.hidden, for: .tabBar)
        .task(id: isAvailable) {
            if isAvailable { _ = await matrix.loadMessages(roomId: room.id, owner: owner) }
        }
        .overlay {
            if !isAvailable {
                ContentUnavailableView("Encrypted chat unavailable", systemImage: "lock")
            }
        }
        .refreshable { _ = await matrix.loadMessages(roomId: room.id, owner: owner) }
        .onDisappear { matrix.closeMessages(roomId: room.id, owner: owner) }
        .safeAreaInset(edge: .bottom) {
            if currentRoom?.kind.allowsSending == true {
                HStack(spacing: 12) {
                    TextField("Message", text: $draft, axis: .vertical)
                        .lineLimit(1...5)
                        .accessibilityIdentifier("room-matrix-message-composer")
                    Button("Send", systemImage: "arrow.up.circle.fill", action: send)
                        .labelStyle(.iconOnly)
                        .font(.title2)
                        .frame(minWidth: 44, minHeight: 44)
                        .disabled(sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("room-matrix-message-send")
                }
                .padding(.horizontal)
                .background(.bar)
            } else if currentRoom?.kind == .contact {
                VStack(alignment: .leading, spacing: 3) {
                    Label("Read-only on iPhone", systemImage: "lock")
                        .font(.subheadline.weight(.medium))
                        .accessibilityIdentifier("room-matrix-contact-read-only")
                    Text("Send messages from AgentRoom on your Mac.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal)
                .padding(.vertical, 10)
                .background(.bar)
            }
        }
        .modifier(RoomMatrixErrorAlert(matrix: matrix))
    }

    private func send() {
        guard currentRoom?.kind.allowsSending == true else { return }
        let text = draft
        sending = true
        Task {
            if await matrix.send(roomId: room.id, text: text, owner: owner), draft == text { draft = "" }
            sending = false
        }
    }
}

private struct RoomMatrixErrorAlert: ViewModifier {
    let matrix: RoomMatrixTransport

    func body(content: Content) -> some View {
        content.alert("Matrix", isPresented: Binding(
            get: { matrix.errorMessage != nil }, set: { if !$0 { matrix.errorMessage = nil } }
        )) {
            Button("OK", role: .cancel) { matrix.errorMessage = nil }
        } message: {
            Text(matrix.errorMessage ?? "")
        }
    }
}
