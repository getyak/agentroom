import SafariServices
import SwiftUI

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
                        if current.canOpenNatively {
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
