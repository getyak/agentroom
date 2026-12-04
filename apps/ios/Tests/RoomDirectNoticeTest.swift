import Foundation

@main
struct RoomDirectNoticeTest {
    @MainActor
    static func main() async throws {
        let owner = "AR-AAAA-BBBB-CCCC", peer = "AR-1111-2222-3333"
        let state = try JSONDecoder().decode(FriendState.self, from: Data("""
            {"relationships":[{"person":{"code":"\(peer)","name":"Friend"},"direction":"incoming","state":"accepted","version":7}],
             "socialContacts":[{"person":{"code":"mutual","name":"Mutual"},"canMessage":true}]}
            """.utf8))
        precondition(state.directMessageAccess(for: peer) == .accepted(version: 7))
        precondition(state.directMessageAccess(for: "mutual") == .mutualFollow)
        precondition(state.directMessageAccess(for: "former-friend") == nil)

        var pending = try JSONDecoder().decode(FriendState.self, from: Data("""
            {"relationships":[{"person":{"code":"\(peer)","name":"Friend"},"direction":"incoming","state":"pending","version":6}]}
            """.utf8))
        let receipt = state.relationships![0]
        precondition(!pending.applyDecision(receipt, peer: "wrong-peer", version: 6, choice: "accept"))
        precondition(!pending.applyDecision(receipt, peer: peer, version: 5, choice: "accept"))
        precondition(!pending.applyDecision(receipt, peer: peer, version: 6, choice: "decline"))
        precondition(pending.directMessageAccess(for: peer) == nil)
        precondition(pending.applyDecision(receipt, peer: peer, version: 6, choice: "accept"))
        precondition(pending.directMessageAccess(for: peer) == .accepted(version: 7))
        precondition(!pending.applyDecision(receipt, peer: peer, version: 6, choice: "accept"))

        let target = RoomDirectNoticeRequest(presentationID: UUID(), actorCode: owner, peerCode: peer, access: .accepted(version: 7))
        let cached = ["Already cached message"]
        var navigation: [String]?
        var currentPresentation = target.presentationID
        var currentAccess: FriendState.DirectMessageAccess? = target.access
        let received = AsyncStream.makeStream(of: Void.self)
        let release = AsyncStream.makeStream(of: Void.self)
        let opening = Task {
            navigation = await target.read(whileCurrent: {
                currentPresentation == target.presentationID && currentAccess == target.access
            }, using: { fields in
                precondition(fields == ["code": peer, "actorCode": owner])
                received.continuation.yield(())
                var waitForServer = release.stream.makeAsyncIterator()
                await waitForServer.next()
                return ["Fresh authorized message"]
            }, confirm: { preconditionFailure("A revoked relationship cannot start the final authority check.") })
        }
        var requestStarted = received.stream.makeAsyncIterator()
        await requestStarted.next()
        precondition(navigation == nil && !cached.isEmpty, "A held authority response cannot reopen the stale timeline.")
        currentAccess = nil
        release.continuation.yield(())
        await opening.value
        precondition(navigation == nil, "The late read cannot reopen a conversation after relationship revocation.")

        let confirming = AsyncStream.makeStream(of: Void.self)
        let finishConfirmation = AsyncStream.makeStream(of: Void.self)
        let checking = Task {
            await target.read(whileCurrent: { currentPresentation == target.presentationID }, using: { _ in
                ["Fresh authorized message"]
            }, confirm: {
                confirming.continuation.yield(())
                var waitForServer = finishConfirmation.stream.makeAsyncIterator()
                await waitForServer.next()
                return true
            })
        }
        var confirmationStarted = confirming.stream.makeAsyncIterator()
        await confirmationStarted.next()
        currentPresentation = UUID()
        finishConfirmation.continuation.yield(())
        let superseded = await checking.value
        precondition(superseded == nil, "The final authority response cannot open a superseded notification.")

        let obsolete: [String]? = await target.read(whileCurrent: {
            currentPresentation == target.presentationID
        }, using: { _ in preconditionFailure("An obsolete push must not start another request.") }, confirm: { false })
        precondition(obsolete == nil)
        do {
            let _: [String]? = try await target.read(whileCurrent: { true },
                using: { _ in throw URLError(.notConnectedToInternet) }, confirm: { false })
            preconditionFailure("An unavailable service must not authorize cached navigation.")
        } catch let error as URLError {
            precondition(error.code == .notConnectedToInternet)
        }
        let denied = await target.read(whileCurrent: { true },
            using: { _ in ["Previously authorized response"] }, confirm: { false })
        precondition(denied == nil, "A successful but stale pair response cannot bypass the final account check.")
        let authorized = await target.read(whileCurrent: { true }, using: { _ in ["Fresh authorized message"] }, confirm: { true })
        precondition(authorized == ["Fresh authorized message"])
        print("Direct Friends notification authority contracts passed")
    }
}
