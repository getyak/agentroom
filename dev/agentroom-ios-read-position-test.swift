import Foundation

@main
struct ReadPositionCapabilityTest {
    static func main() throws {
        let decoder = JSONDecoder()
        let earlier = try decoder.decode(FriendState.self, from: Data(#"{"readPositions":true}"#.utf8))
        let current = try decoder.decode(FriendState.self, from: Data(#"{"readPositions":true,"mobileInboxReadPositions":true}"#.utf8))
        decoder.dateDecodingStrategy = .millisecondsSince1970
        let inbox = try decoder.decode(FriendState.self, from: Data(#"""
          {"readPositions":true,"mobileInboxReadPositions":true,"friendInbox":{
            "direct":[{"code":"peer","lastMessageAt":42000,"unread":true},
                      {"code":"other","lastMessageAt":48000,"unread":false}],
            "groupUnread":["fg_joined"]}}
          """#.utf8))
        precondition(!earlier.supportsMobileInboxReadPositions, "An older server must keep the iPhone’s local unread state.")
        precondition(current.supportsMobileInboxReadPositions, "An upgraded server can synchronize the iPhone inbox.")
        precondition(!earlier.supportsGroupReadPositions && !current.supportsGroupReadPositions)
        precondition(inbox.supportsGroupReadPositions)
        precondition(inbox.friendInbox?.direct.map(\.unread) == [true, false])
        precondition(inbox.friendInbox?.direct.first?.lastMessageAt == Date(timeIntervalSince1970: 42))
        precondition(inbox.friendInbox?.groupUnread == ["fg_joined"])

        let sessionID = UUID()
        let marked = try decoder.decode(FriendState.self, from: Data(#"""
          {"conversationReads":[{"key":"direct/peer","version":4,"manualUnread":true}],
           "conversationReadHeads":[{"key":"direct/peer","messageId":"a"}]}
          """#.utf8))
        let manual = marked.conversationReads?.first
        precondition(marked.conversationReadHeads?.first?.messageId == "a")
        let entered = RoomConversationOpenRead(read: manual, sessionID: sessionID)
        precondition(entered?.matches(manual, sessionID: sessionID) == true)
        precondition(RoomConversationOpenRead(read: nil, sessionID: sessionID) == nil,
                     "A chat opened before a manual mark has no permission to clear it.")
        precondition(entered?.matches(.init(key: "direct/peer", version: 5, manualUnread: true, sequence: nil), sessionID: sessionID) == false,
                     "A later manual mark must survive an older open.")
        precondition(entered?.matches(.init(key: "direct/peer", version: 4, manualUnread: false, sequence: nil), sessionID: sessionID) == false)
        precondition(entered?.matches(manual, sessionID: UUID()) == false)
    }
}
