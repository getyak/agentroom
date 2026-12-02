import Foundation

@main
struct MatrixImagePreviewTest {
    static func main() async throws {
        // A synthetic 2×3 PNG encrypted independently with Node/OpenSSL AES-256-CTR.
        let encoded = "ZG7/VTG2oqcBZObOokWBbMmULzIwZ4TT4eiH/9Hlssvi/wsTRkp37OxSRekbpF87Dt9mYpWsbYAkNpVzLJEiQ67bi7lyGgFZOg=="
        let cipher = try unwrap(Data(base64Encoded: encoded))
        let image = try unwrap(attachment())
        precondition(image.path.last == "encryptedImage" && image.path.dropLast().last == "peer.example.test:443")
        let preview = try await image.preview(cipher)
        precondition(preview.width == 2 && preview.height == 3)

        var modified = cipher
        modified[0] ^= 1
        try await rejects(image, modified)
        try await rejects(image, Data(cipher.dropLast()))
        try await rejects(try unwrap(attachment(width: 3)), cipher)
        let bogusCipher = try unwrap(Data(base64Encoded: "g1HFMl2cyMVuEIk="))
        let bogusImage = try unwrap(attachment(size: 11, digest: "oyV6k9APPAX3Derss5LUFs7OzCvOGalao4XYyLXJR5s"))
        try await rejects(bogusImage, bogusCipher)

        precondition(attachment(url: "https://peer.example.test/file") == nil)
        precondition(attachment(url: "mxc://other@peer.example.test/file") == nil)
        precondition(attachment(url: "mxc://../file") == nil)
        precondition(attachment(url: "mxc://peer.example.test/file%2Fother") == nil)
        precondition(attachment(size: UInt64(RoomMatrixEncryptedImage.byteLimit) + 1) == nil)
        precondition(attachment(width: 65_535) == nil)
        precondition(attachment(iv: "ABEiM0RVZncBAAAAAAAAAA") == nil)
        try verifyRoomProof()
        try verifyPreviewSessionProof()
        print("Matrix image attachment contracts passed")
    }

    private static func verifyPreviewSessionProof() throws {
        let decoder = JSONDecoder()
        let user = "@reader:a.example.test"
        let identity = try decoder.decode(RoomMatrixPreviewIdentity.self, from: Data(
            #"{"user_id":"@reader:a.example.test","device_id":"IPHONE"}"#.utf8))
        precondition(identity.matches(user: user, device: "IPHONE"))
        precondition(!identity.matches(user: "@other:a.example.test", device: "IPHONE"))
        precondition(!identity.matches(user: user, device: "OLD_IPHONE"))
        let legacy = try decoder.decode(RoomMatrixPreviewIdentity.self, from: Data(
            #"{"user_id":"@reader:a.example.test"}"#.utf8))
        precondition(legacy.matches(user: user, device: "IPHONE"))
        precondition(RoomMatrixPreviewIdentity.isRejectedToken("M_UNKNOWN_TOKEN"))
        precondition(RoomMatrixPreviewIdentity.isRejectedToken("M_MISSING_TOKEN"))
        precondition(!RoomMatrixPreviewIdentity.isRejectedToken("M_LIMIT_EXCEEDED"))
    }

    private static func verifyRoomProof() throws {
        let own = "@reader:a.example.test"
        func generation(_ joined: String, membership: String = "join", custom: String = "") throws ->
            RoomMatrixPreviewStateEvent.Generation? {
            let json = """
                [
                  {"type":"m.room.create","state_key":"","sender":"\(own)","event_id":"$create",
                   "content":{"room_version":"11"\(custom)}},
                  {"type":"m.room.encryption","state_key":"","sender":"\(own)","event_id":"$encryption",
                   "content":{"algorithm":"m.megolm.v1.aes-sha2"}},
                  {"type":"m.room.member","state_key":"\(own)","sender":"\(own)","event_id":"\(joined)",
                   "content":{"membership":"\(membership)"}}
                ]
                """
            let events = try JSONDecoder().decode([RoomMatrixPreviewStateEvent].self, from: Data(json.utf8))
            return RoomMatrixPreviewStateEvent.generation(in: events, userID: own)
        }
        let original = try unwrap(generation("$joined"))
        let rejoined = try unwrap(generation("$rejoined"))
        precondition(original != rejoined)
        let left = try generation("$left", membership: "leave")
        let contact = try generation("$joined", custom: ",\"type\":\"com.agentstudio.contact.v1\"")
        precondition(left == nil && contact == nil)

        func event(_ type: String, unsigned: String = "{}") throws -> RoomMatrixPreviewWireEvent {
            let json = """
                {"type":"\(type)","sender":"@peer:b.example.test","event_id":"$image","room_id":"!room:b.example.test",
                 "content":{"algorithm":"m.megolm.v1.aes-sha2","ciphertext":"encrypted"},"unsigned":\(unsigned)}
                """
            return try JSONDecoder().decode(RoomMatrixPreviewWireEvent.self, from: Data(json.utf8))
        }
        let encrypted = try event("m.room.encrypted")
        precondition(encrypted.matches(room: "!room:b.example.test", event: "$image", sender: "@peer:b.example.test"))
        precondition(!encrypted.matches(room: "!other:b.example.test", event: "$image", sender: "@peer:b.example.test"))
        precondition(!encrypted.matches(room: "!room:b.example.test", event: "$image", sender: own))
        let redacted = try event("m.room.encrypted", unsigned: #"{"redacted_because":{"type":"m.room.redaction"}}"#)
        let plaintext = try event("m.room.message")
        for invalid in [redacted, plaintext] {
            precondition(!invalid.matches(room: "!room:b.example.test", event: "$image", sender: "@peer:b.example.test"))
        }
    }

    private static func attachment(
        url: String = "mxc://peer.example.test:443/encryptedImage", size: UInt64 = 73,
        width: UInt64 = 2, digest: String = "eozbKm5G1hHv78Gfx3iDWbVN5u7xkNMCixlaTew/ST0",
        iv: String = "ABEiM0RVZncAAAAAAAAAAA"
    ) -> RoomMatrixEncryptedImage? {
        let source = """
            {"file":{"url":"\(url)","v":"v2","iv":"\(iv)","hashes":{"sha256":"\(digest)"},
            "key":{"kty":"oct","alg":"A256CTR","key_ops":["encrypt","decrypt"],
            "k":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"}}}
            """
        return RoomMatrixEncryptedImage(sourceJSON: source, size: size, width: width, height: 3, mimeType: "image/png")
    }

    private static func rejects(_ image: RoomMatrixEncryptedImage, _ bytes: Data) async throws {
        do {
            _ = try await image.preview(bytes)
        } catch RoomMatrixPreviewError.unavailable {
            return
        }
        preconditionFailure("Invalid image bytes reached the preview")
    }

    private static func unwrap<T>(_ value: T?) throws -> T {
        guard let value else { throw TestFailure.fixture }
        return value
    }

    private enum TestFailure: Error { case fixture }
}
