import CoreImage.CIFilterBuiltins
import CoreTransferable
import SafariServices
import UniformTypeIdentifiers
import SwiftUI
import UIKit
import WebKit

struct RoomAgentCardIdentityView: View {
    let name: String
    let description: String
    let profile: RoomAgentCardProfile?
    var size: CGFloat = 72
    var avatar: RoomAvatarContent? = nil
    var store: RoomStore? = nil
    var shareAvatarEffect: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            RoomAvatar(name: name, kind: .agent, size: size,
                       content: avatar ?? .init(profile: profile), store: store)
                .modifier(RoomShareMotionEffect(value: shareAvatarEffect))
            Text(name)
                .font(.largeTitle.weight(.bold))
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("room-agent-card-name")
            if !description.isEmpty {
                Text(description).font(.body).foregroundStyle(.secondary)
                    .accessibilityIdentifier("room-agent-card-description")
            }
            if let model = profile?.model {
                Label {
                    Text([model.name, model.provider, model.thinking].compactMap { $0 }.joined(separator: " · "))
                } icon: {
                    Image(systemName: "cpu")
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(RoomTheme.accent)
                .accessibilityIdentifier("room-agent-card-model")
            }
            if let harness = profile?.harness, harness.caseInsensitiveCompare(name) != .orderedSame {
                Text(harness == "codex" ? "Codex" : harness == "pi" ? "Pi" : harness)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.secondary)
            }
        }
        .multilineTextAlignment(.leading)
        .modifier(RoomIdentitySurface())
    }

}

struct RoomShareGuideContent: View {
    let guide: RoomShareOnboarding
    var disabled = false
    var onPick: ((String) -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let welcome = guide.welcome {
                Text(welcome)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("room-share-welcome")
            }
            if let starters = guide.starters, !starters.isEmpty {
                Text(onPick == nil ? "You could ask" : "Try a starter question")
                    .font(.subheadline.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                ForEach(Array(starters.enumerated()), id: \.offset) { index, starter in
                    if let onPick {
                        Button { onPick(starter) } label: {
                            Text(starter)
                                .multilineTextAlignment(.leading)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        }
                        .buttonStyle(.bordered)
                        .disabled(disabled)
                        .accessibilityIdentifier("room-share-starter-\(index)")
                    } else {
                        Text(starter)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct RoomShareMotionEffect: ViewModifier {
    let value: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var playback = 0

    func body(content: Content) -> some View {
        if let value, let effect = RoomShareEffect(rawValue: value), !reduceMotion {
            let entrance = effect == .fade || effect == .rise
            content.keyframeAnimator(initialValue: 0.0, trigger: playback) { view, progress in
                view
                    .opacity(entrance ? 1 - progress : 1)
                    .offset(y: effect == .rise ? 8 * progress : effect == .float ? -4 * progress : 0)
                    .scaleEffect(effect == .pulse ? 1 + 0.06 * progress : 1)
                    .overlay {
                        if effect == .glow {
                            RoundedRectangle(cornerRadius: 15).strokeBorder(RoomTheme.accent.opacity(0.28 * progress), lineWidth: 3)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
            } keyframes: { _ in
                if entrance {
                    MoveKeyframe(1.0)
                    CubicKeyframe(0.0, duration: 0.38)
                } else {
                    let duration = effect == .glow ? 0.45 : 0.85
                    CubicKeyframe(1.0, duration: duration)
                    CubicKeyframe(0.0, duration: duration)
                    CubicKeyframe(1.0, duration: duration)
                    CubicKeyframe(0.0, duration: duration)
                }
            }
            .task(id: effect) { playback += 1 }
        } else {
            content
        }
    }
}

struct RoomAgentPortrait: View {
    let profile: RoomAgentCardProfile
    let size: CGFloat
    var image: UIImage? = nil

    private static let assets = [
        "agentroom": "Roomie", "codex": "AgentCardCodex", "pi": "AgentCardPi", "claude": "AgentCardClaude",
        "gemini": "AgentCardGemini", "opencode": "AgentCardOpenCode", "grokbot": "AgentCardGrok",
        "muse": "AgentCardMuse", "dots": "AgentCardCodex", "cue": "AgentCardCue",
    ]

    var body: some View {
        ZStack {
            tint(profile.color).opacity(0.14)
            if let image = image ?? RoomPortraitImage.decode(profile.portraitPng) {
                Image(uiImage: image).resizable().scaledToFit()
            } else if let svg = profile.portraitSvg, svg.utf8.count <= 32_000, Data(base64Encoded: svg) != nil {
                LocalAgentPortrait(svg: svg).id(svg)
            } else if profile.avatar == nil, profile.icon == "auto",
                      let harness = profile.harness, let asset = Self.assets[harness] {
                Image(asset).resizable().scaledToFit().padding(harness == "agentroom" ? 0 : size * 0.2)
            } else {
                Image(systemName: icon(profile.icon))
                    .font(.system(size: size * 0.43, weight: .medium))
                    .foregroundStyle(tint(profile.color))
            }
        }
        .frame(width: size, height: size)
    }

    private func icon(_ name: String?) -> String {
        switch name {
        case "spark": "sparkles"
        case "code": "chevron.left.forwardslash.chevron.right"
        case "research": "magnifyingglass"
        case "write": "pencil"
        case "compass": "location.north"
        case "brain": "brain"
        case "person": "person"
        default: "terminal"
        }
    }

    private func tint(_ color: String?) -> Color {
        switch color {
        case "blue": Color(red: 0.32, green: 0.50, blue: 0.81)
        case "violet": Color(red: 0.57, green: 0.45, blue: 0.77)
        case "orange": Color(red: 0.79, green: 0.51, blue: 0.24)
        case "rose": Color(red: 0.75, green: 0.44, blue: 0.57)
        default: RoomTheme.accent
        }
    }
}

private struct LocalAgentPortrait: UIViewRepresentable {
    let svg: String

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        view.isUserInteractionEnabled = false
        view.loadHTMLString("""
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
            <style>body{margin:0;background:transparent}img{display:block;width:100vw;height:100vh;object-fit:contain}</style>
            <img alt="" src="data:image/svg+xml;base64,\(svg)">
            """, baseURL: nil)
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

private struct RoomContactAgentIdentity: View {
    let name: String
    let detail: String
    let avatar: RoomAvatarContent
    var store: RoomStore? = nil

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            RoomAvatar(name: name, kind: .agent, size: 42, content: avatar, store: store)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: name).font(.headline)
                if !detail.isEmpty {
                    Text(verbatim: detail).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
    }
}

struct RoomContactTechnicalField: View {
    let title: LocalizedStringKey
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(verbatim: value).font(.subheadline).textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

struct RoomContactAgentsView: View {
    let store: RoomStore
    let route: RoomContactRoute
    let isActive: Bool
    let openChat: (RoomChat) -> Void
    let openFeaturedAgent: @MainActor (URL, RoomContactProfile.Relationship) async -> Void

    private enum Sheet: Identifiable {
        case technicalDetails
        case edit(RoomContactPreference)

        var id: String {
            switch self {
            case .technicalDetails: "technicalDetails"
            case .edit: "edit"
            }
        }
    }

    private struct ProfileRead: Equatable {
        let route: RoomContactRoute
        let relationship: RoomContactProfile.Relationship
        let refresh: UUID
    }

    private struct FeaturedAgentRead: Equatable {
        let url: URL
        let profile: ProfileRead
    }

    @Environment(\.scenePhase) private var scenePhase
    @State private var sheet: Sheet?
    @State private var refresh = UUID()
    @State private var loadedProfile: (read: ProfileRead, content: RoomContactProfileContent)?
    @State private var selectedAgentURL: URL?

    private var profileRead: ProfileRead? {
        guard isActive, scenePhase == .active, let profile = store.contactProfile(for: route) else { return nil }
        return ProfileRead(route: route, relationship: profile.relationship, refresh: refresh)
    }

    private var featuredAgentRead: FeaturedAgentRead? {
        guard let url = selectedAgentURL, let profile = profileRead, sheet == nil else { return nil }
        return FeaturedAgentRead(url: url, profile: profile)
    }

    var body: some View {
        let profile = store.contactProfile(for: route)
        let content = loadedProfile.flatMap { $0.read == profileRead ? $0.content : nil }
        let preference = store.contactPreferences?[route.code]
        List {
            if let profile {
                Section {
                    identity(profile, bio: content?.bio)
                        .modifier(RoomIdentitySurface())
                        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 10, trailing: 16))
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                if let content, !content.agents.isEmpty {
                    Section {
                        featuredAgentCards(content.agents)
                    }
                    .listRowBackground(Color.clear)
                }
                let invitations = store.receivedAgentInvitations.filter { $0.owner.code == route.code }
                if !invitations.isEmpty {
                    Section {
                        sharedAgentCards(invitations)
                    }
                }
                if store.contactPreferences != nil {
                    privateDetails(preference)
                }
            } else {
                ContentUnavailableView("Contact unavailable", systemImage: "person.crop.circle")
                    .listRowBackground(Color.clear)
            }
            if store.accountSessionID == route.sessionID {
                RoomReceivedAgentListControls(store: store)
            }
        }
        .roomList()
        .navigationTitle("Contact")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if profile != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { sheet = .technicalDetails } label: {
                        Label("Contact details", systemImage: "ellipsis").labelStyle(.iconOnly)
                    }
                    .accessibilityIdentifier("room-contact-more")
                }
            }
        }
        .refreshable { await refreshProfile() }
        .task(id: profileRead) {
            guard let read = profileRead else {
                loadedProfile = nil
                return
            }
            while !Task.isCancelled, read == profileRead {
                let content = await store.loadContactProfileContent(for: read.route, relationship: read.relationship)
                guard !Task.isCancelled, read == profileRead else { return }
                loadedProfile = content.map { (read, $0) }
                if let url = selectedAgentURL, content?.agents.contains(where: {
                    store.contactFeaturedAgentURL($0, for: route) == url
                }) != true {
                    selectedAgentURL = nil
                }
                try? await Task.sleep(for: .seconds(15))
            }
        }
        .task(id: featuredAgentRead) {
            guard let read = featuredAgentRead else { return }
            await openFeaturedAgent(read.url, read.profile.relationship)
            if !Task.isCancelled, read == featuredAgentRead { selectedAgentURL = nil }
        }
        .sheet(item: $sheet) { destination in
            switch destination {
            case .technicalDetails:
                if let profile = store.contactProfile(for: route) {
                    technicalDetails(profile)
                }
            case .edit(let preference):
                if store.contactProfile(for: route) != nil {
                    RoomContactPreferencesEditor(store: store, preference: preference,
                                                 accountSessionID: route.sessionID)
                }
            }
        }
        .onChange(of: sheet?.id) { _, sheetID in
            if sheetID != nil { selectedAgentURL = nil }
        }
        .onChange(of: profile?.relationship) { _, _ in
            sheet = nil
            selectedAgentURL = nil
        }
        .onChange(of: isActive) { _, active in
            if !active {
                sheet = nil
                selectedAgentURL = nil
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { selectedAgentURL = nil }
        }
        .accessibilityIdentifier("room-agent-owner-detail")
    }

    private func refreshProfile() async {
        selectedAgentURL = nil
        await store.refreshContact(route)
        guard !Task.isCancelled else { return }
        selectedAgentURL = nil
        refresh = UUID()
    }

    private func identity(_ profile: RoomContactProfile, bio: String?) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 9) {
                RoomAvatar(name: profile.person.name, kind: .person, size: 72, content: .init(personID: profile.person.code))
                Text(verbatim: profile.person.name).font(.largeTitle.weight(.bold))
                if let relationship = profile.relationship.title {
                    Text(relationship)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(RoomTheme.accent)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("room-contact-identity")
            if let bio, !bio.isEmpty {
                Text(verbatim: bio)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("room-contact-bio")
            }
            if profile.relationship.canMessage {
                RoomPrimaryButton(title: "Message", systemImage: "bubble.left.fill") {
                    Task {
                        if let chat = await store.openContactMessage(route) { openChat(chat) }
                    }
                }
                .accessibilityIdentifier("room-agent-owner-message")
            }
        }
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func technicalDetails(_ profile: RoomContactProfile) -> some View {
        NavigationStack {
            Form {
                RoomContactTechnicalField(title: "Friends code", value: profile.person.code)
                    .accessibilityIdentifier("room-contact-friend-code")
                if let hostname = profile.serviceHostname {
                    RoomContactTechnicalField(title: "Friends service", value: hostname)
                        .accessibilityIdentifier("room-contact-service")
                }
            }
            .navigationTitle("Contact details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { sheet = nil }
                        .accessibilityIdentifier("room-contact-details-done")
                }
            }
        }
    }

    private func featuredAgentCards(_ agents: [RoomContactProfileContent.Agent]) -> some View {
        ForEach(Array(agents.prefix(3).enumerated()), id: \.offset) { index, agent in
            VStack(alignment: .leading, spacing: 8) {
                RoomContactAgentIdentity(name: agent.name, detail: agent.description,
                                         avatar: .init(profile: agent.portrait?.metadata))
                if !agent.sample.isEmpty {
                    DisclosureGroup("Sample work") {
                        Text(verbatim: agent.sample).font(.subheadline).foregroundStyle(.secondary)
                    }
                    .font(.subheadline)
                }
                if let url = store.contactFeaturedAgentURL(agent, for: route) {
                    Button { selectedAgentURL = url } label: {
                        Label("Open Agent card", systemImage: "arrow.up.right.square")
                            .frame(minHeight: 44)
                    }
                    .buttonStyle(.bordered)
                    .disabled(selectedAgentURL != nil)
                    .accessibilityLabel("Open Agent card for \(agent.name)")
                    .accessibilityIdentifier("room-contact-featured-agent-open-\(index)")
                }
            }
            .padding(.vertical, 4)
            .accessibilityIdentifier("room-contact-featured-agent-\(index)")
        }
    }

    private func sharedAgentCards(_ invitations: [RoomReceivedAgentInvitation]) -> some View {
        let ordered = invitations.filter { $0.status == .pending } + invitations.filter { $0.status != .pending }
        let grants = Dictionary(grouping: ordered, by: \.sharedAgentKey)
        var seen = Set<String>()
        let keys = ordered.map(\.sharedAgentKey).filter { seen.insert($0).inserted }
        return ForEach(keys, id: \.self) { key in
            if let shares = grants[key],
               let latest = shares.max(by: { ($0.createdAt ?? .distantPast) < ($1.createdAt ?? .distantPast) }) {
                let shareNumbers = RoomReceivedAgentInvitation.matchingLabelNumbers(in: shares)
                RoomContactAgentIdentity(name: latest.agent.name, detail: latest.agent.description,
                                         avatar: store.invitationAvatar(latest), store: store)
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden, edges: .bottom)
                    .accessibilityIdentifier("room-received-agent-card-\(key)")
                ForEach(shares) { invitation in
                    RoomReceivedAgentRow(store: store, route: route, invitation: invitation,
                                         headingAgent: latest.agent, shareNumber: shareNumbers[invitation.id], openChat: openChat)
                        .listRowBackground(Color.clear)
                }
            }
        }
    }

    private func privateDetails(_ preference: RoomContactPreference?) -> some View {
        Section("Private contact details") {
            if let preference {
                if !preference.alias.isEmpty {
                    field("Private alias", preference.alias)
                        .roomDirectoryListRow()
                        .accessibilityIdentifier("room-contact-private-alias")
                }
                if !preference.note.isEmpty {
                    field("Private note", preference.note)
                        .roomDirectoryListRow()
                        .accessibilityIdentifier("room-contact-private-note")
                }
                if !preference.labels.isEmpty {
                    field("Contact tags", preference.labels.joined(separator: " · "))
                        .roomDirectoryListRow()
                }
            }
            Button {
                guard store.contactProfile(for: route) != nil, let preferences = store.contactPreferences else { return }
                sheet = .edit(preferences[route.code] ?? .init(code: route.code))
            } label: {
                RoomDirectoryActionLabel(title: "Edit contact", symbol: "person.crop.circle.badge.checkmark")
            }
            .roomDirectoryListRow()
            .accessibilityIdentifier("room-edit-contact")
        }
        .listSectionSeparator(.hidden)
    }

    private func field(_ title: LocalizedStringKey, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(verbatim: value).font(.subheadline)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private extension RoomContactProfile.Relationship {
    var title: LocalizedStringResource? {
        switch self {
        case .following: "Following"
        case .follower: "Follows you"
        case .acceptedFriend, .mutualContact, .shareOnly: nil
        }
    }
}

struct RoomMatrixContactPreferenceTarget {
    let matrix: RoomMatrixTransport
    let owner: RoomMatrixOwner
    let account: RoomMatrixAccount
    let room: RoomMatrixRoom
}

struct RoomContactPreferencesEditor: View {
    let store: RoomStore
    let accountSessionID: UUID
    let original: RoomContactPreference
    let matrixTarget: RoomMatrixContactPreferenceTarget?

    @State private var preference: RoomContactPreference
    @State private var newLabel = ""
    @State private var saving = false
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    init(store: RoomStore, preference: RoomContactPreference, accountSessionID: UUID,
         matrixTarget: RoomMatrixContactPreferenceTarget? = nil) {
        self.store = store
        self.accountSessionID = accountSessionID
        self.original = preference
        self.matrixTarget = matrixTarget
        _preference = State(initialValue: preference)
    }

    private var isCurrent: Bool {
        guard store.accountSessionID == accountSessionID else { return false }
        guard let target = matrixTarget else { return true }
        return store.matrixOwner == target.owner && target.matrix.permitsContactPreferences(
            target.room, owner: target.owner, account: target.account)
    }

    private var exceedsLength: Bool {
        if matrixTarget != nil {
            return preference.alias.unicodeScalars.count > 80 || preference.note.unicodeScalars.count > 512
        }
        return preference.alias.utf16.count > 64 || preference.note.utf16.count > 500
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
                    TextField("Private alias", text: $preference.alias)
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
                    Toggle(matrixTarget == nil ? "Favorite contact" : "Pin contact", isOn: $preference.favorite)
                        .accessibilityIdentifier("room-contact-favorite")
                    Toggle(matrixTarget == nil ? "Hide from Contacts" : "Archive contact", isOn: $preference.hidden)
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
                        .disabled(saving || !label.isEmpty || exceedsLength || !isCurrent)
                        .accessibilityIdentifier("room-contact-save")
                }
            }
        }
        .interactiveDismissDisabled(saving)
        .onChange(of: isCurrent, initial: true) {
            if !isCurrent { dismiss() }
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
                if let target = matrixTarget {
                    try await target.matrix.saveContactPreference(draft, original: original, room: target.room,
                        owner: target.owner, account: target.account, isCurrent: { isCurrent })
                } else {
                    try await store.saveContactPreference(draft, expectedSessionID: accountSessionID)
                }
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
    var separatorVisibility: Visibility = .automatic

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
            .listRowSeparator(separatorVisibility)
        }
        if store.receivedAgentInvitationCursor != nil {
            Button("Load more Agent invitations") { Task { await store.refreshReceivedAgents(more: true) } }
                .disabled(store.receivedAgentInvitationLoad != nil)
                .listRowBackground(Color.clear)
                .listRowSeparator(separatorVisibility)
                .accessibilityIdentifier("room-received-agent-more")
        }
    }
}

private struct RoomReceivedAgentRow: View {
    let store: RoomStore
    let route: RoomContactRoute
    let invitation: RoomReceivedAgentInvitation
    let headingAgent: RoomReceivedAgentInvitation.Agent
    let shareNumber: Int?
    let openChat: (RoomChat) -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        TimelineView(.explicit(accessDates)) { context in
            invitationCard(status: invitation.accessStatus(at: context.date), shareExpired: invitation.isShareExpired(at: context.date))
        }
    }

    private var accessDates: [Date] {
        let now = Date()
        let deadlines = invitation.status == .accepted ? [invitation.guestChatDeadline, invitation.shareExpiresAt] : [invitation.shareExpiresAt]
        return [now] + Set(deadlines.compactMap { $0 }.filter { $0 > now }).sorted()
    }

    private func invitationCard(status: RoomReceivedAgentInvitation.Status, shareExpired: Bool) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            if invitation.agent.name != headingAgent.name {
                Text(invitation.agent.name).font(.subheadline.weight(.medium))
            }
            if !invitation.agent.description.isEmpty && invitation.agent.description != headingAgent.description {
                Text(invitation.agent.description).font(.caption).foregroundStyle(.secondary)
            }
            if !shareExpired, status == .pending, let guide = invitation.agent.onboarding, guide.hasContent {
                RoomShareGuideContent(guide: guide)
            }
            if invitation.shareTitle != nil || shareNumber != nil {
                VStack(alignment: .leading, spacing: 2) {
                    if let shareNumberLabel = RoomReceivedAgentInvitation.shareNumberLabel(shareNumber) {
                        Text(shareNumberLabel)
                    }
                    if let shareTitle = invitation.shareTitle {
                        Text(shareTitle)
                        if let createdAt = invitation.createdAt {
                            Text(createdAt, format: .dateTime.month().day().hour().minute().second())
                        }
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .accessibilityElement(children: .combine)
            }
            Text(shareExpired ? "Sharing link expired" : statusTitle(status))
                .font(.caption.weight(.medium))
                .foregroundStyle(status == .accepted ? RoomTheme.accent : Color.secondary)
                .accessibilityIdentifier("room-received-agent-status-\(invitation.id)")
            if invitation.requiresApproval == true &&
                (status == .pending || (status == .accepted && invitation.waitsForFirstApproval)) {
                Text("First message requires owner approval")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("room-received-agent-approval-policy")
            }
            if status == .accepted, let expiry = invitation.guestChatDeadline {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Chat available until")
                    Text(expiry, format: .dateTime.year().month().day().hour().minute())
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("room-received-agent-expiry-\(invitation.id)")
            }
            actions(for: status)
                .disabled(store.receivedAgentInvitationActions.contains(invitation.id))
        }
        .padding(.vertical, 4)
    }

    private var grantContext: String {
        invitation.shareContext(number: shareNumber)
    }

    private func statusTitle(_ status: RoomReceivedAgentInvitation.Status) -> LocalizedStringKey {
        switch status {
        case .pending: "Pending"
        case .accepted: invitation.waitsForFirstApproval ? "Invitation accepted" : "Guest chat available"
        case .declined: "Declined"
        case .awaitingApproval: "Awaiting owner approval"
        case .denied: "Access denied"
        case .expired: "Access expired"
        }
    }

    @ViewBuilder
    private func actions(for status: RoomReceivedAgentInvitation.Status) -> some View {
        if status == .pending {
            let layout = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                : AnyLayout(HStackLayout(spacing: 8))
            layout {
                Button {
                    Task { await store.answerReceivedAgent(invitation.id, from: route, decision: .accept) }
                } label: {
                    Text("Accept").frame(minHeight: 44)
                }
                .roomProminentButtonStyle()
                .accessibilityLabel(Text("Accept \(grantContext)"))
                .accessibilityIdentifier("room-received-agent-accept-\(invitation.id)")
                Button {
                    Task { await store.answerReceivedAgent(invitation.id, from: route, decision: .decline) }
                } label: {
                    Text("Decline").frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
                .accessibilityLabel(Text("Decline \(grantContext)"))
                .accessibilityIdentifier("room-received-agent-decline-\(invitation.id)")
            }
        } else if invitation.canOpenChat, status != .declined {
            let mayChat = status == .accepted
            let title: LocalizedStringKey = mayChat
                ? (invitation.waitsForFirstApproval ? "Open Agent conversation" : "Continue conversation")
                : "View access"
            let actionLabel: LocalizedStringKey = mayChat
                ? (invitation.waitsForFirstApproval ? "Open Agent conversation for \(grantContext)" : "Continue conversation for \(grantContext)")
                : "View access for \(grantContext)"
            Button {
                Task {
                    if let chat = await store.openReceivedAgent(invitation.id, from: route) { openChat(chat) }
                }
            } label: {
                Label(title, systemImage: mayChat ? "bubble.left" : "lock.shield")
                    .frame(minHeight: 44)
            }
            .buttonStyle(.bordered)
            .accessibilityLabel(Text(actionLabel))
            .modifier(RoomShareMotionEffect(value: mayChat && !invitation.isShareExpired(at: Date()) ? invitation.agent.onboarding?.motion?.cue : nil))
            .accessibilityIdentifier(mayChat ? "room-received-agent-open-\(invitation.id)" : "room-received-agent-access-\(invitation.id)")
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
                        RoomAgentCardIdentityView(name: current.name, description: current.description, profile: current.profile,
                                                  shareAvatarEffect: current.onboarding?.motion?.avatar)
                            .modifier(RoomShareMotionEffect(value: current.onboarding?.motion?.entrance))
                        if let guide = current.onboarding, guide.hasContent {
                            RoomShareGuideContent(guide: guide)
                        }
                        if let owner = current.ownerName { Text(owner).foregroundStyle(.secondary) }
                        if current.requiresApproval && !current.declined {
                            Label("First message requires owner approval", systemImage: "lock")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        if current.declined {
                            Label("You declined this invitation. Ask the owner to share again.", systemImage: "xmark.circle")
                                .foregroundStyle(.secondary)
                        } else if current.canOpenNatively {
                            RoomPrimaryButton(title: "Open conversation", systemImage: "bubble.left") { begin(current) }
                                .disabled(loading)
                                .modifier(RoomShareMotionEffect(value: current.onboarding?.motion?.cue))
                        } else if current.isPublic {
                            RoomPrimaryButton(title: "Open web conversation", systemImage: "arrow.up.right.square") {
                                showWebsite = true
                            }
                            .modifier(RoomShareMotionEffect(value: current.onboarding?.motion?.cue))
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


struct RoomLinkShareActions: View {
    let url: URL
    let name: String
    var shareIdentifier = "room-share-link"

    private enum Sheet: String, Identifiable {
        case qr, website
        var id: Self { self }
    }

    @State private var sheet: Sheet?
    @State private var copied = false

    var body: some View {
        Group {
            ShareLink(item: url, subject: Text(name)) {
                Label("Share link", systemImage: "square.and.arrow.up")
            }
            .accessibilityIdentifier(shareIdentifier)
            .sheet(item: $sheet) { sheet in
                switch sheet {
                case .qr: RoomShareQRCode(url: url, name: name)
                case .website: RoomSharedWebsite(url: url).ignoresSafeArea()
                }
            }
            Button(copied ? "Link copied" : "Copy link", systemImage: copied ? "checkmark" : "link") {
                UIPasteboard.general.url = url
                copied = true
                AccessibilityNotification.Announcement(String(localized: "Link copied")).post()
            }
            .accessibilityIdentifier("room-share-copy")
            Button("Show QR code", systemImage: "qrcode") { sheet = .qr }
                .accessibilityIdentifier("room-share-qr")
            Button("Open in browser", systemImage: "safari") { sheet = .website }
                .accessibilityIdentifier("room-share-browser")
        }
        .listRowBackground(RoomTheme.surface)
    }
}

private struct RoomShareQRCode: View {
    let url: URL
    let name: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    Text(name).font(.title2.weight(.semibold)).multilineTextAlignment(.center)
                    if let png = Self.png(for: url), let qr = UIImage(data: png) {
                        Image(uiImage: qr)
                            .interpolation(.none)
                            .resizable()
                            .scaledToFit()
                            .frame(maxWidth: 228, maxHeight: 228)
                            .accessibilityLabel("Share link QR code")
                            .accessibilityIdentifier("room-share-qr-image")
                        ShareLink(item: QRImage(png: png), preview: SharePreview(Text(name), image: Image(uiImage: qr))) {
                            Label("Share QR image", systemImage: "square.and.arrow.up")
                        }
                        .roomProminentButtonStyle()
                    } else {
                        Text("Couldn’t create a QR code. Share the link instead.")
                        ShareLink(item: url)
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity)
            }
            .background(RoomTheme.page.ignoresSafeArea())
            .navigationTitle("QR code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }.accessibilityIdentifier("room-share-qr-done")
                }
            }
        }
    }

    private struct QRImage: Transferable {
        let png: Data

        static var transferRepresentation: some TransferRepresentation {
            DataRepresentation(exportedContentType: .png) { $0.png }
        }
    }

    private static func png(for url: URL) -> Data? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(url.absoluteString.utf8)
        filter.correctionLevel = "M"
        guard let code = filter.outputImage else { return nil }
        let extent = code.extent.insetBy(dx: -4, dy: -4)
        let padded = code.composited(over: CIImage(color: .white).cropped(to: extent))
        let scaled = padded.transformed(by: CGAffineTransform(scaleX: 10, y: 10))
        guard let image = CIContext().createCGImage(scaled, from: scaled.extent) else { return nil }
        return UIImage(cgImage: image).pngData()
    }
}
