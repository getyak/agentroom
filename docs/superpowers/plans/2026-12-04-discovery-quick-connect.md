# Discovery and Quick Connect Implementation Plan

> **For agentic workers:** Use the executing-plans or subagent-driven-development workflow. The approved design is the Dec 4 discovery and quick-connect conversation.

**Goal.** Let people find an Agent, open a conversation, or connect a service without first learning a protocol or leaving the task they are doing.

**Architecture.** The discovery screen reuses local contacts, existing chats, account connectors, and device sharing. The server reads connection metadata before saving and binds confirmation to the previewed route. The chat composer offers MCP access scoped to the current conversation through the existing access policy.

## Discovery and search

- [ ] Write deterministic search and input tests for multilingual skill aliases, long skill lists, matching-skill display, origins, credentials, and device invitations.
- [ ] Add the compass navigation route and responsive overview with ready local and device Agents, a single search and paste field, public cards, and progressive settings.
- [ ] Exercise both fresh and existing local contact flows through the original chat entry point. Recover the discovery query after chat and after a closed preview.

## Preview and confirmation

- [ ] Test that A2A and MCP previews perform only metadata discovery, keep the store untouched, distinguish required extensions, and do not reconnect a known route as a new identity.
- [ ] Reuse the existing A2A/MCP save path with a preview precondition. Attach device invitations through the existing authenticated node flow and preserve entered addresses after errors.
- [ ] Show repair actions based on actual discovery results. Keep private tokens out of visible query, catalogs, and diagnostics. Reveal payment and compatibility conditions before a task can be sent.

## Tools within a chat

- [ ] Test per-chat access changes against other thread assignments and default grants.
- [ ] Add the tool action near the composer. Preview or select a connection, confirm scope for the current conversation, preserve the draft, then restore the composer focus.

## Acceptance and review

- [ ] Browser Eval against the real workspace UI and isolated A2A/MCP/remote fixtures. Assert input/confirmation counts, search results, identity reuse, draft retention, and recoverable failures.
- [ ] Verify desktop bridge exposure, typecheck, host tests and the supported browser layout. Document coverage, actual service metadata checks, and any live-task or platform limits.
- [ ] Push the verified branch, request independent review, fix confirmed P0/P1 issues, and merge only after the latest head meets repository gates.
