import Foundation

@main
struct FriendsReactionContractTest {
    static func main() throws {
        let decoder = JSONDecoder()
        let old = try decoder.decode(FriendState.self, from: Data(#"{}"#.utf8))
        let current = try decoder.decode(FriendState.self, from: Data(#"{"messageReactions":true}"#.utf8))
        precondition(old.messageReactions == nil && current.messageReactions == true)
        precondition(RoomFriendReactionEmoji.allCases.map(\.rawValue) == ["👍", "❤️", "😂", "🎉", "🤔", "👀", "✅"])

        let id = "d35d366e-38ee-49e5-9379-be0b79bab875"
        let entries = #"[{"from":"actor","emoji":"❤️"},{"from":"peer","emoji":"👍"},{"from":"other","emoji":"❤️"},{"from":"future","emoji":"🧪"}]"#
        let direct = try decoder.decode(FriendMessage.self, from: Data("""
            {"id":"\(id)","from":"peer","text":"message","reactions":\(entries)}
            """.utf8))
        let group = try decoder.decode(FriendGroupMessage.self, from: Data("""
            {"id":"\(id)","from":"peer","name":"Peer","text":"message","reactions":\(entries),"agentId":"agent"}
            """.utf8))
        let legacy = try decoder.decode(FriendMessage.self, from: Data(#"{"id":"legacy","from":"peer","text":"message"}"#.utf8))
        let summary = RoomFriendReactionSummary(direct.reactions ?? [], actorCode: "actor")
        precondition(legacy.reactions == nil)
        precondition(summary == RoomFriendReactionSummary(group.reactions ?? [], actorCode: "actor"))
        precondition(summary.ownEmoji == .heart && summary.total == 3)
        precondition(summary.counts == [.thumbsUp: 1, .heart: 2])

        let clientID = "00000000-0000-4000-8000-000000000001"
        let set = RoomFriendReactionIntent(actorCode: "actor", destination: .direct(peer: "peer", acceptedVersion: 2),
                                           messageID: id, emoji: .eyes)
        let remove = RoomFriendReactionIntent(actorCode: "actor", destination: .group(id: "group"),
                                              messageID: id, emoji: nil)
        precondition(set.fields(clientID: clientID) == [
            "action": "react", "actorCode": "actor", "code": "peer", "messageId": id, "emoji": "👀", "clientId": clientID
        ])
        precondition(set.nullFields.isEmpty)
        precondition(remove.fields(clientID: clientID) == [
            "action": "group-react", "actorCode": "actor", "groupId": "group", "messageId": id, "clientId": clientID
        ])
        precondition(remove.nullFields == ["emoji"])
        let restored = try decoder.decode(RoomFriendReactionIntent.self, from: JSONEncoder().encode(remove))
        precondition(restored == remove && restored.fields(clientID: clientID) == remove.fields(clientID: clientID))
        precondition(set.destination != .direct(peer: "peer", acceptedVersion: 3))
        precondition(set.destination != .group(id: "peer"))
        for status in [nil, 0, 408, 429, 500, 503] as [Int?] {
            precondition(RoomFriendReactionIntent.needsRetry(status: status))
        }
        for status in [400, 401, 403, 404, 409, 410] {
            precondition(!RoomFriendReactionIntent.needsRetry(status: status))
        }
        precondition(RoomFriendReactionFailure(status: 403, code: "friend_access_denied") == .invalidateConversation)
        precondition(RoomFriendReactionFailure(status: 401, code: "friend_login_required") == .expireAccount)
        precondition(RoomFriendReactionFailure(status: 409, code: "friend_login_changed") == .refreshAccount)
        precondition(RoomFriendReactionFailure(status: 409, code: "friend_state_changed") == .report)
        precondition(RoomFriendReactionFailure(status: 503, code: nil) == .retry)
        verifyGroupDenialBeforeRefresh()

        func row(_ id: String) -> RoomMessage {
            RoomMessage(id: id, text: id, sender: "Peer", isMine: false, time: nil)
        }
        var timeline = RoomFriendsMessageHistory()
        timeline.replaceLatest([row("latest-first"), row("tail")], cursor: "latest-first", generation: 2)
        precondition(timeline.prepend([row("old-first"), row(id)], before: "latest-first", cursor: "old-first"))
        precondition(timeline.reactionReadAnchor(for: "old-first") == id)
        precondition(timeline.reactionReadAnchor(for: id) == "latest-first")
        precondition(timeline.reactionReadAnchor(for: "tail") == nil)
        precondition(timeline.replaceOlderReactions(direct.reactions ?? [], for: id))
        precondition(!timeline.replaceOlderReactions(direct.reactions ?? [], for: "tail"))
        precondition(timeline.messages.map(\.id) == ["old-first", id, "latest-first", "tail"])
        precondition(timeline.older.last?.friendReactions == direct.reactions)
        precondition(timeline.latest.last?.friendReactions.isEmpty == true &&
                     timeline.cursor == "old-first" && timeline.generation == 2)
        print("Friends reaction capability, direct/group projection, exact request and retry checks passed.")
    }

    private static func verifyGroupDenialBeforeRefresh() {
        let room = FriendGroupSummary(id: "group", title: "Group", owner: "owner", membership: "joined")
        let other = FriendGroupSummary(id: "other", title: "Other", owner: "owner", membership: "joined")
        var access = RoomFriendsGroupAccess()
        _ = access.applyDirectory([room, other], retaining: nil, startedAt: access.revision)
        let pending = access.scope(for: room.id)
        let unaffected = access.scope(for: other.id)
        let olderDirectoryRequest = access.revision

        // A failed follow-up refresh contributes no new membership proof.
        if RoomFriendReactionFailure(status: 403, code: "group_access_denied") == .invalidateConversation {
            access.revoke(room.id)
        }
        precondition(!access.permits(room.id, scope: pending) && access.scope(for: room.id) == nil)
        precondition(access.applyDirectory([room, other], retaining: nil, startedAt: olderDirectoryRequest) == nil)
        precondition(access.permits(other.id, scope: unaffected))
    }
}
