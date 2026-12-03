import ImageIO
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct RoomPortraitRequest: Hashable, Sendable {
    enum Route: Hashable, Sendable {
        case workspace(String)
        case group(String, String)
        case shared(String, String?)
        case received(String)
    }

    let sessionID: UUID
    let route: Route
    let avatar: RoomAgentCardProfile.Avatar?
    var revision: String? = nil
}

struct RoomAvatarContent {
    var personID: String? = nil
    var members: [String] = []
    var profile: RoomAgentCardProfile? = nil
    var request: RoomPortraitRequest? = nil
}

enum RoomPortraitImage {
    @MainActor
    static func retry(while current: () -> Bool, load: () async -> UIImage?) async -> UIImage? {
        var delay = Duration.seconds(3)
        while !Task.isCancelled && current() {
            if let image = await load(), !Task.isCancelled, current() { return image }
            do { try await Task.sleep(for: delay) } catch { return nil }
            delay = min(.seconds(60), delay * 2)
        }
        return nil
    }

    static func decode(_ encoded: String?) -> UIImage? {
        guard let encoded, encoded.utf8.count <= 42_668, encoded.hasPrefix("iVBORw0KGgo"),
              let bytes = Data(base64Encoded: encoded), bytes.count <= 32_000 else { return nil }
        return decode(bytes)
    }

    static func decode(_ bytes: Data) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              let type = CGImageSourceGetType(source), [UTType.jpeg.identifier, UTType.png.identifier].contains(type as String),
              CGImageSourceGetCount(source) == 1,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int, (1...256).contains(width),
              let height = properties[kCGImagePropertyPixelHeight] as? Int, (1...256).contains(height),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        return UIImage(cgImage: image)
    }
}

struct RoomAvatar: View {
    enum Kind { case person, agent, group, inbox }

    let name: String
    let kind: Kind
    var size: CGFloat = 47
    var content = RoomAvatarContent()
    var store: RoomStore? = nil

    @State private var loaded: (request: RoomPortraitRequest, image: UIImage)?

    private static let people = ["PersonCoral", "PersonSky", "PersonAmber", "PersonViolet", "PersonSilver"]

    var body: some View {
        ZStack {
            Circle().fill(kind == .inbox ? RoomTheme.secondarySurface : RoomTheme.avatarSurface)
            switch kind {
            case .person:
                if let id = content.personID, !id.isEmpty {
                    person(id)
                } else {
                    Text(initials)
                        .font(.system(size: size * 0.35, weight: .semibold, design: .rounded))
                        .foregroundStyle(RoomTheme.accent)
                }
            case .agent:
                if let profile = content.profile {
                    RoomAgentPortrait(profile: profile, size: size, image: loaded.flatMap { $0.request == content.request ? $0.image : nil })
                } else {
                    symbol("sparkle")
                }
            case .group:
                let members = Array(Set(content.members)).sorted().prefix(4)
                if members.isEmpty {
                    symbol("person.2.fill")
                } else if members.count == 1, let id = members.first {
                    person(id)
                } else {
                    let columns = [GridItem(.flexible(), spacing: 1), GridItem(.flexible(), spacing: 1)]
                    LazyVGrid(columns: columns, spacing: 1) {
                        ForEach(Array(members), id: \.self) { member in
                            person(member).frame(width: (size - 1) / 2, height: members.count == 2 ? size : (size - 1) / 2)
                                .clipped()
                        }
                    }
                }
            case .inbox:
                symbol("tray").foregroundStyle(.secondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(.circle)
        .accessibilityHidden(true)
        .task(id: content.request) {
            guard let request = content.request, let store else { loaded = nil; return }
            if let image = await RoomPortraitImage.retry(while: { store.canLoadPortrait(request) },
                                                         load: { await store.loadPortrait(request) }) {
                loaded = (request, image)
            }
        }
    }

    private func person(_ id: String) -> some View {
        let hash = id.unicodeScalars.reduce(UInt32(2_166_136_261)) { ($0 ^ $1.value) &* 16_777_619 }
        return Image(Self.people[Int(hash) % Self.people.count]).resizable().scaledToFill()
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: name).font(.system(size: size * 0.4, weight: .medium)).foregroundStyle(RoomTheme.accent)
    }

    private var initials: String {
        let words = name.split(whereSeparator: \.isWhitespace)
        if words.count > 1 { return words.prefix(2).compactMap(\.first).map(String.init).joined().uppercased() }
        return String(name.prefix(2)).uppercased()
    }
}
