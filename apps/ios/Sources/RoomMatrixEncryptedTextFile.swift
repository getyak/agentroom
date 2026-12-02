import CryptoKit
import Foundation

struct RoomMatrixTextFileLease {
    private let start: ContinuousClock.Instant
    let expiry: ContinuousClock.Instant

    init(start: ContinuousClock.Instant = .now) {
        self.start = start
        expiry = start.advanced(by: .seconds(16))
    }

    func acceptsProof(startedAt wireStart: ContinuousClock.Instant, now: ContinuousClock.Instant) -> Bool {
        now < start.advanced(by: .seconds(10))
            && now < wireStart.advanced(by: .seconds(4))
    }
}

struct RoomMatrixEncryptedTextFile: Equatable, Sendable {
    static let byteLimit = 64 * 1024
    let name: String
    let revision: Data
    private let media: RoomMatrixEncryptedMedia

    var path: [String] { media.path }
    var maximumBytes: Int { media.maximumBytes }

    init?(name: String, sourceJSON: String, size: UInt64?, mimeType: String?) {
        guard name.utf16.prefix(161).count <= 160,
              let extensionStart = name.lastIndex(of: "."), extensionStart != name.startIndex,
              ["txt", "md"].contains(name[name.index(after: extensionStart)...].lowercased()),
              !name.contains("/"), !name.contains("\\"),
              name.unicodeScalars.allSatisfy({ ![.control, .format, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory) }),
              let size, let media = RoomMatrixEncryptedMedia(sourceJSON: sourceJSON, size: size, byteLimit: Self.byteLimit)
        else { return nil }
        if let mimeType {
            guard mimeType.utf8.prefix(65).count <= 64,
                  mimeType.lowercased().wholeMatch(of: /(?:text\/(?:plain|markdown)(?:;[ \t]*charset=utf-8)?|application\/octet-stream)/) != nil
            else { return nil }
        }
        guard let identity = try? JSONEncoder().encode([sourceJSON, name, String(size), mimeType ?? ""]) else { return nil }
        self.name = name
        revision = Data(SHA256.hash(data: identity))
        self.media = media
    }

    @concurrent func preview(_ ciphertext: Data) async throws -> String {
        var bytes = try media.verifiedPlaintext(ciphertext)
        defer { bytes.resetBytes(in: bytes.startIndex..<bytes.endIndex) }
        guard let text = String(data: bytes, encoding: .utf8), text.unicodeScalars.allSatisfy({
            switch $0.value {
            case 0...8, 11, 12, 14...31, 127...159: false
            default: true
            }
        }) else { throw RoomMatrixPreviewError.unavailable }
        try Task.checkCancellation()
        return text
    }
}
