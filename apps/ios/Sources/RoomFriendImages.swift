import CoreTransferable
import Foundation
import ImageIO
import Photos
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct RoomFriendImageScope: Equatable, Sendable {
    let sessionID: UUID
    let peer: String
    let relationshipVersion: Int
}

struct RoomFriendImageSend: Sendable {
    let clientID = UUID().uuidString.lowercased()
    let photo: RoomFriendPhoto
    let caption: String
    let replyTo: String?
}

struct RoomFriendImageRead: Decodable, Sendable {
    let image: RoomFriendImageDescriptor
    let base64: String

    func photo(matching expected: RoomFriendImageDescriptor) throws -> RoomFriendPhoto {
        let maximum = ((RoomFriendImageDescriptor.byteLimit + 2) / 3) * 4
        guard image == expected, image.isSupported, base64.utf8.count <= maximum,
              let jpeg = Data(base64Encoded: base64), jpeg.count == image.bytes,
              jpeg.base64EncodedString() == base64 else { throw RoomFriendPhoto.unreadable }
        return RoomFriendPhoto(jpeg: jpeg)
    }
}

struct RoomFriendPhoto: Transferable, Sendable {
    let jpeg: Data

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .jpeg) { $0.jpeg }
        FileRepresentation(importedContentType: .image) { received in
            try normalize(received.file)
        }
    }

    static var unreadable: RoomServerError {
        RoomServerError(status: 0, message: String(localized: "This photo couldn’t be read."))
    }

    private static var tooLarge: RoomServerError {
        RoomServerError(status: 0, message: String(localized: "This photo is too large. Choose a smaller photo."))
    }

    @MainActor
    static func loadRecent(assetID: String) async throws -> Self {
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard status == .authorized || status == .limited,
              let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetID], options: nil).firstObject,
              asset.mediaType == .image else { throw unreadable }
        let options = PHImageRequestOptions()
        options.deliveryMode = .highQualityFormat
        options.isNetworkAccessAllowed = true
        let data: Data? = await withCheckedContinuation { continuation in
            PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { data, _, _, _ in
                continuation.resume(returning: data)
            }
        }
        try Task.checkCancellation()
        guard let data, !data.isEmpty else { throw unreadable }
        guard data.count <= 32 * 1024 * 1024 else { throw tooLarge }
        return try await normalize(data)
    }

    private static func normalize(_ data: Data) async throws -> Self {
        let noCache = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, noCache) else { throw unreadable }
        return try normalize(source)
    }

    private static func normalize(_ url: URL) throws -> Self {
        guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 32 * 1024 * 1024 else {
            throw tooLarge
        }
        let noCache = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithURL(url as CFURL, noCache) else { throw unreadable }
        return try normalize(source)
    }

    private static func normalize(_ source: CGImageSource) throws -> Self {
        let noCache = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let type = CGImageSourceGetType(source) as String?,
              [UTType.jpeg, .png, .heic, .heif, .tiff, .webP, .gif].contains(where: { $0.identifier == type }),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0 else { throw unreadable }
        guard width <= 64_000_000 / height else { throw tooLarge }

        for dimension in [RoomFriendImageDescriptor.dimensionLimit, 1200, 900] {
            let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                           kCGImageSourceCreateThumbnailWithTransform: true,
                           kCGImageSourceThumbnailMaxPixelSize: dimension] as CFDictionary
            guard let photo = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { throw unreadable }
            for quality in [0.82, 0.62, 0.42] {
                let result = NSMutableData()
                guard let destination = CGImageDestinationCreateWithData(result, UTType.jpeg.identifier as CFString, 1, nil) else {
                    throw unreadable
                }
                CGImageDestinationAddImage(destination, photo, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
                guard CGImageDestinationFinalize(destination) else { throw unreadable }
                if result.length <= RoomFriendImageDescriptor.byteLimit {
                    return Self(jpeg: result as Data)
                }
            }
        }
        throw tooLarge
    }

    func preview(matching expected: RoomFriendImageDescriptor) throws -> UIImage {
        guard let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
              CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
              CGImageSourceGetCount(source) == 1,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              properties[kCGImagePropertyPixelWidth] as? Int == expected.width,
              properties[kCGImagePropertyPixelHeight] as? Int == expected.height,
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw Self.unreadable }
        return UIImage(cgImage: image)
    }
}

struct RoomFriendPhotoPreview: View {
    let photo: RoomFriendPhoto?
    let image: UIImage?
    let error: String?
    let retry: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .accessibilityLabel("Photo")
                        .accessibilityIdentifier("room-friend-photo-preview")
                } else if let error {
                    ContentUnavailableView {
                        Label("Photo unavailable", systemImage: "photo")
                    } description: {
                        Text(error)
                    } actions: {
                        Button("Retry", action: retry)
                            .accessibilityIdentifier("room-friend-photo-retry")
                    }
                } else {
                    ProgressView().accessibilityLabel("Loading photo")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding()
            .background(RoomTheme.page)
            .navigationTitle("Photo")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                if let photo, image != nil {
                    ToolbarItem(placement: .primaryAction) {
                        ShareLink(item: photo, preview: SharePreview(Text("Photo"))) {
                            Label("Share photo", systemImage: "square.and.arrow.up")
                        }
                        .accessibilityIdentifier("room-friend-photo-share")
                    }
                }
            }
        }
    }
}
