import Foundation

@main
struct RoomManagedMatrixGrantTest {
    static func main() throws {
        let user = "@ar_" + String(repeating: "a", count: 64) + ":matrix.example.test:8448"
        let requestedDevice = "AGENTROOMIOS0123456789ABCDEF"
        let token = "fixture-token"
        let fields = ["homeserver": "https://ingress.example.test", "userId": user,
                      "deviceId": requestedDevice, "accessToken": token]
        let grant = try decode(fields)
        precondition(grant.hasManagedIdentity)
        precondition(grant.token(for: requestedDevice) == token)
        precondition(grant.token(for: "OTHER_DEVICE") == nil)
        precondition(grant.matchesIdentity(userId: user, deviceId: requestedDevice))
        precondition(!grant.matchesIdentity(userId: user, deviceId: "OTHER_DEVICE"))
        precondition(!grant.matchesIdentity(userId: "@different:matrix.example.test", deviceId: requestedDevice))
        precondition(!grant.matchesIdentity(userId: user, deviceId: nil))
        for value in ["", "short", "fixture\n-token", "fixture token", "fixture–token"] {
            let other = try decode(fields.merging(["accessToken": value]) { _, next in next })
            precondition(other.token(for: requestedDevice) == nil)
        }
        for value in ["@someone:matrix.example.test", "@ar_" + String(repeating: "z", count: 64) + ":matrix.example.test", user + "/else"] {
            let other = try decode(fields.merging(["userId": value]) { _, next in next })
            precondition(!other.hasManagedIdentity)
        }
        print("PASS managed Matrix grants require the exact requested device, a managed identity and a safe token")
    }

    private static func decode(_ fields: [String: String]) throws -> RoomManagedMatrixGrant {
        try JSONDecoder().decode(RoomManagedMatrixGrant.self, from: JSONEncoder().encode(fields))
    }
}
