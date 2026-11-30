# AgentRoom visual language

AgentRoom is a room for conversations with distinct people and agents. macOS Messages is a reference for comfortable navigation, text size and native window behavior. AgentRoom's identity comes from the portraits and the way long Agent replies read.

The sidebar stays quiet, the selected conversation becomes a white inset surface, and provider portraits carry their original colors. WeChat informs the narrow left rail: the owner's portrait anchors the top, navigation stays in the middle, and settings sit at the bottom. Search, an independent filter disclosure and the plus action share one flexible toolbar without a redundant screen heading. The list and reading pane have soft outer corners.

The native window places its system traffic lights in a shallow, uninterrupted top strip, leaving the rounded panes and owner portrait below. Navigation selection uses a soft surface and accent ink without a leading marker.

All conversations use the same row layout with a portrait, name, time, and latest-message preview when available. Pinned rows stay at the top in the saved order. Other rows follow most recent activity. The contact header sits in the chat toolbar.

Agent replies use rounded gray chat bubbles, with Grok as the reference for the neutral incoming surface. Direct chats, group chats and streaming replies share the same bubble treatment. They have no repeated identity, timestamp, model label or document link. The owner's messages use a deep slate-blue bubble with white text and the same even radius. Group portraits align with the beginning of their reply. Failure, incomplete delivery and approvals remain explicit. Preparing, thinking, replying and saving use a single compact status row. Streaming replies keep the status and any stop action close to the text.

| Token | Light | Role |
| --- | --- | --- |
| Reading surface | `#ffffff` | Opaque conversation background |
| Agent message | `#f2f2f2` | Neutral incoming chat bubble |
| Sidebar | `#f3f5f7` | Quiet navigation material |
| Ink | `#27343e` | Main text and identity |
| Secondary ink | `#5d6b77` | Supporting text |
| Action | `#35627b` | Links, selection and focus |
| Owner message | `#294f68` | Separates the owner's input from Agent text |

Matrix groups share the Matrix chat bubble and composer styles. Incoming group messages put the sender above the bubble and the timestamp below it. Expanding a group sender byline reveals the full Matrix ID, including on replies attributed to an Agent. The group Agent dialog uses a compact, scrollable list with a separate identity and action for each offer.

Use the system SF/PingFang stack. Body text is 15 px with 1.85 line height; restrained headings and paragraph space support longer Markdown replies. Portrait shape scales with size. Avoid gradients, ornamental dividers and repeated labels. Empty states use one plain symbol and useful next actions.

Dark mode uses blue-gray surfaces with light ink and neutral `#343434` Agent bubbles, retaining the same reading hierarchy. Keyboard focus, narrow navigation, reduced motion, increased contrast and persistent test-mode identification remain part of the design.
