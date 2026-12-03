import Foundation

@main
struct RoomContactProfileModelsTest {
    static func main() {
        let code = "friend-peer"
        let current = RoomFriend(id: code, name: "Current Friends name", summary: code)
        let invite = RoomAccount(name: "Old invitation name", code: code)
        let unrelated = RoomAccount(name: "Other person", code: "friend-other")
        let service = URL(string: "https://user@example.test:9443/private?token=fixture#code")!

        let accepted = RoomContactProfile(code: code, connected: current, accepted: true, invitationOwner: invite, origin: service)
        precondition(accepted?.person.name == current.name && accepted?.person.code == code)
        precondition(accepted?.relationship == .acceptedFriend && accepted?.relationship.canMessage == true)
        precondition(accepted?.serviceHostname == "example.test")

        let mutual = RoomContactProfile(code: code, connected: current, accepted: false, invitationOwner: nil, origin: service)
        precondition(mutual?.person.name == current.name)
        precondition(mutual?.relationship == .mutualContact && mutual?.relationship.canMessage == true)

        let share = RoomContactProfile(code: code, connected: nil, accepted: false, invitationOwner: invite, origin: service)
        precondition(share?.person.name == invite.name)
        precondition(share?.relationship == .shareOnly && share?.relationship.canMessage == false)
        precondition(RoomContactProfile(code: code, connected: nil, accepted: true, invitationOwner: unrelated, origin: service) == nil)
        precondition(RoomContactProfile(code: code, connected: nil, accepted: false, invitationOwner: nil, origin: service) == nil)

        let session = UUID()
        let route = RoomContactRoute(code: code, sessionID: session)
        precondition(route == RoomContactRoute(code: code, sessionID: session))
        precondition(route != RoomContactRoute(code: code, sessionID: UUID()))
        precondition(route != RoomContactRoute(code: unrelated.code, sessionID: session))

        let first = invitation(id: "grant-a", owner: invite, status: .accepted)
        let second = invitation(id: "grant-b", owner: invite, status: .pending)
        let email = invitation(id: "grant-c", owner: invite, status: .accepted, audience: .email)
        let older = invitation(id: "grant-d", owner: invite, status: .accepted, createdAt: 1_000)
        let contactShares = [first, second, email, older]
        let numbers = RoomReceivedAgentInvitation.matchingLabelNumbers(in: contactShares)
        precondition(first.shareContext == second.shareContext)
        precondition(numbers == [first.id: 1, second.id: 2])
        precondition(numbers[first.id] != numbers[second.id] && first.conversationId != second.conversationId)
        precondition(first.shareContext(number: numbers[first.id]) != second.shareContext(number: numbers[second.id]))
        precondition(email.shareContext(number: numbers[email.id]) == email.shareContext)
        precondition(older.shareContext(number: numbers[older.id]) == older.shareContext)

        let updated = invitation(id: second.id, owner: invite, status: .accepted)
        precondition(updated.conversationId == second.conversationId)
        precondition(RoomReceivedAgentInvitation.matchingLabelNumbers(in: [updated, older, email, first]) == numbers)
        precondition(RoomReceivedAgentInvitation.matchingLabelNumbers(in: [first, email, older]).isEmpty)
        print("Contact authority, exact session routes, and stable labels for identical shares passed.")
    }

    private static func invitation(
        id: String,
        owner: RoomAccount,
        status: RoomReceivedAgentInvitation.Status,
        audience: RoomReceivedAgentInvitation.Audience = .friend,
        createdAt: TimeInterval = 1_200
    ) -> RoomReceivedAgentInvitation {
        RoomReceivedAgentInvitation(
            id: id, owner: owner, agent: .init(id: "agent", name: "Research Agent", description: "Runs reports"),
            audience: audience, createdAt: Date(timeIntervalSince1970: createdAt), status: status,
            conversationId: "conversation-\(id)", conversationUpdatedAt: nil, shareExpiresAt: nil,
            shareExpired: nil, expiresAt: nil, requiresApproval: nil, url: nil
        )
    }
}
