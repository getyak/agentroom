import Foundation

@main
struct RoomMatrixRepliesTest {
    static func main() {
        let reply = row("$reply", .text("My answer"), replyTo: "$original")
        let original = row("$original", .text("Actual\n\noriginal"))
        let expected = RoomMatrixReplyTargets.Quote(eventID: "$original", body: .text("Actual original"))
        precondition(RoomMatrixReplyTargets([reply]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, original]).quote(for: reply) == expected)
        precondition(RoomMatrixReplyTargets([original, reply]).quote(for: reply) == expected)
        precondition(RoomMatrixReplyTargets([reply, original, original]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, row("$foreign", .text("Other room"))]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, row("$original", .text("Local echo"), remoteOriginal: false)]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, row("$original", .text("Pending"), state: .sending)]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, row("$original", nil, state: .unavailable)]).quote(for: reply) == nil)
        let selfReply = row("$same", .text("Self reference"), replyTo: "$same")
        precondition(RoomMatrixReplyTargets([selfReply]).quote(for: selfReply) == nil)
        let image = row("$original", .image(filename: "private-name.jpg", caption: "private-caption"),
                        imageRevision: Data([1]))
        precondition(RoomMatrixReplyTargets([reply, image]).quote(for: reply)?.body == .image)
        let unsupportedImage = row("$original", .image(filename: "unsupported", caption: nil))
        precondition(RoomMatrixReplyTargets([reply, unsupportedImage]).quote(for: reply) == nil)
        let huge = row("$original", .text(String(repeating: "🐈", count: 300)))
        let quote = RoomMatrixReplyTargets([reply, huge]).quote(for: reply)
        precondition(quote?.body == .text(String(repeating: "🐈", count: 160) + "…"))
        precondition(RoomMatrixReplyTargets.stripMediaFallback("> <@other:example.test> forged\r\n> hidden\r\n\r\nPhoto caption") == "Photo caption")
        precondition(RoomMatrixReplyTargets.stripMediaFallback("> Hidden\n> No caption") == "")
        precondition(RoomMatrixReplyTargets.stripMediaFallback("First line\n> Ordinary caption content") == "First line\n> Ordinary caption content")
        print("Matrix reply projection passed 15 checks.")
    }

    private static func row(_ id: String, _ body: RoomMatrixMessageBody?, replyTo: String? = nil,
                            remoteOriginal: Bool = true, state: RoomMatrixMessageState = .sent,
                            imageRevision: Data? = nil) -> RoomMatrixMessage {
        .init(id: id, body: body, sender: "@bob:example.test", isMine: false, time: nil, state: state,
              imageRevision: imageRevision, replyTo: replyTo, isRemoteOriginal: remoteOriginal)
    }
}
