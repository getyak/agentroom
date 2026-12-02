import Foundation

@main
struct ReadPositionCapabilityTest {
    static func main() throws {
        let decoder = JSONDecoder()
        let earlier = try decoder.decode(FriendState.self, from: Data(#"{"readPositions":true}"#.utf8))
        let current = try decoder.decode(FriendState.self, from: Data(#"{"readPositions":true,"mobileInboxReadPositions":true}"#.utf8))
        precondition(!earlier.supportsMobileInboxReadPositions, "An older server must keep the iPhone’s local unread state.")
        precondition(current.supportsMobileInboxReadPositions, "An upgraded server can synchronize the iPhone inbox.")
    }
}
