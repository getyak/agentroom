import Foundation

@main
struct RoomDirectoryFiltersTest {
    static func main() throws {
        let favorite = RoomContactPreference(code: "peer", labels: ["Ｒｅｓｅａｒｃｈ"], favorite: true)
        let hidden = RoomContactPreference(code: "owner", labels: ["Research"], favorite: true, hidden: true)
        let plain = RoomContactPreference(code: "other", labels: ["Design"])
        var contacts = RoomContactDirectoryFilter()
        precondition(contacts.includes(nil) && contacts.includesEncrypted && !contacts.includes(hidden))
        contacts.scope = .favorites
        precondition(contacts.includes(favorite) && !contacts.includes(plain))
        precondition(contacts.includesEncrypted(.init(pinned: true)) && !contacts.includesEncrypted(.init()))
        precondition(!contacts.includesEncrypted(.init(pinned: true, visibility: .archived)))
        contacts.label = "research"
        precondition(!contacts.includesEncrypted(.init(pinned: true)))
        precondition(contacts.includes(favorite) && !contacts.includes(hidden) && !contacts.includes(nil))
        contacts.showHidden = true
        precondition(contacts.includes(hidden) && !contacts.includes(plain))
        contacts.scope = .all
        precondition(!contacts.includes(plain) && !contacts.includesEncrypted)
        contacts.scope = .encrypted
        precondition(contacts.includesEncrypted && !contacts.includes(favorite))

        let owned = RoomAgent(id: "mac/agent", name: "Café", summary: "Writes travel plans",
                              source: "Studio Mac", status: "ready")
        let shared = RoomAgent(id: "shared/agent", name: "Research", summary: "Shared assistant",
                               source: "Another person", status: "pending", isShared: true)
        let availableWithoutStatus = RoomAgent(id: "older", name: "Older Agent", summary: "", source: "", status: "")
        precondition(owned.directoryDetail(matching: "plans") == "Writes travel plans · Studio Mac")
        precondition(owned.directoryDetail(matching: "studio") == "Studio Mac · Writes travel plans")
        precondition(availableWithoutStatus.directoryDetail(matching: "") == "")
        var agents = RoomAgentDirectoryFilter()
        precondition(agents.includes(owned, matching: "  cafe ") && agents.includes(owned, matching: "Studio"))
        precondition(agents.includes(owned, matching: "plans") && agents.includes(availableWithoutStatus, matching: " "))
        agents.scope = .shared
        precondition(!agents.includes(owned, matching: "") && agents.includes(shared, matching: "research"))
        agents.status = "ready"
        precondition(!agents.includes(shared, matching: "research") && !agents.includes(owned, matching: ""))
        agents.scope = .mine
        precondition(agents.includes(owned, matching: "plans") && !agents.includes(owned, matching: "missing"))
        var directory = RoomDirectoryOrganization()
        directory.apply(.pin)
        directory.apply(.archive)
        precondition(directory.pinned && directory.visibility == .archived)
        precondition(!RoomAgentDirectoryFilter().includes(owned, matching: "", visibility: directory.visibility))
        agents.visibility = .archived
        agents.status = nil
        precondition(agents.includes(owned, matching: "", visibility: directory.visibility))
        let serialized = try JSONEncoder().encode(directory)
        directory = try JSONDecoder().decode(RoomDirectoryOrganization.self, from: serialized)
        directory.apply(.restore)
        precondition(directory.pinned && directory.visibility == .active)
        directory.apply(.remove)
        directory.apply(.pin)
        precondition(!directory.pinned && directory.visibility == .removed)
        directory.apply(.restore)
        precondition(directory == RoomDirectoryOrganization())
        print("Contact scope, tag and visibility filters, and Agent ownership, status and search passed.")
    }
}
