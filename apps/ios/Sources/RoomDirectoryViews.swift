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
        listRowInsets(EdgeInsets(top: 3, leading: 14, bottom: 3, trailing: 14))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .background(RoomTheme.surface, in: .rect(cornerRadius: 17))
            .navigationLinkIndicatorVisibility(.hidden)
    }

    func roomDirectoryHeadingRow() -> some View {
        listRowInsets(EdgeInsets(top: 6, leading: 21, bottom: 8, trailing: 21))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
    }

    func roomPinnedListRow() -> some View {
        listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 7, trailing: 0))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
    }
}

struct RoomDirectoryHeading: View {
    let title: LocalizedStringKey

    var body: some View {
        Text(title)
            .font(.largeTitle.weight(.bold))
            .tracking(-0.8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityAddTraits(.isHeader)
    }
}

enum RoomDirectoryMetrics {
    static let portraitSize: CGFloat = 43
    static let pinnedPortraitSize: CGFloat = 48
    static let rowHeight: CGFloat = 60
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
                            Circle().fill(RoomTheme.online).frame(width: 8, height: 8)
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
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .frame(minHeight: RoomDirectoryMetrics.rowHeight)
        .contentShape(.rect(cornerRadius: 17))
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
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 6) {
                Image(systemName: "pin.fill")
                    .imageScale(.small)
                    .accessibilityHidden(true)
                Text("Pinned")
            }
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.leading, 21)
                .accessibilityAddTraits(.isHeader)
            ScrollView(.horizontal) {
                HStack(alignment: .top, spacing: 8) { content }
                    .padding(.horizontal, 15)
                    .padding(.vertical, 7)
            }
            .frame(height: RoomDirectoryMetrics.pinnedPortraitSize + 26 + captionHeight)
            .scrollIndicators(.hidden)
        }
    }
}

struct RoomPinnedIdentity<Avatar: View>: View {
    let name: String
    var unread: String? = nil
    var unreadCount: Int? = nil
    var presence: RoomDirectoryPresence? = nil
    @ViewBuilder let avatar: Avatar

    @ScaledMetric(relativeTo: .caption) private var width: CGFloat = 81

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
                .padding(.horizontal, 5)
        }
        .frame(width: width)
        .padding(.vertical, 6)
        .foregroundStyle(.primary)
        .background(RoomTheme.surface, in: .rect(cornerRadius: 18))
        .contentShape(.rect(cornerRadius: 18))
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
                .background(RoomTheme.actionFill, in: Capsule())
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

struct RoomIdentitySurface: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var settled = false

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 26)
        content
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(alignment: .topTrailing) {
                shape.fill(
                    LinearGradient(colors: [RoomTheme.profileTint, RoomTheme.surface, RoomTheme.surface],
                                   startPoint: .topLeading, endPoint: .bottomTrailing)
                )
                Canvas { context, size in
                    let center = CGPoint(x: size.width * 0.9, y: 13)
                    for radius in [CGFloat(35), 57, 80] {
                        let ring = CGRect(x: center.x - radius, y: center.y - radius,
                                          width: radius * 2, height: radius * 2)
                        context.stroke(Path(ellipseIn: ring), with: .color(RoomTheme.accent.opacity(0.16)), lineWidth: 1)
                    }
                    let dot = CGRect(x: center.x - 43, y: center.y + 38, width: 6, height: 6)
                    context.fill(Path(ellipseIn: dot), with: .color(RoomTheme.accent.opacity(0.42)))
                }
                .frame(height: 106)
                .scaleEffect(settled || reduceMotion ? 1 : 0.85, anchor: .topTrailing)
                .offset(x: settled || reduceMotion ? 0 : 12)
                .opacity(settled || reduceMotion ? 1 : 0.4)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
            .clipShape(shape)
            .overlay { shape.strokeBorder(RoomTheme.incomingOutline).allowsHitTesting(false).accessibilityHidden(true) }
            .onAppear {
                withAnimation(reduceMotion ? nil : .spring(duration: 0.58, bounce: 0.23)) { settled = true }
            }
    }
}

struct RoomRestoringView: View {
    var body: some View {
        VStack(spacing: 17) {
            Image("PileInMark")
                .resizable()
                .scaledToFit()
                .frame(width: 76, height: 76)
                .accessibilityHidden(true)
            ProgressView("Restoring your session…")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
                .tint(RoomTheme.accent)
        }
        .multilineTextAlignment(.center)
        .modifier(RoomIdentitySurface())
        .frame(maxWidth: 270)
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(RoomTheme.page.ignoresSafeArea())
    }
}
