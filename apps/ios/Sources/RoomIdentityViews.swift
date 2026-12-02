import PhotosUI
import AVFoundation
import CoreImage.CIFilterBuiltins
import SwiftUI
import UIKit
import UserNotifications
import VisionKit

struct RoomLoginView: View {
    let store: RoomStore

    @State private var email = ""
    @State private var code = ""
    @State private var codeRequested = false
    @State private var submitting = false
    @State private var showServiceSettings = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 26) {
                    VStack(spacing: 12) {
                        RoomAvatar(name: "Roo", kind: .agent, size: 80)
                        Text("AgentRoom")
                            .font(.largeTitle.weight(.semibold))
                            .accessibilityAddTraits(.isHeader)
                        Text("Chat with your friends and Agents.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    VStack(alignment: .leading, spacing: 15) {
                        if codeRequested {
                            Text("Enter the code sent to \(email).")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                            TextField("Verification code", text: $code)
                                .textContentType(.oneTimeCode)
                                .keyboardType(.numberPad)
                                .roomField()
                                .accessibilityIdentifier("room-login-code")
                        } else {
                            TextField("Email address", text: $email)
                                .textContentType(.emailAddress)
                                .keyboardType(.emailAddress)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .submitLabel(.continue)
                                .onSubmit(submit)
                                .roomField()
                                .accessibilityIdentifier("room-login-email")
                        }
                        RoomPrimaryButton(title: codeRequested ? "Sign in" : "Send code", action: submit)
                            .disabled(submitting || (codeRequested ? code.isEmpty : email.isEmpty))
                            .accessibilityIdentifier("room-login-submit")
                        if submitting { ProgressView() }
                        if codeRequested {
                            Button("Use a different email") {
                                code = ""
                                codeRequested = false
                            }
                            .frame(minHeight: 44)
                            .disabled(submitting)
                        }
                    }
                    .padding(20)
                    .frame(maxWidth: 430)
                    .background(RoomTheme.surface, in: .rect(cornerRadius: 26))
                    if store.serviceAddress.isEmpty {
                        Button("Set up your AgentRoom service") { showServiceSettings = true }
                            .font(.subheadline)
                            .accessibilityIdentifier("room-login-configure-service")
                    }
                }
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
                }
            }
        }
        .sheet(isPresented: $showServiceSettings) {
            RoomServiceView(store: store)
        }
        .accessibilityIdentifier("room-login")
    }

    private func submit() {
        guard !submitting else { return }
        if !codeRequested && store.serviceAddress.isEmpty {
            showServiceSettings = true
            return
        }
        submitting = true
        Task {
            if codeRequested {
                _ = await store.verifyLogin(code: code.trimmingCharacters(in: .whitespacesAndNewlines))
            } else {
                let address = email.trimmingCharacters(in: .whitespacesAndNewlines)
                if await store.startLogin(email: address) {
                    email = address
                    codeRequested = true
                }
            }
            submitting = false
        }
    }
}

struct RoomAccountView: View {
    let store: RoomStore
    let matrix: RoomMatrixTransport

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var confirmSignOut = false
    @State private var sourceToDisconnect: RoomSource?
    @State private var notificationStatus: UNAuthorizationStatus?
    @State private var requestingNotifications = false

    var body: some View {
        NavigationStack {
            List {
                if let session = store.session {
                    Section {
                        HStack(spacing: 14) {
                            RoomAvatar(name: session.name, kind: .person, size: 58)
                            VStack(alignment: .leading, spacing: 5) {
                                Text(session.name)
                                    .font(.title3.weight(.semibold))
                                Text(session.code)
                                    .font(.subheadline.monospaced())
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)
                            }
                        }
                        .padding(.vertical, 7)
                        NavigationLink {
                            RoomFriendCodeView(store: store, isPresentedInsideNavigation: true)
                        } label: {
                            Label("My friend code", systemImage: "qrcode")
                        }
                    }
                    .listRowBackground(RoomTheme.surface)
                }
                Section("Workspaces") {
                    ForEach(store.sources, id: \.id) { source in
                        VStack(alignment: .leading, spacing: 5) {
                            Text(source.name)
                            if !source.status.isEmpty {
                                Text(source.status)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityElement(children: .combine)
                        .swipeActions {
                            if source.status != "pairing required" {
                                Button("Disconnect", role: .destructive) { sourceToDisconnect = source }
                            }
                        }
                    }
                    NavigationLink {
                        RoomSourceView(store: store, embedded: true)
                    } label: {
                        Label("Pair a workspace", systemImage: "laptopcomputer.and.iphone")
                    }
                    .accessibilityIdentifier("room-pair-workspace")
                }
                .listRowBackground(RoomTheme.surface)
                if let owner = store.matrixOwner {
                    Section {
                        NavigationLink {
                            RoomMatrixAccountView(matrix: matrix, owner: owner)
                        } label: {
                            Label("Matrix", systemImage: "lock")
                        }
                        .accessibilityIdentifier("room-matrix-account")
                    }
                    .listRowBackground(RoomTheme.surface)
                }
                if !store.serviceAddress.isEmpty {
                    Section("Friends service") {
                        Text(store.serviceAddress)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    .listRowBackground(RoomTheme.surface)
                }
                Section("Notifications") {
                    switch notificationStatus {
                    case .denied:
                        Button("Open notification settings", systemImage: "bell.slash") {
                            guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { return }
                            openURL(url)
                        }
                        .accessibilityIdentifier("room-notification-settings")
                    case .authorized, .provisional, .ephemeral:
                        Label("Notifications allowed", systemImage: "bell")
                            .foregroundStyle(.secondary)
                    default:
                        Button {
                            requestNotifications()
                        } label: {
                            if requestingNotifications {
                                ProgressView("Enabling notifications")
                            } else {
                                Label("Enable notifications", systemImage: "bell")
                            }
                        }
                        .disabled(requestingNotifications)
                        .accessibilityIdentifier("room-notification-enable")
                    }
                }
                .listRowBackground(RoomTheme.surface)
                Section {
                    Button("Sign out", role: .destructive) { confirmSignOut = true }
                        .accessibilityIdentifier("room-sign-out")
                }
                .listRowBackground(RoomTheme.surface)
            }
            .scrollContentBackground(.hidden)
            .background(RoomTheme.page.ignoresSafeArea())
            .navigationTitle("Account")
            .navigationBarTitleDisplayMode(.inline)
            .task(id: scenePhase) {
                guard scenePhase == .active else { return }
                notificationStatus = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done", role: .cancel) { dismiss() } }
            }
            .confirmationDialog("Sign out of AgentRoom?", isPresented: $confirmSignOut, titleVisibility: .visible) {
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
    }
    private func requestNotifications() {
        guard !requestingNotifications else { return }
        requestingNotifications = true
        Task {
            _ = await store.requestNotifications()
            notificationStatus = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
            requestingNotifications = false
        }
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
                    Text("Enter the address of the Friends service for your AgentRoom account.")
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
    var embedded = false

    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var code = ""
    @State private var pairing = false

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
        Form {
            Section {
                TextField("Workspace HTTPS URL", text: $address)
                    .textContentType(.URL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("room-source-address")
                TextField("One-time code", text: $code)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("room-source-code")
            } footer: {
                Text("Use the workspace address and pairing code from AgentRoom on your Mac.")
            }
            Section {
                Button {
                    beginPairing()
                } label: {
                    if pairing {
                        ProgressView("Pairing workspace")
                    } else {
                        Label("Pair workspace", systemImage: "link")
                    }
                }
                .disabled(pairing || address.isEmpty || code.isEmpty)
                .accessibilityIdentifier("room-source-submit")
            }
        }
        .scrollContentBackground(.hidden)
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle("Pair workspace")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func beginPairing() {
        guard !pairing else { return }
        pairing = true
        let endpoint = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let oneTimeCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            let paired = await store.pairSource(url: endpoint, code: oneTimeCode)
            pairing = false
            if paired { dismiss() }
        }
    }
}

struct RoomAddFriendView: View {
    let store: RoomStore
    var opensScanner = false
    @Environment(\.dismiss) private var dismiss
    @State private var input = ""
    @State private var preview: RoomInvitePreview?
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
                    RoomEmptyView(title: "Request sent", symbol: "person.badge.clock", detail: "Your friend can accept the request in AgentRoom.")
                        .listRowBackground(Color.clear)
                } else {
                    inputSection
                    if let preview, previewedInput == normalizedInput {
                        previewSection(preview)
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
            if opensScanner { await prepareScanner() }
        }
    }

    private var inputSection: some View {
        Section {
            TextField("Friend code or invite link", text: $input)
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
            RoomIdentityRow(name: friend.name, detail: friend.detail.isEmpty ? friend.code : friend.detail, kind: .person)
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
        Task {
            preview = await store.previewInvite(submitted)
            previewedInput = submitted
            lookingUp = false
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
                    RoomIdentityRow(name: invite.name, detail: invite.detail, kind: .person)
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

    @Environment(\.dismiss) private var dismiss
    @State private var inviteURL: URL?
    @State private var codeImage: UIImage?
    @State private var generating = false

    var body: some View {
        if isPresentedInsideNavigation {
            content
        } else {
            NavigationStack {
                content.toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Done", role: .cancel) { dismiss() } }
                }
            }
        }
    }

    var isPresentedInsideNavigation = false

    private var content: some View {
        ScrollView {
            if let session = store.session {
                VStack(spacing: 17) {
                    RoomAvatar(name: session.name, kind: .person, size: 65)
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
