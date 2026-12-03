import Foundation
import Observation

struct RoomDraftAccess: Hashable, Sendable {
    let chatID: String
    let key: String
    let sessionID: UUID
}

struct RoomDraftActions {
    let hasConflict: Bool
    let editNumber: () -> Int
    let keepLocal: () -> Void
    let useRemote: () -> Void
}

@MainActor
@Observable
final class RoomDraftEditor {
    private struct Work {
        let id: UUID
        let task: Task<Void, Never>
    }

    private var drafts: [String: RoomAccountDraft] = [:]
    @ObservationIgnored private var reads: Set<RoomDraftAccess> = []
    @ObservationIgnored private var work: [RoomDraftAccess: Work] = [:]

    func draft(for chatID: String) -> RoomAccountDraft { drafts[chatID] ?? .init() }

    func reset() {
        for item in work.values { item.task.cancel() }
        work.removeAll()
        reads.removeAll()
        drafts.removeAll()
    }

    func edit(_ text: String, chatID: String, access: RoomDraftAccess?, store: RoomStore) {
        drafts[chatID, default: .init()].edit(text)
        if let access { enqueue(access, read: false, store: store) }
    }

    func refresh(_ access: RoomDraftAccess, store: RoomStore) {
        enqueue(access, read: true, store: store)
    }

    func actions(for chatID: String, access: RoomDraftAccess?, store: RoomStore) -> RoomDraftActions {
        RoomDraftActions(hasConflict: access != nil && draft(for: chatID).conflict != nil,
            editNumber: { self.draft(for: chatID).editNumber },
            keepLocal: {
                self.drafts[chatID, default: .init()].keepLocal()
                if let access { self.enqueue(access, read: false, store: store) }
            },
            useRemote: { self.drafts[chatID, default: .init()].useRemote() })
    }

    private func enqueue(_ access: RoomDraftAccess, read: Bool, store: RoomStore) {
        if read || draft(for: access.chatID).version == nil { reads.insert(access) }
        guard work[access] == nil else { return }
        let id = UUID()
        let task = Task { [weak self, weak store] in
            guard let self, let store else { return }
            defer { if self.work[access]?.id == id { self.work.removeValue(forKey: access) } }
            await self.synchronize(access, store: store)
        }
        work[access] = .init(id: id, task: task)
    }

    private func synchronize(_ access: RoomDraftAccess, store: RoomStore) async {
        let chatID = access.chatID
        while !Task.isCancelled && access.sessionID == store.accountSessionID {
            do {
                if reads.remove(access) != nil {
                    let remote = try await store.readDraft(access)
                    guard !Task.isCancelled, access.sessionID == store.accountSessionID else { return }
                    drafts[chatID, default: .init()].receive(remote)
                }
                if draft(for: chatID).pending != nil {
                    try await Task.sleep(for: .milliseconds(450))
                    // Reconcile any update received while waiting for typing to settle.
                    if reads.contains(access) { continue }
                    guard let pending = draft(for: chatID).pending else { return }
                    let saved = try await store.writeDraft(pending, access: access)
                    guard !Task.isCancelled, access.sessionID == store.accountSessionID else { return }
                    drafts[chatID, default: .init()].didSave(saved)
                }
                if draft(for: chatID).pending == nil && !reads.contains(access) { return }
            } catch let error as RoomServerError where error.code == "friend_state_changed" {
                reads.insert(access)
            } catch {
                guard !Task.isCancelled, access.sessionID == store.accountSessionID else { return }
                if let server = error as? RoomServerError,
                   server.status == 401 || server.code == "friend_login_changed" ||
                    ([403, 404].contains(server.status) && draft(for: chatID).version != nil) {
                    drafts.removeValue(forKey: chatID)
                }
                return
            }
        }
    }
}
