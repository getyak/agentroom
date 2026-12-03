import Combine
import SwiftUI
import UIKit
import UserNotifications

private extension Notification.Name {
    static let agentRoomDeviceToken = Self("AgentRoomDeviceToken")
}

@main
struct AgentRoomApp: App {
    @UIApplicationDelegateAdaptor(RoomAppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var phase
    @State private var store = RoomStore()

    var body: some Scene {
        WindowGroup {
            RoomRootView(store: store)
                .task(id: phase) {
                    guard phase == .active else { return }
                    store.restoreAgentRunActivityContext()
                    await store.restoreNotificationRegistration()
                    repeat {
                        await store.refreshCompanions()
                        do { try await Task.sleep(for: .seconds(9)) }
                        catch { return }
                    } while !Task.isCancelled
                }
                .task(id: FriendsSyncKey(phase: phase, accountSession: store.accountSessionID)) {
                    guard phase == .active else { return }
                    await store.watchFriends()
                }
                .task(id: AgentRunActivitySyncKey(phase: phase, routeID: store.agentRunActivityRouteID)) {
                    guard phase == .active else { return }
                    await store.watchAgentRunActivity()
                }
                .task(id: AgentRunActivityLifetimeKey(routeID: store.agentRunActivityRouteID,
                    accountSession: store.accountSessionID, signedInCode: store.session?.code)) {
                    await store.observeAgentRunActivity()
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                    store.restoreAgentRunActivityContext()
                }
                .onReceive(NotificationCenter.default.publisher(for: .agentRoomDeviceToken)) { notice in
                    guard let token = notice.object as? String else { return }
                    Task { await store.updatePushToken(token) }
                }
                .onReceive(delegate.$pendingNotice.compactMap { $0 }) { notice in
                    Task { @MainActor in
                        guard delegate.claimNotice(notice) else { return }
                        await store.openNotice(notice)
                    }
                }
        }
    }
}

private struct FriendsSyncKey: Equatable {
    let phase: ScenePhase
    let accountSession: UUID
}

private struct AgentRunActivitySyncKey: Equatable {
    let phase: ScenePhase
    let routeID: UUID?
}

private struct AgentRunActivityLifetimeKey: Equatable {
    let routeID: UUID?
    let accountSession: UUID
    let signedInCode: String?
}

struct RoomPushNotice: Equatable, Sendable {
    let presentationId = UUID()
    let kind: String
    let id: String
    let sourceId: String?
    let recipientCode: String?
    let recipientService: String?

    var approvalTarget: RoomApprovalNoticeTarget? {
        guard kind == "approval" else { return nil }
        return .init(sourceID: sourceId, requestID: id)
    }
}

private final class RoomAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate, ObservableObject {
    @Published private(set) var pendingNotice: RoomPushNotice?

    func claimNotice(_ notice: RoomPushNotice) -> Bool {
        guard pendingNotice == notice else { return false }
        pendingNotice = nil
        return true
    }

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        NotificationCenter.default.post(name: .agentRoomDeviceToken, object: token)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        let info = response.notification.request.content.userInfo
        guard let kind = info["kind"] as? String, let id = info["noticeId"] as? String else { return }
        let recipientCode = info["recipientCode"] as? String
        let recipientService = info["recipientService"] as? String
        guard (info["recipientCode"] == nil || recipientCode != nil),
              (info["recipientService"] == nil || recipientService != nil) else { return }
        let notice = RoomPushNotice(kind: kind, id: id, sourceId: info["sourceId"] as? String,
                                    recipientCode: recipientCode, recipientService: recipientService)
        await MainActor.run {
            pendingNotice = notice
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .list]
    }
}
