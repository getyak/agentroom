import Foundation

enum RoomMatrixMessageState: Equatable, Sendable {
    case sent, sending, failed, unavailable
}

enum RoomMatrixMessageBody: Equatable, Sendable {
    case text(String)
    case image(filename: String?, caption: String?)
    case textFile(name: String)
    case unsupportedAttachment
}

struct RoomMatrixMessage: Identifiable, Equatable, Sendable {
    let id: String
    let body: RoomMatrixMessageBody?
    let sender: String
    let isMine: Bool
    let time: Date?
    let state: RoomMatrixMessageState
    let imageRevision: Data?
    let replyTo: String?
    let isRemoteOriginal: Bool
    var textFileRevision: Data? = nil
    var supportsTextReply = false
    var avatarURL: String? = nil
    var sdkTimelineID: String? = nil

    var displayID: String { sdkTimelineID ?? id }
}

struct RoomMatrixReplyTarget: Equatable, Sendable {
    let eventID: String
    let sender: String
    let timelineID: UUID

    init?(_ row: RoomMatrixMessage, timelineID: UUID) {
        guard row.supportsTextReply, row.isRemoteOriginal, row.state == .sent,
              row.id.hasPrefix("$"), row.replyTo == nil, case .text = row.body else { return nil }
        eventID = row.id
        sender = row.sender
        self.timelineID = timelineID
    }

    func original(in rows: [RoomMatrixMessage], timelineID: UUID?) -> RoomMatrixMessage? {
        guard self.timelineID == timelineID else { return nil }
        let matchingRows = rows.filter { $0.id == eventID }
        guard matchingRows.count == 1, let row = matchingRows.first,
              Self(row, timelineID: self.timelineID) == self else { return nil }
        return row
    }

    static func isOriginalDecryptedText(_ raw: String?, eventID: String, sender: String) -> Bool {
        guard let raw, raw.utf8.count <= 128 * 1024,
              let event = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any],
              event["event_id"] as? String == eventID, event["sender"] as? String == sender,
              event["type"] as? String == "m.room.message", event["state_key"] == nil,
              let content = event["content"] as? [String: Any], content["msgtype"] as? String == "m.text",
              content["body"] is String,
              content["m.relates_to"] == nil, content["m.new_content"] == nil else { return false }
        let unsigned = event["unsigned"] as? [String: Any]
        let relations = unsigned?["m.relations"] as? [String: Any]
        return unsigned?["redacted_because"] == nil && relations?["m.replace"] == nil && relations?["m.thread"] == nil
    }
}

struct RoomMatrixReplyTargets {
    struct Quote: Equatable {
        enum Body: Equatable {
            case text(String)
            case image
        }

        let eventID: String
        let body: Body
    }

    private let quotes: [String: Quote.Body]

    init(_ currentTimeline: [RoomMatrixMessage]) {
        let referenced = Set(currentTimeline.compactMap(\.replyTo))
        var seen = Set<String>()
        var quotes: [String: Quote.Body] = [:]
        for message in currentTimeline where referenced.contains(message.id) {
            guard seen.insert(message.id).inserted else {
                quotes.removeValue(forKey: message.id)
                continue
            }
            guard message.isRemoteOriginal, message.state == .sent, message.id.hasPrefix("$") else { continue }
            switch message.body {
            case .text(let body):
                if let excerpt = Self.excerpt(body) { quotes[message.id] = .text(excerpt) }
            case .image where message.imageRevision != nil:
                quotes[message.id] = .image
            default:
                break
            }
        }
        self.quotes = quotes
    }

    func quote(for reply: RoomMatrixMessage) -> Quote? {
        guard let id = reply.replyTo, id != reply.id, let body = quotes[id] else { return nil }
        return Quote(eventID: id, body: body)
    }

    static func excerpt(_ body: String) -> String? {
        let limit = 160
        let prefix = body.unicodeScalars.prefix(limit + 1)
        let separators = CharacterSet.whitespacesAndNewlines.union(.controlCharacters)
        let text = prefix.prefix(limit).split(whereSeparator: separators.contains)
            .map { String(String.UnicodeScalarView($0)) }.joined(separator: " ")
        guard !text.isEmpty else { return nil }
        return prefix.count > limit ? text + "…" : text
    }

    // The pinned SDK strips fallback for text replies. Ruma leaves image
    // captions and filenames untouched, including a body used as a filename.
    static func stripMediaFallback(_ body: String) -> String {
        var remaining = body[...]
        guard remaining.hasPrefix("> ") else { return body }
        repeat {
            guard let newline = remaining.firstIndex(where: \.isNewline) else { return "" }
            remaining = remaining[remaining.index(after: newline)...]
        } while remaining.hasPrefix("> ")
        if remaining.first?.isNewline == true { remaining.removeFirst() }
        return String(remaining)
    }
}

struct RoomMatrixReplyJump: Equatable {
    let id = UUID()
    let timelineID: UUID
    let replyID: String
    let targetID: String

    func isCurrent(timelineID: UUID?, rows: [RoomMatrixMessage], replies: RoomMatrixReplyTargets) -> Bool {
        guard self.timelineID == timelineID, let reply = rows.first(where: { $0.id == replyID }) else { return false }
        return replies.quote(for: reply)?.eventID == targetID
    }
}
