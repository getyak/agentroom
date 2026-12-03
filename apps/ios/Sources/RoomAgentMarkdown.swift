import Foundation

struct RoomAgentMarkdownBlock {
    enum Style: Equatable {
        case paragraph
        case heading(level: Int)
        case code
        case divider
    }

    struct ListItem: Equatable {
        let marker: String
        let depth: Int
        let showsMarker: Bool
    }

    let style: Style
    let text: AttributedString
    let isQuote: Bool
    let listItem: ListItem?

    static func parse(_ source: String) -> [Self]? {
        let mayContainBlocks = source.contains(where: { $0.isNewline || "#>-+*`~".contains($0) })
            || source.drop(while: { $0 == " " }).first?.isNumber == true
            || source.hasPrefix("    ") || source.hasPrefix("\t")
        guard mayContainBlocks,
              let document = try? AttributedString(markdown: source, options: .init(interpretedSyntax: .full)) else {
            return nil
        }

        var blocks: [Self] = []
        var seenListItems: Set<Int> = []
        for (intent, range) in document.runs[\.presentationIntent] {
            guard let components = intent?.components, let kind = components.first?.kind else { return nil }

            let style: Style
            switch kind {
            case .paragraph: style = .paragraph
            case .header(let level): style = .heading(level: level)
            case .codeBlock: style = .code
            case .thematicBreak: style = .divider
            default:
                // Keep the original message for unsupported structures such as tables.
                return nil
            }

            let ancestorKinds = components.dropFirst().map(\.kind)
            var item: ListItem?
            if let index = components.firstIndex(where: {
                if case .listItem = $0.kind { return true }
                return false
            }), case .listItem(let ordinal) = components[index].kind {
                let context = components[components.index(after: index)...]
                let parentList = context.first {
                    $0.kind == .orderedList || $0.kind == .unorderedList
                }
                let depth = context.filter {
                    $0.kind == .orderedList || $0.kind == .unorderedList
                }.count
                item = .init(marker: parentList?.kind == .orderedList ? "\(ordinal)." : "•",
                             depth: max(0, depth - 1),
                             showsMarker: seenListItems.insert(components[index].identity).inserted)
            }

            blocks.append(.init(style: style, text: AttributedString(document[range]),
                                isQuote: ancestorKinds.contains(.blockQuote), listItem: item))
        }

        // Preserve readable text when the reply contains only decorative separators.
        guard blocks.contains(where: { $0.style != .divider }) else { return nil }
        return blocks.contains { $0.style != .paragraph || $0.isQuote || $0.listItem != nil } ? blocks : nil
    }
}
