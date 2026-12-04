import Photos
import PhotosUI
import SwiftUI

struct RoomChatShareRequest: Equatable {
    let messageID: String
    let sessionID: UUID
    let text: String
}

enum RoomChatComposerSheet: Identifiable {
    case attachments
    case share(RoomChatShareRequest)

    var id: String {
        switch self {
        case .attachments: "attachments"
        case .share(let request): "share-" + request.messageID
        }
    }
}

struct RoomChatSharePanel: View {
    let text: String
    let destinations: [RoomChat]
    let forward: (RoomChat) -> Bool

    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var failed = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(text)
                        .lineLimit(4)
                        .foregroundStyle(.secondary)
                    ShareLink(item: text) {
                        Label("Share via…", systemImage: "square.and.arrow.up")
                    }
                    .accessibilityIdentifier("room-chat-share-system")
                }

                if !destinations.isEmpty {
                    Section("Forward to conversation") {
                        ForEach(destinations.filter { query.isEmpty || $0.title.localizedStandardContains(query) }) { chat in
                            Button {
                                if forward(chat) { dismiss() }
                                else { failed = true }
                            } label: {
                                Label(chat.title, systemImage: chat.kind == .group ? "person.2" : "person.crop.circle")
                            }
                            .accessibilityIdentifier("room-chat-forward-" + chat.id)
                        }
                    }
                }
            }
            .searchable(text: $query, prompt: "Find a conversation")
            .navigationTitle("Forward or share")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
            .alert("Conversation unavailable", isPresented: $failed) {
                Button("OK", role: .cancel) {}
            }
        }
        .accessibilityIdentifier("room-chat-forward-share")
    }
}

enum RoomChatPhotoSelection: Equatable {
    case picker(PhotosPickerItem)
    case recent(String)
}

struct RoomChatAttachmentPanel: View {
    let allowPhotos: Bool
    let allowFiles: Bool
    let contacts: [RoomFriend]
    let selectPhoto: (RoomChatPhotoSelection) -> Void
    let selectFiles: () -> Void
    let selectContact: (RoomFriend) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var selection: PhotosPickerItem?
    @State private var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    @State private var recents: [PHAsset] = []
    @State private var contactQuery = ""

    var body: some View {
        NavigationStack {
            List {
                if allowPhotos {
                    Section("Photos") {
                        if !recents.isEmpty {
                            ScrollView(.horizontal) {
                                HStack(spacing: 6) {
                                    ForEach(Array(recents.enumerated()), id: \.element.localIdentifier) { index, asset in
                                        Button {
                                            selectPhoto(.recent(asset.localIdentifier))
                                        } label: {
                                            RoomChatPhotoThumbnail(asset: asset)
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityLabel("Recent photo \(index + 1)")
                                    }
                                }
                                .padding(.vertical, 3)
                            }
                            .scrollIndicators(.hidden)
                            .accessibilityIdentifier("room-chat-recent-photos")
                        }
                        PhotosPicker(selection: $selection, matching: .images, preferredItemEncoding: .current) {
                            Label("Photo Library", systemImage: "photo.on.rectangle")
                        }
                        .accessibilityIdentifier("room-friend-photo-picker")
                        if status == .notDetermined {
                            Button("Show Recent Photos", systemImage: "clock") {
                                Task { await enableRecents() }
                            }
                            .accessibilityIdentifier("room-chat-enable-recents")
                        }
                    }
                }
                if allowFiles || !contacts.isEmpty {
                    Section {
                        if allowFiles {
                            Button(action: selectFiles) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Label("Files & Drives", systemImage: "folder")
                                    Text("Choose a text file from Files or a connected drive.")
                                        .font(.footnote)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .accessibilityIdentifier("room-owned-text-attachment-picker")
                        }
                        if !contacts.isEmpty {
                            NavigationLink {
                                contactList
                            } label: {
                                Label("Contact", systemImage: "person.crop.rectangle")
                            }
                            .accessibilityIdentifier("room-chat-add-contact")
                        }
                    }
                }
            }
            .navigationTitle("Add to message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("room-chat-attachments")
        .task(id: allowPhotos) { loadRecents() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { loadRecents() }
        }
        .onChange(of: selection) { _, item in
            if let item { selectPhoto(.picker(item)) }
        }
    }

    private var contactList: some View {
        List(contacts.filter { contactQuery.isEmpty || $0.name.localizedStandardContains(contactQuery) }) { contact in
            Button(contact.name) { selectContact(contact) }
                .accessibilityIdentifier("room-chat-insert-contact-" + contact.id)
        }
        .navigationTitle("Choose contact")
        .searchable(text: $contactQuery, prompt: "Find a contact")
    }

    private func enableRecents() async {
        _ = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        guard !Task.isCancelled else { return }
        loadRecents()
    }

    private func loadRecents() {
        status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard allowPhotos, status == .authorized || status == .limited else {
            recents = []
            return
        }
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = 9
        let result = PHAsset.fetchAssets(with: .image, options: options)
        recents = (0..<result.count).map(result.object(at:))
    }
}

private struct RoomChatPhotoThumbnail: View {
    let asset: PHAsset
    @Environment(\.displayScale) private var scale
    @State private var thumbnail: UIImage?
    @State private var requestID: PHImageRequestID?

    var body: some View {
        Color.secondary.opacity(0.14)
            .overlay {
                if let thumbnail {
                    Image(uiImage: thumbnail)
                        .resizable()
                        .scaledToFill()
                } else {
                    Image(systemName: "photo")
                        .foregroundStyle(.secondary)
                }
            }
            .frame(width: 65, height: 65)
            .clipShape(.rect(cornerRadius: 12))
            .onAppear {
                let size = CGSize(width: 65 * scale, height: 65 * scale)
                requestID = PHImageManager.default().requestImage(for: asset, targetSize: size, contentMode: .aspectFill,
                                                                  options: nil) { image, _ in
                    Task { @MainActor in
                        if requestID != nil, let image { thumbnail = image }
                    }
                }
            }
            .onDisappear {
                if let requestID { PHImageManager.default().cancelImageRequest(requestID) }
                requestID = nil
            }
    }
}
