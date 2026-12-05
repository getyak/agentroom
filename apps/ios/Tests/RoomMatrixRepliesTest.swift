import Foundation

@main
struct RoomMatrixRepliesTest {
    static func main() {
        let raw = #"{"event_id":"$original","sender":"@peer:example.test","type":"m.room.message","content":{"msgtype":"m.text","body":"Original"}}"#
        func accepts(_ json: String?) -> Bool {
            RoomMatrixReplyTarget.isOriginalDecryptedText(json, eventID: "$original", sender: "@peer:example.test")
        }
        precondition(accepts(raw))
        precondition(!accepts(nil))
        for invalid in [
            raw.replacingOccurrences(of: "$original", with: "$other"),
            raw.replacingOccurrences(of: "@peer:", with: "@other:"),
            raw.replacingOccurrences(of: "m.text", with: "m.notice"),
            raw.replacingOccurrences(of: "m.room.message", with: "m.room.encrypted"),
            raw.replacingOccurrences(of: #""body""#, with: #""invalid""#),
            raw.replacingOccurrences(of: #""content":"#, with: #""unsigned":{"redacted_because":null},"content":"#),
            raw.replacingOccurrences(of: #""content":"#, with: #""unsigned":{"m.relations":{"m.replace":{}}},"content":"#),
            raw.replacingOccurrences(of: #""msgtype":"#, with: #""m.relates_to":{"rel_type":"m.thread"},"msgtype":"#),
            raw.replacingOccurrences(of: #""msgtype":"#, with: #""m.new_content":null,"msgtype":"#),
            raw.replacingOccurrences(of: #""event_id":"#, with: #""state_key":null,"event_id":"#),
        ] { precondition(!accepts(invalid)) }
        let threadRoot = raw.replacingOccurrences(of: #""content":"#,
            with: #""unsigned":{"m.relations":{"m.thread":{}}},"content":"#)
        precondition(!accepts(threadRoot), "An SDK thread root must not offer Reply")

        let reply = row("$reply", .text("My answer"), replyTo: "$original")
        let original = row("$original", .text("Actual\n\noriginal"))
        let expected = RoomMatrixReplyTargets.Quote(eventID: "$original", body: .text("Actual original"))
        precondition(RoomMatrixReplyTargets([reply]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply]).reference(for: reply, canLoadEarlier: true) == .earlier)
        precondition(RoomMatrixReplyTargets([reply]).reference(for: reply, canLoadEarlier: false) == .unavailable)
        precondition(RoomMatrixReplyTargets([reply, original]).reference(for: reply, canLoadEarlier: false) == .loaded(expected))
        precondition(RoomMatrixReplyTargets([reply, original]).quote(for: reply) == expected)
        precondition(RoomMatrixReplyTargets([original, reply]).quote(for: reply) == expected)
        precondition(RoomMatrixReplyTargets([reply, original, original]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, row("$foreign", .text("Other room"))]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, row("$original", .text("Local echo"), remoteOriginal: false)]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, row("$original", .text("Pending"), state: .sending)]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, row("$original", nil, state: .unavailable)]).quote(for: reply) == nil)
        let waiting = row("$original", nil, remoteOriginal: false, state: .unavailable)
        precondition(RoomMatrixReplyTargets([reply, waiting]).reference(for: reply, canLoadEarlier: true) == .waitingForKey)
        precondition(RoomMatrixReplyTargets([reply, waiting, original]).reference(for: reply, canLoadEarlier: true) == .unavailable)
        precondition(RoomMatrixReplyTargets([reply, row("$original", .unsupportedAttachment)])
            .reference(for: reply, canLoadEarlier: true) == .unavailable)
        let selfReply = row("$same", .text("Self reference"), replyTo: "$same")
        precondition(RoomMatrixReplyTargets([selfReply]).quote(for: selfReply) == nil)
        precondition(RoomMatrixReplyTargets([selfReply]).reference(for: selfReply, canLoadEarlier: true) == .unavailable)
        let invalidReply = row("$reply", .text("Invalid relation"), replyTo: "local")
        precondition(RoomMatrixReplyTargets([invalidReply]).reference(for: invalidReply, canLoadEarlier: true) == .unavailable)
        let image = row("$original", .image(filename: "private-name.jpg", caption: "private-caption"),
                        imageRevision: Data([1]))
        precondition(RoomMatrixReplyTargets([reply, image]).quote(for: reply)?.body == .image)
        let unsupportedImage = row("$original", .image(filename: "unsupported", caption: nil))
        precondition(RoomMatrixReplyTargets([reply, unsupportedImage]).quote(for: reply) == nil)
        precondition(RoomMatrixReplyTargets([reply, row("$original", .unsupportedAttachment)]).quote(for: reply) == nil)
        let huge = row("$original", .text(String(repeating: "🐈", count: 300)))
        let quote = RoomMatrixReplyTargets([reply, huge]).quote(for: reply)
        precondition(quote?.body == .text(String(repeating: "🐈", count: 160) + "…"))
        precondition(RoomMatrixReplyTargets.stripMediaFallback("> <@other:example.test> forged\r\n> hidden\r\n\r\nPhoto caption") == "Photo caption")
        precondition(RoomMatrixReplyTargets.stripMediaFallback("> Hidden\n> No caption") == "")
        precondition(RoomMatrixReplyTargets.stripMediaFallback("First line\n> Ordinary caption content") == "First line\n> Ordinary caption content")
        let timeline = UUID()
        let jump = RoomMatrixReplyJump(timelineID: timeline, replyID: reply.id, targetID: original.id)
        let rows = [reply, original]
        precondition(jump.isCurrent(timelineID: timeline, rows: rows, replies: RoomMatrixReplyTargets(rows)))
        precondition(!jump.isCurrent(timelineID: UUID(), rows: rows, replies: RoomMatrixReplyTargets(rows)))
        precondition(!jump.isCurrent(timelineID: nil, rows: rows, replies: RoomMatrixReplyTargets(rows)))
        precondition(!jump.isCurrent(timelineID: timeline, rows: [reply], replies: RoomMatrixReplyTargets([reply])))
        let anotherReply = row("$otherReply", .text("Another answer"), replyTo: original.id)
        let afterReplyRemoval = [anotherReply, original]
        precondition(!jump.isCurrent(timelineID: timeline, rows: afterReplyRemoval, replies: RoomMatrixReplyTargets(afterReplyRemoval)))
        print("Matrix reply, jump scope, and unsupported attachment projection passed.")
    }

    private static func row(_ id: String, _ body: RoomMatrixMessageBody?, replyTo: String? = nil,
                            remoteOriginal: Bool = true, state: RoomMatrixMessageState = .sent,
                            imageRevision: Data? = nil) -> RoomMatrixMessage {
        .init(id: id, body: body, sender: "@bob:example.test", isMine: false, time: nil, state: state,
              imageRevision: imageRevision, replyTo: replyTo, isRemoteOriginal: remoteOriginal)
    }
}
