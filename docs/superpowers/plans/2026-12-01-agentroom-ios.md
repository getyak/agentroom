# AgentRoom iPhone Implementation Plan

> Agentic workers can implement the independent SwiftUI and server slices in parallel. Integrate and verify each boundary in the current worktree.

**Goal** Deliver an iPhone messenger that signs in to the existing AgentRoom account, talks to friends and owned Agents, shares Agents, and handles decisions on the source workspace.

**Architecture** SwiftUI provides the iPhone interface. The existing Friends service remains authoritative for accounts and its conversations. An opt-in companion endpoint on the source Mac grants scoped access to its existing Agent conversations and decisions. Matrix supplies encrypted conversations where the device can verify their identity and restore keys.

**Tech Stack** iOS 27 SDK, SwiftUI, Keychain, URLSession, VisionKit, Node, SQLite.

## Constraints and review focus

- Release uses real services. A separate, explicit UI test launch can use synthetic state.
- Keep the private desktop IPC and workspace routes private. Companion authentication needs both the owner account and an enrolled device.
- Never replay an uncertain execution with a new client ID. Reject stale approval versions at the source.
- Preserve the existing conversation ID and owner account across devices. Keep legacy Friends rooms on their original transport.
- QR handling validates the invitation domain and type, previews it, and asks before submitting.
- Push, hosted Matrix and app signing require independent configuration and end-to-end checks.

## Task 1 · Source workspace companion

- [x] Add an explicit companion service in `apps/personal/server/mobile-companion.mjs` and focused contract tests. Exercise missing/invalid session, source access scope, stable thread identity, idempotent send and stale approval.
- [x] Wire the service at the lifetime of the existing personal worker. Reuse the same Messenger and Decisions instances. Expose typed state/read/open/send/readback/decide routes with minimal projections.
- [x] Document opt-in transport, device enrollment and source authorization. Exercise one isolated workspace over real HTTP.

## Task 2 · Account and transport

- [x] Implement Friends email challenge and verification with the existing native client identity handshake. Persist credentials in Keychain scoped to the service. Reuse the existing Friends profile, relationship, message and invite APIs.
- [x] Bind the mobile catalog and connection to the signed-in account. Keep source permissions and credentials scoped to each device. Connect the mobile state to the live routes.
- [x] Keep Matrix and Friends transport separate. The signed iOS 27.2 test verifies an independent Matrix device login, restoration from an existing key backup and a standard Megolm room round trip against a JavaScript SDK peer.
- [ ] Add and validate iPhone device SAS and the AgentRoom encrypted contact receipt. Run the existing-account workflow against both real Macs.

## Task 3 · SwiftUI messenger

- [x] Add Xcode project and native SwiftUI shell in `apps/ios` using system tabs, toolbars, semantics and Dynamic Type.
- [x] Implement chat list/detail, Agent directory/detail and share controls, approvals and camera/typed friend invite flow against the observable store.
- [ ] Exercise empty, loading, offline, expired and denied states. Verify standard and dark appearance on iOS 27.

## Task 4 · Sharing, notifications and systems acceptance

- [x] Connect the existing public Agent Card and approved friend-call workflow. Keep private history on the source.
- [x] Connect mobile notification permissions, opaque notification IDs and source-backed deep links. Verify current decisions after opening.
- [x] Complete the isolated iOS 27.2 native journey for sign-in, QR invitation decoding, reciprocal Friends messages, group and group Agent, workspace pairing, original Agent thread continuity, sharing and approval. The signed XCUITest and the expanded 63-test service suite passed.
- [ ] Run the production-account acceptance and confirm APNs, native Matrix and TestFlight distribution.
