import Foundation

struct RoomAccountSessionsRoute: Hashable, Sendable {
    let sessionID: UUID
    let origin: URL
    let actorCode: String
    let tokenFingerprint: String
}

struct RoomAccountLoginSession: Identifiable, Decodable, Sendable {
    enum Kind: Sendable {
        case currentPhone, app, browser, other
    }

    let id: String
    let kind: Kind
    let createdAt: Date?
    let expiresAt: Date

    private enum CodingKeys: String, CodingKey { case id, platform, current, createdAt, expiresAt }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        guard id.utf8.prefix(65).count == 64,
              id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
            throw DecodingError.dataCorruptedError(forKey: .id, in: container, debugDescription: "Invalid login session identifier")
        }
        let platform = try container.decode(String.self, forKey: .platform)
        let current = try container.decode(Bool.self, forKey: .current)
        guard !platform.isEmpty, platform.utf8.prefix(33).count <= 32, !current || platform == "desktop" else {
            throw DecodingError.dataCorruptedError(forKey: .platform, in: container, debugDescription: "Invalid login device")
        }
        if current {
            kind = .currentPhone
        } else {
            switch platform {
            case "desktop": kind = .app
            case "browser": kind = .browser
            default: kind = .other
            }
        }
        let expiration = try Self.date(.expiresAt, in: container)
        expiresAt = expiration
        let creation = try container.decodeIfPresent(String.self, forKey: .createdAt)
        createdAt = try creation.map { try Self.date(.createdAt, in: container, value: $0) }
        if let createdAt, createdAt > expiresAt {
            throw DecodingError.dataCorruptedError(forKey: .createdAt, in: container, debugDescription: "Invalid login session time range")
        }
    }

    private static func date(_ key: CodingKeys, in container: KeyedDecodingContainer<CodingKeys>, value: String? = nil) throws -> Date {
        let raw = try value ?? container.decode(String.self, forKey: key)
        if raw.utf8.prefix(33).count <= 32,
           let date = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw))
                ?? (try? Date.ISO8601FormatStyle().parse(raw)),
           date.timeIntervalSince1970.isFinite, date.timeIntervalSince1970 >= 0 {
            return date
        }
        throw DecodingError.dataCorruptedError(forKey: key, in: container, debugDescription: "Invalid login session date")
    }
}

struct RoomAccountSessionsReply: Decodable, Sendable {
    static let maximumResponseBytes = 32 * 1024
    static let maximumSessions = 100
    let sessions: [RoomAccountLoginSession]

    private enum CodingKeys: String, CodingKey { case sessions }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rows = try container.decode([RoomAccountLoginSession].self, forKey: .sessions)
        let current = rows.filter { $0.kind == .currentPhone }
        guard rows.count <= Self.maximumSessions, Set(rows.map(\.id)).count == rows.count, rows.isEmpty || current.count == 1 else {
            throw DecodingError.dataCorruptedError(forKey: .sessions, in: container, debugDescription: "Invalid login session list")
        }
        sessions = current + rows.filter { $0.kind != .currentPhone }
    }
}

struct RoomAccountSessionRevocation: Sendable {
    let route: RoomAccountSessionsRoute
    let targetID: String

    init?(route: RoomAccountSessionsRoute, target: RoomAccountLoginSession) {
        guard target.kind != .currentPhone else { return nil }
        self.route = route
        targetID = target.id
    }

    func confirmsRemoval(in rows: [RoomAccountLoginSession], exactResponse: Bool) -> Bool {
        rows.contains { $0.kind == .currentPhone } && !rows.contains { $0.id == targetID }
            && (exactResponse || rows.count < RoomAccountSessionsReply.maximumSessions)
    }
}
