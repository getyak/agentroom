import Foundation

@main
struct RoomMatrixSendStateTest {
    static func main() {
        var composer = RoomMatrixComposerState()
        precondition(composer.begin() == nil)
        composer.replaceText("hello")
        let refused = composer.begin()!
        precondition(composer.begin() == nil && composer.text.isEmpty && composer.sendingSubmission?.id == refused.id)
        composer.complete(refused, outcome: .notInvoked)
        precondition(composer.text == "hello" && composer.canSend && !composer.hasUnknownOutcome)

        let queued = composer.begin()!
        composer.replaceText("new edit")
        composer.replaceText("hello")
        composer.complete(queued, outcome: .queueAccepted)
        precondition(composer.text == "hello" && composer.canSend)

        let accepted = composer.begin()!
        composer.complete(queued, outcome: .queueAccepted)
        precondition(composer.isPending(accepted))
        composer.complete(accepted, outcome: .queueAccepted)
        precondition(composer.text.isEmpty && !composer.canSend)

        composer.replaceText("might have queued")
        let unknown = composer.begin()!
        composer.complete(unknown, outcome: .unknown)
        precondition(composer.hasUnknownOutcome && composer.text.isEmpty && composer.unconfirmedSubmissions.last?.id == unknown.id && composer.begin() == nil)
        composer.replaceText("new explicit content")
        precondition(composer.canSend)
        composer.replaceText(unknown.text)
        precondition(composer.begin() == nil)

        let laterOutcomes: [RoomMatrixSendOutcome] = [.queueAccepted, .unknown, .notInvoked]
        let forgotten = laterOutcomes.filter { outcome in
            var editor = RoomMatrixComposerState()
            editor.replaceText("first draft")
            let first = editor.begin()!
            editor.complete(first, outcome: .unknown)
            editor.replaceText("second draft")
            let second = editor.begin()!
            editor.replaceText("first draft")
            editor.complete(second, outcome: outcome)
            precondition(editor.text == "first draft")
            let firstIsBlocked = editor.begin() == nil && editor.hasUnknownOutcome
            if case .unknown = outcome, firstIsBlocked {
                editor.replaceText("second draft")
                precondition(editor.begin() == nil, "The second unknown submission must also stay blocked")
            }
            return !firstIsBlocked
        }
        precondition(forgotten.isEmpty, "Later outcomes forgot the first unknown submission: \(forgotten)")

        var canonicalEditor = RoomMatrixComposerState()
        canonicalEditor.replaceText("caf\u{00E9}")
        let canonicalSubmission = canonicalEditor.begin()!
        canonicalEditor.complete(canonicalSubmission, outcome: .unknown)
        canonicalEditor.replaceText("cafe\u{0301}")
        precondition(canonicalEditor.begin() == nil, "Equivalent Unicode must stay blocked")
        canonicalEditor = RoomMatrixComposerState()
        canonicalEditor.replaceText("caf\u{00E9}")
        precondition(canonicalEditor.canSend && !canonicalEditor.hasUnknownOutcome)

        composer.replaceText("will move")
        let oldRoom = composer.begin()!
        composer = RoomMatrixComposerState()
        composer.replaceText(oldRoom.text)
        let newRoom = composer.begin()!
        composer.complete(oldRoom, outcome: .queueAccepted)
        precondition(composer.text.isEmpty && composer.isPending(newRoom) && !composer.hasUnknownOutcome)
        composer.complete(newRoom, outcome: .notInvoked)
        precondition(composer.canSend && composer.text == oldRoom.text)

        tryReplyDrafts()
        print("Matrix composer covers exact drafts, original reply scope, refusal, unknown outcomes and stale results.")
    }

    private static func tryReplyDrafts() {
        let timeline = UUID()
        let original = RoomMatrixMessage(id: "$original", body: .text("Original"),
            sender: "@peer:example.test", isMine: false, time: nil, state: .sent,
            imageRevision: nil, replyTo: nil, isRemoteOriginal: true, supportsTextReply: true)
        let reply = RoomMatrixReplyTarget(original, timelineID: timeline)!
        precondition(reply.original(in: [original], timelineID: timeline) == original)
        precondition(reply.original(in: [original], timelineID: UUID()) == nil)
        precondition(reply.original(in: [], timelineID: timeline) == nil)
        precondition(reply.original(in: [original, original], timelineID: timeline) == nil)
        var ineligible = original
        ineligible.supportsTextReply = false
        precondition(reply.original(in: [ineligible], timelineID: timeline) == nil)

        var editor = RoomMatrixComposerState()
        editor.replaceText("My reply")
        editor.selectReply(reply)
        let refused = editor.begin()!
        precondition(refused.replyTarget == reply)
        editor.removeReply()
        precondition(editor.replyTarget == nil && editor.text.isEmpty, "The submitted reply moves out of the composer")
        editor.complete(refused, outcome: .notInvoked)
        precondition(editor.text == "My reply" && editor.replyIsUnavailable && editor.begin() == nil)
        editor.removeReply()
        let plain = editor.begin()!
        precondition(plain.text == refused.text && plain.replyTarget == nil)
        editor.complete(plain, outcome: .notInvoked)

        editor.selectReply(reply)
        let queued = editor.begin()!
        editor.replaceText("New edit")
        editor.complete(queued, outcome: .queueAccepted)
        precondition(editor.text == "New edit" && editor.replyTarget == nil && editor.canSend)
        let unchanged = editor.begin()!
        editor.complete(unchanged, outcome: .queueAccepted)
        precondition(editor.text.isEmpty && editor.replyTarget == nil)

        editor.replaceText("Unknown reply")
        editor.selectReply(reply)
        let unknown = editor.begin()!
        editor.complete(unknown, outcome: .unknown)
        editor.removeReply()
        precondition(editor.text.isEmpty && editor.hasUnknownOutcome && editor.begin() == nil)
        editor = RoomMatrixComposerState()
        editor.selectReply(reply)
        editor.complete(unknown, outcome: .notInvoked)
        precondition(editor.replyTarget == reply && !editor.replyIsUnavailable && !editor.hasUnknownOutcome)
    }
}
