import Foundation

@main
enum RoomLocalHistoryTest {
    static func main() async throws {
        let temporary = FileManager.default.temporaryDirectory
            .appendingPathComponent("room-history-" + UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: temporary) }

        let store = RoomLocalHistory(directory: temporary, maximumEntries: 2)
        try await store.write(["older", "newer"], partition: "session-a", key: "direct/alice")
        let reopen = RoomLocalHistory(directory: temporary, maximumEntries: 2)
        let restored = try await reopen.read([String].self, partition: "session-a", key: "direct/alice")
        precondition(restored == ["older", "newer"])
        let other = try await reopen.read([String].self, partition: "session-b", key: "direct/alice")
        precondition(other == nil)

        try await reopen.write(["edited"], partition: "session-a", key: "direct/alice")
        try await reopen.write(["second"], partition: "session-a", key: "group/room")
        let edited = try await store.read([String].self, partition: "session-a", key: "direct/alice")
        precondition(edited == ["edited"])
        try await reopen.write(["third"], partition: "session-a", key: "direct/bob")
        let evicted = try await store.read([String].self, partition: "session-a", key: "direct/alice")
        precondition(evicted == nil)
        let latest = try await store.read([String].self, partition: "session-a", key: "direct/bob")
        precondition(latest == ["third"])

        try await reopen.write(["independent"], partition: "session-b", key: "direct/bob")
        try await store.remove(partition: "session-a", key: "direct/bob")
        try await store.remove(partition: "session-a")
        let removed = try await reopen.read([String].self, partition: "session-a", key: "group/room")
        let independent = try await reopen.read([String].self, partition: "session-b", key: "direct/bob")
        precondition(removed == nil && independent == ["independent"])
        try await store.write(["revocable"], partition: "session-b", key: "workspace/first/thread")
        try await store.write(["retained"], partition: "session-b", key: "workspace/second/thread")
        try await store.remove(partition: "session-b", keyPrefix: "workspace/first/")
        let removedSource = try await reopen.read([String].self, partition: "session-b", key: "workspace/first/thread")
        let otherSource = try await reopen.read([String].self, partition: "session-b", key: "workspace/second/thread")
        precondition(removedSource == nil && otherSource == ["retained"])
        print("Local history persistence, isolation, eviction and cleanup passed")
    }
}
