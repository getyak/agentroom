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
            .listRowSeparatorTint(.primary.opacity(0.10))
    }
}

struct RoomPinnedStrip<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView(.horizontal) {
            LazyHStack(alignment: .top, spacing: 12) { content }
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
        }
        .scrollIndicators(.hidden)
        .accessibilityLabel("Pinned")
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }
}

struct RoomPinnedIdentity<Avatar: View>: View {
    let name: String
    var unread = false
    @ViewBuilder let avatar: Avatar

    @ScaledMetric(relativeTo: .caption) private var width: CGFloat = 74

    var body: some View {
        VStack(spacing: 6) {
            avatar
                .overlay(alignment: .topTrailing) {
                    if unread {
                        Circle()
                            .fill(RoomTheme.accent)
                            .frame(width: 11, height: 11)
                            .overlay { Circle().strokeBorder(RoomTheme.page, lineWidth: 2) }
                            .accessibilityHidden(true)
                    }
                }
            Text(name)
                .font(.caption.weight(.medium))
                .multilineTextAlignment(.center)
                .lineLimit(2)
        }
        .frame(width: width)
        .foregroundStyle(.primary)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue(Text(unread ? "Pinned, unread" : "Pinned"))
    }
}

struct RoomDirectoryRow<Avatar: View>: View {
    let name: String
    var detail = ""
    var status = ""
    var pinned = false
    @ViewBuilder let avatar: Avatar

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        HStack(spacing: 12) {
            avatar
                .alignmentGuide(.listRowSeparatorLeading) { $0[.trailing] + 12 }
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
                if !detail.isEmpty {
                    Text(detail)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                }
                if !status.isEmpty {
                    Text(status)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 7)
        .frame(minHeight: 60)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}
