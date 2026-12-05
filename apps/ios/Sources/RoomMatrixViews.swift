import CoreTransferable
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct RoomMatrixAccountView: View {
    let store: RoomStore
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
                Section {
                    Toggle("Share online status", isOn: Binding(get: { matrix.sharesPresence }, set: { enabled in
                        Task { await matrix.setSharePresence(enabled, owner: owner, account: account) }
                    }))
                    .disabled(matrix.isBusy)
                    .accessibilityIdentifier("room-matrix-share-presence")
                } footer: {
                    Text("Applies to this device. Your Matrix server may show your online status to people who share a room with you.")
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
                if store.canConnectManagedMatrix, store.matrixOwner == owner, !matrix.hasSavedAccount {
                    Section {
                        Button("Connect Pile In Matrix", systemImage: "lock") {
                            Task { await store.connectManagedMatrix(matrix, owner: owner) }
                        }
                        .disabled(matrix.isBusy)
                        .accessibilityIdentifier("room-matrix-connect-managed")
                    } header: {
                        Text("Pile In account")
                    } footer: {
                        Text("Add this iPhone as its own device on the Matrix account provided by your Friends service.")
                    }
                }
                if !store.discoveredMatrixConnections.isEmpty, !matrix.hasSavedAccount {
                    Section("Matrix accounts from your Macs") {
                        ForEach(store.discoveredMatrixConnections, id: \.self) { connection in
                            Button {
                                homeserver = connection.origin.absoluteString
                                userID = connection.userId
                                password = ""
                            } label: {
                                RoomIdentityRow(name: connection.userId, detail: connection.origin.host() ?? "", kind: .person)
                            }
                            .accessibilityIdentifier("room-matrix-discovered-account-\(connection.userId)")
                        }
                    }
                }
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

struct RoomMatrixAvatarView: View {
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner
    let room: RoomMatrixRoom
    var message: RoomMatrixMessage? = nil
    var size: CGFloat = 26

    @State private var loaded: (RoomMatrixAvatarRequest, UIImage)?

    var body: some View {
        let request = matrix.avatarRequest(roomID: room.id, owner: owner, message: message)
        Group {
            if let loaded, loaded.0 == request {
                Image(uiImage: loaded.1).resizable().scaledToFill()
            } else {
                let person = message?.sender ?? room.peer
                RoomAvatar(name: person ?? room.title, kind: person == nil && room.kind == .standard ? .group : .person,
                           size: size, content: .init(personID: person))
            }
        }
        .frame(width: size, height: size)
        .clipShape(.circle)
        .accessibilityHidden(true)
        .task(id: request) {
            guard let request else { loaded = nil; return }
            if let image = await RoomPortraitImage.retry(while: { matrix.permitsAvatar(request) },
                                                         load: { await matrix.avatarImage(request) }) {
                loaded = (request, image)
            }
        }
    }
}

struct RoomMatrixRoomList: View {
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner
    let store: RoomStore

    private var rooms: [RoomMatrixRoom] { matrix.owner == owner ? matrix.rooms : [] }

    var body: some View {
        List {
            if rooms.isEmpty {
                RoomEmptyView(title: "No encrypted chats yet", symbol: "lock",
                              detail: "Your joined encrypted rooms appear here after syncing.")
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            ForEach(rooms.filter { $0.kind == .standard }) { room in
                NavigationLink {
                    RoomMatrixChatView(matrix: matrix, owner: owner, room: room, store: store)
                } label: {
                    HStack { RoomMatrixAvatarView(matrix: matrix, owner: owner, room: room); Text(room.title) }
                }
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("room-matrix-chat-\(room.id)")
            }
            let contacts = rooms.filter { $0.kind == .contact }
            if !contacts.isEmpty {
                Section("Contact rooms") {
                    ForEach(contacts) { room in
                        NavigationLink {
                            RoomMatrixContactView(store: store, matrix: matrix, owner: owner, room: room)
                        } label: {
                            let preference = store.matrixContactPreference(room, owner: owner, matrix: matrix)
                            let alias = preference?.alias ?? ""
                            HStack {
                                RoomMatrixAvatarView(matrix: matrix, owner: owner, room: room)
                                Text(verbatim: alias.isEmpty ? room.contactDisplayName : alias)
                            }
                        }
                        .listRowBackground(Color.clear)
                        .accessibilityIdentifier("room-matrix-contact-\(room.id)")
                    }
                }
            }
        }
        .roomList()
        .navigationTitle("Encrypted chats")
        .accessibilityIdentifier("room-matrix-room-list")
        .modifier(RoomMatrixErrorAlert(matrix: matrix))
    }
}

extension RoomStore {
    func matrixContactPreference(_ room: RoomMatrixRoom, owner: RoomMatrixOwner, matrix: RoomMatrixTransport) -> RoomContactPreference? {
        guard matrixOwner == owner, matrix.owner == owner, let account = matrix.account, let peer = room.peer else { return nil }
        let legacy = organization(of: .encryptedContact(account, peer: peer))
        return matrix.contactPreference(room, owner: owner, legacy: legacy)
    }
}

struct RoomMatrixContactView: View {
    let store: RoomStore
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner
    let room: RoomMatrixRoom

    @Environment(\.scenePhase) private var scenePhase
    @State private var sheet: Sheet?
    @State private var check = UUID()

    private enum Sheet: Identifiable {
        case technicalDetails
        case edit(RoomMatrixContactPreferenceTarget, RoomContactPreference, sessionID: UUID)

        var id: String {
            switch self {
            case .technicalDetails: "details"
            case .edit: "edit"
            }
        }
    }

    private var inspection: RoomMatrixContactInspection.State {
        guard inspectionRequest != nil else { return .unavailable }
        guard let inspection = matrix.contactInspection, inspection.roomID == room.id else { return .checking }
        return inspection.state
    }

    private var currentRoom: RoomMatrixRoom? {
        guard store.matrixOwner == owner, matrix.owner == owner else { return nil }
        return matrix.rooms.first { $0.id == room.id && $0.kind == .contact }
    }

    private var inspectionRequest: UUID? {
        guard case .technicalDetails? = sheet, currentRoom != nil, scenePhase == .active else { return nil }
        return check
    }

    var body: some View {
        Form {
            if let room = currentRoom {
                let preference = store.matrixContactPreference(room, owner: owner, matrix: matrix)
                let alias = preference?.alias ?? ""
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        RoomMatrixAvatarView(matrix: matrix, owner: owner, room: room, size: 72)
                        Text(verbatim: alias.isEmpty ? room.contactDisplayName : alias).font(.largeTitle.weight(.bold))
                        Label("Encrypted contact", systemImage: "lock.fill")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(RoomTheme.accent)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
                    .modifier(RoomIdentitySurface())
                    .listRowInsets(EdgeInsets())
                }
                .listRowBackground(Color.clear)
                if room.peer != nil {
                    NavigationLink {
                        RoomMatrixContactHistoryView(matrix: matrix, owner: owner, room: room)
                    } label: {
                        Label("Encrypted history", systemImage: "bubble.left.and.bubble.right")
                    }
                    .accessibilityIdentifier("room-matrix-contact-history")
                }
                if let preference, let account = matrix.account {
                    Section {
                        Button("Edit contact", systemImage: "pencil") {
                            let target = RoomMatrixContactPreferenceTarget(matrix: matrix, owner: owner, account: account, room: room)
                            sheet = .edit(target, preference, sessionID: store.accountSessionID)
                        }
                        .accessibilityIdentifier("room-matrix-contact-edit")
                    }
                }
            } else {
                ContentUnavailableView("Contact unavailable", systemImage: "person.crop.circle")
            }
        }
        .scrollContentBackground(.hidden)
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle("Matrix contact")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if currentRoom != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { sheet = .technicalDetails } label: {
                        Label("Contact details", systemImage: "ellipsis").labelStyle(.iconOnly)
                    }
                    .accessibilityIdentifier("room-matrix-contact-more")
                }
            }
        }
        .toolbarVisibility(.hidden, for: .tabBar)
        .sheet(item: $sheet) { item in
            switch item {
            case .technicalDetails: technicalDetails
            case .edit(let target, let preference, let sessionID):
                RoomContactPreferencesEditor(store: store, preference: preference, accountSessionID: sessionID, matrixTarget: target)
            }
        }
        .task(id: inspectionRequest) {
            guard inspectionRequest != nil else { return }
            await matrix.inspectContact(roomID: room.id, owner: owner)
        }
        .onChange(of: inspectionRequest) { _, request in
            if request == nil { matrix.closeContact(roomID: room.id, owner: owner) }
        }
        .onChange(of: currentRoom == nil) { _, unavailable in
            if unavailable { sheet = nil }
        }
        .onDisappear { matrix.closeContact(roomID: room.id, owner: owner) }
    }

    private var technicalDetails: some View {
        NavigationStack {
            Form {
                if let room = currentRoom, let account = matrix.account,
                   matrix.permitsContactPreferences(room, owner: owner, account: account),
                   let peer = room.peer,
                   let server = peer.split(separator: ":", maxSplits: 1).dropFirst().first,
                   let ownServer = account.userId.split(separator: ":", maxSplits: 1).dropFirst().first {
                    Section {
                        RoomContactTechnicalField(title: "Matrix server", value: String(server))
                            .accessibilityIdentifier("room-matrix-contact-server")
                        LabeledContent("Connection", value: server.lowercased() == ownServer.lowercased()
                            ? String(localized: "Same Matrix server") : String(localized: "Federated Matrix server"))
                            .accessibilityIdentifier("room-matrix-contact-service")
                    }
                }
                switch inspection {
                case .checking:
                    ProgressView("Checking acceptance notice")
                        .accessibilityIdentifier("room-matrix-contact-checking")
                case .unavailable:
                    Section {
                        Label("Acceptance notice unavailable", systemImage: "person.crop.circle.badge.questionmark")
                            .accessibilityIdentifier("room-matrix-contact-unavailable")
                        if currentRoom != nil {
                            Button("Check acceptance notice") { check = UUID() }
                                .accessibilityIdentifier("room-matrix-contact-retry")
                        }
                    } footer: {
                        Text("The original encrypted notice and its referenced receipt are required.")
                    }
                case .checked(let peer):
                    Section {
                        Label("Acceptance notice checked", systemImage: "checkmark.shield")
                            .accessibilityIdentifier("room-matrix-contact-checked")
                        RoomContactTechnicalField(title: "Matrix ID", value: peer)
                            .accessibilityIdentifier("room-matrix-contact-id")
                    }
                }
            }
            .navigationTitle("Contact details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { sheet = nil }
                        .accessibilityIdentifier("room-matrix-contact-details-done")
                }
            }
        }
    }
}

private struct RoomMatrixContactHistoryView: View {
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner
    let room: RoomMatrixRoom

    @Environment(\.scenePhase) private var scenePhase
    @State private var loaded: Bool?

    private var generation: [String]? {
        guard matrix.owner == owner, scenePhase == .active, let peer = room.peer else { return nil }
        return matrix.rooms.first { $0.id == room.id && $0.peer == peer }?.contactGeneration
    }

    var body: some View {
        List {
            if generation != nil {
                let messages = matrix.messages[room.id] ?? []
                if loaded == true, !matrix.historyStartReached {
                    Button("Load earlier messages") {
                        Task { await matrix.loadEarlier(roomId: room.id, owner: owner) }
                    }
                    .disabled(matrix.isLoadingEarlier)
                }
                ForEach(messages) { message in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(message.isMine ? String(localized: "You") : room.title)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        switch message.body {
                        case .text(let content):
                            Text(verbatim: content)
                                .textSelection(.enabled)
                        case nil:
                            Text("Encrypted message")
                                .foregroundStyle(.secondary)
                        default:
                            Text("Attachment")
                                .foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityIdentifier("room-matrix-contact-message-\(message.id)")
                }
                if loaded == nil {
                    ProgressView("Loading encrypted history")
                } else if loaded == false {
                    Text("Encrypted history is unavailable.")
                        .foregroundStyle(.secondary)
                } else if messages.isEmpty || messages.allSatisfy({ $0.state == .unavailable }) {
                    Text("Use Matrix settings to restore your encrypted history.")
                        .foregroundStyle(.secondary)
                }
            } else {
                Text("Encrypted history is unavailable.")
                    .foregroundStyle(.secondary)
            }
        }
        .roomList()
        .navigationTitle(room.title)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: generation) {
            guard generation != nil else { return }
            loaded = nil
            let result = await matrix.loadMessages(roomId: room.id, owner: owner)
            if !Task.isCancelled { loaded = result }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { matrix.closeMessages(roomId: room.id, owner: owner) }
        }
        .onDisappear { matrix.closeMessages(roomId: room.id, owner: owner) }
        .modifier(RoomMatrixErrorAlert(matrix: matrix))
    }
}

private struct RoomMatrixChatView: View {
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner
    let room: RoomMatrixRoom
    let store: RoomStore

    private var composer: RoomMatrixComposerState {
        get { matrix.composer(in: room.id, owner: owner) }
        nonmutating set { matrix.setComposer(newValue, in: room.id, owner: owner) }
    }
    @State private var friendsSessionID: UUID
    @State private var replyForegroundGeneration = UUID()
    @State private var composerFocused = false
    @State private var isComposing = false
    @State private var nearBottom = true
    @State private var timestampReveal: CGFloat = 0
    @Environment(\.calendar) private var calendar
    @Environment(\.scenePhase) private var scenePhase
    @AccessibilityFocusState private var quoteFocus: String?
    @State private var pendingQuoteFocus: RoomMatrixReplyJump?
    @State private var quoteHistoryRequest: QuoteHistoryRequest?

    private struct QuoteHistoryRequest: Equatable {
        let timelineID: UUID
        let replyID: String
        let targetID: String
    }

    init(matrix: RoomMatrixTransport, owner: RoomMatrixOwner, room: RoomMatrixRoom, store: RoomStore) {
        self.matrix = matrix
        self.owner = owner
        self.room = room
        self.store = store
        _friendsSessionID = State(initialValue: store.accountSessionID)
    }

    private var hasCurrentReplyOwner: Bool {
        store.accountSessionID == friendsSessionID && store.matrixOwner == owner
    }

    private var messages: [RoomMatrixMessage] {
        matrix.owner == owner ? (matrix.messages[room.id] ?? []) : []
    }

    private var replyOriginal: RoomMatrixMessage? {
        guard hasCurrentReplyOwner, !composer.replyIsUnavailable else { return nil }
        return composer.replyTarget?.original(in: messages, timelineID: matrix.openTimelineID(roomID: room.id, owner: owner))
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { scroll in
                timeline(scroll: scroll)
            }
            if matrix.owner == owner, matrix.account != nil {
                composerBar
            }
        }
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle(room.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarVisibility(.hidden, for: .tabBar)
        .task(id: room.id) { _ = await matrix.loadMessages(roomId: room.id, owner: owner) }
        .task(id: quoteHistoryRequest) { [quoteHistoryRequest] in
            guard let request = quoteHistoryRequest else { return }
            await loadQuoteHistory(request)
        }
        .refreshable { _ = await matrix.loadMessages(roomId: room.id, owner: owner) }
        .toolbar {
            ToolbarItem(placement: .principal) {
                HStack(spacing: 6) {
                    RoomMatrixAvatarView(matrix: matrix, owner: owner, room: room)
                    Text(room.title).font(.headline).lineLimit(1)
                }
            }
        }
        .onDisappear {
            composerFocused = false
            pendingQuoteFocus = nil
            quoteHistoryRequest = nil
            quoteFocus = nil
            matrix.closeMessages(roomId: room.id, owner: owner)
        }
        .onChange(of: store.accountSessionID) { _, current in
            quoteHistoryRequest = nil
            if composer.replyTarget != nil || composer.sendingSubmission?.replyTarget != nil {
                composer = RoomMatrixComposerState()
            }
            friendsSessionID = current
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                replyForegroundGeneration = UUID()
                pendingQuoteFocus = nil
                quoteHistoryRequest = nil
                quoteFocus = nil
                if matrix.imagePreview?.roomID == room.id { matrix.closeImagePreview() }
                if matrix.textFilePreview?.roomID == room.id { matrix.closeTextFilePreview() }
            }
        }
        .onChange(of: matrix.imagePreview?.id) { _, preview in
            if preview != nil { pendingQuoteFocus = nil }
        }
        .onChange(of: matrix.textFilePreview?.id) { _, preview in
            if preview != nil { pendingQuoteFocus = nil }
        }
        .sheet(isPresented: Binding(
            get: { matrix.owner == owner && matrix.imagePreview?.roomID == room.id },
            set: { if !$0, matrix.imagePreview?.roomID == room.id { matrix.closeImagePreview() } }
        )) {
            RoomMatrixImagePreviewView(matrix: matrix)
        }
        .sheet(isPresented: Binding(
            get: { scenePhase == .active && matrix.owner == owner && matrix.textFilePreview?.roomID == room.id },
            set: { if !$0, matrix.textFilePreview?.roomID == room.id { matrix.closeTextFilePreview() } }
        )) {
            RoomMatrixTextFilePreviewView(matrix: matrix, owner: owner, roomID: room.id)
        }
        .modifier(RoomMatrixErrorAlert(matrix: matrix))
    }

    private var composerBar: some View {
        VStack(alignment: .leading, spacing: 6) {
            if composer.hasUnknownOutcome {
                Text("Send status unknown. Check this conversation for the message.")
                    .font(.footnote).foregroundStyle(.secondary)
                    .accessibilityIdentifier("room-matrix-send-unknown")
            }
            if composer.replyTarget != nil { replyDraft }
            HStack(alignment: .bottom, spacing: 12) {
                RoomChatInput(placeholder: String(localized: "Message"),
                              text: Binding(get: { composer.text }, set: { composer.replaceText($0) }),
                              focused: $composerFocused, isEditable: scenePhase == .active,
                              isComposing: $isComposing,
                              accessibilityID: "room-matrix-message-composer", onSend: send)
                    .frame(minHeight: 44)
                if composer.text.isEmpty, !isComposing {
                    RoomChatDictationButton(isEnabled: canDictate, onTranscript: appendDictation) { message in
                        if canDictate { matrix.errorMessage = message }
                    }
                    .id(store.accountSessionID)
                } else {
                    Button(action: send) {
                        Image(systemName: "arrow.up")
                            .font(.body.weight(.semibold))
                            .frame(width: 44, height: 44)
                            .foregroundStyle(RoomTheme.onAccent)
                            .background(RoomTheme.actionFill, in: .circle)
                    }
                    .buttonStyle(RoomSendButtonStyle())
                    .accessibilityLabel("Send")
                    .disabled(scenePhase != .active || isComposing || !composer.canSend ||
                              (composer.replyTarget != nil && replyOriginal == nil))
                    .accessibilityIdentifier("room-matrix-message-send")
                }
            }
        }
        .padding(.horizontal)
        .background(.bar)
    }

    private var canDictate: Bool {
        hasCurrentReplyOwner && !isComposing && !composer.isSending
            && matrix.openTimelineID(roomID: room.id, owner: owner) != nil
    }

    private func appendDictation(_ transcript: String) {
        guard scenePhase == .active, canDictate else { return }
        let draft = composer.text
        let separator = draft.isEmpty || draft.last?.isWhitespace == true ? "" : " "
        composer.replaceText(draft + separator + transcript)
        composerFocused = true
    }

    private func timeline(scroll: ScrollViewProxy) -> some View {
        let rows = messages
        let timelineID = matrix.openTimelineID(roomID: room.id, owner: owner)
        let replies = RoomMatrixReplyTargets(timelineID != nil ? rows : [])
        let canLoadEarlier = timelineID != nil && !matrix.historyStartReached
        let pending = pendingQuoteFocus
        let pendingIsCurrent = pending?.isCurrent(timelineID: timelineID, rows: rows, replies: replies)
        return ScrollView {
            LazyVStack(spacing: 10) {
                if !rows.isEmpty && !matrix.historyStartReached {
                    Button("Load earlier messages") {
                        Task { await matrix.loadEarlier(roomId: room.id, owner: owner) }
                    }
                    .font(.footnote)
                    .disabled(matrix.isLoadingEarlier || quoteHistoryRequest != nil)
                    .accessibilityIdentifier("room-matrix-load-earlier")
                }
                ForEach(Array(rows.enumerated()), id: \.element.displayID) { index, message in
                    let focusRequest = pending.flatMap { $0.targetID == message.id ? $0 : nil }
                    let previous = index > 0 ? rows[index - 1].time : nil
                    VStack(spacing: 10) {
                        if let date = message.time,
                           RoomChatTimeGrouping.startsGroup(at: date, after: previous, calendar: calendar) {
                            RoomChatTimeDivider(date: date, previous: previous)
                        }
                        messageRow(message, reference: replies.reference(for: message, canLoadEarlier: canLoadEarlier),
                                   timelineID: timelineID, scroll: scroll)
                    }
                    .id(message.displayID)
                    .task(id: focusRequest) {
                        // A lazy row may only be created after scrollTo. Already
                        // loaded rows run this task when the request changes.
                        guard let focusRequest else { return }
                        await Task.yield()
                        guard !Task.isCancelled, pendingQuoteFocus == focusRequest else { return }
                        let currentRows = messages
                        let currentID = matrix.openTimelineID(roomID: room.id, owner: owner)
                        pendingQuoteFocus = nil
                        if scenePhase == .active, matrix.imagePreview == nil, matrix.textFilePreview == nil,
                           focusRequest.isCurrent(timelineID: currentID, rows: currentRows,
                                                  replies: RoomMatrixReplyTargets(currentRows)) {
                            quoteFocus = focusRequest.targetID
                        }
                    }
                }
                ForEach(composer.unconfirmedSubmissions, id: \.id) { submission in
                    localSendRow(submission, status: "Send unconfirmed")
                }
                if let submission = composer.sendingSubmission {
                    localSendRow(submission, status: "Sending…")
                }
            }
            .padding()
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.bottom, for: .alignment)
        .defaultScrollAnchor(nearBottom ? .bottom : .top, for: .sizeChanges)
        .scrollDismissesKeyboard(.interactively)
        .roomChatTimestampSwipe(reveal: $timestampReveal)
        .onScrollGeometryChange(for: Bool.self) { geometry in
            let visibleBottom = geometry.contentOffset.y + geometry.containerSize.height - geometry.contentInsets.bottom
            return geometry.contentSize.height - visibleBottom <= 36
        } action: { _, current in
            nearBottom = current
        }
        .onChange(of: pendingIsCurrent) { _, current in
            if current == false, pendingQuoteFocus == pending { pendingQuoteFocus = nil }
        }
        .onChange(of: timelineID) { _, current in
            if pendingQuoteFocus?.timelineID != current { pendingQuoteFocus = nil }
            if quoteHistoryRequest?.timelineID != current { quoteHistoryRequest = nil }
            quoteFocus = nil
        }
    }

    private func messageRow(_ message: RoomMatrixMessage, reference: RoomMatrixReplyTargets.Reference,
                            timelineID: UUID?, scroll: ScrollViewProxy) -> some View {
        let canReply = timelineID != nil && message.supportsTextReply
        let canSelectReply = scenePhase == .active && hasCurrentReplyOwner && !composer.isSending
        let timestamp = message.time.map { $0.formatted(date: .omitted, time: .shortened) }
        return RoomChatTimestampRow(date: message.time, reveal: timestampReveal) {
            VStack(alignment: message.isMine ? .trailing : .leading, spacing: 4) {
                if !message.isMine {
                    HStack(spacing: 5) {
                        RoomMatrixAvatarView(matrix: matrix, owner: owner, room: room, message: message, size: 20)
                        Text(verbatim: message.sender).font(.caption).foregroundStyle(.secondary)
                    }
                }
                HStack(alignment: .bottom, spacing: 4) {
                    if message.isMine, canReply {
                        replyShortcut(for: message, isEnabled: canSelectReply)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        if message.replyTo != nil {
                            replyReference(for: message, reference: reference, timelineID: timelineID, scroll: scroll)
                        }
                        bubbleContent(message)
                    }
                    .padding(12)
                    .roomMessageBubble(isMine: message.isMine)
                    .contextMenu {
                        messageActions(message, timelineID: timelineID, canReply: canReply && canSelectReply)
                    }
                    if !message.isMine, canReply {
                        replyShortcut(for: message, isEnabled: canSelectReply)
                    }
                }
                if message.state == .sending {
                    Text("Queued").font(.caption).foregroundStyle(.secondary)
                } else if message.state == .failed {
                    Text("Send not confirmed").font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: message.isMine ? .trailing : .leading)
        }
        .accessibilityElement(children: .contain)
        .accessibilityValue(timestamp.map { String(localized: "Message time \($0)") } ?? "", isEnabled: timestamp != nil)
        .accessibilityFocused($quoteFocus, equals: message.id)
        .accessibilityIdentifier("room-matrix-message-\(message.id)")
    }

    private func replyShortcut(for message: RoomMatrixMessage, isEnabled: Bool) -> some View {
        Button("Reply", systemImage: "arrowshape.turn.up.left") { selectReply(message) }
            .labelStyle(.iconOnly)
            .font(.footnote)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .disabled(!isEnabled)
            .accessibilityIdentifier("room-matrix-reply-to-\(message.id)")
    }

    @ViewBuilder
    private func messageActions(_ message: RoomMatrixMessage, timelineID: UUID?, canReply: Bool) -> some View {
        if canReply {
            Button("Reply", systemImage: "arrowshape.turn.up.left") { selectReply(message) }
                .accessibilityIdentifier("room-matrix-message-reply")
        }
        if let timelineID, scenePhase == .active, hasCurrentReplyOwner, Self.decryptedText(of: message) != nil {
            let foreground = replyForegroundGeneration
            Button("Copy", systemImage: "doc.on.doc") {
                guard replyForegroundGeneration == foreground,
                      let text = currentDecryptedText(of: message, timelineID: timelineID) else { return }
                UIPasteboard.general.string = text
            }
            .accessibilityIdentifier("room-matrix-message-copy")
            ShareLink(item: RoomMatrixShareText(load: {
                guard replyForegroundGeneration == foreground else { return nil }
                return currentDecryptedText(of: message, timelineID: timelineID)
            }), preview: SharePreview(Text("Message"))) {
                Label("Forward or share", systemImage: "square.and.arrow.up")
            }
            .accessibilityIdentifier("room-matrix-message-share")
        }
    }

    private func currentDecryptedText(of message: RoomMatrixMessage, timelineID: UUID) -> String? {
        guard scenePhase == .active, hasCurrentReplyOwner,
              matrix.openTimelineID(roomID: room.id, owner: owner) == timelineID,
              let current = messages.first(where: { $0.id == message.id }),
              current.sender == message.sender, current.body == message.body else { return nil }
        return Self.decryptedText(of: current)
    }

    private static func decryptedText(of message: RoomMatrixMessage) -> String? {
        guard message.state == .sent, message.isRemoteOriginal, message.id.hasPrefix("$") else { return nil }
        switch message.body {
        case .text(let text) where text.contains(where: { !$0.isWhitespace }): return text
        case .image(_, let caption) where message.imageRevision != nil: return caption
        default: return nil
        }
    }

    @ViewBuilder
    private func replyReference(for message: RoomMatrixMessage, reference: RoomMatrixReplyTargets.Reference,
                                timelineID: UUID?, scroll: ScrollViewProxy) -> some View {
        switch reference {
        case .loaded(let quote):
            Button {
                let rows = messages
                guard scenePhase == .active,
                      let timelineID = matrix.openTimelineID(roomID: room.id, owner: owner), rows.contains(message),
                      RoomMatrixReplyTargets(rows).quote(for: message) == quote else { return }
                pendingQuoteFocus = RoomMatrixReplyJump(timelineID: timelineID, replyID: message.id, targetID: quote.eventID)
                if let target = rows.first(where: { $0.id == quote.eventID }) {
                    scroll.scrollTo(target.displayID, anchor: .center)
                }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Label("Quoted message", systemImage: "arrowshape.turn.up.left")
                    switch quote.body {
                    case .text(let text): Text(verbatim: text).lineLimit(2)
                    case .image: Text("Image attachment")
                    }
                }
                .multilineTextAlignment(.leading)
                .padding(.leading, 7)
                .frame(minHeight: 44, alignment: .leading)
                .overlay(alignment: .leading) { Capsule().fill(RoomTheme.accent).frame(width: 2) }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .font(.caption)
            .accessibilityHint("Go to the quoted message")
            .accessibilityIdentifier("room-matrix-reply-jump-\(message.id)")
        case .earlier:
            let loading = quoteHistoryRequest?.replyID == message.id
            Button {
                guard scenePhase == .active, hasCurrentReplyOwner, let timelineID, let targetID = message.replyTo,
                      quoteHistoryRequest == nil, !matrix.isLoadingEarlier else { return }
                quoteHistoryRequest = QuoteHistoryRequest(timelineID: timelineID, replyID: message.id, targetID: targetID)
            } label: {
                Group {
                    if loading {
                        ProgressView().accessibilityLabel("Loading earlier messages")
                    } else {
                        Label("Find quoted message", systemImage: "arrow.up")
                    }
                }
                .frame(minHeight: 44, alignment: .leading)
            }
            .buttonStyle(.plain)
            .font(.caption)
            .disabled(quoteHistoryRequest != nil || matrix.isLoadingEarlier)
            .accessibilityIdentifier("room-matrix-reply-load-\(message.id)")
        case .waitingForKey, .unavailable:
            let label: LocalizedStringKey = reference == .waitingForKey ? "Waiting for a room key" : "Quoted message unavailable"
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("room-matrix-reply-unavailable-\(message.id)")
        }
    }

    private func loadQuoteHistory(_ request: QuoteHistoryRequest) async {
        defer { if quoteHistoryRequest == request { quoteHistoryRequest = nil } }
        let rows = messages
        guard !Task.isCancelled, scenePhase == .active, hasCurrentReplyOwner,
              request.timelineID == matrix.openTimelineID(roomID: room.id, owner: owner),
              let reply = rows.first(where: { $0.id == request.replyID && $0.replyTo == request.targetID }),
              RoomMatrixReplyTargets(rows).reference(for: reply, canLoadEarlier: !matrix.historyStartReached) == .earlier else { return }
        await matrix.loadEarlier(roomId: room.id, owner: owner)
    }

    @ViewBuilder
    private func bubbleContent(_ message: RoomMatrixMessage) -> some View {
        switch message.body {
        case .text(let text):
            Text(verbatim: text)
        case .image(let filename, let caption):
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "photo").accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Image attachment").font(.subheadline.weight(.semibold))
                    if let filename {
                        Text(verbatim: filename).font(.subheadline)
                    }
                    if let caption {
                        Text(verbatim: caption)
                    }
                    if message.imageRevision != nil {
                        Button("Preview image") { matrix.openImagePreview(message, roomID: room.id, owner: owner) }
                            .accessibilityIdentifier("room-matrix-preview-\(message.id)")
                    } else {
                        Text("Preview unavailable").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        case .textFile(let filename):
            Button {
                guard scenePhase == .active else { return }
                matrix.openTextFilePreview(message, roomID: room.id, owner: owner)
            } label: {
                Label {
                    Text(verbatim: filename).multilineTextAlignment(.leading)
                } icon: {
                    Image(systemName: "doc.text").accessibilityHidden(true)
                }
                .frame(minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .accessibilityHint("Preview encrypted text")
            .accessibilityIdentifier("room-matrix-text-file-\(message.id)")
        case .unsupportedAttachment:
            Text("Encrypted attachment · Preview unavailable")
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("room-matrix-unsupported-attachment-\(message.id)")
        case nil:
            Text("Waiting for a room key")
        }
    }

    private var replyDraft: some View {
        let original = replyOriginal
        return HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                if let original, case .text(let text) = original.body {
                    Label("Replying to message", systemImage: "arrowshape.turn.up.left")
                        .font(.caption.weight(.semibold))
                    if let excerpt = RoomMatrixReplyTargets.excerpt(text) {
                        Text(verbatim: excerpt).font(.footnote).lineLimit(2)
                    }
                } else {
                    Text("This quote is unavailable. Your draft is still here.")
                        .font(.footnote)
                        .accessibilityIdentifier("room-matrix-reply-draft-unavailable")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                composer.removeReply()
                composerFocused = true
            } label: {
                Group {
                    if original == nil {
                        Text("Continue without quote").font(.footnote.weight(.semibold))
                    } else {
                        Label("Remove reply", systemImage: "xmark.circle").labelStyle(.iconOnly)
                    }
                }
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(composer.isSending)
            .accessibilityIdentifier("room-matrix-reply-draft-remove")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("room-matrix-reply-draft")
    }

    private func selectReply(_ message: RoomMatrixMessage) {
        guard scenePhase == .active, hasCurrentReplyOwner, !composer.isSending,
              let timelineID = matrix.openTimelineID(roomID: room.id, owner: owner),
              let target = RoomMatrixReplyTarget(message, timelineID: timelineID),
              target.original(in: messages, timelineID: timelineID) != nil else { return }
        composer.selectReply(target)
        composerFocused = true
    }

    private func localSendRow(_ submission: RoomMatrixComposerState.Submission, status: LocalizedStringKey) -> some View {
        VStack(alignment: .trailing, spacing: 4) {
            Text(submission.text)
                .padding(10)
                .background(RoomTheme.accent.opacity(0.12), in: .rect(cornerRadius: 16))
            Text(status)
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityIdentifier("room-matrix-local-send")
    }

    private func send() {
        guard scenePhase == .active, !isComposing, let account = matrix.account,
              let timelineID = matrix.openTimelineID(roomID: room.id, owner: owner),
              composer.replyTarget == nil || replyOriginal != nil,
              let submission = composer.begin() else { return }
        let foreground = replyForegroundGeneration
        let friendsSession = friendsSessionID
        func isSameReplyOwner() -> Bool {
            submission.replyTarget == nil || (store.accountSessionID == friendsSession && store.matrixOwner == owner)
        }
        Task {
            let outcome = await matrix.send(roomId: room.id, submission: submission, owner: owner, timelineID: timelineID) {
                composer.isPending(submission) && isSameReplyOwner()
                    && (submission.replyTarget == nil || replyForegroundGeneration == foreground)
            }
            guard matrix.owner == owner, matrix.account == account, isSameReplyOwner() else { return }
            composer.complete(submission, outcome: outcome)
        }
    }
}

private struct RoomMatrixShareText: Transferable {
    let load: @MainActor @Sendable () -> String?

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .utf8PlainText) { item in
            guard let text = await item.load() else { throw CocoaError(.userCancelled) }
            return Data(text.utf8)
        }
    }
}

private struct RoomMatrixImagePreviewView: View {
    let matrix: RoomMatrixTransport

    var body: some View {
        NavigationStack {
            Group {
                switch matrix.imagePreview?.state {
                case .loading:
                    ProgressView("Opening image")
                case .ready(let image):
                    Image(uiImage: UIImage(cgImage: image))
                        .resizable()
                        .scaledToFit()
                        .padding()
                        .accessibilityLabel("Encrypted image")
                        .accessibilityIdentifier("room-matrix-preview-image")
                default:
                    ContentUnavailableView("Image unavailable", systemImage: "photo")
                }
            }
            .navigationTitle("Image")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { matrix.closeImagePreview() }
                }
            }
            .accessibilityIdentifier("room-matrix-image-preview")
        }
    }
}

private struct RoomMatrixTextFilePreviewView: View {
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner
    let roomID: String

    @Environment(\.scenePhase) private var scenePhase

    private var state: RoomMatrixTextFilePreview.State? {
        guard scenePhase == .active, matrix.owner == owner, let preview = matrix.textFilePreview, preview.roomID == roomID,
              preview.expiresAt.map({ ContinuousClock.now < $0 }) != false else { return nil }
        return preview.state
    }

    var body: some View {
        NavigationStack {
            Group {
                switch state {
                case .loading:
                    ProgressView("Opening text attachment")
                case .ready(let name, let text):
                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            Text(verbatim: name)
                                .font(.headline)
                                .accessibilityAddTraits(.isHeader)
                            Text(verbatim: text)
                                .font(.body.monospaced())
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityIdentifier("room-matrix-text-file-content")
                        }
                        .padding()
                    }
                case .unavailable:
                    ContentUnavailableView("Text attachment unavailable", systemImage: "doc.text")
                case nil:
                    Color.clear
                }
            }
            .navigationTitle("Text attachment")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { matrix.closeTextFilePreview() }
                }
            }
            .accessibilityIdentifier("room-matrix-text-file-preview")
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
