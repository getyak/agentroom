import Foundation

@main
struct RoomOwnedTextAttachmentsTest {
    static func main() throws {
        let original = "\u{feff}  hello\t世界\r\n\n"
        let file = try RoomOwnedTextAttachment(name: " notes.txt ", data: Data(original.utf8))
        precondition(file.name == "notes.txt" && Data(file.text.utf8) == Data(original.utf8))
        precondition(file.summary.byteSize == Data(original.utf8).count)
        for name in ["../notes.txt", "sub\\notes.txt", ".", "..", "bad\n.txt", String(repeating: "字", count: 41)] {
            precondition((try? RoomOwnedTextAttachment(name: name, data: Data("note".utf8))) == nil)
        }
        for invalid in [Data([0xff]), Data([99, 0, 100]), Data([99, 127, 100]), Data(" \n\t".utf8), Data()] {
            precondition((try? RoomOwnedTextAttachment(name: "invalid.txt", data: invalid)) == nil)
        }
        let maximum = try RoomOwnedTextAttachment(name: "large.txt", data: Data(repeating: 65, count: 8_192))
        precondition((try? RoomOwnedTextAttachment(name: "oversized.txt", data: Data(repeating: 65, count: 8_193))) == nil)
        precondition(RoomOwnedTextAttachment.fits([maximum, maximum]))
        precondition(!RoomOwnedTextAttachment.fits([maximum, maximum, file]))
        precondition(!RoomOwnedTextAttachment.fits([file, file, file, file]))

        var draft = RoomOwnedTextAttachmentDraft()
        try draft.add([file])
        precondition(draft.request(text: " \n ") == nil)
        let first = draft.request(text: "  summarize  ")
        precondition(first?.text == "summarize" && first?.attachmentFields == [["name": "notes.txt", "text": original]])
        precondition(first?.matchesDraft(" summarize ") == true && first?.matchesDraft("different") == false)
        precondition(draft.request(text: "different") == first)
        precondition(draft.remove(at: 0) == false && draft.files.count == 1)
        precondition((try? draft.add([maximum])) == nil)
        draft = RoomOwnedTextAttachmentDraft()
        try draft.add([file])
        precondition(draft.request(text: "summarize")?.clientId != first?.clientId)

        let decoder = JSONDecoder()
        let oldState = try decoder.decode(SourceState.self, from: Data(#"""
            {"sourceId":"mac","sourceName":"Workspace","agents":[],"threads":[],"approvals":[]}
            """#.utf8))
        let newState = try decoder.decode(SourceState.self, from: Data(#"""
            {"sourceId":"mac","sourceName":"Workspace","agents":[],"threads":[],"approvals":[],"textAttachments":true}
            """#.utf8))
        precondition(oldState.textAttachments == nil && newState.textAttachments == true)
        let legacy = try decoder.decode(SourceState.Thread.Message.self, from: Data(#"{"id":"old","role":"user","text":"Legacy"}"#.utf8))
        precondition(legacy.textAttachments.isEmpty)
        let metadata = try decoder.decode(SourceState.Thread.Message.self, from: Data(#"""
            {"id":"new","role":"user","text":"Attached","textAttachments":[
                {"name":"../private","byteSize":9},{"name":"note.txt","byteSize":21,"text":"ignored"},
                {"name":"bad.txt","byteSize":-1},{"name":"mac.txt","byteSize":9000}]}
            """#.utf8))
        precondition(metadata.textAttachments.map(\.name) == ["note.txt", "mac.txt"])
        let badMetadata = try decoder.decode(SourceState.Thread.Message.self, from: Data(#"""
            {"id":"new","role":"user","text":"Still visible","textAttachments":{"name":"invalid"}}
            """#.utf8))
        precondition(badMetadata.textAttachments.isEmpty && badMetadata.text == "Still visible")
    }
}
