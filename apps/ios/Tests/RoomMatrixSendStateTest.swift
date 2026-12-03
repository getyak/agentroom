import Foundation

@main
struct RoomMatrixSendStateTest {
    static func main() {
        var composer = RoomMatrixComposerState()
        precondition(composer.begin() == nil)
        composer.replaceText("hello")
        let refused = composer.begin()!
        precondition(composer.begin() == nil)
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
        precondition(composer.hasUnknownOutcome && composer.text == "might have queued" && composer.begin() == nil)
        composer.replaceText("new explicit content")
        precondition(composer.canSend)
        composer.replaceText(unknown.text)
        precondition(composer.begin() == nil)

        composer.replaceText("will move")
        let oldRoom = composer.begin()!
        composer = RoomMatrixComposerState()
        composer.replaceText(oldRoom.text)
        let newRoom = composer.begin()!
        composer.complete(oldRoom, outcome: .queueAccepted)
        precondition(composer.text == oldRoom.text && composer.isPending(newRoom) && !composer.hasUnknownOutcome)
        composer.complete(newRoom, outcome: .notInvoked)
        precondition(composer.canSend && composer.text == oldRoom.text)
        print("Matrix composer covers exact draft settlement, known refusal, unknown submission, and stale route completion.")
    }
}
