import Foundation

@main
struct RoomFriendsHistoryModelsTest {
    static func main() throws {
        let decoder = JSONDecoder()
        let olderService = try decoder.decode(FriendMessageHistoryPage<FriendMessage>.self, from: Data(#"{"messages":[]}"#.utf8))
        precondition(olderService.historyCursor == nil)
        let direct = try decoder.decode(FriendMessageHistoryPage<FriendMessage>.self, from: Data(#"""
            {"messages":[{"id":"older","from":"friend","text":"Photo","replyTo":"quote",
             "image":{"contentType":"image/jpeg","width":20,"height":21,"bytes":100}}],"historyCursor":"older"}
            """#.utf8))
        precondition(direct.historyCursor == "older")
        precondition(direct.messages.first?.replyTo == "quote" && direct.messages.first?.image?.isSupported == true)
        let groupDetail = try decoder.decode(FriendGroupDetail.self, from: Data(#"""
            {"room":{"id":"g","title":"Group","owner":"owner","membership":"joined"},"people":[],"agents":[],"messages":[]}
            """#.utf8))
        precondition(groupDetail.historyCursor == nil)
        let group = try decoder.decode(FriendMessageHistoryPage<FriendGroupMessage>.self, from: Data(#"""
            {"messages":[{"id":"older","from":"friend","name":"Friend","text":"Reply","replyTo":"quote"}]}
            """#.utf8))
        precondition(group.historyCursor == nil && group.messages.first?.replyTo == "quote")

        let portable = try decoder.decode(FriendGroupMessage.self, from: Data(#"""
            {"id":"persisted","from":"owner","name":"Agent","text":"https://example.test/result","agentId":"agent",
             "content":{"version":1,"parts":[{"type":"link","url":"https://example.test/result"}]}}
            """#.utf8))
        precondition(portable.content?.link?.absoluteString == portable.text)
        let malformed = try decoder.decode(FriendMessage.self, from: Data(#"""
            {"id":"persisted","from":"friend","text":"Fallback","outgoingClientId":"pending",
             "receipt":{"version":1,"state":"committed","clientId":{"not":"a string"}},
             "content":{"version":2,"parts":[{"type":"link","url":"https://example.test"}]}}
            """#.utf8))
        precondition(malformed.text == "Fallback" && malformed.content?.link == nil)
        precondition(RoomFriendSendReceipt.outgoingID(receipt: malformed.receipt, legacyID: malformed.outgoingClientId,
                                                       messageID: malformed.id, required: true) == nil)

        func row(_ id: String) -> RoomMessage { RoomMessage(id: id, text: id, sender: "Friend", isMine: false, time: nil) }
        var history = RoomFriendsMessageHistory()
        history.replaceLatest([row("4"), row("5"), row("6")], cursor: "5", generation: 1)
        precondition(history.cursor == nil)
        history.replaceLatest([row("4"), row("5"), row("6")], cursor: "4", generation: 1)
        precondition(!history.prepend([row("2")], before: "5", cursor: nil))
        precondition(!history.prepend([row("2")], before: "4", cursor: "4"))
        precondition(!history.prepend([row("2"), row("2")], before: "4", cursor: nil))
        precondition(!history.prepend([row("4")], before: "4", cursor: nil))
        precondition(history.prepend([row("2"), row("3")], before: "4", cursor: "2"))
        precondition(history.generation == 1 && history.latest.last?.id == "6")
        precondition(history.messages.map(\.id) == ["2", "3", "4", "5", "6"])

        history.replaceLatest([row("5"), row("6"), row("7")], cursor: "5", generation: 2)
        precondition(history.messages.map(\.id) == ["2", "3", "4", "5", "6", "7"])
        precondition(history.cursor == "2" && history.generation == 2 && history.latest.last?.id == "7")
        precondition(history.prepend([row("1")], before: "2", cursor: nil))
        history.replaceLatest([row("6"), row("7"), row("8")], cursor: "6", generation: 3)
        precondition(history.cursor == nil && history.messages.map(\.id) == ["1", "2", "3", "4", "5", "6", "7", "8"])

        // The new group scope has no authorized IDs from its previous membership window.
        history.replaceLatest([row("11"), row("12")], cursor: "11", generation: 4)
        precondition(history.messages.map(\.id) == ["11", "12"] && history.cursor == "11")
        precondition(!history.prepend([row("9")], before: "6", cursor: nil))
        precondition(history.prepend([row("10")], before: "11", cursor: nil))
        history.replaceLatest([row("11"), row("12")], cursor: nil, generation: 5)
        precondition(history.messages.map(\.id) == ["11", "12"] && history.cursor == nil)

        history.replaceLatest([row("11"), row("12"), row("13")], cursor: "11", generation: 6)
        precondition(history.prepend([row("10")], before: "11", cursor: "10"))
        history.replaceLatest([row("12"), row("14"), row("15")], cursor: "12", generation: 7)
        precondition(history.messages.map(\.id) == ["12", "14", "15"] && history.cursor == "12")

        let cached = RoomCachedTimeline(scope: "verified", messages: [row("1"), row("2")], olderCursor: nil)
        var restored = RoomFriendsMessageHistory()
        restored.restoreCache(cached)
        precondition(restored.generation == nil && restored.messages == cached.messages)
        precondition(!restored.bridge([row("2")], to: [row("4")], generation: 2))
        precondition(restored.bridge([row("3")], to: [row("4"), row("5")], generation: 2))
        precondition(restored.messages.map(\.id) == ["1", "2", "3", "4", "5"] && restored.cursor == nil)
        var confirmed = row("server")
        var pending = row("local")
        confirmed.outgoingClientID = "same-id"
        pending.outgoingClientID = "SAME-ID"
        precondition(confirmed.timelineID == pending.timelineID)

        verifyMessageTimeGroups()
        verifyPaginationSurvivesUnrelatedRefresh()
        verifyGroupAccessAfterDenial()
    }

    private static func verifyMessageTimeGroups() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let minute = Date(timeIntervalSince1970: 1_765_972_800)
        func row(_ id: String, _ time: Date?, senderID: String = "friend", isAgent: Bool = false) -> RoomMessage {
            RoomMessage(id: id, text: id, sender: "Shared name", isMine: false, time: time, isAgent: isAgent, senderId: senderID)
        }
        let first = row("one", minute)
        precondition(first.formattedTimestamp == minute.formatted(date: .abbreviated, time: .shortened))
        precondition(row("untimed", nil).formattedTimestamp == nil)
        func starts(_ date: Date?, after previous: Date?, in calendar: Calendar) -> Bool {
            RoomChatTimeGrouping.startsGroup(at: date, after: previous, calendar: calendar)
        }
        precondition(starts(minute, after: nil, in: calendar))
        precondition(!starts(nil, after: minute, in: calendar))
        precondition(!starts(minute.addingTimeInterval(60), after: minute, in: calendar))
        precondition(!starts(minute.addingTimeInterval(899), after: minute, in: calendar))
        precondition(starts(minute.addingTimeInterval(900), after: minute, in: calendar))
        precondition(!starts(minute.addingTimeInterval(-1), after: minute, in: calendar))
        precondition(first.hasSameAuthor(as: row("two", minute.addingTimeInterval(60))))
        precondition(!first.hasSameAuthor(as: row("two", minute, senderID: "other-friend")))
        precondition(!first.hasSameAuthor(as: row("two", minute, isAgent: true)))
        var localCalendar = calendar
        localCalendar.timeZone = TimeZone(secondsFromGMT: 8 * 3600)!
        let localMidnight = localCalendar.startOfDay(for: minute)
        precondition(starts(localMidnight, after: localMidnight.addingTimeInterval(-1), in: localCalendar))
    }

    private static func verifyPaginationSurvivesUnrelatedRefresh() {
        func row(_ id: String) -> RoomMessage { RoomMessage(id: id, text: id, sender: "Friend", isMine: false, time: nil) }
        var history = RoomFriendsMessageHistory()
        let session = UUID()
        let route = RoomFriendsHistoryContext.Scope.accepted(version: 3)
        let latest = [row("4"), row("5"), row("6")]
        history.replaceLatest(latest, cursor: "4", generation: 1)
        let pending = history.context(chatID: "friend", sessionID: session, scope: route)
        precondition(pending != nil)

        // Unrelated refreshes and a compatible latest response leave the exact older request valid.
        history.replaceLatest(latest + [row("7")], cursor: "4", generation: 2)
        precondition(history.generation == 2 && history.context(chatID: "friend", sessionID: session, scope: route) == pending)
        precondition(history.context(chatID: "friend", sessionID: UUID(), scope: route) != pending)
        precondition(history.context(chatID: "friend", sessionID: session, scope: .accepted(version: 4)) != pending)
        precondition(history.context(chatID: "friend", sessionID: session, scope: .mutualContact) != pending)
        precondition(history.context(chatID: "other", sessionID: session, scope: route) != pending)
        precondition(history.prepend([row("2"), row("3")], before: "4", cursor: "2"))
        precondition(history.context(chatID: "friend", sessionID: session, scope: route) != pending)
        let continued = history.context(chatID: "friend", sessionID: session, scope: route)
        history.replaceLatest([row("5"), row("6"), row("7"), row("8")], cursor: "5", generation: 3)
        precondition(history.context(chatID: "friend", sessionID: session, scope: route) == continued)

        // An incompatible latest window can reuse a cursor without accepting an earlier request.
        history.replaceLatest([row("14"), row("15")], cursor: "14", generation: 4)
        history.replaceLatest(latest, cursor: "4", generation: 5)
        precondition(history.context(chatID: "friend", sessionID: session, scope: route) != pending)
        let group = history.context(chatID: "group", sessionID: session, scope: .group(UUID()))
        precondition(history.context(chatID: "group", sessionID: session, scope: .group(UUID())) != group)
    }

    private static func verifyGroupAccessAfterDenial() {
        func group(_ id: String, _ membership: String = "joined") -> FriendGroupSummary {
            FriendGroupSummary(id: id, title: id, owner: "owner", membership: membership)
        }

        var access = RoomFriendsGroupAccess()
        let room = group("open-group")
        let other = group("another-group")
        let snapshotStarted = access.revision
        _ = access.applyDirectory([room, other], retaining: nil, startedAt: snapshotStarted)
        let delayedSend = access.scope(for: room.id)
        let otherScope = access.scope(for: other.id)
        precondition(access.permits(room.id, scope: delayedSend))
        let delayedSnapshot = access.revision

        // The history request was denied while the earlier send and state responses were in flight.
        access.revoke(room.id)
        precondition(!access.permits(room.id, scope: delayedSend))
        precondition(access.applyDirectory([room, other], retaining: nil, startedAt: delayedSnapshot) == nil)
        precondition(access.scope(for: room.id) == nil && access.permits(other.id, scope: otherScope))

        // A fresh joined response may reopen the group, leaving all old operations fenced.
        _ = access.applyDirectory([room, other], retaining: nil, startedAt: access.revision)
        let reopenedScope = access.scope(for: room.id)
        precondition(access.permits(room.id, scope: reopenedScope))
        precondition(!access.permits(room.id, scope: delayedSend))

        let fullDirectory = (0..<128).map { group("listed-\($0)") }
        let capped = access.applyDirectory(fullDirectory, retaining: room, startedAt: access.revision)
        precondition(capped?.count == 129 && capped?[room.id]?.membership == "joined")
        precondition(access.permits(room.id, scope: reopenedScope))
        let current = access.applyDirectory(Array(fullDirectory.dropLast()), retaining: room, startedAt: access.revision)
        precondition(current?[room.id] == nil && !access.permits(room.id, scope: reopenedScope))

        access.verifyJoined(room.id)
        let notificationScope = access.scope(for: room.id)
        let explicitLeave = Array(fullDirectory.dropLast()) + [group(room.id, "left")]
        _ = access.applyDirectory(explicitLeave, retaining: room, startedAt: access.revision)
        precondition(!access.permits(room.id, scope: notificationScope))
    }
}
