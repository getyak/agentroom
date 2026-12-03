import Foundation

@main
struct RoomAgentMarkdownTest {
    static func main() {
        let markdown = """
        # Release **notes**

        A regular paragraph with [a link](https://example.com).

        1. First
           - Nested
           - Also nested

           A second paragraph for the first item.
        2. Second

        > Watch this

        ```sh
          git status
          git log
        ```

        ---
        """
        guard let blocks = RoomAgentMarkdownBlock.parse(markdown) else { preconditionFailure("Expected structured Markdown") }
        precondition(blocks.count == 10)
        precondition(blocks[0].style == .heading(level: 1))
        precondition(String(blocks[0].text.characters) == "Release notes")
        precondition(blocks[0].text.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
        precondition(blocks[1].text.runs.contains { $0.link?.host == "example.com" })
        precondition(blocks[2].listItem == .init(marker: "1.", depth: 0, showsMarker: true))
        precondition(blocks[3].listItem == .init(marker: "•", depth: 1, showsMarker: true))
        precondition(blocks[4].listItem == .init(marker: "•", depth: 1, showsMarker: true))
        precondition(blocks[5].listItem == .init(marker: "1.", depth: 0, showsMarker: false))
        precondition(blocks[6].listItem == .init(marker: "2.", depth: 0, showsMarker: true))
        precondition(blocks[7].isQuote)
        precondition(blocks[8].style == .code)
        precondition(String(blocks[8].text.characters) == "  git status\n  git log\n")
        precondition(blocks[9].style == .divider)
        precondition(RoomAgentMarkdownBlock.parse("Hello **world**.\nStill inline.") == nil)
        precondition(RoomAgentMarkdownBlock.parse("Use a - separator.") == nil)
        precondition(RoomAgentMarkdownBlock.parse("---") == nil)
        precondition(RoomAgentMarkdownBlock.parse("  1. First")?.first?.listItem?.marker == "1.")
        precondition(RoomAgentMarkdownBlock.parse("| A | B |\n|---|---|\n| c | d |") == nil)
        print("Agent Markdown blocks, preserved inline formatting, and original-text fallback passed.")
    }
}
