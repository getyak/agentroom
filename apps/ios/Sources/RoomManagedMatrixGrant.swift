import Foundation

struct RoomManagedMatrixGrant: Decodable, Sendable {
    let homeserver: String
    let userId: String
    let deviceId: String
    let accessToken: String

    var hasManagedIdentity: Bool {
        userId.wholeMatch(of: /@ar_[0-9a-f]{64}:[a-z0-9.:\[\]-]{1,186}/) != nil
    }

    func token(for requestedDevice: String) -> String? {
        guard deviceId == requestedDevice, (8...8_000).contains(accessToken.utf8.count),
              accessToken.utf8.allSatisfy({ (0x21...0x7e).contains($0) }) else { return nil }
        return accessToken
    }

    func matchesIdentity(userId: String, deviceId: String?) -> Bool {
        userId == self.userId && deviceId == self.deviceId
    }
}
