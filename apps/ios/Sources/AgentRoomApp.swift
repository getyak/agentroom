import SwiftUI
import UIKit
import UserNotifications

private extension Notification.Name {
    static let agentRoomDeviceToken = Self("AgentRoomDeviceToken")
    static let agentRoomNoticeOpened = Self("AgentRoomNoticeOpened")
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
                    await store.restoreNotificationRegistration()
                    repeat {
                        await store.refresh()
                        do { try await Task.sleep(for: .seconds(9)) }
                        catch { return }
                    } while !Task.isCancelled
                }
                .onReceive(NotificationCenter.default.publisher(for: .agentRoomDeviceToken)) { notice in
                    guard let token = notice.object as? String else { return }
                    Task { await store.updatePushToken(token) }
                }
                .onReceive(NotificationCenter.default.publisher(for: .agentRoomNoticeOpened)) { notice in
                    guard let payload = notice.object as? RoomPushNotice else { return }
                    Task { await store.openNotice(payload) }
                }
        }
    }
}

struct RoomPushNotice: Equatable, Sendable {
    let kind: String
    let id: String
    let sourceId: String?
}

private final class RoomAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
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
        let notice = RoomPushNotice(kind: kind, id: id, sourceId: info["sourceId"] as? String)
        await MainActor.run {
            NotificationCenter.default.post(name: .agentRoomNoticeOpened, object: notice)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .list]
    }
}
