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

    enum Reference: Equatable {
        case loaded(Quote)
        case earlier
        case waitingForKey
        case unavailable
    }

    private let originals: [String: Reference]

    init(_ currentTimeline: [RoomMatrixMessage]) {
        let referenced = Set(currentTimeline.compactMap(\.replyTo))
        var originals: [String: Reference] = [:]
        for message in currentTimeline where referenced.contains(message.id) {
            if originals[message.id] == nil {
                originals[message.id] = Self.reference(to: message)
            } else {
                originals[message.id] = .unavailable
            }
        }
        self.originals = originals
    }

    private static func reference(to message: RoomMatrixMessage) -> Reference {
        if message.state == .unavailable { return .waitingForKey }
        guard message.isRemoteOriginal, message.state == .sent else { return .unavailable }
        switch message.body {
        case .text(let body):
            guard let excerpt = excerpt(body) else { return .unavailable }
            return .loaded(Quote(eventID: message.id, body: .text(excerpt)))
        case .image where message.imageRevision != nil:
            return .loaded(Quote(eventID: message.id, body: .image))
        default:
            return .unavailable
        }
    }

    func reference(for reply: RoomMatrixMessage, canLoadEarlier: Bool) -> Reference {
        guard let id = reply.replyTo, id.hasPrefix("$"), id != reply.id else { return .unavailable }
        return originals[id] ?? (canLoadEarlier ? .earlier : .unavailable)
    }

    func quote(for reply: RoomMatrixMessage) -> Quote? {
        guard case .loaded(let quote) = reference(for: reply, canLoadEarlier: false) else { return nil }
        return quote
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
