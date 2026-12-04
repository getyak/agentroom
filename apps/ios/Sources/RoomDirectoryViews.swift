import SwiftUI

struct RoomRowAction: Identifiable {
    enum Position { case leading, trailing, menu }

    let id: String
    let title: LocalizedStringKey
    let symbol: String
    var position: Position = .menu
    var tint: Color = RoomTheme.accent
    var role: ButtonRole? = nil
    let perform: () -> Void

    func button(inSwipe: Bool = false) -> some View {
        // A swipe can open a confirmation, so only the menu advertises a destructive role.
        Button(role: inSwipe ? nil : role, action: perform) {
            Label(title, systemImage: symbol)
        }
        .tint(role == .destructive ? .red : tint)
        .accessibilityIdentifier(id)
    }

    static func pin(_ id: String, pinned: Bool, perform: @escaping () -> Void) -> Self {
        .init(id: id, title: pinned ? "Unpin" : "Pin", symbol: pinned ? "pin.slash" : "pin",
              position: .leading, perform: perform)
    }

    static func archive(_ id: String, title: LocalizedStringKey, archived: Bool, perform: @escaping () -> Void) -> Self {
        .init(id: id, title: title, symbol: archived ? "tray.and.arrow.up" : "archivebox",
              position: .trailing, tint: .secondary, perform: perform)
    }
}

extension View {
    func roomRowMenu(_ actions: [RoomRowAction]) -> some View {
        contextMenu {
            ForEach(actions) { $0.button() }
        }
        .accessibilityActions {
            ForEach(actions) { action in
                Button(action.title, action: action.perform)
            }
        }
    }

    func roomRowActions(_ actions: [RoomRowAction]) -> some View {
        roomRowMenu(actions)
            .swipeActions(edge: .leading, allowsFullSwipe: false) {
                ForEach(actions.filter { $0.position == .leading }) { $0.button(inSwipe: true) }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                ForEach(actions.filter { $0.position == .trailing }) { $0.button(inSwipe: true) }
            }
    }

    func roomDirectoryListRow() -> some View {
        listRowInsets(EdgeInsets(top: 0, leading: 18, bottom: 0, trailing: 18))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .navigationLinkIndicatorVisibility(.hidden)
    }
}

enum RoomDirectoryMetrics {
    static let portraitSize: CGFloat = 42
    static let pinnedPortraitSize: CGFloat = 48
    static let rowHeight: CGFloat = 56
}

enum RoomDirectoryPresence: String {
    case ready, online, offline, disconnected

    var label: String {
        switch self {
        case .ready: String(localized: "Ready")
        case .online: String(localized: "Online")
        case .offline: String(localized: "Offline")
        case .disconnected: String(localized: "Disconnected")
        }
    }
}

private extension View {
    func roomDirectoryPresence(_ presence: RoomDirectoryPresence?) -> some View {
        overlay(alignment: .bottomTrailing) {
            if let presence {
                Circle()
                    .fill(RoomTheme.page)
                    .frame(width: 13, height: 13)
                    .overlay {
                        if presence == .offline || presence == .disconnected {
                            Circle().strokeBorder(.secondary, lineWidth: 1.5).frame(width: 9, height: 9)
                        } else {
                            Circle().fill(RoomTheme.accent).frame(width: 9, height: 9)
                        }
                    }
                    .accessibilityHidden(true)
            }
        }
    }
}

struct RoomDirectoryRowLayout<Avatar: View, Details: View>: View {
    var presence: RoomDirectoryPresence? = nil
    @ViewBuilder let avatar: Avatar
    @ViewBuilder let details: Details

    var body: some View {
        HStack(spacing: 12) {
            avatar.roomDirectoryPresence(presence)
            details.frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 7)
        .frame(minHeight: RoomDirectoryMetrics.rowHeight)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

struct RoomDirectoryActionLabel: View {
    let title: LocalizedStringKey
    let symbol: String

    var body: some View {
        RoomDirectoryRowLayout {
            Image(systemName: symbol)
                .frame(width: RoomDirectoryMetrics.portraitSize)
                .accessibilityHidden(true)
        } details: {
            Text(title)
        }
        .font(.subheadline.weight(.medium))
        .foregroundStyle(RoomTheme.accent)
    }
}

struct RoomPinnedStrip<Content: View>: View {
    @ViewBuilder let content: Content

    @ScaledMetric(relativeTo: .caption) private var captionHeight: CGFloat = 18

    var body: some View {
        ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: 12) { content }
                .padding(.horizontal, 18)
                .padding(.vertical, 8)
        }
        .frame(height: RoomDirectoryMetrics.pinnedPortraitSize + 22 + captionHeight)
        .scrollIndicators(.hidden)
        .accessibilityLabel("Pinned")
    }
}

struct RoomPinnedIdentity<Avatar: View>: View {
    let name: String
    var unread: String? = nil
    var unreadCount: Int? = nil
    var presence: RoomDirectoryPresence? = nil
    @ViewBuilder let avatar: Avatar

    @ScaledMetric(relativeTo: .caption) private var width: CGFloat = 74

    var body: some View {
        VStack(spacing: 6) {
            avatar
                .roomDirectoryPresence(presence)
                .overlay(alignment: .topTrailing) {
                    if unread != nil {
                        RoomChatUnreadIndicator(count: unreadCount)
                            .padding(2)
                            .background(RoomTheme.page, in: Capsule())
                            .accessibilityHidden(true)
                    }
                }
            Text(name)
                .font(.caption.weight(.medium))
                .lineLimit(1)
        }
        .frame(width: width)
        .foregroundStyle(.primary)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue([String(localized: "Pinned"), unread, presence?.label]
            .compactMap { $0 }.formatted(.list(type: .and)))
    }
}

struct RoomChatUnreadIndicator: View {
    let count: Int?

    var body: some View {
        if let count {
            Text(count > 99 ? "99+" : count.formatted())
                .font(.caption2.monospacedDigit().weight(.semibold))
                .foregroundStyle(RoomTheme.onAccent)
                .padding(.horizontal, 5)
                .padding(.vertical, 2)
                .background(RoomTheme.accent, in: Capsule())
        } else {
            Circle().fill(RoomTheme.accent).frame(width: 8, height: 8)
        }
    }
}

struct RoomDirectoryRow<Avatar: View>: View {
    let name: String
    var detail = ""
    var status = ""
    var pinned = false
    var presence: RoomDirectoryPresence? = nil
    @ViewBuilder let avatar: Avatar

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let subtitle = [status, detail].filter { !$0.isEmpty }.joined(separator: " · ")
        RoomDirectoryRowLayout(presence: presence) {
            avatar
        } details: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(name)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    if pinned {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel("Pinned")
                    }
                }
                if !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                }
            }
        }
    }
}
