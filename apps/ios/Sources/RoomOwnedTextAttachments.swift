import Darwin
import Foundation

struct RoomOwnedTextAttachment: Equatable, Sendable {
    static let fileLimit = 3
    private static let fileBytes = 8 * 1024
    private static let totalBytes = 16 * 1024
    fileprivate static let blanks = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{feff}"))

    let name: String
    let text: String

    var summary: RoomOwnedTextAttachmentSummary { .init(name: name, byteSize: text.utf8.count) }

    init(name: String, data: Data) throws {
        if data.count > Self.fileBytes { throw RoomOwnedTextAttachmentError.limit }
        let name = try Self.basename(name)
        let text = String(decoding: data, as: UTF8.self)
        guard Data(text.utf8) == data, !text.trimmingCharacters(in: Self.blanks).isEmpty,
              text.unicodeScalars.allSatisfy({
                  !Self.isControl($0) || $0.value == 9 || $0.value == 10 || $0.value == 13
              }) else { throw RoomOwnedTextAttachmentError.invalid }
        self.name = name
        self.text = text
    }

    private static func isControl(_ scalar: Unicode.Scalar) -> Bool {
        scalar.value < 32 || scalar.value == 127
    }

    static func basename(_ input: String) throws -> String {
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...120).contains(name.utf8.count), name != ".", name != "..", !name.contains("/"), !name.contains("\\"),
              !input.unicodeScalars.contains(where: isControl) else { throw RoomOwnedTextAttachmentError.invalid }
        return name
    }

    static func fits(_ files: [Self]) -> Bool {
        files.count <= fileLimit && files.reduce(0, { $0 + $1.summary.byteSize }) <= totalBytes
    }

    @concurrent static func importFiles(_ urls: [URL], after existing: [Self]) async throws -> [Self] {
        guard !urls.isEmpty, urls.count <= fileLimit - existing.count else { throw RoomOwnedTextAttachmentError.limit }
        var imported: [Self] = []
        var remaining = totalBytes - existing.reduce(0, { $0 + $1.summary.byteSize })
        for url in urls {
            try Task.checkCancellation()
            guard remaining > 0 else { throw RoomOwnedTextAttachmentError.limit }
            let file = try readFile(url, maximumBytes: min(fileBytes, remaining))
            imported.append(file)
            remaining -= file.summary.byteSize
        }
        try Task.checkCancellation()
        return imported
    }

    private static func readFile(_ url: URL, maximumBytes: Int) throws -> Self {
        guard url.isFileURL, url.startAccessingSecurityScopedResource() else { throw RoomOwnedTextAttachmentError.unreadable }
        defer { url.stopAccessingSecurityScopedResource() }
        let coordinator = NSFileCoordinator()
        var coordinationError: NSError?
        var result: Result<Self, any Error>?
        coordinator.coordinate(readingItemAt: url, options: [], error: &coordinationError) { path in
            result = Result {
                let descriptor = open(path.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
                guard descriptor >= 0 else { throw RoomOwnedTextAttachmentError.unreadable }
                defer { close(descriptor) }
                var info = stat()
                guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
                    throw RoomOwnedTextAttachmentError.unreadable
                }
                guard info.st_size <= maximumBytes else { throw RoomOwnedTextAttachmentError.limit }
                let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: false)
                var data = Data()
                while data.count <= maximumBytes {
                    try Task.checkCancellation()
                    guard let chunk = try handle.read(upToCount: maximumBytes + 1 - data.count), !chunk.isEmpty else { break }
                    data.append(chunk)
                }
                guard data.count <= maximumBytes else { throw RoomOwnedTextAttachmentError.limit }
                return try Self(name: url.lastPathComponent, data: data)
            }
        }
        guard coordinationError == nil, let result else { throw RoomOwnedTextAttachmentError.unreadable }
        return try result.get()
    }
}

struct RoomOwnedTextAttachmentSummary: Decodable, Hashable, Sendable {
    let name: String
    let byteSize: Int

    var isValid: Bool {
        (try? RoomOwnedTextAttachment.basename(name)) == name && (0...9_007_199_254_740_991).contains(byteSize)
    }
}

struct RoomOwnedTextAttachmentScope: Equatable, Sendable {
    let sessionID: UUID
    let sourceID: String
    let sourceURL: URL
    let deviceDigest: String
    let threadID: String
}

struct RoomOwnedTextAttachmentSend: Equatable, Sendable {
    let clientId = UUID().uuidString.lowercased()
    let text: String
    let files: [RoomOwnedTextAttachment]

    fileprivate init(text: String, files: [RoomOwnedTextAttachment]) {
        self.text = text
        self.files = files
    }

    func matchesDraft(_ draft: String) -> Bool {
        draft.trimmingCharacters(in: RoomOwnedTextAttachment.blanks) == text
    }

    var attachmentFields: [[String: String]] {
        files.map { ["name": $0.name, "text": $0.text] }
    }
}

struct RoomOwnedTextAttachmentResponse: Decodable, Sendable {
    private struct SentMessage: Decodable, Sendable {
        let clientId: String
        let messageId: String
        let textAttachments: [RoomOwnedTextAttachmentSummary]
    }

    private let thread: SourceState.Thread?
    private let sentMessage: SentMessage?

    func confirmedThread(for request: RoomOwnedTextAttachmentSend, threadID: String) -> SourceState.Thread? {
        guard let thread, thread.id == threadID, let sentMessage, sentMessage.clientId == request.clientId,
              !sentMessage.messageId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              sentMessage.textAttachments == request.files.map(\.summary) else { return nil }
        return thread
    }
}

struct RoomOwnedTextAttachmentDraft {
    private(set) var files: [RoomOwnedTextAttachment] = []
    private(set) var pending: RoomOwnedTextAttachmentSend?

    mutating func add(_ items: [RoomOwnedTextAttachment]) throws {
        guard pending == nil, RoomOwnedTextAttachment.fits(files + items) else { throw RoomOwnedTextAttachmentError.limit }
        files += items
    }

    @discardableResult mutating func remove(at index: Int) -> Bool {
        guard pending == nil, files.indices.contains(index) else { return false }
        files.remove(at: index)
        return true
    }

    mutating func request(text: String) -> RoomOwnedTextAttachmentSend? {
        if let pending { return pending }
        let text = text.trimmingCharacters(in: RoomOwnedTextAttachment.blanks)
        guard !files.isEmpty, !text.isEmpty else { return nil }
        let request = RoomOwnedTextAttachmentSend(text: text, files: files)
        pending = request
        return request
    }
}

enum RoomOwnedTextAttachmentError: Error {
    case unreadable, invalid, limit, unavailable, unconfirmed
}
