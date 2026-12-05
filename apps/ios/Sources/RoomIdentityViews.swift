import ActivityKit
import AuthenticationServices
import PhotosUI
import AVFoundation
import CoreImage.CIFilterBuiltins
import SwiftUI
import UIKit
import UserNotifications
import VisionKit

struct RoomLoginView: View {
    let store: RoomStore

    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @Environment(\.scenePhase) private var scenePhase
    @State private var email = ""
    @State private var code = ""
    @State private var challenge: RoomStore.ChallengeReply?
    @FocusState private var focusedField: Field?
    @State private var showEmail = false
    @State private var providerNeedsEmail = false
    @State private var useProviderAddress = false
    @State private var submitting = false
    @State private var showServiceSettings = false
    @State private var signInRetry = 0

    private enum Field { case email, code }

    private struct SignInLoad: Equatable {
        let phase: ScenePhase
        let address: String
        let retry: Int
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    signInHeader
                    if RoomHTTP.origin(store.serviceAddress) == nil {
                        Button("Set up your Pile In service") { showServiceSettings = true }
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("room-login-configure-service")
                    } else {
                        signInOptions
                        if submitting { ProgressView().frame(maxWidth: .infinity) }
                    }
                }
                .padding(24)
                .frame(maxWidth: 430)
                .background(RoomTheme.surface, in: .rect(cornerRadius: 24))
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 24)
                .padding(.top, 48)
                .padding(.bottom, 28)
            }
            .background(RoomTheme.page.ignoresSafeArea())
            .scrollDismissesKeyboard(.interactively)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Connection settings", systemImage: "gearshape") { showServiceSettings = true }
                        .accessibilityIdentifier("room-login-settings")
                        .disabled(submitting)
                }
            }
        }
        .sheet(isPresented: $showServiceSettings) {
            RoomServiceView(store: store)
        }
        .task(id: SignInLoad(phase: scenePhase, address: store.serviceAddress, retry: signInRetry)) {
            guard scenePhase == .active else { return }
            await store.loadSignInMethods()
        }
        .onChange(of: store.serviceAddress) {
            email = ""
            code = ""
            challenge = nil
            showEmail = false
            providerNeedsEmail = false
            useProviderAddress = false
            focusedField = nil
        }
        .accessibilityIdentifier("room-login")
    }

    private var signInHeader: some View {
        let title: LocalizedStringKey = challenge != nil ? "Enter your code"
            : providerNeedsEmail ? "Verify your email" : showEmail ? "Sign in with email" : "Sign in to Pile In"
        return VStack(spacing: 10) {
            Image("PileInMark")
                .resizable()
                .scaledToFit()
                .frame(width: 58, height: 58)
                .clipShape(.rect(cornerRadius: 14))
                .accessibilityHidden(true)
            Text(title)
                .font(.title2.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            Group {
                if let challenge {
                    if let expiresAt = challenge.expiresAt {
                        Text("Code sent to \(email). Valid until \(expiresAt.formatted(date: .omitted, time: .shortened)).")
                    } else {
                        Text("Enter the code sent to \(email).")
                    }
                } else {
                    let hint: LocalizedStringKey = store.signInMethods.allowsEmail && (showEmail || providers.isEmpty)
                        ? (useProviderAddress ? "Send the code to the email you just selected."
                           : providerNeedsEmail ? "Confirm the email used with your provider." : "We’ll send a one-time code to this address.")
                        : "Use the same email to find your friends and profile on any device."
                    Text(hint)
                }
            }
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity)
        .multilineTextAlignment(.center)
        .accessibilityElement(children: .contain)
    }

    private var providers: [RoomSignInProvider] {
        guard case .loaded(let auth) = store.signInMethods,
              let available = auth?.providers, available.contains(RoomSignInProvider.apple.rawValue) else { return [] }
        return RoomSignInProvider.allCases.filter { available.contains($0.rawValue) }
    }

    @ViewBuilder
    private var signInOptions: some View {
        if let challenge {
            emailCodeFields(challenge)
        } else {
            switch store.signInMethods {
            case .loading:
                ProgressView("Loading sign-in options…").frame(maxWidth: .infinity)
            case .failed:
                Text("Couldn’t load sign-in options.").foregroundStyle(.secondary)
                retryButton
            case .loaded(let auth):
                if auth?.available == true && (showEmail || providers.isEmpty) {
                    emailFields
                } else if providers.isEmpty {
                    Text("No sign-in methods are available.").foregroundStyle(.secondary)
                    retryButton
                } else {
                    VStack(spacing: 9) {
                        ForEach(providers, id: \.rawValue) { provider in
                            providerButton(provider)
                        }
                        if auth?.available == true {
                            Button {
                                showEmail = true
                                focusedField = .email
                            } label: {
                                Label("Use an email code", systemImage: "envelope")
                                    .font(.subheadline.weight(.medium))
                                    .frame(maxWidth: .infinity, minHeight: 46)
                                    .background(RoomTheme.secondarySurface, in: .rect(cornerRadius: 10))
                            }
                            .buttonStyle(.plain)
                            .disabled(submitting)
                            .accessibilityIdentifier("room-login-email-option")
                        }
                        Text("Already have an account? Choose its email when signing in with Apple.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    private var retryButton: some View {
        Button("Try again") { signInRetry += 1 }
            .frame(minHeight: 44)
    }

    private var emailFields: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !useProviderAddress {
                VStack(alignment: .leading, spacing: 5) {
                    Text("Email address").font(.subheadline)
                    TextField("Email address", text: $email)
                        .textContentType(.emailAddress)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.continue)
                        .focused($focusedField, equals: .email)
                        .onSubmit { sendCode() }
                        .roomField()
                        .disabled(submitting)
                        .accessibilityIdentifier("room-login-email")
                }
            }
            signInButton("Send code", disabled: !useProviderAddress && email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
                sendCode()
            }
            if !providers.isEmpty { otherSignInOptions }
            if useProviderAddress {
                Button("Enter email manually") {
                    useProviderAddress = false
                    focusedField = .email
                }
                .frame(minHeight: 44)
                .disabled(submitting)
                .accessibilityIdentifier("room-login-enter-email")
            } else if providerNeedsEmail {
                Button("Continue with email only") {
                    store.useEmailWithoutLinking()
                    providerNeedsEmail = false
                }
                .frame(minHeight: 44)
                .disabled(submitting)
            }
        }
    }

    private func emailCodeFields(_ challenge: RoomStore.ChallengeReply) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text("Verification code").font(.subheadline)
                TextField("Verification code", text: $code)
                    .textContentType(.oneTimeCode)
                    .keyboardType(.numberPad)
                    .focused($focusedField, equals: .code)
                    .onChange(of: code) {
                        code = String(code.filter { $0.isASCII && $0.isNumber }.prefix(6))
                    }
                    .roomField()
                    .disabled(submitting)
                    .accessibilityIdentifier("room-login-code")
            }
            signInButton("Sign in", disabled: code.count != 6, action: verifyCode)
            ViewThatFits(in: .horizontal) {
                HStack {
                    resendButton(retryAt: challenge.retryAt)
                    Spacer()
                    changeEmailButton
                }
                VStack(alignment: .leading, spacing: 0) {
                    resendButton(retryAt: challenge.retryAt)
                    changeEmailButton
                }
            }
            .font(.subheadline)
            if providerNeedsEmail && !providers.isEmpty { otherSignInOptions }
        }
    }

    private var otherSignInOptions: some View {
        Button("Other sign-in options", systemImage: "arrow.left") {
            store.useEmailWithoutLinking()
            showEmail = false
            providerNeedsEmail = false
            useProviderAddress = false
            challenge = nil
            code = ""
            focusedField = nil
        }
        .frame(minHeight: 44)
        .disabled(submitting)
        .accessibilityIdentifier("room-login-methods")
    }

    private var changeEmailButton: some View {
        Button("Use a different email") {
            if providerNeedsEmail {
                store.useEmailWithoutLinking()
                providerNeedsEmail = false
                useProviderAddress = false
                email = ""
            }
            challenge = nil
            code = ""
            showEmail = true
            focusedField = .email
        }
        .frame(minHeight: 44)
        .disabled(submitting)
        .accessibilityIdentifier("room-login-change-email")
    }

    private func resendButton(retryAt: Date?) -> some View {
        TimelineView(.periodic(from: .now, by: 1)) { timeline in
            let remaining = retryAt.map { max(0, Int(ceil($0.timeIntervalSince(timeline.date)))) } ?? 0
            let title: LocalizedStringKey = remaining > 0 ? "Resend in \(remaining)s" : "Resend code"
            Button {
                sendCode()
            } label: {
                Text(title).frame(minHeight: 44)
            }
            .disabled(submitting || !store.signInMethods.allowsEmail || remaining > 0)
            .accessibilityIdentifier("room-login-resend")
        }
    }

    private func signInButton(_ title: LocalizedStringResource, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.headline)
                .frame(maxWidth: .infinity, minHeight: 44)
                .padding(.vertical, 2)
        }
        .buttonStyle(.borderedProminent)
        .tint(RoomTheme.primaryButtonTint)
        .disabled(submitting || disabled)
        .accessibilityIdentifier("room-login-submit")
    }

    private func providerButton(_ provider: RoomSignInProvider) -> some View {
        Button {
            signIn(with: provider)
        } label: {
            Text(provider.title)
                .font(provider == .apple ? .system(size: 19, weight: .medium) : .subheadline.weight(.medium))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 44)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 46)
                .foregroundStyle(.black)
                .background(.white, in: .rect(cornerRadius: 10))
                .overlay(alignment: .leading) {
                    Image(provider.image)
                        .resizable()
                        .scaledToFit()
                        .frame(width: provider == .apple ? 44 : 18, height: provider == .apple ? 44 : 18)
                        .padding(.leading, provider == .apple ? 1 : 15)
                        .accessibilityHidden(true)
                }
                .clipShape(.rect(cornerRadius: 10))
                .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(.black.opacity(0.4)) }
                .contentShape(.rect(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .disabled(submitting)
        .accessibilityIdentifier("room-login-" + provider.rawValue)
    }

    private func signIn(with provider: RoomSignInProvider) {
        guard !submitting else { return }
        submitting = true
        providerNeedsEmail = false
        useProviderAddress = false
        Task {
            defer { submitting = false }
            let result = await store.signIn(with: provider) { url in
                try await webAuthenticationSession.authenticate(using: url, callbackURLScheme: RoomStore.signInCallbackScheme)
            }
            if result == .needsEmail {
                guard store.signInMethods.allowsEmail else {
                    store.errorMessage = String(localized: "Email verification isn’t available on this service.")
                    return
                }
                showEmail = true
                providerNeedsEmail = true
                useProviderAddress = store.canSendProviderEmailCode
                challenge = nil
                code = ""
                focusedField = useProviderAddress ? nil : .email
            }
        }
    }

    private func sendCode() {
        let address = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !submitting, useProviderAddress || !address.isEmpty, store.signInMethods.allowsEmail,
              (challenge?.retryAt ?? .distantPast) <= Date() else { return }
        submitting = true
        Task {
            defer { submitting = false }
            if let result = await store.startLogin(email: useProviderAddress ? nil : address) {
                email = result.email ?? address
                code = ""
                challenge = result
                focusedField = .code
            }
        }
    }

    private func verifyCode() {
        guard !submitting, code.count == 6 else { return }
        submitting = true
        Task {
            defer { submitting = false }
            _ = await store.verifyLogin(code: code)
        }
    }

}

struct RoomAccountView: View {
    let store: RoomStore
    let matrix: RoomMatrixTransport
    let openChat: (RoomChat) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var confirmSignOut = false
    @State private var sourceToDisconnect: RoomSource?
    @State private var sourceToRetire: RoomSource?
    @State private var openedWorkspace: RoomSource?
    @State private var notificationStatus: UNAuthorizationStatus?
    @State private var requestingNotifications = false
    @State private var previewingNotification = false
    @State private var requestedNotificationPreview = false
    @State private var notificationError: LocalizedStringKey?
    @State private var liveActivitiesEnabled = false

    var body: some View {
        NavigationStack {
            List {
                if let session = store.session {
                    Section {
                        VStack(alignment: .leading, spacing: 9) {
                            RoomAvatar(name: session.name, kind: .person, size: 66, content: .init(personID: session.code))
                            Text(session.name)
                                .font(.title.weight(.bold))
                                .accessibilityAddTraits(.isHeader)
                            Text(session.code)
                                .font(.footnote.monospaced())
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                        .modifier(RoomIdentitySurface())
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                    }
                    Section {
                        NavigationLink {
                            RoomFriendCodeView(store: store)
                        } label: {
                            Label("My friend code", systemImage: "qrcode")
                        }
                        if let route = store.accountSessionsRoute {
                            NavigationLink {
                                RoomAccountSessionsView(store: store, route: route)
                            } label: {
                                Label("Sign-in devices", systemImage: "rectangle.connected.to.line.below")
                            }
                            .accessibilityIdentifier("room-account-sessions-open")
                        }
                    }
                    .listRowBackground(RoomTheme.surface)
                }
                Section("Workspaces") {
                    ForEach(store.sources, id: \.id) { source in
                        Group {
                            if source.paired || source.pairingOrigin != nil {
                                Button { openedWorkspace = source } label: {
                                    workspaceLabel(source)
                                }
                                .foregroundStyle(.primary)
                            } else {
                                workspaceLabel(source)
                            }
                        }
                        .accessibilityIdentifier("room-source-workspace-\(source.id)")
                        .swipeActions(allowsFullSwipe: false) {
                            if source.paired {
                                Button("Disconnect", role: .destructive) { sourceToDisconnect = source }
                            }
                            if store.canRetireSource(source) {
                                Button("Revoke access", role: .destructive) { sourceToRetire = source }
                                    .accessibilityIdentifier("room-source-revoke-access")
                            }
                        }
                    }
                    NavigationLink {
                        RoomSourceView(store: store, openChat: openChat, embedded: true)
                    } label: {
                        Label("Pair a workspace", systemImage: "laptopcomputer.and.iphone")
                    }
                    .accessibilityIdentifier("room-pair-workspace")
                }
                .listRowBackground(RoomTheme.surface)
                if let owner = store.matrixOwner {
                    Section {
                        NavigationLink {
                            RoomMatrixAccountView(store: store, matrix: matrix, owner: owner)
                        } label: {
                            Label("Matrix", systemImage: "lock")
                        }
                        .accessibilityIdentifier("room-matrix-account")
                    }
                    .listRowBackground(RoomTheme.surface)
                }
                notificationSection
                if !store.serviceAddress.isEmpty {
                    Section("Friends service") {
                        Text(store.serviceAddress)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    .listRowBackground(RoomTheme.surface)
                }
                Section {
                    Button("Sign out", role: .destructive) { confirmSignOut = true }
                        .accessibilityIdentifier("room-sign-out")
                }
                .listRowBackground(RoomTheme.surface)
            }
            .scrollContentBackground(.hidden)
            .background(RoomTheme.page.ignoresSafeArea())
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(item: $openedWorkspace) { source in
                if source.paired {
                    RoomPairedWorkspaceView(store: store, workspace: source, openChat: openChat)
                } else if let origin = source.pairingOrigin {
                    RoomSourceView(store: store, openChat: openChat, embedded: true, pairingOrigin: origin, sourceId: source.id)
                }
            }
            .task(id: scenePhase) {
                guard scenePhase == .active else { return }
                liveActivitiesEnabled = ActivityAuthorizationInfo().areActivitiesEnabled
                notificationStatus = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
            }
            .alert(Text(notificationError ?? ""), isPresented: Binding(
                get: { notificationError != nil },
                set: { if !$0 { notificationError = nil } }
            )) {
                Button("OK", role: .cancel) { notificationError = nil }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done", role: .cancel) { dismiss() } }
            }
            .confirmationDialog("Sign out of Pile In?", isPresented: $confirmSignOut, titleVisibility: .visible) {
                Button("Sign out", role: .destructive) {
                    Task { await store.signOut() }
                }
                Button("Cancel", role: .cancel) {}
            }
        }
        .confirmationDialog("Disconnect this workspace?", isPresented: Binding(
            get: { sourceToDisconnect != nil }, set: { if !$0 { sourceToDisconnect = nil } }
        ), presenting: sourceToDisconnect) { source in
            Button("Disconnect", role: .destructive) {
                Task { _ = await store.disconnectSource(source) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { source in
            Text(source.name)
        }
        .confirmationDialog("Revoke access on all devices?", isPresented: Binding(
            get: { sourceToRetire != nil }, set: { if !$0 { sourceToRetire = nil } }
        ), titleVisibility: .visible, presenting: sourceToRetire) { source in
            Button("Revoke access", role: .destructive) {
                Task { await store.retireSource(source) }
            }
            .accessibilityIdentifier("room-source-revoke-confirm")
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("This workspace will disappear from Web and iPhone. Its chats will stay on your Mac.")
        }
    }

    private var notificationSection: some View {
        Section {
            switch notificationStatus {
            case .denied:
                Button(action: openNotificationSettings) {
                    RoomSettingsRow(title: "Open notification settings", detail: "Notifications are off",
                                    symbol: "bell.slash")
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("room-notification-settings")
            case .authorized, .provisional, .ephemeral:
                Button(action: openNotificationSettings) {
                    RoomSettingsRow(title: "Notifications allowed", detail: "Open notification settings",
                                    symbol: "bell.badge.fill")
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("room-notification-settings")
                Button(action: previewNotification) {
                    RoomSettingsRow(title: "Send a test notification",
                                    detail: requestedNotificationPreview ? "Test notification requested" : nil,
                                    symbol: requestedNotificationPreview ? "checkmark.circle.fill" : "bell.and.waveform")
                }
                .buttonStyle(.plain)
                .disabled(previewingNotification)
                .accessibilityIdentifier("room-notification-preview")
            default:
                Button {
                    requestNotifications()
                } label: {
                    if requestingNotifications {
                        ProgressView("Enabling notifications")
                    } else {
                        RoomSettingsRow(title: "Enable notifications", symbol: "bell")
                    }
                }
                .buttonStyle(.plain)
                .disabled(requestingNotifications)
                .accessibilityIdentifier("room-notification-enable")
            }
            Button {
                guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
                openURL(url)
            } label: {
                RoomSettingsRow(title: "Live Activities", detail: liveActivitiesEnabled ? "Allowed in iOS" : "Off in iOS",
                                symbol: "waveform.path")
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("room-live-activity-settings")
        } header: {
            Text("Notifications")
        } footer: {
            if !store.supportsRemoteNotifications {
                Text("This build supports test notifications from this iPhone.")
            }
        }
        .listRowBackground(RoomTheme.surface)
    }

    private func workspaceLabel(_ source: RoomSource) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(source.name)
            if !source.status.isEmpty {
                Text(source.accountWorkspace && source.status == "online"
                     ? "Available with your account" : LocalizedStringKey(RoomAgent.directoryStatusTitle(source.status)))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func openNotificationSettings() {
        guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { return }
        openURL(url)
    }

    private func previewNotification() {
        guard !previewingNotification else { return }
        previewingNotification = true
        requestedNotificationPreview = false
        Task {
            defer { previewingNotification = false }
            let center = UNUserNotificationCenter.current()
            let status = await center.notificationSettings().authorizationStatus
            notificationStatus = status
            guard status == .authorized || status == .provisional || status == .ephemeral else { return }
            let content = UNMutableNotificationContent()
            content.title = "Pile In"
            content.body = String(localized: "This is a test notification from this iPhone.")
            do {
                try await center.add(UNNotificationRequest(identifier: "pile-in-local-preview", content: content, trigger: nil))
                requestedNotificationPreview = true
            } catch {
                notificationError = "Couldn’t send the test notification"
            }
        }
    }

    private func requestNotifications() {
        guard !requestingNotifications else { return }
        requestingNotifications = true
        Task {
            defer { requestingNotifications = false }
            do {
                try await store.requestNotifications()
                notificationStatus = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
            } catch {
                notificationError = "Couldn’t enable notifications"
            }
        }
    }
}

private struct RoomSettingsRow: View {
    let title: LocalizedStringKey
    var detail: LocalizedStringKey? = nil
    let symbol: String

    var body: some View {
        HStack(spacing: 11) {
            Image(systemName: symbol)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(RoomTheme.accent)
                .frame(width: 34, height: 34)
                .background(RoomTheme.avatarSurface, in: .rect(cornerRadius: 10))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).foregroundStyle(.primary)
                if let detail {
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 4)
        }
        .padding(.vertical, 3)
        .frame(minHeight: 44)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

private struct RoomAccountSessionsView: View {
    let store: RoomStore
    let route: RoomAccountSessionsRoute

    @Environment(\.scenePhase) private var scenePhase
    @State private var visible = false
    @State private var revision = UUID()
    @State private var result: (id: UUID, state: State)?
    @State private var confirmation: RoomAccountLoginSession?
    @State private var removal: (id: UUID, attempt: RoomAccountSessionRevocation)?
    @State private var changeStatus: LocalizedStringKey?

    private enum State {
        case loaded([RoomAccountLoginSession])
        case unsupported, failed
    }

    private var loadID: UUID? {
        visible && scenePhase == .active && store.accountSessionsRoute == route ? revision : nil
    }

    var body: some View {
        List {
            Section {
                if store.accountSessionsRoute != route {
                    Label("Your sign-in has changed.", systemImage: "person.crop.circle.badge.exclamationmark")
                } else if let loadID, let result, result.id == loadID {
                    switch result.state {
                    case .loaded(let rows) where rows.isEmpty:
                        Label("No active sign-ins", systemImage: "person.crop.circle")
                            .accessibilityIdentifier("room-account-sessions-empty")
                    case .loaded(let rows):
                        ForEach(rows) { row in sessionRow(row) }
                    case .unsupported:
                        Label("This Friends service does not list sign-in devices.", systemImage: "info.circle")
                            .accessibilityIdentifier("room-account-sessions-unsupported")
                    case .failed:
                        Label("Could not load sign-in devices.", systemImage: "exclamationmark.circle")
                            .accessibilityIdentifier("room-account-sessions-error")
                    }
                } else {
                    ProgressView("Loading sign-in devices")
                }
                if loadID != nil, let changeStatus {
                    Text(changeStatus).foregroundStyle(.secondary)
                        .accessibilityIdentifier("room-account-session-change-status")
                }
            }
            .listRowBackground(RoomTheme.surface)
        }
        .scrollContentBackground(.hidden)
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle("Sign-in devices")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("Refresh", systemImage: "arrow.clockwise") { invalidate() }
                    .disabled(loadID == nil || result?.id != loadID || removal != nil)
                    .accessibilityIdentifier("room-account-sessions-refresh")
            }
        }
        .accessibilityIdentifier("room-account-sessions")
        .onAppear { visible = true }
        .onDisappear { visible = false; invalidate() }
        .onChange(of: scenePhase) { _, phase in if phase != .active { invalidate() } }
        .onChange(of: store.accountSessionID) { _, _ in invalidate() }
        .task(id: loadID) {
            guard let id = loadID else { return }
            await read(id)
        }
        .task(id: removal?.id) {
            guard let removal else { return }
            await revoke(removal.attempt, id: removal.id)
        }
        .alert("Sign out this device?", isPresented: Binding(
            get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
        ), presenting: confirmation) { target in
            Button("Sign out device", role: .destructive) { startRevocation(target) }
                .accessibilityIdentifier("room-account-session-revoke-confirm")
            Button("Cancel", role: .cancel) { confirmation = nil }
        } message: { target in
            let name = sessionName(target)
            let reference = target.reference
            if let created = target.createdAt {
                Text("End the Friends sign-in for \(name) (session \(reference)) from \(created.formatted(date: .abbreviated, time: .shortened)). The device can sign in again.")
            } else {
                Text("End the Friends sign-in for \(name) (session \(reference)). The device can sign in again.")
            }
        }
    }

    private func sessionRow(_ row: RoomAccountLoginSession) -> some View {
        let type = sessionType(row)
        let name = sessionName(row)
        return HStack(alignment: .top, spacing: 12) {
            Image(systemName: type.symbol)
                .font(.body)
                .foregroundStyle(.secondary)
                .frame(width: 24)
                .padding(.top, 2)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                name.font(.body.weight(.medium))
                if row.deviceName != nil {
                    type.name.font(.caption).foregroundStyle(.secondary)
                }
                if row.current {
                    Text("Current device").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
                if let created = row.createdAt {
                    Text("Signed in on \(created.formatted(date: .abbreviated, time: .shortened))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Text("Expires on \(row.expiresAt.formatted(date: .abbreviated, time: .shortened))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text("Session \(row.reference)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier(row.current ? "room-account-session-current" : "room-account-session-other")
            if !row.current {
                Spacer(minLength: 4)
                Button(role: .destructive) { confirmation = row } label: {
                    Text("Sign out device").frame(minHeight: 44)
                }
                .buttonStyle(.borderless)
                .disabled(removal != nil)
                .accessibilityLabel(revokeLabel(for: row, deviceName: name))
                .accessibilityIdentifier("room-account-session-revoke")
            }
        }
        .padding(.vertical, 4)
    }

    private func sessionName(_ row: RoomAccountLoginSession) -> Text {
        if let name = row.deviceName { return Text(verbatim: name) }
        return sessionType(row).name
    }

    private func sessionType(_ row: RoomAccountLoginSession) -> (name: Text, symbol: String) {
        switch row.kind {
        case .mac: (Text("Mac"), "laptopcomputer")
        case .iphone: (Text("iPhone"), "iphone")
        case .ipad: (Text("iPad"), "ipad")
        case .app where row.current && UIDevice.current.userInterfaceIdiom == .pad: (Text("iPad"), "ipad")
        case .app where row.current: (Text("iPhone"), "iphone")
        case .app: (Text("Unknown Pile In device"), "questionmark.square")
        case .browser: (Text("Browser"), "globe")
        case .other: (Text("Other device"), "rectangle")
        }
    }

    private func revokeLabel(for row: RoomAccountLoginSession, deviceName: Text) -> Text {
        if let created = row.createdAt {
            return Text("Sign out \(deviceName), session \(row.reference), signed in on \(created.formatted(date: .abbreviated, time: .shortened))")
        }
        return Text("Sign out \(deviceName), session \(row.reference)")
    }

    private func invalidate() {
        revision = UUID()
        result = nil
        confirmation = nil
        removal = nil
        changeStatus = nil
    }

    private func startRevocation(_ target: RoomAccountLoginSession) {
        confirmation = nil
        guard removal == nil, let loadID, let result, result.id == loadID,
              case .loaded(let rows) = result.state, let active = rows.first(where: { $0.id == target.id }),
              let attempt = RoomAccountSessionRevocation(route: route, target: active) else { return }
        changeStatus = "Signing out device…"
        removal = (UUID(), attempt)
    }

    private func revoke(_ attempt: RoomAccountSessionRevocation, id: UUID) async {
        func activeLoad() -> UUID? {
            !Task.isCancelled && removal?.id == id ? loadID : nil
        }
        guard activeLoad() != nil else { return }
        do {
            let reply = try await store.revokeAccountSession(attempt)
            guard let loadID = activeLoad() else { return }
            result = (loadID, .loaded(reply.rows))
            changeStatus = reply.confirmed ? "The device is signed out." : "Could not confirm the device signed out."
        } catch {
            guard activeLoad() != nil else { return }
            changeStatus = "Could not confirm the device signed out."
        }
        removal = nil
    }

    private func read(_ id: UUID) async {
        let state: State
        do {
            state = .loaded(try await store.readAccountSessions(route))
        } catch is CancellationError {
            return
        } catch let problem as RoomServerError where [404, 405, 501].contains(problem.status)
                || (problem.status == 400 && problem.code == "invalid_input") {
            state = .unsupported
        } catch {
            state = .failed
        }
        guard !Task.isCancelled, loadID == id else { return }
        result = (id, state)
    }
}

private struct RoomServiceView: View {
    let store: RoomStore

    @Environment(\.dismiss) private var dismiss
    @State private var address = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("HTTPS address", text: $address)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("room-service-address")
                } footer: {
                    Text("Enter the address of the Friends service for your Pile In account.")
                }
            }
            .navigationTitle("Friends service")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", role: .cancel) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        if store.configureService(address.trimmingCharacters(in: .whitespacesAndNewlines)) { dismiss() }
                    }
                    .disabled(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("room-service-save")
                }
            }
        }
        .task { address = store.serviceAddress }
    }
}

struct RoomSourceView: View {
    let store: RoomStore
    let openChat: (RoomChat) -> Void
    var embedded = false
    var pairingOrigin: URL? = nil
    var sourceId: String? = nil

    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var code = ""
    @State private var pairing = false
    @State private var requesting = false
    @State private var request: RoomPairingRequest?
    @State private var requestClientId = UUID().uuidString.lowercased()
    @State private var requestExpired = false
    @State private var legacy = false
    @State private var pairedWorkspace: RoomSource?
    @FocusState private var codeFocused: Bool

    private var manual: Bool { legacy || pairingOrigin == nil }

    var body: some View {
        if embedded {
            form
        } else {
            NavigationStack {
                form.toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel", role: .cancel) { dismiss() } }
                }
            }
        }
    }

    private var form: some View {
        Group {
            if let pairedWorkspace {
                RoomPairedWorkspaceView(store: store, workspace: pairedWorkspace, openChat: openChat)
            } else {
                pairingForm
            }
        }
    }

    private var pairingForm: some View {
        Form {
            if manual || (request != nil && !requestExpired) {
                Section {
                    if pairingOrigin == nil {
                        TextField("Workspace HTTPS URL", text: $address)
                            .textContentType(.URL)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .accessibilityIdentifier("room-source-address")
                    }
                    TextField("One-time code", text: $code)
                        .textContentType(manual ? nil : .oneTimeCode)
                        .keyboardType(manual ? .default : .numberPad)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($codeFocused)
                        .disabled(pairing)
                        .accessibilityIdentifier("room-source-code")
                        .onChange(of: code) { _, value in
                            guard !manual else { return }
                            let digits = String(decoding: value.utf8.filter { (48...57).contains($0) }.prefix(6), as: UTF8.self)
                            if digits != value { code = digits }
                            else if digits.count == 6 { beginPairing() }
                        }
                } footer: {
                    if manual {
                        Text("Use the workspace address and pairing code from Pile In on your Mac.")
                    } else {
                        Text("Enter the six-digit code shown in Pile In on your Mac.")
                    }
                }
                Section {
                    Button(action: beginPairing) {
                        if pairing { ProgressView("Pairing workspace") }
                        else { Label("Pair workspace", systemImage: "link") }
                    }
                    .disabled(pairing || (pairingOrigin == nil && address.isEmpty) || (manual ? code.isEmpty : code.count != 6))
                    .accessibilityIdentifier("room-source-submit")
                }
            } else {
                Section {
                    Button(action: beginRequest) {
                        if requesting { ProgressView("Requesting connection…") }
                        else { Label(requestExpired ? "Request new code" : "Request connection", systemImage: "laptopcomputer.and.iphone") }
                    }
                    .disabled(requesting || pairing)
                    .accessibilityIdentifier("room-source-request")
                } footer: {
                    Text(requestExpired ? "This code expired. Request a new one from your Mac." :
                         "Turn on Tailscale and open Pile In on your Mac to see the code.")
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle("Pair workspace")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: request?.requestId) {
            guard let active = request else { return }
            do { try await Task.sleep(for: .seconds(max(0, active.expiresAt.timeIntervalSinceNow))) }
            catch { return }
            if active.requestId == request?.requestId { requestExpired = true }
        }
    }

    private func beginRequest() {
        guard let pairingOrigin, !requesting, !pairing else { return }
        requesting = true
        if requestExpired { requestClientId = UUID().uuidString.lowercased() }
        Task {
            defer { requesting = false }
            switch await store.requestSourcePairing(origin: pairingOrigin, sourceId: sourceId, clientId: requestClientId) {
            case .some(.requested(let issued)):
                code = ""
                request = issued
                requestExpired = issued.expiresAt <= Date()
                codeFocused = !requestExpired
            case .some(.legacy):
                legacy = true
            case nil:
                break
            }
        }
    }

    private func beginPairing() {
        guard !pairing, manual || (request != nil && !requestExpired && code.count == 6) else { return }
        pairing = true
        let endpoint = pairingOrigin?.absoluteString ?? address.trimmingCharacters(in: .whitespacesAndNewlines)
        let oneTimeCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            defer { pairing = false }
            guard let paired = await store.pairSource(url: endpoint, code: oneTimeCode, request: request, sourceId: sourceId) else { return }
            codeFocused = false
            if manual { dismiss() }
            else { pairedWorkspace = paired }
        }
    }
}

private struct RoomPairedWorkspaceView: View {
    let store: RoomStore
    let workspace: RoomSource
    let openChat: (RoomChat) -> Void
    @State private var openedApproval: RoomApproval?

    var body: some View {
        List {
            if store.sources.contains(where: { $0.id == workspace.id && $0.paired }) {
                Section("Agents") {
                    ForEach(store.agents.filter { $0.id.hasPrefix(workspace.id + "/") }) { agent in
                        NavigationLink(agent.name) {
                            RoomAgentDetailView(store: store, agent: agent, openChat: openChat)
                        }
                        .accessibilityIdentifier("room-workspace-agent-" + agent.id)
                    }
                }
                Section("Approvals") {
                    ForEach(store.approvals.filter { $0.id.hasPrefix(workspace.id + "/") && $0.isRoomPending }) { approval in
                        Button(approval.title) { openedApproval = approval }
                        .accessibilityIdentifier("room-workspace-approval-" + approval.id)
                    }
                }
                Section("Chats") {
                    ForEach(store.chats.filter { $0.id.hasPrefix("workspace/" + workspace.id + "/") }) { chat in
                        Button(chat.title) { openChat(chat) }
                            .accessibilityIdentifier("room-workspace-chat-" + chat.id)
                    }
                }
            } else {
                Text("Workspace unavailable").foregroundStyle(.secondary)
            }
        }
        .accessibilityIdentifier("room-paired-workspace")
        .scrollContentBackground(.hidden)
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle(workspace.name)
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $openedApproval) { approval in
            RoomApprovalView(store: store, initialApproval: approval, openChat: openChat)
        }
        .task(id: workspace.id) { await store.refreshWorkspace(workspace.id) }
        .refreshable { await store.refreshWorkspace(workspace.id) }
    }
}

struct RoomAddFriendView: View {
    let store: RoomStore
    let matrix: RoomMatrixTransport
    var opensScanner = false
    var initialInput: String? = nil
    let openMatrixContact: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var input = ""
    @State private var preview: RoomInvitePreview?
    @State private var matrixPeer: String?
    @State private var previewedInput = ""
    @State private var lookingUp = false
    @State private var requesting = false
    @State private var requested = false
    @State private var showsScanner = false
    @State private var cameraMessage: LocalizedStringKey?
    @State private var qrPhoto: PhotosPickerItem?
    @State private var scanningPhoto = false
    @State private var prepared = false

    private var normalizedInput: String { input.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                if requested {
                    RoomEmptyView(title: "Request sent", symbol: "person.badge.clock", detail: "Your friend can accept the request in Pile In.")
                        .listRowBackground(Color.clear)
                } else {
                    inputSection
                    if let preview, previewedInput == normalizedInput {
                        previewSection(preview)
                    } else if let matrixPeer, previewedInput == normalizedInput {
                        matrixPreviewSection(matrixPeer)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(RoomTheme.page.ignoresSafeArea())
            .navigationTitle("Add a friend")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done", role: .cancel) { dismiss() } }
            }
            .fullScreenCover(isPresented: $showsScanner) {
                scanner
            }
        }
        .task {
            guard !prepared else { return }
            prepared = true
            if let initialInput { useQR(initialInput) }
            else if opensScanner { await prepareScanner() }
        }
    }

    private var inputSection: some View {
        Section {
            TextField("Friend code, Matrix ID or invite link", text: $input)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .submitLabel(.search)
                .onSubmit(lookup)
                .accessibilityIdentifier("room-friend-query")
            Button { lookup() } label: {
                if lookingUp {
                    ProgressView("Looking up friend")
                } else {
                    Label("Find friend", systemImage: "magnifyingglass")
                }
            }
            .disabled(normalizedInput.isEmpty || lookingUp || requesting)
            .accessibilityIdentifier("room-friend-lookup")
            Button {
                Task { await prepareScanner() }
            } label: {
                Label("Scan QR code", systemImage: "qrcode.viewfinder")
            }
            .accessibilityIdentifier("room-start-scanner")
            PhotosPicker(selection: $qrPhoto, matching: .images) {
                Label("Scan a photo", systemImage: "photo")
            }
            .disabled(scanningPhoto || lookingUp || requesting)
            .accessibilityIdentifier("room-pick-friend-code-photo")
            .onChange(of: qrPhoto) { _, selected in
                if let selected { scanPhoto(selected) }
            }
        } footer: {
            if let cameraMessage { Text(cameraMessage) }
        }
    }

    private func previewSection(_ friend: RoomInvitePreview) -> some View {
        Section("Friend preview") {
            RoomIdentityRow(name: friend.name, detail: friend.detail.isEmpty ? friend.code : friend.detail, kind: .person, avatar: .init(personID: friend.code))
                .accessibilityIdentifier("room-friend-preview")
            Button {
                request()
            } label: {
                if requesting {
                    ProgressView("Sending request")
                } else {
                    Label("Send friend request", systemImage: "person.badge.plus")
                }
            }
            .disabled(requesting)
            .accessibilityIdentifier("room-send-friend-request")
        }
    }

    private func matrixPreviewSection(_ peer: String) -> some View {
        Section("Friend preview") {
            if let owner = store.matrixOwner, matrix.owner == owner {
                if let room = matrix.verifiedContact(for: peer, owner: owner) {
                    let alias = store.matrixContactPreference(room, owner: owner, matrix: matrix)?.alias ?? ""
                    RoomIdentityRow(name: alias.isEmpty ? room.contactDisplayName : alias, detail: peer, kind: .person)
                        .accessibilityIdentifier("room-matrix-friend-preview")
                    Button("Open contact", systemImage: "person.crop.circle") { openMatrixContact(peer) }
                        .accessibilityIdentifier("room-open-matrix-friend")
                } else {
                    RoomContactTechnicalField(title: "Matrix ID", value: peer)
                        .accessibilityIdentifier("room-matrix-friend-preview")
                    if let account = matrix.account {
                        if account.userId.utf8.elementsEqual(peer.utf8) {
                            Text("This is your Matrix account.").foregroundStyle(.secondary)
                        } else {
                            Text("Send or accept Matrix friend requests in Pile In on your Mac.")
                                .foregroundStyle(.secondary)
                        }
                    } else {
                        NavigationLink("Connect encrypted contacts") {
                            RoomMatrixAccountView(store: store, matrix: matrix, owner: owner)
                        }
                    }
                }
            } else {
                RoomContactTechnicalField(title: "Matrix ID", value: peer)
                    .accessibilityIdentifier("room-matrix-friend-preview")
                Text("Connect your Matrix account to open encrypted contacts.").foregroundStyle(.secondary)
            }
        }
    }

    private var scanner: some View {
        ZStack(alignment: .topTrailing) {
            RoomCameraScanner { payload in
                showsScanner = false
                useQR(payload)
            } unavailable: {
                showsScanner = false
                cameraMessage = "The camera is unavailable. Paste a friend code or invite link."
            }
            .ignoresSafeArea()
            Button("Done", systemImage: "xmark") { showsScanner = false }
                .labelStyle(.iconOnly)
                .roomProminentButtonStyle()
                .padding()
                .accessibilityIdentifier("room-close-scanner")
        }
        .preferredColorScheme(.dark)
    }

    private func useQR(_ value: String) {
        input = value
        if let preview, previewedInput == normalizedInput, !preview.name.isEmpty { return }
        lookup()
    }

    private func scanPhoto(_ selected: PhotosPickerItem) {
        scanningPhoto = true
        Task {
            defer {
                qrPhoto = nil
                scanningPhoto = false
            }
            do {
                guard let data = try await selected.loadTransferable(type: Data.self) else { throw RoomQRDecoder.ScanError.unreadable }
                let payload = try await Task.detached(priority: .userInitiated) { try RoomQRDecoder.decode(data) }.value
                useQR(payload)
            } catch {
                store.errorMessage = error.localizedDescription
            }
        }
    }

    private func lookup() {
        let submitted = normalizedInput
        guard !submitted.isEmpty, !lookingUp, !requesting else { return }
        lookingUp = true
        preview = nil
        matrixPeer = nil
        let sessionID = store.accountSessionID
        Task {
            defer { lookingUp = false }
            if let peer = RoomMatrixFriendAddress.peer(in: submitted) {
                if let owner = store.matrixOwner { await matrix.refreshContacts(owner: owner) }
                guard store.accountSessionID == sessionID, !Task.isCancelled else { return }
                matrixPeer = peer
            } else {
                let result = await store.previewInvite(submitted)
                guard store.accountSessionID == sessionID, !Task.isCancelled else { return }
                preview = result
            }
            previewedInput = submitted
        }
    }

    private func request() {
        guard !requesting, let preview, previewedInput == normalizedInput else { return }
        requesting = true
        Task {
            requested = await store.acceptInvite(preview)
            requesting = false
        }
    }

    private func prepareScanner() async {
        guard DataScannerViewController.isSupported else {
            cameraMessage = "This device can look up a pasted friend code or invite link."
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            break
        case .notDetermined:
            guard await AVCaptureDevice.requestAccess(for: .video) else {
                cameraMessage = "Allow camera access in Settings or paste an invite link."
                return
            }
        case .denied, .restricted:
            cameraMessage = "Allow camera access in Settings or paste an invite link."
            return
        @unknown default:
            cameraMessage = "Paste a friend code or invite link to continue."
            return
        }
        guard DataScannerViewController.isAvailable else {
            cameraMessage = "The camera is unavailable. Paste a friend code or invite link."
            return
        }
        cameraMessage = nil
        showsScanner = true
    }
}

struct RoomIncomingInviteView: View {
    let store: RoomStore
    let invite: RoomInvitePreview

    @Environment(\.dismiss) private var dismiss
    @State private var submitting = false

    var body: some View {
        NavigationStack {
            Form {
                Section("Friend preview") {
                    RoomIdentityRow(name: invite.name, detail: invite.detail, kind: .person, avatar: .init(personID: invite.code))
                        .accessibilityIdentifier("room-incoming-invite-preview")
                    Button {
                        submit()
                    } label: {
                        if submitting {
                            ProgressView("Sending request")
                        } else {
                            Label("Send friend request", systemImage: "person.badge.plus")
                        }
                    }
                    .disabled(submitting)
                    .accessibilityIdentifier("room-incoming-invite-send")
                }
            }
            .scrollContentBackground(.hidden)
            .background(RoomTheme.page.ignoresSafeArea())
            .navigationTitle("Add a friend")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", role: .cancel) { dismiss() } }
            }
        }
        .onDisappear {
            if store.incomingInvite == invite { store.clearIncomingInvite() }
        }
    }

    private func submit() {
        guard !submitting else { return }
        submitting = true
        Task {
            if await store.acceptInvite(invite) { dismiss() }
            submitting = false
        }
    }
}

struct RoomFriendCodeView: View {
    let store: RoomStore
    var closeSheet: (() -> Void)? = nil

    @State private var inviteURL: URL?
    @State private var codeImage: UIImage?
    @State private var generating = false

    var body: some View {
        if let closeSheet {
            NavigationStack {
                content.toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Done", role: .cancel, action: closeSheet)
                            .accessibilityIdentifier("room-friend-code-done")
                    }
                }
            }
        } else {
            content
        }
    }

    private var content: some View {
        ScrollView {
            if let session = store.session {
                VStack(spacing: 17) {
                    RoomAvatar(name: session.name, kind: .person, size: 65, content: .init(personID: session.code))
                    Text(session.name)
                        .font(.title2.weight(.semibold))
                    Text(session.code)
                        .font(.subheadline.monospaced())
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("room-displayed-friend-code")
                    if let codeImage {
                        Image(uiImage: codeImage)
                            .interpolation(.none)
                            .resizable()
                            .scaledToFit()
                            .frame(maxWidth: 220, maxHeight: 220)
                            .padding(14)
                            .background(Color.white, in: .rect(cornerRadius: 16))
                            .accessibilityLabel("Friend invite QR code")
                    } else if generating {
                        ProgressView("Preparing invite")
                            .padding()
                    } else {
                        Button("Generate invite link") { Task { await generate() } }
                    }
                    if let inviteURL {
                        ShareLink(item: inviteURL) { Label("Share invite", systemImage: "square.and.arrow.up") }
                            .roomProminentButtonStyle()
                            .accessibilityIdentifier("room-share-friend-invite")
                    }
                }
                .padding(28)
                .frame(maxWidth: .infinity)
            }
        }
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle("My friend code")
        .navigationBarTitleDisplayMode(.inline)
        .task { await generate() }
    }

    private func generate() async {
        guard !generating, inviteURL == nil else { return }
        generating = true
        if let url = await store.friendInviteURL() {
            inviteURL = url
            codeImage = makeQR(url.absoluteString)
        }
        generating = false
    }

    private func makeQR(_ payload: String) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(payload.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage,
              let image = CIContext().createCGImage(output, from: output.extent) else { return nil }
        return UIImage(cgImage: image)
    }
}

private struct RoomCameraScanner: UIViewControllerRepresentable {
    let scanned: (String) -> Void
    let unavailable: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(scanned: scanned, unavailable: unavailable)
    }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let controller = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isPinchToZoomEnabled: true,
            isGuidanceEnabled: true,
            isHighlightingEnabled: true
        )
        controller.delegate = context.coordinator
        do {
            try controller.startScanning()
        } catch {
            Task { @MainActor in unavailable() }
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ uiViewController: DataScannerViewController, coordinator: Coordinator) {
        uiViewController.stopScanning()
    }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let scanned: (String) -> Void
        let unavailable: () -> Void
        var didScan = false

        init(scanned: @escaping (String) -> Void, unavailable: @escaping () -> Void) {
            self.scanned = scanned
            self.unavailable = unavailable
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !didScan else { return }
            for item in addedItems {
                guard case .barcode(let code) = item, let value = code.payloadStringValue else { continue }
                didScan = true
                dataScanner.stopScanning()
                scanned(value)
                return
            }
        }

        func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            unavailable()
        }
    }
}

private extension View {
    func roomField() -> some View {
        padding(.horizontal, 13)
            .padding(.vertical, 12)
            .frame(minHeight: 44)
            .background(RoomTheme.secondarySurface, in: .rect(cornerRadius: 12))
    }
}
