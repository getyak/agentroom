import Foundation

struct RoomAccountSessionsRoute: Hashable, Sendable {
    let sessionID: UUID
    let origin: URL
    let actorCode: String
    let tokenFingerprint: String
}

struct RoomAccountLoginSession: Identifiable, Decodable, Sendable {
    enum Kind: String, Sendable {
        case mac, iphone, ipad, app, browser, other
    }

    let id: String
    let current: Bool
    let kind: Kind
    let deviceName: String?
    let createdAt: Date?
    let expiresAt: Date

    var reference: String { id.prefix(6).uppercased() }

    private struct Device: Decodable {
        let kind: String
        let name: String?
    }

    private enum CodingKeys: String, CodingKey { case id, platform, current, device, createdAt, expiresAt }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        guard id.utf8.prefix(65).count == 64,
              id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
            throw DecodingError.dataCorruptedError(forKey: .id, in: container, debugDescription: "Invalid login session identifier")
        }
        let platform = try container.decode(String.self, forKey: .platform)
        current = try container.decode(Bool.self, forKey: .current)
        guard !platform.isEmpty, platform.utf8.prefix(33).count <= 32, !current || platform == "desktop" else {
            throw DecodingError.dataCorruptedError(forKey: .platform, in: container, debugDescription: "Invalid login device")
        }
        let device = try? container.decode(Device.self, forKey: .device)
        let reportedKind = device.flatMap { Kind(rawValue: $0.kind) }
        let displayKind: Kind? = switch (platform, reportedKind) {
        case ("desktop", .mac), ("desktop", .iphone), ("desktop", .ipad), ("browser", .browser): reportedKind
        default: nil
        }
        kind = displayKind ?? (platform == "desktop" ? .app : platform == "browser" ? .browser : .other)
        let name = device?.name?.trimmingCharacters(in: .whitespacesAndNewlines)
        deviceName = if displayKind != nil, let name, !name.isEmpty, name.utf8.prefix(97).count <= 96 { name } else { nil }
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
        let current = rows.filter(\.current)
        guard rows.count <= Self.maximumSessions, Set(rows.map(\.id)).count == rows.count, rows.isEmpty || current.count == 1 else {
            throw DecodingError.dataCorruptedError(forKey: .sessions, in: container, debugDescription: "Invalid login session list")
        }
        sessions = current + rows.filter { !$0.current }
    }
}

struct RoomAccountSessionRevocation: Sendable {
    let route: RoomAccountSessionsRoute
    let targetID: String

    init?(route: RoomAccountSessionsRoute, target: RoomAccountLoginSession) {
        guard !target.current else { return nil }
        self.route = route
        targetID = target.id
    }

    func confirmsRemoval(in rows: [RoomAccountLoginSession], exactResponse: Bool) -> Bool {
        rows.contains(where: \.current) && !rows.contains { $0.id == targetID }
            && (exactResponse || rows.count < RoomAccountSessionsReply.maximumSessions)
    }
}
