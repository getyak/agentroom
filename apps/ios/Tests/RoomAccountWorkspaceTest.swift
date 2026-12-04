import Foundation

@main
struct RoomAccountWorkspaceTest {
    static func main() throws {
        let directory = try JSONDecoder().decode(AccountSourceDirectory.self, from: Data("""
        {
          "sources": [
            {"id":"online","name":"Mac mini","webChat":{"online":true},"agents":[]},
            {"id":"offline","name":"MacBook","webChat":{"online":false},"agents":[]},
            {"id":"manual","name":"Private Mac","origin":"https://private.example","agents":[]},
            {"id":"discovery","name":"Discovered Mac","online":true,"agents":[]}
          ]
        }
        """.utf8))
        precondition(directory.sources.map(\.connectionStatus) == ["online", "offline", "pairing required", "setup required on Mac"])
        precondition(directory.sources.map { $0.webChat?.online } == [true, false, nil, nil])

        let open = RoomAccountWorkspaceCommand.open(clientID: "open-receipt")
        precondition(open.fields == ["operation": "open", "clientId": "open-receipt"])
        let send = RoomAccountWorkspaceCommand.send(threadID: "thread", clientID: "send-receipt", text: "hello")
        precondition(send.fields == ["operation": "send", "clientId": "send-receipt", "threadId": "thread", "text": "hello"])
        let history = RoomAccountWorkspaceCommand.history(threadID: "thread", before: "anchor", clientID: "history-receipt")
        precondition(history.fields == ["operation": "history", "clientId": "history-receipt",
                                        "threadId": "thread", "beforeMessageId": "anchor"])
        let previous = try JSONDecoder().decode(SourceState.self, from: Data("""
        {"sourceId":"mac","sourceName":"Mac","agents":[],"approvals":[],"threads":[
          {"id":"keep","agentId":"a","title":"Keep"},
          {"id":"remove","agentId":"a","title":"Remove"},
          {"id":"move","agentId":"a","title":"Move"}
        ]}
        """.utf8))
        let current = try JSONDecoder().decode(SourceState.self, from: Data("""
        {"sourceId":"mac","sourceName":"Mac","agents":[],"approvals":[],"threads":[
          {"id":"keep","agentId":"a","title":"Updated title"},
          {"id":"move","agentId":"b","title":"Move"}
        ]}
        """.utf8))
        precondition(previous.removedHistory(comparedWith: current) == ["remove", "move"])
        let response = try JSONDecoder().decode(RoomAccountWorkspaceResult.self, from: Data("""
        {"state":"complete","thread":{"id":"thread","agentId":"agent","title":"Original conversation","messages":[]}}
        """.utf8))
        precondition(response.confirmedThread(command: open, agentID: "agent")?.id == "thread")
        precondition(response.confirmedThread(command: send, agentID: "agent")?.title == "Original conversation")
        precondition(response.confirmedThread(command: send, agentID: "another-agent") == nil)
        precondition(response.confirmedThread(command: .read(threadID: "another-thread", clientID: "read"), agentID: "agent") == nil)
        let rejected = try JSONDecoder().decode(RoomAccountWorkspaceResult.self, from: Data("""
        {"state":"complete","unavailable":true}
        """.utf8))
        precondition(rejected.confirmedThread(command: send, agentID: "agent") == nil)

        let indexDecoder = JSONDecoder()
        indexDecoder.dateDecodingStrategy = .millisecondsSince1970
        let index = try indexDecoder.decode(RoomAccountWorkspaceThreadIndex.self, from: Data("""
        {"threads":[{"sourceId":"online","id":"thread","agentId":"agent","title":"Original conversation","updatedAt":1000}]}
        """.utf8))
        precondition(index.threads.first?.chatID == "workspace/online/thread")
        precondition(index.threads.first?.updatedAt == Date(timeIntervalSince1970: 1))
        print("Account workspace discovery, command scope and original conversation identity passed.")
    }
}
