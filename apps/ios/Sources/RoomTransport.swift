import Foundation
import Security
import UIKit

struct RoomServerError: LocalizedError, Sendable {
    let status: Int
    let message: String
    let code: String?

    init(status: Int, message: String, code: String? = nil) {
        self.status = status
        self.message = message
        self.code = code
    }

    var errorDescription: String? { message }
}

final class RoomHTTP: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let session: URLSession

    private struct ErrorReply: Decodable {
        struct Detail: Decodable {
            let message: String?
            let code: String?
        }
        let error: Detail?
    }


    override init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 22
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        session = URLSession(configuration: configuration)
        super.init()
    }

    static func origin(_ rawValue: String) -> URL? {
        guard let parts = URLComponents(string: rawValue.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil, ["", "/"].contains(parts.path) else { return nil }
        let secure = parts.scheme?.lowercased() == "https"
        #if DEBUG
        let loopback = parts.scheme?.lowercased() == "http" && ["127.0.0.1", "localhost", "::1"].contains(host.lowercased())
        #else
        let loopback = false
        #endif
        guard secure || loopback else { return nil }
        var normalized = parts
        normalized.scheme = parts.scheme?.lowercased()
        normalized.host = host.lowercased()
        normalized.path = ""
        return normalized.url
    }

    static func randomToken() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw RoomServerError(status: 0, message: "Couldn’t secure this device’s sign-in.")
        }
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    func call<Value: Decodable & Sendable>(
        _ type: Value.Type, origin: URL, path: String, token: String? = nil, deviceToken: String? = nil,
        body: [String: String]? = nil, numberFields: [String: Int] = [:], flagFields: [String: Bool] = [:],
        listFields: [String: [String]] = [:], objectFields: [String: [String: any Sendable]] = [:],
        objectListFields: [String: [[String: String]]] = [:],
        nullFields: [String] = [],
        includeOrigin: Bool = false, method: String? = nil, maximumResponseBytes: Int? = nil,
        pathComponents: [String] = [], queryItems: [URLQueryItem] = [], loginDevice: String? = nil
    ) async throws -> Value {
        let endpoint = pathComponents.reduce(origin.appending(path: path)) { $0.appending(component: $1) }
        let url = queryItems.isEmpty ? endpoint : endpoint.appending(queryItems: queryItems)
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = method ?? (body == nil ? "GET" : "POST")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        if let deviceToken { request.setValue(deviceToken, forHTTPHeaderField: "X-AgentRoom-Device") }
        if let loginDevice { request.setValue(loginDevice, forHTTPHeaderField: "X-AgentRoom-Client-Device") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            if includeOrigin { request.setValue(origin.absoluteString, forHTTPHeaderField: "Origin") }
            var data: [String: Any] = body
            for (key, value) in numberFields { data[key] = value }
            for (key, value) in flagFields { data[key] = value }
            for (key, value) in listFields { data[key] = value }
            for (key, value) in objectFields { data[key] = value }
            for (key, value) in objectListFields { data[key] = value }
            for key in nullFields { data[key] = NSNull() }
            request.httpBody = try JSONSerialization.data(withJSONObject: data)
        }
        let (data, response) = if let maximumResponseBytes {
            try await limitedBody(for: request, maximum: maximumResponseBytes)
        } else {
            try await session.data(for: request, delegate: self)
        }
        guard let http = response as? HTTPURLResponse else {
            throw RoomServerError(status: 0, message: "The server returned an invalid response.")
        }
        guard (200...299).contains(http.statusCode) else {
            let details = try? JSONDecoder().decode(ErrorReply.self, from: data)
            throw RoomServerError(status: http.statusCode, message: details?.error?.message
                ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode), code: details?.error?.code)
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let value = try decoder.singleValueContainer()
            if let milliseconds = try? value.decode(Double.self) {
                return Date(timeIntervalSince1970: milliseconds / 1000)
            }
            let string = try value.decode(String.self)
            let fractional = ISO8601DateFormatter()
            fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = fractional.date(from: string) ?? ISO8601DateFormatter().date(from: string) { return date }
            throw DecodingError.dataCorruptedError(in: value, debugDescription: "Invalid service date.")
        }
        return try decoder.decode(type, from: data)
    }

    func downloadMatrixMedia(origin: URL, path: [String], token: String, maximum: Int,
                             queryItems: [URLQueryItem] = []) async throws -> Data {
        let endpoint = path.reduce(origin) { $0.appending(component: $1) }
        let url = queryItems.isEmpty ? endpoint : endpoint.appending(queryItems: queryItems)
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let (data, response) = try await limitedBody(for: request, maximum: maximum)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw RoomMatrixPreviewError.unavailable }
        return data
    }

    private func limitedBody(for request: URLRequest, maximum: Int) async throws -> (Data, URLResponse) {
        let (bytes, response) = try await session.bytes(for: request, delegate: self)
        var data = Data()
        let tooLarge = RoomServerError(status: 0, message: String(localized: "The image response is too large."))
        if response.expectedContentLength > maximum {
            bytes.task.cancel()
            throw tooLarge
        }
        for try await byte in bytes {
            if data.count == maximum {
                bytes.task.cancel()
                throw tooLarge
            }
            data.append(byte)
        }
        return (data, response)
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

enum RoomKeychain {
    private static let service: String = {
        #if DEBUG
        if let raw = ProcessInfo.processInfo.environment["AGENTROOM_UI_TEST_SCOPE"], let id = UUID(uuidString: raw) {
            return "com.getyak.agentroom.ios.acceptance." + id.uuidString
        }
        #endif
        return "com.getyak.agentroom.ios"
    }()

    static func data<Value: Decodable>(_ type: Value.Type, key: String) -> Value? {
        var request = query(key)
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    static func save<Value: Encodable>(_ value: Value, key: String) throws {
        let data = try JSONEncoder().encode(value)
        let request = query(key)
        let status = SecItemUpdate(request as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecSuccess { return }
        if status == errSecItemNotFound {
            var addition = request
            addition[kSecValueData as String] = data
            addition[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            if SecItemAdd(addition as CFDictionary, nil) == errSecSuccess { return }
        }
        throw RoomServerError(status: 0, message: "Couldn’t save the account securely on this iPhone.")
    }

    static func remove(_ key: String) {
        SecItemDelete(query(key) as CFDictionary)
    }

    private static func query(_ key: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service, kSecAttrAccount as String: key]
    }
}

struct FriendsTransport: Sendable {
    let http: RoomHTTP
    let origin: URL

    @MainActor private static var loginDevice: String {
        let device = UIDevice.current
        let kind = device.userInterfaceIdiom == .pad ? "ipad" : "iphone"
        let name = device.name
        // UIKit returns the generic device name when the assigned name is unavailable.
        if name.caseInsensitiveCompare(kind) != .orderedSame, name != device.model, name != device.localizedModel,
           name.utf8.count <= 96,
           let encoded = name.addingPercentEncoding(withAllowedCharacters: .alphanumerics) {
            return kind + ":" + encoded
        }
        return kind
    }

    func state(_ token: String? = nil) async throws -> FriendState {
        let device = token == nil ? nil : await Self.loginDevice
        return try await http.call(FriendState.self, origin: origin, path: "api/friends", token: token, loginDevice: device)
    }

    func action<Response: Decodable & Sendable>(
        _ type: Response.Type, _ action: String, token: String? = nil,
        fields: [String: String] = [:], numbers: [String: Int] = [:], flags: [String: Bool] = [:], lists: [String: [String]] = [:],
        objects: [String: [String: any Sendable]] = [:], maximumResponseBytes: Int? = nil
    ) async throws -> Response {
        var body = fields
        body["action"] = action
        let device = ["auth-verify", "auth-provider-finish"].contains(action) ? await Self.loginDevice : nil
        return try await http.call(type, origin: origin, path: "api/friends", token: token, body: body,
                                   numberFields: numbers, flagFields: flags, listFields: lists, objectFields: objects,
                                   includeOrigin: true, maximumResponseBytes: maximumResponseBytes, loginDevice: device)
    }

    @MainActor
    func accountWorkspaceThread(
        account: AccountCredentials, sourceID: String, agentID: String,
        command: RoomAccountWorkspaceCommand, isCurrent: () -> Bool
    ) async throws -> SourceState.Thread {
        struct Submission: Decodable, Sendable { let requestId: String }

        guard !Task.isCancelled, isCurrent() else { throw CancellationError() }
        var fields = command.fields
        fields["actorCode"] = account.profile.code
        fields["sourceId"] = sourceID
        fields["agentId"] = agentID
        let submission = try await action(Submission.self, "owned-workspace-submit", token: account.token, fields: fields)
        let query = ["actorCode": account.profile.code, "sourceId": sourceID, "requestId": submission.requestId]
        let unconfirmed = RoomServerError(status: 503, message: String(localized: "The Mac has not confirmed the request. Try again."),
                                          code: "owned_workspace_timeout")
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(18)
        repeat {
            guard !Task.isCancelled, isCurrent() else { throw CancellationError() }
            let result: RoomAccountWorkspaceResult
            do {
                result = try await action(RoomAccountWorkspaceResult.self, "owned-workspace-result", token: account.token, fields: query)
            } catch let error as RoomServerError where command.isSend && error.status == 404 {
                // The relay may have discarded the response after the Mac accepted the send.
                throw unconfirmed
            }
            guard !Task.isCancelled, isCurrent() else { throw CancellationError() }
            if result.state == .complete {
                if let thread = result.confirmedThread(command: command, agentID: agentID) { return thread }
                if command.isSend { throw unconfirmed }
                throw RoomServerError(status: 404, message: String(localized: "This workspace conversation is unavailable."))
            }
            try await clock.sleep(until: min(deadline, clock.now + .milliseconds(750)))
        } while clock.now < deadline
        throw unconfirmed
    }

    func directImage<Response: Decodable & Sendable>(
        _ type: Response.Type, _ action: String, account: AccountCredentials, peer: String, fields: [String: String],
        numbers: [String: Int] = [:]
    ) async throws -> Response {
        var body = fields
        body["action"] = action
        body["actorCode"] = account.profile.code
        body["code"] = peer
        let limit = ((RoomFriendImageDescriptor.byteLimit + 2) / 3) * 4 + 32 * 1024
        return try await http.call(type, origin: origin, path: "api/friends/direct-image", token: account.token,
                                   body: body, numberFields: numbers, includeOrigin: true, maximumResponseBytes: limit)
    }

    func accountSessions(_ account: AccountCredentials) async throws -> [RoomAccountLoginSession] {
        let result = try await http.call(RoomAccountSessionsReply.self, origin: origin, path: "api/friends", token: account.token,
            body: ["action": "auth-sessions", "actorCode": account.profile.code], includeOrigin: true,
            maximumResponseBytes: RoomAccountSessionsReply.maximumResponseBytes)
        return result.sessions
    }

    func revokeAccountSession(_ attempt: RoomAccountSessionRevocation, account: AccountCredentials) async throws -> [RoomAccountLoginSession] {
        let result = try await http.call(RoomAccountSessionsReply.self, origin: origin, path: "api/friends", token: account.token,
            body: ["action": "auth-revoke-session", "actorCode": attempt.route.actorCode, "sessionId": attempt.targetID], includeOrigin: true,
            maximumResponseBytes: RoomAccountSessionsReply.maximumResponseBytes)
        return result.sessions
    }

    func react(_ intent: RoomFriendReactionIntent, account: AccountCredentials, clientID: String) async throws {
        struct Reply: Decodable { let ok: Bool }
        let result = try await http.call(Reply.self, origin: origin, path: "api/friends", token: account.token,
                                         body: intent.fields(clientID: clientID), nullFields: intent.nullFields, includeOrigin: true)
        guard result.ok else { throw RoomServerError(status: 0, message: "The server did not confirm the reaction.") }
    }

    func liveActivity<Response: Decodable & Sendable>(
        _ type: Response.Type, _ action: String, account: AccountCredentials, fields: [String: String], numbers: [String: Int] = [:]
    ) async throws -> Response {
        var body = fields
        body["action"] = action
        body["actorCode"] = account.profile.code
        return try await http.call(type, origin: origin, path: "api/friends/live-activity", token: account.token,
                                   body: body, numberFields: numbers, maximumResponseBytes: 4096)
    }

    func receivedAgents(
        _ account: AccountCredentials, before: RoomReceivedAgentPage.Cursor? = nil, verifyConversationIds: [String]? = nil,
        conversationsOnly: Bool = false
    ) async throws -> RoomReceivedAgentPage {
        var objects: [String: [String: any Sendable]] = [:]
        if let before { objects["before"] = ["createdAt": before.createdAt, "id": before.id] }
        let lists = verifyConversationIds.map { ["verifyConversationIds": $0] } ?? [:]
        var fields = ["actorCode": account.profile.code]
        if conversationsOnly { fields["scope"] = "conversations" }
        return try await action(RoomReceivedAgentPage.self, "card-received", token: account.token,
                                fields: fields, lists: lists, objects: objects)
    }
}

struct RoomAgentRunPushPreparation: Decodable, Sendable {
    let registrationId: String
    let bindSecret: String
    let expiresAt: Date
}

struct RoomAgentRunPushReply: Decodable, Sendable {
    let ok: Bool
}

struct SourceProof: Decodable, Sendable { let proof: String }

struct SourceTransport: Sendable {
    let http: RoomHTTP
    let account: AccountCredentials
    let source: SourceCredentials

    func proof() async throws -> SourceProof {
        try await FriendsTransport(http: http, origin: account.origin)
            .action(SourceProof.self, "mobile-proof", token: account.token, fields: ["sourceOrigin": source.url.absoluteString])
    }

    func call<Value: Decodable & Sendable>(
        _ type: Value.Type, _ path: String, body: [String: String]? = nil, numbers: [String: Int] = [:], flags: [String: Bool] = [:],
        objects: [String: [String: any Sendable]] = [:], method: String? = nil, maximumResponseBytes: Int? = nil
    ) async throws -> Value {
        let proof = try await proof()
        return try await http.call(type, origin: source.url, path: "api/mobile/v1/" + path, token: proof.proof,
                                   deviceToken: source.deviceToken, body: body, numberFields: numbers, flagFields: flags, objectFields: objects, method: method,
                                   maximumResponseBytes: maximumResponseBytes)
    }
}
