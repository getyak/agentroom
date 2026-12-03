import Foundation

struct RoomAccountDraftValue: Equatable, Sendable {
    let version: Int
    let text: String
}

struct RoomLocalAccountDraft: Codable, Equatable {
    let text: String
    let version: Int?
}

struct RoomAccountDraft: Equatable, Sendable {
    private(set) var text = ""
    private(set) var version: Int?
    private(set) var isDirty = false
    private(set) var conflict: RoomAccountDraftValue?
    private(set) var editNumber = 0

    var pending: RoomAccountDraftValue? {
        guard let version, isDirty, conflict == nil else { return nil }
        return .init(version: version, text: text)
    }

    var localDraft: RoomLocalAccountDraft? {
        isDirty ? .init(text: text, version: version) : nil
    }

    mutating func restoreLocal(_ local: RoomLocalAccountDraft) {
        guard !isDirty, version == nil else { return }
        changeText(local.text)
        version = local.version
        isDirty = true
    }

    mutating func edit(_ value: String) {
        guard value != text else { return }
        if conflict?.text == value {
            useRemote()
        } else {
            changeText(value)
            isDirty = true
        }
    }

    mutating func receive(_ remote: RoomAccountDraftValue) {
        guard remote.version >= max(version ?? 0, conflict?.version ?? 0) else { return }
        if !isDirty || text == remote.text {
            accept(remote)
        } else if version == remote.version || (version == nil && remote.text.isEmpty) {
            version = remote.version
            conflict = nil
        } else {
            if conflict?.version != remote.version { editNumber += 1 }
            conflict = remote
        }
    }

    mutating func didSave(_ saved: RoomAccountDraftValue) {
        guard saved.version >= max(version ?? 0, conflict?.version ?? 0) else { return }
        version = saved.version
        isDirty = text != saved.text
        conflict = nil
    }

    mutating func keepLocal() {
        guard let conflict else { return }
        editNumber += 1
        version = conflict.version
        isDirty = true
        self.conflict = nil
    }

    mutating func useRemote() {
        if let conflict { accept(conflict) }
    }

    private mutating func accept(_ remote: RoomAccountDraftValue) {
        if text == remote.text, let version, version != remote.version { editNumber += 1 }
        changeText(remote.text)
        version = remote.version
        isDirty = false
        conflict = nil
    }

    private mutating func changeText(_ value: String) {
        guard text != value else { return }
        editNumber += 1
        text = value
    }
}
