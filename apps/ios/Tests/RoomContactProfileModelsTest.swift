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
        print("Contact source precedence, visibility, safe hostname and exact session route checks passed.")
    }
}
