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

        let following = try! JSONDecoder().decode(FriendState.SocialContact.self, from: Data("""
        {"person":{"name":"Followed contact","code":"friend-peer"},"following":true,"canMessage":false}
        """.utf8))
        let socialProfile = RoomContactProfile(code: code, connected: nil, accepted: false, social: following,
                                               invitationOwner: invite, origin: service)
        precondition(socialProfile?.person.name == "Followed contact")
        precondition(socialProfile?.relationship == .following && socialProfile?.relationship.canMessage == false)

        let follower = try! JSONDecoder().decode(FriendState.SocialContact.self, from: Data("""
        {"person":{"name":"Follower","code":"friend-peer"},"following":false,"canMessage":false}
        """.utf8))
        let followerProfile = RoomContactProfile(code: code, connected: nil, accepted: false, social: follower,
                                                  invitationOwner: nil, origin: service)
        precondition(followerProfile?.relationship == .follower && followerProfile?.relationship.canMessage == false)
        let linkOrigin = URL(string: "https://friends.example.test")!
        let friendCode = "AR-12AB-34CD-56EF"
        let link = RoomContactShareLink.make(code: friendCode, origin: linkOrigin)!
        precondition(link.absoluteString == "https://friends.example.test/friends#contact=AR-12AB-34CD-56EF")
        precondition(RoomContactShareLink.code(in: link, origin: linkOrigin) == friendCode)
        precondition(RoomContactShareLink.code(in: link, origin: URL(string: "https://other.example.test")!) == nil)
        precondition(RoomContactShareLink.code(in: URL(string: link.absoluteString + "&invite=x")!, origin: linkOrigin) == nil)
        precondition(RoomContactShareLink.make(code: "AR-1234", origin: linkOrigin) == nil)

        let token = String(repeating: "A", count: 43)
        let content = try! JSONDecoder().decode(RoomContactProfileContent.self, from: Data("""
        {"person":{"name":"Published name","code":"\(friendCode)"},"bio":"Reads with friends",
         "agents":[
            {"name":"Reader","description":"Finds book passages","sample":"Two good passages","cardToken":"\(token)",
             "portrait":{"harness":"codex","icon":"auto"}},
            {"name":"Notes","description":"","sample":""},
            {"name":"Bad link","description":"","sample":"","cardToken":"\(token)&handoff=other"}
         ],
         "friendAgents":["An unfeatured Agent"],"counts":{"following":12,"followers":4}}
        """.utf8))
        precondition(content.person.code == friendCode && content.bio == "Reads with friends")
        precondition(content.agents.map(\.name) == ["Reader", "Notes", "Bad link"])
        precondition(content.agents[0].description == "Finds book passages" && content.agents[0].portrait?.harness == "codex")
        precondition(content.agents[0].cardURL(origin: linkOrigin)?.absoluteString == "https://friends.example.test/friends#card=\(token)")
        precondition(content.agents[0].cardURL(origin: service) == nil)
        precondition(content.agents[1].cardURL(origin: linkOrigin) == nil)
        precondition(content.agents[2].cardURL(origin: linkOrigin) == nil)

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
        print("Contact authority, published profile data, exact session routes, and stable share labels passed.")
    }

    private static func invitation(
        id: String,
        owner: RoomAccount,
        status: RoomReceivedAgentInvitation.Status,
        audience: RoomReceivedAgentInvitation.Audience = .friend,
        createdAt: TimeInterval = 1_200
    ) -> RoomReceivedAgentInvitation {
        RoomReceivedAgentInvitation(
            id: id, owner: owner, agent: .init(id: "agent", name: "Research Agent", profile: nil, description: "Runs reports", onboarding: nil),
            audience: audience, createdAt: Date(timeIntervalSince1970: createdAt), status: status,
            conversationId: "conversation-\(id)", conversationUpdatedAt: nil, shareExpiresAt: nil,
            shareExpired: nil, expiresAt: nil, requiresApproval: nil, url: nil
        )
    }
}
