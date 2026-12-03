import Foundation

@main
struct RoomMatrixTextFileTest {
    static func main() async throws {
        let ciphertext = Data(base64Encoded: "Ql2dcKFbmJA9aqXstTd2ocvKXTArjeE5Q/cMqufkEvg5QXfn")!
        let descriptor = source("BaeNEKRtqueN6ZIJoMKd6zCPY5/B6/TtM5XV/n5HFjc")
        precondition(RoomMatrixEncryptedMedia.hasValidDescriptor(descriptor))
        for invalid in [#"{"file":{"v":"v2"}}"#, descriptor.replacingOccurrences(of: #""key""#, with: #""other""#),
                        descriptor.replacingOccurrences(of: #""hashes""#, with: #""other""#),
                        descriptor.replacingOccurrences(of: "mxc://", with: "https://")] {
            precondition(!RoomMatrixEncryptedMedia.hasValidDescriptor(invalid))
        }
        let file = RoomMatrixEncryptedTextFile(name: "联邦.md", sourceJSON: descriptor, size: UInt64(ciphertext.count),
                                               mimeType: "text/markdown; charset=utf-8")!
        precondition(file.path == ["_matrix", "client", "v1", "media", "download", "peer.example:8448", "media_id"])
        let result = try await file.preview(ciphertext)
        precondition(result == "# 文本\n<script>fixture()</script>\n")
        let anotherFile = RoomMatrixEncryptedTextFile(name: "other.txt", sourceJSON: descriptor,
                                                      size: UInt64(ciphertext.count), mimeType: nil)!
        precondition(anotherFile.revision != file.revision)
        precondition(RoomMatrixEncryptedTextFile(name: "a.md", sourceJSON: descriptor, size: 65_536,
                                                mimeType: "text/markdown")?.maximumBytes == 65_536)
        for invalid in ["../notes.md", "bad/name.txt", "bad\u{202e}.txt", "payload.html", ".txt", String(repeating: "x", count: 161) + ".md"] {
            precondition(RoomMatrixEncryptedTextFile(name: invalid, sourceJSON: descriptor, size: 1, mimeType: nil) == nil)
        }
        for size: UInt64? in [nil, 0, 65_537] {
            precondition(RoomMatrixEncryptedTextFile(name: "notes.txt", sourceJSON: descriptor, size: size, mimeType: nil) == nil)
        }
        precondition(RoomMatrixEncryptedTextFile(name: "notes.txt", sourceJSON: descriptor, size: 1, mimeType: "text/html") == nil)
        precondition(RoomMatrixEncryptedTextFile(name: "notes.txt", sourceJSON: #"{"url":"mxc://peer.example/file"}"#,
                                                size: 1, mimeType: nil) == nil)
        let ambiguous = descriptor.replacingOccurrences(of: #"{"file":"#, with: #"{"url":null,"file":"#)
        precondition(RoomMatrixEncryptedTextFile(name: "notes.txt", sourceJSON: ambiguous, size: 1, mimeType: nil) == nil)

        var changed = ciphertext
        changed[0] ^= 1
        for bytes in [changed, ciphertext.dropLast(), ciphertext + Data([0])] {
            let rejected = try? await file.preview(bytes)
            precondition(rejected == nil)
        }
        for (cipher, hash) in [("YTw=", "GoNb66aShtBBL1YXE8dmRw2v4+A0UlbIIgeFjFCLqnA"),
                               ("of0=", "Pc8KYn9twsUuFhr8vZ0Dxqj6lDmGMCA2Ur5ESX9k1Vk")] {
            let invalid = RoomMatrixEncryptedTextFile(name: "notes.txt", sourceJSON: source(hash), size: 2, mimeType: nil)!
            let rejected = try? await invalid.preview(Data(base64Encoded: cipher)!)
            precondition(rejected == nil)
        }

        let room = "!room:matrix.example"
        let event = "$file"
        let sender = "@sender:peer.example"
        let positive = try wire(room: room, event: event, sender: sender)
        precondition(positive.matchesOriginal(room: room, event: event, sender: sender))
        precondition(positive.matchesReplyTarget(room: room, event: event, sender: sender))
        for invalid in [
            try wire(room: nil, event: event, sender: sender),
            try wire(room: "!other:matrix.example", event: event, sender: sender),
            try wire(room: room, event: event, sender: sender, fields: ["state_key": NSNull()]),
            try wire(room: room, event: event, sender: sender, fields: ["type": "m.room.message"]),
            try wire(room: room, event: event, sender: "@other:peer.example"),
            try wire(room: room, event: "$other", sender: sender),
            try wire(room: room, event: event, sender: sender, fields: ["unsigned": ["redacted_because": NSNull()]]),
            try wire(room: room, event: event, sender: sender, fields: ["unsigned": ["m.relations": ["m.replace": [:]]]]),
            try wire(room: room, event: event, sender: sender, fields: [
                "content": ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "fixture-ciphertext",
                            "m.relates_to": ["rel_type": "m.replace"]],
            ]),
        ] {
            precondition(!invalid.matchesOriginal(room: room, event: event, sender: sender))
            precondition(!invalid.matchesReplyTarget(room: room, event: event, sender: sender))
        }
        let relations: [Any] = [["rel_type": "m.thread"], ["m.in_reply_to": ["event_id": "$other"]], [:], NSNull()]
        for relation in relations {
            let related = try wire(room: room, event: event, sender: sender, fields: [
                "content": ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "fixture-ciphertext", "m.relates_to": relation],
            ])
            precondition(related.matchesOriginal(room: room, event: event, sender: sender))
            precondition(!related.matchesReplyTarget(room: room, event: event, sender: sender))
        }
        let threadRoot = try wire(room: room, event: event, sender: sender,
                                  fields: ["unsigned": ["m.relations": ["m.thread": ["count": 1]]]])
        precondition(threadRoot.matchesOriginal(room: room, event: event, sender: sender))
        precondition(!threadRoot.matchesReplyTarget(room: room, event: event, sender: sender),
                     "A wire thread root must block Reply even before the SDK sees the thread")
        let start = ContinuousClock.now
        let lease = RoomMatrixTextFileLease(start: start)
        precondition(lease.expiry == start.advanced(by: .seconds(16)))
        precondition(lease.acceptsProof(startedAt: start.advanced(by: .seconds(3)), now: start.advanced(by: .seconds(6))))
        precondition(!lease.acceptsProof(startedAt: start.advanced(by: .seconds(3)), now: start.advanced(by: .seconds(7))))
        precondition(!lease.acceptsProof(startedAt: start.advanced(by: .seconds(9)), now: start.advanced(by: .seconds(10))))
        let membership = """
        [
          {"event_id":"$create","type":"m.room.create","state_key":"","sender":"\(sender)","content":{"room_version":"11"}},
          {"event_id":"$encryption","type":"m.room.encryption","state_key":"","sender":"\(sender)","content":{"algorithm":"m.megolm.v1.aes-sha2"}},
          {"event_id":"$join","type":"m.room.member","state_key":"\(sender)","sender":"\(sender)","content":{"membership":"join"}}
        ]
        """
        func generation(_ json: String) throws -> RoomMatrixPreviewStateEvent.Generation? {
            let state = try JSONDecoder().decode([RoomMatrixPreviewStateEvent].self, from: Data(json.utf8))
            return RoomMatrixPreviewStateEvent.generation(in: state, userID: sender, requireOriginal: true)
        }
        let joined = try generation(membership)
        let departed = try generation(membership.replacingOccurrences(of: #""join""#, with: #""leave""#))
        let rejoined = try generation(membership.replacingOccurrences(of: "$join", with: "$rejoin"))
        precondition(joined?.membershipID == "$join" && departed == nil && rejoined != joined)
        print("Matrix text attachments verify bounded metadata, verified UTF-8, exact encrypted wire identity, and proof expiry.")
    }

    private static func source(_ sha: String) -> String {
        """
        {"file":{"v":"v2","url":"mxc://peer.example:8448/media_id","key":{"kty":"oct","alg":"A256CTR","key_ops":["decrypt"],"k":"JSUlJSUlJSUlJSUlJSUlJSUlJSUlJSUlJSUlJSUlJSU"},"iv":"DgAAAAAAAAAAAAAAAAAAAA","hashes":{"sha256":"\(sha)"}}}
        """
    }

    private static func wire(room: String?, event: String, sender: String, fields: [String: Any] = [:]) throws -> RoomMatrixPreviewWireEvent {
        var row: [String: Any] = [
            "event_id": event, "sender": sender, "type": "m.room.encrypted",
            "content": ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "fixture-ciphertext"],
        ]
        row["room_id"] = room
        row.merge(fields) { _, last in last }
        return try JSONDecoder().decode(RoomMatrixPreviewWireEvent.self, from: JSONSerialization.data(withJSONObject: row))
    }
}
