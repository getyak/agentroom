import CommonCrypto
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum RoomMatrixPreviewError: Error { case unavailable }

struct RoomMatrixMediaAddress: Hashable, Sendable {
    let server: String
    let id: String

    init?(_ value: String) {
        let mxc = /^mxc:\/\/(\[[0-9a-fA-F:.]+\](?::[0-9]{1,5})?|[a-zA-Z0-9.-]+(?::[0-9]{1,5})?)\/([A-Za-z0-9_-]{1,255})$/
        guard let match = value.wholeMatch(of: mxc), match.1.utf8.count <= 255,
              let url = URLComponents(string: value), url.url != nil,
              let host = url.host, Self.validHost(host),
              url.port.map({ (1...65535).contains($0) }) != false else { return nil }
        server = String(match.1)
        id = String(match.2)
    }

    func path(_ action: String) -> [String] {
        ["_matrix", "client", "v1", "media", action, server, id]
    }

    private static func validHost(_ host: String) -> Bool {
        if host.hasPrefix("[") { return host.hasSuffix("]") }
        return host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy {
            $0.wholeMatch(of: /[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?/) != nil
        }
    }

}

struct RoomMatrixEncryptedMedia: Equatable, Sendable {
    private struct Source: Decodable {
        struct File: Decodable {
            struct Key: Decodable {
                let kty: String
                let alg: String
                let k: String
                let keyOps: [String]
                enum CodingKeys: String, CodingKey {
                    case kty, alg, k
                    case keyOps = "key_ops"
                }
            }
            let url: String
            let v: String
            let key: Key
            let iv: String
            let hashes: [String: String]
        }
        let file: File

        private enum CodingKeys: String, CodingKey { case file, url }

        init(from decoder: any Decoder) throws {
            let source = try decoder.container(keyedBy: CodingKeys.self)
            guard !source.contains(.url) else { throw RoomMatrixPreviewError.unavailable }
            file = try source.decode(File.self, forKey: .file)
        }
    }

    let path: [String]
    private let key: Data
    private let iv: Data
    private let digest: Data
    private let size: UInt64?
    let maximumBytes: Int

    static func hasValidDescriptor(_ sourceJSON: String) -> Bool {
        Self(sourceJSON: sourceJSON, size: nil, byteLimit: 0) != nil
    }

    init?(sourceJSON: String, size: UInt64?, byteLimit: Int) {
        guard sourceJSON.utf8.count <= 4096,
              let file = try? JSONDecoder().decode(Source.self, from: Data(sourceJSON.utf8)).file,
              file.v == "v2", file.key.kty == "oct", file.key.alg == "A256CTR", file.key.keyOps.contains("decrypt"),
              let media = RoomMatrixMediaAddress(file.url),
              let key = Self.base64(file.key.k, count: 32, urlSafe: true),
              let iv = Self.base64(file.iv, count: 16), iv.suffix(8).allSatisfy({ $0 == 0 }),
              let sha256 = file.hashes["sha256"], let digest = Self.base64(sha256, count: 32),
              size.map({ (1...UInt64(byteLimit)).contains($0) }) != false else { return nil }
        path = media.path("download")
        self.key = key
        self.iv = iv
        self.digest = digest
        self.size = size
        maximumBytes = size.map(Int.init) ?? byteLimit
    }

    func verifiedPlaintext(_ ciphertext: Data) throws -> Data {
        guard !ciphertext.isEmpty, ciphertext.count <= maximumBytes,
              size.map({ $0 == UInt64(ciphertext.count) }) != false,
              Data(SHA256.hash(data: ciphertext)) == digest else { throw RoomMatrixPreviewError.unavailable }
        try Task.checkCancellation()
        return try decrypt(ciphertext)
    }

    private func decrypt(_ ciphertext: Data) throws -> Data {
        var handle: CCCryptorRef?
        let created = key.withUnsafeBytes { keyBytes in
            iv.withUnsafeBytes { ivBytes in
                CCCryptorCreateWithMode(CCOperation(kCCDecrypt), CCMode(kCCModeCTR), CCAlgorithm(kCCAlgorithmAES),
                    CCPadding(ccNoPadding), ivBytes.baseAddress, keyBytes.baseAddress, keyBytes.count, nil, 0, 0,
                    CCModeOptions(kCCModeOptionCTR_BE), &handle)
            }
        }
        guard created == kCCSuccess, let handle else { throw RoomMatrixPreviewError.unavailable }
        defer { CCCryptorRelease(handle) }

        // Matrix v2 starts the low 64-bit counter at zero. The transfer limit cannot wrap it.
        var output = Data(count: ciphertext.count)
        var written = 0
        let status = output.withUnsafeMutableBytes { outputBytes in
            ciphertext.withUnsafeBytes { inputBytes in
                CCCryptorUpdate(handle, inputBytes.baseAddress, inputBytes.count,
                               outputBytes.baseAddress, outputBytes.count, &written)
            }
        }
        guard status == kCCSuccess, written == ciphertext.count else { throw RoomMatrixPreviewError.unavailable }
        return output
    }

    private static func base64(_ value: String, count: Int, urlSafe: Bool = false) -> Data? {
        guard value.utf8.count == (count * 8 + 5) / 6, !(urlSafe && (value.contains("+") || value.contains("/"))) else { return nil }
        let normalized = urlSafe ? value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") : value
        let padded = normalized + String(repeating: "=", count: (4 - normalized.utf8.count % 4) % 4)
        guard let data = Data(base64Encoded: padded), data.count == count, data.base64EncodedString() == padded else { return nil }
        return data
    }
}

struct RoomMatrixEncryptedImage: Equatable, Sendable {
    static let byteLimit = 8 * 1024 * 1024
    private static let pixelLimit = 16_000_000
    private static let dimensionLimit = 8_192
    private static let supportedTypes = ["image/jpeg": UTType.jpeg.identifier, "image/png": UTType.png.identifier]

    private let media: RoomMatrixEncryptedMedia
    private let width: UInt64?
    private let height: UInt64?
    private let type: String?

    var path: [String] { media.path }
    var maximumBytes: Int { media.maximumBytes }

    init?(sourceJSON: String, size: UInt64?, width: UInt64?, height: UInt64?, mimeType: String?) {
        guard let media = RoomMatrixEncryptedMedia(sourceJSON: sourceJSON, size: size, byteLimit: Self.byteLimit),
              width.map({ (1...UInt64(Self.dimensionLimit)).contains($0) }) != false,
              height.map({ (1...UInt64(Self.dimensionLimit)).contains($0) }) != false else { return nil }
        let type = mimeType.flatMap { Self.supportedTypes[$0.lowercased()] }
        if mimeType != nil, type == nil { return nil }
        if let width, let height, width * height > UInt64(Self.pixelLimit) { return nil }
        self.media = media
        self.width = width
        self.height = height
        self.type = type
    }

    @concurrent func preview(_ ciphertext: Data) async throws -> CGImage {
        let clear = try media.verifiedPlaintext(ciphertext)
        let noCache = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let image = CGImageSourceCreateWithData(clear as CFData, noCache),
              CGImageSourceGetStatus(image) == .statusComplete,
              CGImageSourceGetCount(image) == 1,
              let actualType = CGImageSourceGetType(image) as String?,
              Self.supportedTypes.values.contains(actualType), type.map({ $0 == actualType }) != false,
              let metadata = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [CFString: Any],
              let actualWidth = metadata[kCGImagePropertyPixelWidth] as? Int,
              let actualHeight = metadata[kCGImagePropertyPixelHeight] as? Int,
              (1...Self.dimensionLimit).contains(actualWidth), (1...Self.dimensionLimit).contains(actualHeight),
              actualWidth <= Self.pixelLimit / actualHeight,
              width.map({ $0 == UInt64(actualWidth) }) != false,
              height.map({ $0 == UInt64(actualHeight) }) != false else { throw RoomMatrixPreviewError.unavailable }
        try Task.checkCancellation()
        let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                       kCGImageSourceCreateThumbnailWithTransform: true,
                       kCGImageSourceThumbnailMaxPixelSize: 2048,
                       kCGImageSourceShouldCacheImmediately: true] as CFDictionary
        guard let preview = CGImageSourceCreateThumbnailAtIndex(image, 0, options),
              CGImageSourceGetStatusAtIndex(image, 0) == .statusComplete else { throw RoomMatrixPreviewError.unavailable }
        return preview
    }
}

struct RoomMatrixPreviewStateEvent: Decodable, Sendable {
    struct Generation: Equatable, Sendable {
        let creationID: String
        let encryptionID: String
        let membershipID: String
    }
    let id: String?
    let type: String
    let key: String
    let sender: String
    let content: Content
    let unsigned: RoomMatrixPreviewWireEvent.Unsigned?

    struct Content: Decodable, Sendable {
        let hasRoomType: Bool
        let version: String?
        let algorithm: String?
        let membership: String?

        private enum CodingKeys: String, CodingKey {
            case type, algorithm, membership
            case version = "room_version"
        }

        init(from decoder: any Decoder) throws {
            let value = try decoder.container(keyedBy: CodingKeys.self)
            hasRoomType = value.contains(.type)
            version = try? value.decode(String.self, forKey: .version)
            algorithm = try? value.decode(String.self, forKey: .algorithm)
            membership = try? value.decode(String.self, forKey: .membership)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case type, sender, content, unsigned
        case id = "event_id", key = "state_key"
    }

    static func generation(in events: [Self], userID: String, requireOriginal: Bool = false) -> Generation? {
        func unique(_ type: String, key: String = "") -> Self? {
            let matches = events.filter { $0.type == type && $0.key == key }
            guard matches.count == 1, !requireOriginal || matches[0].unsigned?.redacted != true else { return nil }
            return matches[0]
        }
        guard let create = unique("m.room.create"), !create.content.hasRoomType,
              let version = create.content.version, !version.isEmpty,
              let encryption = unique("m.room.encryption"), encryption.content.algorithm == "m.megolm.v1.aes-sha2",
              let member = unique("m.room.member", key: userID), member.sender == userID, member.content.membership == "join",
              let createID = create.id, let encryptionID = encryption.id, let memberID = member.id,
              [createID, encryptionID, memberID].allSatisfy({ $0.hasPrefix("$") }) else { return nil }
        return Generation(creationID: createID, encryptionID: encryptionID, membershipID: memberID)
    }
}

struct RoomMatrixPreviewWireEvent: Decodable, Equatable, Sendable {
    let id: String
    let type: String
    let sender: String
    let roomID: String?
    let stateKey: String?
    let unsigned: Unsigned?
    let content: Content
    private let hasStateKey: Bool

    struct Content: Decodable, Equatable, Sendable {
        let algorithm: String?
        let ciphertext: String?
        let relation: Relation?
        let hasRelation: Bool

        private enum CodingKeys: String, CodingKey {
            case algorithm, ciphertext
            case relation = "m.relates_to"
        }

        init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            algorithm = try fields.decodeIfPresent(String.self, forKey: .algorithm)
            ciphertext = try fields.decodeIfPresent(String.self, forKey: .ciphertext)
            relation = try fields.decodeIfPresent(Relation.self, forKey: .relation)
            hasRelation = fields.contains(.relation)
        }

        struct Relation: Decodable, Equatable, Sendable {
            let type: String?
            private enum CodingKeys: String, CodingKey { case type = "rel_type" }
        }
    }

    struct Unsigned: Decodable, Equatable, Sendable {
        let redacted: Bool
        let replaced: Bool
        let threadRoot: Bool
        private enum CodingKeys: String, CodingKey {
            case redacted = "redacted_because"
            case relations = "m.relations"
        }
        private enum RelationKeys: String, CodingKey {
            case replace = "m.replace"
            case thread = "m.thread"
        }

        init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            redacted = fields.contains(.redacted)
            let relations = try? fields.nestedContainer(keyedBy: RelationKeys.self, forKey: .relations)
            replaced = relations?.contains(.replace) ?? fields.contains(.relations)
            threadRoot = relations?.contains(.thread) == true
        }
    }

    private enum CodingKeys: String, CodingKey {
        case type, sender, unsigned, content
        case id = "event_id", roomID = "room_id", stateKey = "state_key"
    }

    init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        type = try fields.decode(String.self, forKey: .type)
        sender = try fields.decode(String.self, forKey: .sender)
        roomID = try fields.decodeIfPresent(String.self, forKey: .roomID)
        stateKey = try fields.decodeIfPresent(String.self, forKey: .stateKey)
        unsigned = try fields.decodeIfPresent(Unsigned.self, forKey: .unsigned)
        content = try fields.decode(Content.self, forKey: .content)
        hasStateKey = fields.contains(.stateKey)
    }

    func matches(room: String, event: String, sender expectedSender: String) -> Bool {
        id == event && (roomID == nil || roomID == room) && sender == expectedSender && stateKey == nil
            && type == "m.room.encrypted" && content.algorithm == "m.megolm.v1.aes-sha2"
            && unsigned?.redacted != true && content.ciphertext?.isEmpty == false
    }

    func matchesOriginal(room: String, event: String, sender expectedSender: String) -> Bool {
        roomID == room && !hasStateKey && unsigned?.replaced != true && content.relation?.type != "m.replace"
            && matches(room: room, event: event, sender: expectedSender)
    }

    func matchesReplyTarget(room: String, event: String, sender: String) -> Bool {
        !content.hasRelation && unsigned?.threadRoot != true && matchesOriginal(room: room, event: event, sender: sender)
    }
}

struct RoomMatrixPreviewIdentity: Decodable, Sendable {
    let userID: String
    let deviceID: String?

    private enum CodingKeys: String, CodingKey {
        case userID = "user_id", deviceID = "device_id"
    }

    func matches(user: String, device: String) -> Bool {
        userID == user && deviceID.map { $0 == device } != false
    }

    static func isRejectedToken(_ code: String) -> Bool {
        code == "M_UNKNOWN_TOKEN" || code == "M_MISSING_TOKEN"
    }
}
