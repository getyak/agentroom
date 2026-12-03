import Foundation

@main
struct RoomAccountSessionsTest {
    static func main() throws {
        let current = row(0, platform: "desktop", current: true, device: ["kind": "ipad"])
        let app = row(1, platform: "desktop", device: ["kind": "mac", "name": "工作室 Mac mini"])
        let browser = row(2, platform: "browser", device: ["kind": "browser", "name": "Chrome · macOS"])
        let future = row(3, platform: "future-client")
        let legacy = row(4, platform: "desktop")
        let malformed = row(5, platform: "desktop", device: ["kind": "browser", "name": "Untrusted"])
        let sessions = try decode([app, browser, current, future, legacy, malformed]).sessions
        precondition(sessions.map(\.kind) == [.ipad, .mac, .browser, .other, .app, .app])
        precondition(sessions.map(\.current) == [true, false, false, false, false, false])
        precondition(sessions.map(\.deviceName) == [nil, "工作室 Mac mini", "Chrome · macOS", nil, nil, nil])
        precondition(sessions[0].createdAt == nil)
        precondition(sessions[1].createdAt != nil)
        precondition(sessions[0].expiresAt > sessions[1].createdAt!)
        let empty = try decode([]).sessions
        precondition(empty.isEmpty)
        let atLimit = try decode([current] + (1..<100).map { row($0, platform: "desktop") })
        precondition(atLimit.sessions.count == 100)

        for rows in [
            [app],
            [current, row(1, platform: "desktop", current: true)],
            [row(0, platform: "browser", current: true)],
            [current, app, app],
            [current, app.merging(["id": "invalid"], uniquingKeysWith: { _, last in last })],
            [current, app.merging(["expiresAt": "not a date"], uniquingKeysWith: { _, last in last })],
            [current, app.merging(["createdAt": "2027-02-01T12:00:00Z"], uniquingKeysWith: { _, last in last })],
            [current] + (1...100).map { row($0, platform: "desktop") },
        ] {
            precondition((try? decode(rows)) == nil)
        }

        let epoch = UUID()
        let origin = URL(string: "https://friends.example.test")!
        let alternate = URL(string: "https://other.example.test")!
        func route(sessionID: UUID = epoch, origin: URL = origin, actor: String = "owner", token: String = "a")
            -> RoomAccountSessionsRoute {
            .init(sessionID: sessionID, origin: origin, actorCode: actor, tokenFingerprint: token)
        }
        let initial = route()
        precondition(initial == route())
        precondition(initial != route(sessionID: UUID()))
        precondition(initial != route(origin: alternate))
        precondition(initial != route(actor: "other"))
        precondition(initial != route(token: "b"))

        precondition(RoomAccountSessionRevocation(route: initial, target: sessions[0]) == nil)
        let removal = RoomAccountSessionRevocation(route: initial, target: sessions[2])!
        precondition(removal.route == initial && removal.targetID == sessions[2].id)
        precondition(!removal.confirmsRemoval(in: sessions, exactResponse: true))
        precondition(!removal.confirmsRemoval(in: [], exactResponse: true))
        let withoutTarget = try decode([current, app]).sessions
        precondition(removal.confirmsRemoval(in: withoutTarget, exactResponse: false))
        let fullWithoutTarget = try decode([current] + (10..<109).map { row($0, platform: "browser") }).sessions
        precondition(!removal.confirmsRemoval(in: fullWithoutTarget, exactResponse: false))
        precondition(removal.confirmsRemoval(in: fullWithoutTarget, exactResponse: true))
        print("Account session rows enforce scope and exact target, including removal confirmation from bounded readback.")
    }

    private static func row(_ index: Int, platform: String, current: Bool = false, device: [String: String]? = nil) -> [String: Any] {
        var row: [String: Any] = [
            "id": String(format: "%064x", index),
            "platform": platform,
            "current": current,
            "expiresAt": "2027-01-01T12:00:00.000Z",
        ]
        row["device"] = device
        if !current { row["createdAt"] = "2026-12-01T12:00:00Z" }
        return row
    }

    private static func decode(_ rows: [[String: Any]]) throws -> RoomAccountSessionsReply {
        try JSONDecoder().decode(RoomAccountSessionsReply.self, from: JSONSerialization.data(withJSONObject: ["sessions": rows]))
    }
}
