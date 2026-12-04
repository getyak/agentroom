import Foundation
import SQLite3

/// A bounded cache for data that an authorized source has already returned.
/// Callers own the account and conversation authorization checks on every read.
actor RoomLocalHistory {
    static let maximumPayloadBytes = 512 * 1024

    private enum StorageError: Error {
        case unavailable
        case tooLarge
        case sqlite(Int32)
    }

    private let directory: URL
    private let maximumEntries: Int

    init(directory: URL = URL.applicationSupportDirectory.appendingPathComponent("Message History", isDirectory: true),
         maximumEntries: Int = 40) {
        self.directory = directory
        self.maximumEntries = maximumEntries
    }

    func read<Value: Decodable & Sendable>(_ type: Value.Type, partition: String, key: String) throws -> Value? {
        guard FileManager.default.fileExists(atPath: databaseURL.path) else { return nil }
        return try withDatabase { db in
            try withStatement(db, "SELECT payload FROM cache WHERE partition=? AND key=?") { statement in
                try bind(partition, to: statement, index: 1)
                try bind(key, to: statement, index: 2)
                let result = sqlite3_step(statement)
                if result == SQLITE_DONE { return nil }
                guard result == SQLITE_ROW else { throw StorageError.sqlite(result) }
                let count = Int(sqlite3_column_bytes(statement, 0))
                guard (1...Self.maximumPayloadBytes).contains(count), let bytes = sqlite3_column_blob(statement, 0) else {
                    throw StorageError.unavailable
                }
                return try JSONDecoder().decode(type, from: Data(bytes: bytes, count: count))
            }
        }
    }

    func write<Value: Encodable & Sendable>(_ value: Value, partition: String, key: String) throws {
        let data = try JSONEncoder().encode(value)
        guard data.count <= Self.maximumPayloadBytes else { throw StorageError.tooLarge }
        try withDatabase { db in
            try checked(sqlite3_exec(db, "BEGIN IMMEDIATE", nil, nil, nil))
            do {
                try withStatement(db, "INSERT OR REPLACE INTO cache(partition,key,payload) VALUES(?,?,?)") { statement in
                    try bind(partition, to: statement, index: 1)
                    try bind(key, to: statement, index: 2)
                    try data.withUnsafeBytes { bytes in
                        try checked(sqlite3_bind_blob(statement, 3, bytes.baseAddress, Int32(bytes.count), transient))
                    }
                    try checked(sqlite3_step(statement), expected: SQLITE_DONE)
                }
                try withStatement(db, "DELETE FROM cache WHERE rowid IN (SELECT rowid FROM cache ORDER BY rowid DESC LIMIT -1 OFFSET ?)") { statement in
                    try checked(sqlite3_bind_int64(statement, 1, Int64(maximumEntries)))
                    try checked(sqlite3_step(statement), expected: SQLITE_DONE)
                }
                try checked(sqlite3_exec(db, "COMMIT", nil, nil, nil))
            } catch {
                sqlite3_exec(db, "ROLLBACK", nil, nil, nil)
                throw error
            }
        }
    }

    func remove(partition: String, key: String? = nil) throws {
        guard FileManager.default.fileExists(atPath: databaseURL.path) else { return }
        try withDatabase { db in
            let sql = key == nil ? "DELETE FROM cache WHERE partition=?" : "DELETE FROM cache WHERE partition=? AND key=?"
            try withStatement(db, sql) { statement in
                try bind(partition, to: statement, index: 1)
                if let key { try bind(key, to: statement, index: 2) }
                try checked(sqlite3_step(statement), expected: SQLITE_DONE)
            }
        }
    }

    func remove(partition: String, keyPrefix: String) throws {
        guard FileManager.default.fileExists(atPath: databaseURL.path) else { return }
        try withDatabase { db in
            try withStatement(db, "DELETE FROM cache WHERE partition=? AND substr(key,1,length(?))=?") { statement in
                try bind(partition, to: statement, index: 1)
                try bind(keyPrefix, to: statement, index: 2)
                try bind(keyPrefix, to: statement, index: 3)
                try checked(sqlite3_step(statement), expected: SQLITE_DONE)
            }
        }
    }

    private var databaseURL: URL { directory.appendingPathComponent("history-v1.sqlite") }
    private var transient: sqlite3_destructor_type { unsafeBitCast(-1, to: sqlite3_destructor_type.self) }

    private func withDatabase<Value>(_ operation: (OpaquePointer) throws -> Value) throws -> Value {
        let files = FileManager.default
        if !files.fileExists(atPath: directory.path) {
            #if os(iOS)
            try files.createDirectory(at: directory, withIntermediateDirectories: true,
                                      attributes: [.protectionKey: FileProtectionType.complete])
            #else
            try files.createDirectory(at: directory, withIntermediateDirectories: true)
            #endif
            var location = directory
            var resources = URLResourceValues()
            resources.isExcludedFromBackup = true
            try location.setResourceValues(resources)
        }
        let path = databaseURL.path
        var connection: OpaquePointer?
        let result = sqlite3_open_v2(path, &connection, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil)
        defer { sqlite3_close(connection) }
        try checked(result)
        guard let connection else { throw StorageError.unavailable }
        #if os(iOS)
        try files.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: path)
        #endif
        try checked(sqlite3_busy_timeout(connection, 500))
        try checked(sqlite3_exec(connection, """
            PRAGMA secure_delete = ON;
            CREATE TABLE IF NOT EXISTS cache (
              rowid INTEGER PRIMARY KEY,
              partition TEXT NOT NULL, key TEXT NOT NULL, payload BLOB NOT NULL,
              UNIQUE(partition, key)
            );
            """, nil, nil, nil))
        return try operation(connection)
    }

    private func withStatement<Value>(_ db: OpaquePointer, _ sql: String,
                                      _ operation: (OpaquePointer) throws -> Value) throws -> Value {
        var statement: OpaquePointer?
        let result = sqlite3_prepare_v2(db, sql, -1, &statement, nil)
        defer { sqlite3_finalize(statement) }
        try checked(result)
        guard let statement else { throw StorageError.unavailable }
        return try operation(statement)
    }

    private func bind(_ text: String, to statement: OpaquePointer, index: Int32) throws {
        try checked(sqlite3_bind_text(statement, index, text, -1, transient))
    }

    private func checked(_ result: Int32, expected: Int32 = SQLITE_OK) throws {
        guard result == expected else { throw StorageError.sqlite(result) }
    }
}
