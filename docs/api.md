# Pile In API contracts

## Agent-callable chat tools (GET-542)

The private, per-run tool catalog includes `list_contacts`, `list_rooms`, `get_room_members`, `read_messages`, `search_messages`, `create_room`, `add_room_member`, `send_message` and `send_direct_message`. Their exact JSON schemas live in `apps/personal/server/chat-tools.mjs`. Local Codex/Claude/Pi use the existing ToolSessions transport. Scheduled, onboarding, device-request and artifact-work runs cannot initiate chat tools; valid inherited read dependencies can still be used in scheduled replies.

Directory results contain public identities only, without instructions, bindings, credentials or message text. For adopted Agents in an owner DM or a conversation containing only the owner and adopted Agents, `list_rooms` discovers every owner-member group, including unjoined and published groups; other private DMs remain excluded. Mixed human, guest, legacy or unadopted audiences retain jointly visible room discovery. `get_room_members` uses the same directory scope. ACP channels that cannot invoke chat tools receive a lightweight `groupDirectory` in eligible ordinary chat context. It includes names, member counts and access flags, with a 16,000-byte entry budget and explicit `totalGroups` / `complete`; an incomplete projection must not be described as the whole directory. Tool-capable Codex/Claude/Pi/A2A channels discover groups through the paginated tools without an automatic directory payload. Both tools report `joined` and `canReadMessages`; listing a group never grants membership, message access or write authority. `list_rooms` supports `query`, `limit` (1–50, default 50) and `after`; follow `nextAfter` until null to enumerate the full directory. Directory-only provenance is marked separately and can propagate among the owner and adopted Agents; expanding to other audiences still requires joint scope or exact owner-approved forwarding, and ownership, membership, binding and adoption changes are rechecked. Message/history reads require the caller and the source conversation's entire accepted audience to share the target room and each message. All current membership epochs and join boundaries apply. Current-chat reads stop at the accepted owner input; later follow-ups are excluded. Pages are limited to 50 messages and 24,000 characters, with `truncated` and `nextBefore` indicators. Read dependencies propagate through messages/reactions, creation cards, approved work and MCP requests and are rechecked before use/publication.

Write tools return `{status:"pending_approval",decisionId,notice}`. They create `kind:"chat_action"` decisions in the source conversation without changing its run's dispatch state. Owner `POST /api/decisions/:id` uses the existing `{choice,version,clientId}` contract. Approval atomically rechecks source/target identities, membership and target version, applies the exact operation and saves `result:{status,threadId,title,messageId,deliveryState,scope,agentsWoken}`. Rejection changes no room or message. Replays return the original result. Completed chat decisions remain separate from A2A/MCP dispatch and survive recovery while the source model is running.

Groups explicitly include the owner and requesting Agent. Invitations add adopted Agents with post-join history boundaries. Messages are saved as the requesting Agent, never as the owner, without automatically waking other Agents. `send_direct_message` uses a dedicated owner-visible Agent collaboration room; it does not read or reuse the owner's private DM with the recipient. Human remote delivery remains unavailable. An owner-approved exact text copy carries a specific forwarding grant; it does not grant access to other source history. Artifact-derived text additionally requires existing artifact sharing for the target audience.

For local Codex, Claude Code and Pi runs in ordinary personal chats, `send_message` and `send_direct_message` accept optional `attachmentIds` from the accepted input message. Use the source attachment IDs from the run context, not media-storage IDs or filesystem paths. Both tools accept text, attachments, or both. Optional `files:[{name,text}]` supplies generated UTF-8 files with at most 16,000 characters each. In a combined message, existing attachments are shown in the selected order followed by generated files. The same per-message bounds apply to human and Agent binary attachments: up to five, totalling 20 MiB. The approval shows the source, target, filenames, media types, sizes and digest prefixes. It includes the exact contents of generated files. File proposals containing credentials known to the local vault are rejected, and generated content is checked again at approval. The approved operation checks the source file identity and both chat scopes again. It copies the selected files and stores generated files under new IDs bound to the destination message. It saves those files, the message and its receipt in one transaction. An absent or changed source aborts the whole send. The destination is an ordinary local workspace chat. Shared, federated and published guest sessions do not use this attachment operation. There is no automatic Agent dispatch from the resulting message.

In an ordinary personal direct or group chat, tool-capable local Agents can use `reply_with_files` with `{files:[{name,text}]}` to stage up to five generated UTF-8 files with the `.md`, `.csv`, `.json` or `.txt` extension for the same reply. Each file has a 16,000-character limit. The tool returns `status: "staged"`, and the files become downloadable only when the text reply and its attachments commit together. The existing chat audience and publication checks apply, and this tool cannot choose another destination.

A2A/native-service chats receive `agentroomTools:{tools,protocol}` and bounded `toolResults` in their request. A provider may return only `{"action":"tool_call","name":"list_contacts","arguments":{},"callId":"stable-id"}` to request one host-mediated round. At most eight rounds are allowed. A write result is an approval request, not execution. Remote calls receive no local tool bearer token or callback endpoint. Each continuation persists a distinct `dispatchMessageId`, original task receipt and result transcript. Unknown delivery is reconciled against that exact round, never resent. Completed-but-unsent continuations can resume after restart. Result history is capped at 40,000 characters; requests exceeding the existing native 100,000-character limit are rejected before dispatch.

## Saving a friend's Agent reply to a local project

The caller can preview and include one local UTF-8 `.txt` or `.md` checklist in the direct request. The visible filename and text are sent in the existing approved request body. The question, checklist and formatting together fit the existing 2,000-character limit. The Agent owner can see the text when deciding a pending request. Encrypted Matrix room attachments continue to use their existing separate transport.

A completed reply in a verified direct Matrix Agent conversation can be saved from the caller's desktop. The caller first registers the folder through the local project's native directory chooser while signed into their Matrix account. Previous read-only registrations can be reselected to authorize saving. The caller then chooses one of their registered folders from the result action. The renderer supplies only the request and Agent identifiers. The private desktop command pins the caller account, the verified source device, and the received text digest. The caller's utility saves a new Markdown file and verifies its contents before publishing a local receipt. Repeating the same operation returns that receipt if the file is still intact. A changed destination, a foreign workspace, or a conflicting file requires review. Agent project tools retain their read-only scope.

## Nango and chat-scoped MCP tools (GET-538)

| Route | Owner input / result |
| --- | --- |
| `GET /api/mcp/access` | `{connections:[{id,name,quickAddress,quickBinding,access}],contacts:[{id,name,localAgentId}],threads:[{id,title,kind,memberIds,quickAttach}]}`. Quick attach displays the same service path without a query string. The opaque binding represents the current connection identity. No conversation bodies or credentials are included. |
| `POST /api/mcp/access/:connectionId` | `{version,enabled,contactIds,threadIds,threadContactIds?,toolNames,clientId?}` → versioned access setting; new connections start disabled |
| `POST /api/mcp/access/:connectionId/agent/:contactId` | `{version,action,clientId?}` → versioned access setting. `default-allow` and `default-deny` change the selected Agent's default assignment. `revoke` also removes its conversation-specific assignments. |
| `POST /api/mcp/access/:connectionId/thread/:threadId` | `{version,contactIds,quickBinding,clientId?}` → versioned access setting. The binding must still match the reviewed connection. Adds an explicit scope for the selected local Agents in the private conversation and preserves approvals in other chats. If enabling the connection would also restore access in other chats or Matrix, returns 409. Each tool call still requires its own approval. |
| `POST /api/integrations/nango` | `{baseUrl?,apiKey,integrationId,connectionId,toolNames?,clientId?}` → public MCP connection with `nango:{integrationId,expiresAt}` |
| `GET /api/integrations/nango/recovery` | Sanitized interrupted-session, revocation and local credential-cleanup status; no credentials |
| `POST /api/integrations/nango/recovery/:id/retire` | `{clientId?}` → retire a locally owned recovery record after checking Nango; no remote request; active operations cannot be retired |
| `POST /api/integrations/nango/:id/renew` | `{clientId?}` → replacement scoped session on the same local connection ID; credentials rotate, older approvals lose validity |

Access requires the enabled connection, selected conversation, and an allowed local contact. `contactIds` supplies the default agents for the selected conversations; `threadContactIds[threadId]` replaces that list only in one conversation. An empty override allows no agents. Tool names are exact matches; an empty `toolNames` list permits the connection's discovered tools. Settings are visibility and request scopes, never permission to execute without a Decision. Version/identity/membership are checked again in the dispatch transaction. Thread overrides may only name local agents in that conversation. Lists are bounded. Connection-wide edits invalidate older requests conservatively. An Agent-specific edit invalidates the selected Agent's tool catalog and pending requests on that connection. Other Agents keep their existing revisions.

Codex, Claude Code and Pi receive the two private broker tools `mcp_search({query?,connectionId?,connectionCursor?})` and `mcp_request({connectionId,catalogFingerprint,toolName,arguments,verification?})`. The server owns their thread/run/contact identity. Discovery saves actual catalog evidence; a model-supplied hash is insufficient. Results are limited to 20 tools / 128 KB, with `truncated`, service pagination through `nextConnectionCursor`, and an invitation to narrow the query. Parent completion releases full discovery catalogs; only the selected tool contracts remain on accepted requests. Complete provider catalogs are limited to 1000 tools, 20 continuation cursors and 2 MB; repeating cursors and incomplete catalogs fail explicitly.

`mcp_request` creates a distinct attributed MCP run on the same accepted message and returns `{runId,state:"approval_required",executed:false,message}`. Up to ten requests per parent run are allowed. The durable idempotency key binds the original parent and tool call ID. The existing Decision preview, claim, Attempt, response and optional readback perform the eventual action; the result appears as the requesting Agent's message in the original conversation. Normal parent completion preserves requests; explicitly cancelling the parent cancels unclaimed children. It does not automatically restart a model after a tool result or broadcast to all agents. Unknown external results remain unreplayed after restart.

Nango uses the documented Agent Sessions API: `POST /sessions`, exactly one pinned integration/connection, 1h expiration, optional tool allowlist, search/execute enabled, proxy and dynamic connection creation disabled. Administrator keys and session tokens use separate vault bindings. All returned MCP URLs must remain on the configured API origin and match the returned session ID. This requires a Nango environment supporting Agent Sessions; an existing scoped MCP URL/token can also use generic connection setup. Renewal is explicit. A failed/uncertain creation retains its original request identity; after checking the original operation in Nango, the owner may explicitly start a new request. No automatic retry or session rotation happens behind a pending approval. A durable staging journal owns credentials before remote creation; restart can attach a verified candidate to its recovery metadata without a network call. Interrupted renewal preserves the original connection; unresolved creation remains visible for reconciliation. Local rotation success and pending old-session revocation are committed atomically, so a crash during remote revocation cannot erase the successful rotation receipt. Unconfirmed disconnects also retain recovery records across restart. Explicit local retirement releases the final unshared administrator credential without retrying any remote operation. Deletion locally revokes access and reports remote session revocation separately; an in-flight call is not undone.

Grok/Muse/Dots/Cue and A2A agents keep their provider-owned tools; Pile In does not forward these local capabilities or credentials to them. These routes use the same fixed desktop IPC whitelist as existing personal APIs.

Personal bootstrap `workspace.guideContactId` identifies the built-in guide used by the sidebar when that contact exists. `workspace.guide` is null for existing profiles without a guide, otherwise `{contactId, threadId, agentId, providerName, reason, executionVerified:false}`. First-use bootstrap creates one persistent 阿屋 Roo DM using existing contact/thread storage; refresh never runs a model. Guide DMs include a bounded accepted host/config/contact snapshot in their execution context. Existing contact, connection and onboarding routes perform adoption and approvals; no generic filesystem or installer capability is exposed.

## Workspace onboarding and native test profiles

- `GET /api/bootstrap` includes `workspace: {onboardingCompleted, displayName}` and conversation summaries. `GET /api/bootstrap?discover=0` reads saved data immediately after onboarding is complete. `GET /api/contacts` refreshes assistant discovery separately. First use still prepares the workspace guide before returning.
- `POST /api/workspace/onboarding`: `{action:"complete", name, clientId}` saves a trimmed 1–80 character owner name and completion marker atomically; `{action:"restart", clientId}` reopens onboarding without clearing other data. Unknown fields/actions are rejected.
- `GET /api/workspace/status`: `{blockingRuns}` counts queued, active, approval-pending, unknown and unresolved runs, plus unresolved creation proposals, capability requests, collaboration work and unknown owner file operations.
- `agentstudio:personal:test-workspace` is a trusted personal-document-only native IPC action, with exactly `enter|reset|leave`. Preload exposes readonly `testMode` and `testWorkspace(action)`. No paths or commands are accepted. No HTTP profile-reset capability is exposed. The private utility message freezes writes/scheduling and checks existing work before confirmed shutdown and relaunch.

See [test-mode boundaries](personal/testing.md).

## Coauthored artifact capabilities

### Personal materials library

The owner workspace exposes fixed POST routes under `/api/library/materials`. Committed personal chat files and explicit reports keep their original storage and source message. Workspace artifacts use a single row with their current committed version. Legacy committed files are backfilled. Ordinary Agent reply copies and unsent drafts stay outside the index.

| Route | Request and result |
| --- | --- |
| `/search` | `{query?,scope?,threadId?,kind?,after?,before?,limit?,offset?}` returns `{items,threads,total,hasMore}`. The start is inclusive and the end is exclusive. Search matches metadata and a bounded UTF-8 prefix. |
| `/open` | `{id}` returns the `item` together with its attachment, report, or artifact and revision identifiers after verifying access to the source. |
| `/favorite` | `{id,favorite}` returns the persisted personal star. |
| `/promote` | `{id}` imports a supported UTF-8 source as a private document and returns `{artifactId,revisionId}`. Repeated requests for the same source return its existing work. |

An owner can include `expectedThreadVersion` when sharing a fixed revision for Agent handoff. The target must be an ordinary owner chat, and its version must still match the audience shown in the form. An already shared equivalent link is reused.

For an Agent handoff, include `handoffAgent:{id,version}` with that share to approve the selected local Agent and contact version. The resulting chat draft submits `artifactHandoff:{artifactId,revisionId,agentId}` on the normal message route. The owner host checks the fixed share and Agent again before accepting the message and dispatches the selected Agent. An obsolete share or Agent returns a conflict and leaves the draft available to revise.

These personal owner routes are allowlisted in native IPC. Agents use scoped native tools instead of these owner routes.

| Method | Path | Body / result |
| --- | --- | --- |
| GET | `/api/library/artifacts` | Workspace artifact metadata; stable `aw_…` IDs |
| GET | `/api/library/artifacts/:id` | Artifact, chronological committed revisions, contributions, group links, private work/permissions and owner operations. Document revisions include `documentPresentation: {entryPath, paths}` |
| POST | `/api/library/artifacts/:id/files` | `{revisionId, path?}`; verified UTF-8 files and hashes, never arbitrary filesystem paths |
| POST | `/api/library/artifacts/:id/preview` | `{revisionId}`; opaque, expiring, checked revision capability |
| GET | `/api/library/previews/:opaqueId` | Exact file mapping; only available in the owning utility lifetime |
| GET | `/api/library/previews/:opaqueId/files/:fileId` | Verified single file and host MIME type |
| POST | `/api/library/artifacts/:id/share` | `{threadId, revisionId, paths, follow:false, clientId}`; snapshot current audience; `{threadId,revoke:true,expectedVersion,clientId}` withdraws a link |
| POST | `/api/library/artifacts/:id/change` | `{action,expectedVersion,clientId,…}`; `edit` adds `path,text,expectedHash`, `set-entry` adds the document `path`, `restore/accept` add `revisionId`, plus `import-local/archive/unarchive`; `reconcile-owner` requires `operationId,confirmedReviewed:true` to abandon an unconfirmed receipt after review |
| POST | `/api/library/artifacts/:id/resolve-local` | `{action:"preserve-and-update",clientId}`; retain local backup before adopting head |
| GET | `/api/threads/:id/creation` | Audience-safe proposals, fixed work/request status, authorized links and up to 100 indexed tool receipts; no private work free text |
| POST | `/api/creation-proposals/:id/decision` | `{version,choice:"approve|reject",clientId}`; approve requires `ready`; reject accepts `ready` or `needs_input` without starting work |
| POST | `/api/creation-proposals/:id/change` | `{version,goal,tasks?,paths?,dependencies?,clientId}`; edits own roles and regenerates canonical version |
| GET | `/api/capability-requests/:id` | Owner-only precise scope, purpose and recipients |
| GET | `/api/collaborations/:id` | Owner-only work, step details, handoffs and attempts |
| POST | `/api/capability-requests/:id/revoke` | `{version,clientId}`; revoke extra work grant and stop dependent work |
| POST | `/api/capability-requests/:id/decision` | `{version,choice:"approve|reject",clientId}`; precise extra scope, resume preserved step |
| POST | `/api/collaborations/:id/control` | `{action:"stop|retry|reconcile",stepId?,runId?,choice?,confirmedStopped?,clientId}`; unknown reconciliation requires exact latest step/run and confirmedStopped:true, then abandon or adopt_saved; no blind replay |

`GET /api/threads/:id` also includes the same `creation` metadata for cards. The original `/api/artifacts/:id` immutable Markdown routes retain their existing meaning.

Native `artifactAction({kind:"reveal|export",artifactId,revisionId?})` accepts only opaque IDs. Main computes the current folder itself or uses a native directory dialog to export verified revision files into a new directory; credentials and transcripts are excluded. The `agentroom-artifact:` handler maps only preview capability/file members, adds CSP sandbox and denies network capability. Main's hidden-window verdict uses a private parent/utility message and has no renderer HTTP/IPC verdict endpoint.

Discussion tools: `artifact_list/read`, `creation_propose/update`, `permission_request`, `collaboration_status`. `creation_update` can join another participant's existing draft by its current ID/version without restating the global artifact kind. Approved work also has `task_claim/delegate/yield`, `collaboration_message`, `artifact_write/submit/check` and `task_complete`. Every write includes the expected file SHA-256 (null for creation). Sessions bind trusted run/contact/backend/grant context, deduplicate call IDs, and revalidate cached reads after scope changes. Only a pre-execution unsupported-capability failure may retain the same backend's ordinary read-only chat path. See [full boundaries](personal/artifact-coauthoring.md).

## macOS update IPC

The trusted personal preload provides `update({kind: "state"})`, `update({kind: "apply", version})`, `update({kind: "postpone", version})`, and `onUpdate(listener)`. Snapshots contain the phase, installed version, optional target version, a manual-download flag and user-facing failure detail. Main selects and verifies the archive. A manual download reports `downloaded` after saving the verified ZIP to Downloads. Eligible installs continue through the native updater. The renderer supplies only a displayed version. The native menu triggers a manual check. No HTTP update endpoint is exposed.

## Default personal desktop IPC

The Mac app's default personal renderer calls `window.agentStudioPersonal`, exposed only by its dedicated preload. The shared source of types is `apps/personal/src/desktop-contract.ts`; desktop re-exports it in `src/shared/personal-api.ts`. The built renderer is a trusted local file, has no API HTTP connection permission, and cannot use the retained Matrix session/connector bridge.

```ts
type DesktopCommand = "new" | "search" | "settings"
type DesktopMethod = "GET" | "POST" | "DELETE"
type PersonalServiceId = "grokbot" | "muse" | "dots" | "cue"
type NativeIntegrationRequest =
  | {kind: "services"}
  | {kind: "connect"; serviceId: PersonalServiceId}
  | {kind: "progress" | "cancel"; flowId: string}
  | {kind: "choose"; flowId: string; choiceId: string}
  | {kind: "submit"; flowId: string; value: string}
  | {kind: "open" | "remove" | "reconnect"; instanceId: string}
  | {kind: "local-login"; agentId: "codex" | "claude"}
  | {kind: "local-login-status" | "local-login-cancel"; flowId: string}
type NativeIntegrationReply = {
  state: "catalog" | "waiting" | "choose" | "input" | "ready" | "failed" | "cancelled"
  flowId?: string; message?: string
  providers?: {id: PersonalServiceId; name: string; description: string}[]
  instances?: {id?: string; instanceId?: string; service?: PersonalServiceId;
    name: string; status?: string; canOpen?: boolean; connectionId?: string; avatarDataUrl?: string}[]
  connectionIds?: string[]
  actions?: {id: string; label: string}[]
  choices?: {id: string; label: string}[]
  label?: string; secret?: boolean; error?: string
  link?: {label: string; url: string}
}
interface PersonalDesktopBridge {
  readonly platform: string
  readonly version: string
  request(input: {path: string; method: DesktopMethod; body?: unknown}):
    Promise<{status: number; body: unknown}>
  onChanged(listener: () => void): () => void
  onCommand(listener: (command: DesktopCommand) => void): () => void
  saveArtifact(id: string): Promise<{
    cancelled: boolean; fileName?: string; path?: string; sha256?: string
  }>
  artifactAction?(input: {kind:"reveal"|"export";artifactId:string;revisionId?:string}): Promise<{cancelled:boolean;path?:string}>
  copyPlayInvitation?(input: {roomId:string;local:boolean}): Promise<void>
  restart(): Promise<void>
  nativeIntegration?(request: NativeIntegrationRequest): Promise<NativeIntegrationReply>
}
```

Native `services` catalog instances may include `avatarDataUrl`, a main-generated PNG data URL (at most 512,000 image bytes, 256 px maximum side). Provider photo URLs, authentication and filesystem paths are never returned. An unavailable avatar is omitted. This is presentation metadata, separate from contact configuration and model context; see [Grok Bot avatars](personal/grok-bot-avatars.md).

`request` accepts only the following fixed paths; IDs are opaque, without URL syntax. Queries, arbitrary URLs/headers, file paths and shell commands are rejected. POST requires a JSON object of at most 2 MB; GET/DELETE accept no body.

| Method | Paths |
| --- | --- |
| GET | `/api/health`, `/api/bootstrap`, `/api/contacts`, `/api/contact-labels`, `/api/contacts/:id`, `/api/contacts/:id/control`, `/api/host/discovery`, `/api/approvals`, `/api/integrations`, `/api/connections`, `/api/memories`, `/api/threads/:id`, `/api/artifacts/:id`, `/api/connections/:id/tools` |
| POST | `/api/contacts`, `/api/contact-labels`, `/api/contacts/:id`, `/api/contacts/:id/control`, `/api/contacts/:id/run`, `/api/chats`, `/api/chats/:id`, `/api/threads`, `/api/connections`, `/api/memories`, `/api/integrations/refresh`, `/api/integrations/preview`, `/api/integrations/connect`, `/api/integrations/local/codex`, `/api/integrations/local/claude`, `/api/nodes/preview`, `/api/nodes/connect`, `/api/nodes/:id/check`, `/api/threads/:id/messages`, `/api/threads/:id/read`, `/api/threads/:id/retry`, `/api/threads/:id/reconcile`, `/api/threads/:id/cancel`, `/api/decisions/:id` |
| DELETE | `/api/connections/:id`, `/api/memories/:id` |

Main forwards to its own utility's random loopback port after validating the sender document and ownership handshake. There is no renderer route for SSE or artifact download: `onChanged` invalidates the UI snapshot, and `saveArtifact` uses a native dialog plus byte/hash readback. Runtime restart does not replay POST requests. `GET /api/health` includes the build reference, backend/UI hashes and desktop runtime versions.

Personal JSON uses **camelCase**, independently of the Matrix `/v1` contract below. `POST /api/threads` and `POST /api/threads/:id/messages` accept `{text,clientId,mode?,localAgentId?,connectionId?,attachments?,memoryIds?,action?}` and return the full thread. `localAgentId` accepts `codex` or `claude`; when omitted, the server snapshots the saved local selection (default `codex`) into the accepted run. `mode: "codex"` remains the compatibility name for automatic local routing and can use either adapter. Changing the default does not change an accepted run. `clientId` identifies an immutable request: same route/key/body returns its accepted receipt, even if a selected memory or completed connection was later removed; changed content returns 409. New requests validate current dependencies. Decisions require `{choice,version,clientId}`. Followups are durable sequential runs with context ending at their own message ID. Unknown execution blocks replay and later runs; an unconfirmed CLI stop also blocks new work using that same local assistant across threads.

### Personal contacts and messaging

In a personal group, an explicit handoff such as `@资料 Agent 找三个方案，@预算 Agent 算费用，最后由我的 Agent 汇总` queues ordered assignments for the named Agents. Mention handles are authoritative, and a display name must identify one Agent in the group. The final assignee must be named to use comma-separated mentions as steps. Each step starts after the preceding replies are available to it. Ambiguous assignments require a unique mention before any of the steps are accepted.

Configured [Friends service](personal/friends.md#接口) requests use the fixed `GET /api/friends` and `POST /api/friends` endpoints. The desktop proxy exposes the dedicated `POST /api/friends/direct-image` route for explicit picture sends and reads. The proxy checks the active local account before forwarding and again before delivering a response. See the [Friends image contract](personal/friends.md#好友私信图片) and the [live updates and friend group contract](personal/friends.md#实时投递和好友群). Existing local human contacts keep using the local address book and thread APIs below.

The default personal homepage is an IM. Its contacts and conversations live in the same profile database as existing tasks; no Matrix data is imported. All mutations below require `clientId` (same body replays the accepted response, changed body returns 409).

| Route | Contract |
| --- | --- |
| `GET /api/contacts` | `{contacts}`; refreshes bounded local discovery and projects saved connections; preserves user-edited identity fields |
| `GET /api/contacts/:id` | One contact, including configured persona, backend binding, capability and login status; not proof of provider identity |
| `POST /api/contacts` | `{clientId,kind:"agent"\|"human",name,handle,description?,instructions?,color?,icon?,configuration?,binding?}`; returns contact. Agent binding is `{type:"local",localAgentId}` or `{type:"connection",connectionId}`; human contacts are local-only |
| `POST /api/contacts/:id` | Same identity fields plus current `version`; updates increment version, stale writes return 409. Discovered contacts retain their backend |
| `POST /api/chats` | `{clientId,kind:"direct"\|"group",memberIds,title?}`; adds `self`. A direct chat reuses the peer's existing conversation. New groups require a title and at least two distinct other contacts (three members including `self`); otherwise 400 `group_min_members`. Creation never runs a model |
| `POST /api/chats/:id` | Group only: `{clientId,version,title?,memberIds?,responsePolicies?:{[contactId]:"auto"\|"mention"\|"always"\|"manual"}}`; maximum 30 supplied members. New members receive only post-join material |

For compatibility, group create/update still accepts legacy `groupAvatar` metadata; the current UI always renders member portraits and offers no custom-portrait controls. Ordinary UI edits omit this field to preserve stored metadata. Accepted legacy values are: `null` for the illustrated default, `{kind:"preset",icon,color}` for a motif/color, or `{kind:"image",dataUrl}` for a local picture. Motifs are `room`, `spark`, `code`, `compass`, `leaf`, `coffee`; colors are `teal`, `blue`, `violet`, `orange`, `rose`. The server accepts only a structurally bounded square PNG data URL (≤256×256, ≤96 KiB decoded), rejects remote/SVG URLs and unknown fields, and preserves an omitted value during edits. The group metadata is returned in full threads and bootstrap summaries. Direct chats cannot accept group avatars. The existing version check and idempotency apply; changing/resetting a portrait does not alter member visibility, messages, pending decisions or accepted execution inputs. Legacy stored pictures contain no source image metadata.
| `POST /api/threads/:id/messages` | For chat threads: `{clientId,text,attachments?,memoryIds?,replyTo?}`. Server selects bound agents; caller cannot redirect via `mode`, `connectionId` or `action`. Stores one user message and zero or more runs |
| `GET /api/approvals` | `{approvals,collaboration}`; decisions pending first, with original `threadId`, `threadTitle`, accepted contact identity (or the linked provider contact for standalone cards), and public `source:{label,name,connectionId,botId,requestText,threadKind}`. Bot IDs come only from the owned native source; request text comes only from the decision's run/message binding. Missing records return null fields. Choices still use `/api/decisions/:id` with current version and a separate idempotent request |

The personal workspace's `GET /api/threads/:id` can include `localTextSendClientIds` for messages committed through that thread's Messenger endpoint. Each ID corresponds to a user message in the returned timeline. The renderer uses the IDs to reconcile pending messages with committed history. The receipt index is written in the same transaction as the message and is kept separate from stored message bodies. Older messages can omit receipts.

`collaboration` lists pending and resolved group creation proposals and owner capability-review summaries by conversation. Proposal cards include stored creation and decision timestamps if available. A resolved proposal whose sources are no longer visible carries `contentRestricted:true` and a redacted card with its decision state. Capability summaries include request ID, requester, state, and known dates. The original proposal and capability endpoints enforce version and audience checks. Local Friends response commands from the inbox include `expectedProfileCode`; the proxy compares it with its current identity and does not forward the field. Matrix approval commands bind to the account that presented them. Reject and withdraw additionally check the relevant invitation state in the Matrix runtime. See [approval source boundaries](personal/approval-center.md).

Native Matrix `status` also returns resolved inbound Agent calls in `agentApprovals` for the current Matrix owner. A resolved call carries the stored approval decision `{action:"allow"|"deny", decidedAt, duration?, workspaceFiles?}` and its independent call state. The authorized file references contain paths and revisions. The decision remains visible in the local owner's history after execution or channel closure. Calls that reused a grant have no separate approval decision.

Friends `card-inbox` includes the current visitor request's message creation time `requestedAt` and stored choice `decision` when available. An ended explicit allow can return `status:"expired"` while the record remains visible to the same card owner and device under existing retention.

The native `owner-agent-activity` command binds to the calling Matrix account and source device. With no session identifier it returns sharing, grant and conversation summaries. With a conversation identifier and optional before cursor it returns a page of shared message text and replies accepted by the Matrix server for delivery. The native `agent-share-one` command applies a versioned change for one Agent in a verified friend channel.

Contacts have unique 2–32 character lowercase handles (`[a-z][a-z0-9_-]{1,31}`), an identity version and `availability` (`ready|configuration_required|unsupported|not_installed|login_required|disconnected|local_only|self`). Names are at most 80 characters, descriptions 300, persona instructions 3000. Discovered contacts retain the complete provider label as `sourceName` and its naming policy as `nameSource:"provider"|"custom"`. Provider labels use a short heading where available, otherwise a service label plus six stable identifier characters; automatic names occupy at most 28 display units (ASCII one, other graphemes two). Saving an explicit name pins it as custom. Legacy edited or ambiguous names are preserved. Discovery increments the identity version when it changes the visible name, without rewriting accepted snapshots. This version discovers Codex, Claude Code, Pi, Gemini CLI and OpenCode; Codex, Claude and Pi have executable local adapters. A connection removed later remains a visibly disconnected contact rather than silently rebinding it.

Private address-book labels use `GET /api/contact-labels` and `POST /api/contact-labels`. Both return `{revision,labels:[{id,name}],assignments:{[target]:labelIds}}`. Mutations accept `{action:"assign",target,name}`, `{action:"unassign",target,labelId}`, `{action:"rename",labelId,name}` or `{action:"delete",labelId}`, without `clientId`. Assigning a normalized name reuses its ID. Deleting removes the label and all its assignments atomically. The target is a JSON-encoded identity tuple scoped to the local profile or the active Matrix or Friends identity. Labels remain in the personal workspace database and are excluded from shared profiles and messages.

Private agents respond directly. Groups default to `auto`: available members receive owner messages, and local agents independently return a validated reply, reaction or silence decision based on persona, conversation and explicit `@handle`/reply attention. Silence and reactions complete without a text message or document artifact; malformed output remains a failure. Explicit `mention`, `always` and `manual` policies remain available, with `@all` for executable members; paused members never auto-respond. Agent replies never enqueue agents. Unavailable or uncertain broadcast members are skipped with `message.skippedContacts`; a direct or explicit unavailable target returns 409 before accepting the message. Per-agent lanes let other members continue while one awaits approval or reconciliation; a new addressed message invalidates only that agent's old previews. The same run keeps its accepted persona, participants, visibility boundary and backend on retry. Accepted A2A contact chat sends the filtered conversation/identity payload directly, without a decision or approval card; ordinary remote replies use the same plain reply presentation as local agents. A private endpoint/credential snapshot is captured at acceptance and preserved on retry; a changed binding blocks dispatch. Existing pending decisions, legacy task forwarding and MCP tool calls retain exact approvals. MCP planning uses the same filtered context. Joining does not grant earlier history or other conversations. Prompt boundaries do not override the CLI's actual configured plugin permissions.

In an unpublished local group, the owner's leading single `@handle` or reply to an Agent addresses that member. A clear follow-up can reuse the previous reply when one Agent answered the preceding turn. Explicit multi-stage owner assignments select enabled local Agents and return the original message with durable runs containing `groupTask:{instruction,step,total,prerequisiteRunIds}`. A run with prerequisites waits for its prior runs to complete with visible text. A missing prerequisite result or an ineligible assignee blocks the run. Use the original run for receipt reconciliation. A fresh owner message is required for another execution of a blocked assignment.

IM reading uses one durable queue with up to three independent invocations by default. Each conversation/agent retains order; accepted A2A/MCP endpoints share conservative active session lanes. Pending approval does not occupy a worker slot. A contact chat cannot submit across unknown work on the same accepted endpoint (including legacy work), and legacy submissions cannot cross contact-chat uncertainty. Independently approved legacy task-to-task behavior remains compatible. Original-task read-only reconciliation may cross historical unknown barriers but still holds the active session lane. Legacy dynamic routing and approved artifact creation steps retain exclusive execution. Endpoint ownership comes from private accepted transport snapshots, not later connection edits.

`GET /api/im/settings` returns `{version,allowSilence}` (default true); `POST /api/im/settings` takes `{version,allowSilence,clientId}`. `POST /api/chats` and `POST /api/chats/:id` accept optional `allowSilence:boolean|null` (null inherits IM settings). Each accepted contact run freezes `imPolicy`; `always` requires a response. Auto local groups require `{action:"reply",text}`, `{action:"reaction",emoji}`, or `{action:"silence",reason}`. Ordinary direct/explicit local replies and remote chat remain Markdown compatible; contact chat may use supported reaction/silence envelopes. Silence disabled rejects a silence envelope instead of fabricating a reply. Failures never become silence.

`POST /api/threads/:id/reactions {messageId,emoji,active,clientId}` adds/removes only the owner's reaction and is idempotent. Supported emoji are `👍 ❤️ 😂 🎉 🤔 👀 ✅`. Agent reaction output targets only its run's input message, deduplicates by actor/emoji and preserves identity/run/audience records. Reactions carry source dependencies through later readers; final publication rechecks artifact authorization and membership epoch. They do not wake agents.

At dispatch each contact run records `inputReceipt:{state:"supplied",messageIds,suppliedAt}` for its exact visible context. Valid completion changes it to `acknowledged` with `acknowledgedAt`; startup, transport acceptance, errors and cancellation do not acknowledge reading. The receipt records supplied context and a valid response, not semantic understanding. Dispatch may include already published peers answering the same input without waiting for unfinished peers. Later owner messages, pre-join material, other chats and excluded audiences remain invisible. Membership epochs prevent old output from reaching a removed/rejoined member.

Local address-book contacts and the messages in their local conversations stay on this Mac. `deliveryState:"local_only"` is not remote delivery. Existing task threads continue in the same IM shell through their original `/api/threads/:id/messages` endpoint. Old `?workspace=tasks&thread=:id` links open that same shell. Their old draft keys are retained as backups; the renderer reconstructs original unconfirmed requests without changing their clientId, fingerprint, memory snapshot or create/message route.

### Local contact adoption

`POST /api/contacts/local` accepts exactly `{agentIds,clientId}` and returns `{contacts}` (200). Select 1–5 entries from `codex|claude|pi`; duplicates coalesce. The server forces current local discovery, validates the entire selection as installed and supported, then atomically adopts the stable `agent_<id>` contacts. Login or model configuration can remain incomplete and is reported in availability. No model, login, installation, global-default change or message send occurs. Same request key/body replays its receipt; changed body returns 409. Unknown fields return 400; unavailable installation/support returns 409. The existing fixed contact POST IPC route allows this capability.

`GET /api/contacts` remains the complete contact/backend inventory for editors and compatibility. Newly discovered local contacts have `added:false` until selected; ordinary address books and member pickers omit those candidates. Existing records without this flag retain visibility (`added:true` on sync), including unavailable contacts and prior chats. Explicitly opening a direct chat adopts its selected candidate. Roles keep separate IDs and can reuse an unadopted backend. Discovery never overwrites user names, instructions or model preferences.

The shared Agent card reads `agentInfo:{model,provider,thinking,source,checkedAt,quota}` for local assistants, enrolled nodes and direct A2A services. These are next-message configuration or dated service observations, not execution proof. Missing fields remain unknown. Offline observations retain their original timestamps. MCP cards describe the explicit local chat backend; tool-service quotas are not inferred.

`quota` contains `status:available|unavailable`, optional provider, source, checkedAt, reason, up to eight `windows:[{remainingPercent,windowMinutes,resetsAt}]` and optional `credits:{unlimited,balance}`. Percentages, windows, resets and credits come only from a service response; zero remaining is a valid value. Unknown, unsupported, failed reads and provider-managed quotas have distinct descriptions. No currency, price, account identity or inference entitlement is inferred. Fixed models from a different provider do not inherit the default provider quota.

`POST /api/contacts/:id/info {}` explicitly rereads that contact and returns its public contact projection. Nonempty bodies are rejected. Concurrent reads of one contact coalesce. Local metadata uses bounded discovery; Codex quota has a 60-second cache, bypassed by explicit card refresh, and uses only app-server `initialize`, `initialized`, `account/read` and `account/rateLimits/read`, with no thread, prompt, tool invocation or provider change. Codex quota is queried only for the default OpenAI provider and detected login. Other adapters report unsupported unless they supply usage metadata. Node reads refresh the authenticated directory; direct A2A reads the original same-origin card and requires the endpoint and connection credential binding to remain unchanged. Failed remote reads preserve previous observations; the UI offers retry and does not reset their timestamps.

The local contact projection may include `agentOrigin:local|remote-device|friend|service` and `localCodexAccount:{plan,historyAvailable}` for a local OpenAI Codex binding. `GET /api/contacts/:id/usage` reads that account through the bounded local Codex CLI, rejecting responses after a binding change. It returns `{checkedAt,days:[{date,tokens}]}` with service-reported totals for the last seven UTC dates, including today. Missing days remain absent. The UI fetches history on expansion. Guest cards and device directories receive neither the account summary nor history.

Node manifests and direct A2A cards may include optional `agentInfo` using the shape above. This is a Pile In metadata extension, not a requirement of the A2A standard. Projection rejects malformed values and excludes raw account IDs, tokens, headers and provider payloads. Both source and receiving Pile In must support the extension to show remote configuration; old peers remain compatible with unknown fields. No new execution capability follows from advertising metadata.

### Personal discovery and quick connections

| Route | Request / response |
| --- | --- |
| `GET /api/integrations` | `{checkedAt,agents,selectedLocalAgentId,presets,ccSwitch}`; fixed Codex/Claude/Pi/Gemini/OpenCode discovery, Codex/Claude/Pi executable adapters |
| `POST /api/integrations/refresh` | `{}` → same response after forced discovery; concurrent discovery coalesces |
| `POST /api/integrations/local/:id` | `{}`, `id` only `codex`, `claude` or `pi` → `{selectedLocalAgentId}`; requires installed, supported and auth `configured`, otherwise 409 |
| `POST /api/integrations/local/pi/identity` | `{}` → explicit bounded preview `{instructions,sources,truncated}` from only Pi global `SYSTEM.md` / `APPEND_SYSTEM.md`; no arbitrary paths or automatic import |
| `POST /api/integrations/preview` | `{url,token?}` → `{type,name,url,description?,skills:[{name,description?}],routing?:{protocolBinding,protocolVersion,tenant?},requiresAuth,paymentDeclared,connectionId?,previewKey}` (200) |
| `POST /api/integrations/connect` | `{url,token?,previewKey,clientId?}`, `{presetId,clientId?}`, or legacy `{url,token?,clientId?,expectedType?,name?}` → public connection (201) |

Each discovery agent contains `{id,name,installed,version,auth:{status,method?},execution:{supported,reason?},setupUrl,loginCommandId,profile,quota}`. Profile projects only model/provider/thinking metadata, catalog-supported effort levels and a public version; never API headers or credentials. Auth status is `configured|required|unknown|unsupported`; it does not prove account ownership, quota or network validity. Raw probe output, executable paths and credentials are not returned. Presets contain `{id,name,description,account,connectionId|null}` and use the fixed DeepWiki `https://mcp.deepwiki.com/mcp` and Exa `https://mcp.exa.ai/mcp` endpoints. Adding them initializes MCP and lists tools, without calling a tool. The preset request does not accept a nonempty URL or token override.

A custom URL tries a bounded same-origin Agent Card before MCP initialization/tool discovery. A card is metadata, not account proof or an executed task. Cross-origin advertised endpoints are rejected. Remote URLs require HTTPS; HTTP is allowed only on loopback, and credentials/query/fragment in URLs are rejected. `token` is optional: omit it or use `""` for no Bearer; explicit JSON `null`, whitespace, controls, non-ASCII or strings outside 8–8000 characters return 400. Existing advanced `POST /api/connections` remains available. Connection creation with the same optional `clientId` replays its accepted receipt; changed input returns 409. Concurrent identical quick-connect requests share discovery; a saved receipt is replayed before new remote probing. Discovery refresh and selecting the default do not require a `clientId`.

Preview reads Agent Card metadata or performs MCP initialization and `tools/list` with credentials held in memory. Its display URL is the resolved endpoint. Confirmation submits the original input URL and the same token. The five-minute preview key binds the request to the detected protocol, endpoint, A2A binding/version/tenant or MCP version, and displayed authentication/payment status. Confirmation verifies the A2A route before making authenticated requests to derived endpoints. It rechecks other reviewed values before saving and returns `integration_preview_changed` (409) for an invalid, expired, or changed preview. A previously saved endpoint with the same protocol and credential returns its `connectionId`. Confirming an existing MCP connection preserves its current session and approvals.

Discovery challenges return `integration_auth_required` or `integration_auth_rejected` (401) and `integration_payment_required` (402). An Agent Card with mandatory authentication must offer a supported HTTP Bearer alternative. OAuth-only, API-key-only, combined mandatory schemes, and undefined schemes return `unsupported_a2a_auth`. A public Agent Card can advertise authentication without challenging metadata requests. Reading it cannot prove a token authorizes Agent tasks. An optional x402 extension or declared paid tier sets `paymentDeclared`. An unsupported mandatory A2A extension or binding returns its own error. An explicit Agent Card URL with missing metadata returns `agent_card_unavailable`. Preview and confirmation perform zero Agent tasks, MCP tool calls, or payments. [A2A security requirements](https://a2a-protocol.org/v1.0.1/specification/) · [x402 A2A extension](https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.1/spec.md) · [A2A Registry payment declarations](https://www.a2a-registry.org/resources/guide/payment)

### Fixed native connection actions

`nativeIntegration` is a separate trusted-top-frame IPC capability, not an HTTP endpoint. It rejects extra fields and unknown actions; flow/choice/instance identifiers are bounded opaque strings. `submit.value` is a bounded string, not a command or URL to execute. Main owns personal-service sessions, registers A2A connections with its own backend, and reports ready only after registration. `reconnect` re-registers the named existing native instance; it does not mint a new account or blindly resend a task. `open` requires `canOpen`; `remove` preserves instances with active or unresolved work. A cancel racing with completed login can return ready and tell the user to disconnect the established instance instead.

Native catalog/progress/ready replies contain safe identifiers and labels, not saved service credentials, A2A tokens or A2A endpoint URLs. A user may explicitly submit a new key through a transient password input; it crosses the fixed IPC once and is not part of UI recovery storage or model context. Ordinary public connection records still expose their configured URL without a token. Native `local-login` runs only the fixed vendor login for Codex/Claude; status/cancel target its owned flow, and login completion is followed by fresh discovery, not an account-ownership claim. Auxiliary web clients do not gain this native capability. Lifecycle, isolation and nonreplay details are in [the connector contract](connectors.md#personal-workspace-native-services).

Public connections expose `auth:{type:"none"|"bearer",configured,identityVerified:false}`. Approval identity is `{label,authentication,identityVerified:false}`; the label is not account proof. For a native loopback connection, the UI names the personal Agent and says it connects through this Mac, keeping the full URL in technical details. Its local Bearer authenticates the adapter, not independent ownership of the provider account. A private credential/version binding prevents an old decision from changing identity. Tokens and private references are never public records or model inputs. Data belongs to the selected local personal workspace, without importing Matrix auth. See the [backend API, routing, vault and receipt contract](../apps/personal/server/README.md) for complete request shapes and verification scope. The auxiliary web service uses these `/api` endpoints directly with loopback checks; it is not the native renderer transport.

## Retained Matrix REST API (v1)

The remaining contract applies to `AGENTSTUDIO_WORKSPACE=matrix` and the Expo client.

Base URL: `AGENTSTUDIO_SERVER_URL`, for example `http://127.0.0.1:18090`. All bodies are JSON. Timestamps are RFC 3339 UTC strings. IDs are opaque strings.

## Conventions

- Auth header: `Authorization: Bearer <access_token>`. Every `/v1/*` route requires it except `/v1/auth/*`, `/v1/networks`, `/v1/health` and `/v1/dev/*`.
- Errors use one shape: `{"error": {"code": "snake_case", "message": "Human text"}}`. Codes and statuses:

  | Status | Code |
  |---|---|
  | 400 | `bad_request` |
  | 401 | `unauthenticated` |
  | 403 | `forbidden` |
  | 404 | `not_found` |
  | 409 | `version_conflict` |
  | 410 | `expired` |
  | 422 | `invalid_code` |
  | 429 | `rate_limited` |
  | 502 | `upstream_error` |

- Optimistic concurrency: mutating approvals and tasks requires the current `version`. A stale version returns 409 with the current object in `error.current`.
- Idempotency: a repeated `idempotency_key` for the same user and route returns the original result.
- CORS: the API allows the origins in `AGENTSTUDIO_ALLOWED_ORIGINS` (comma list). Dev mode also allows `http://127.0.0.1:*`, `http://localhost:*` and `null`. The desktop renderer may run from `file://`.
- `/_matrix/*` is reverse-proxied to Synapse unchanged. Clients pass `matrix.homeserver_url` (= base URL) to matrix-js-sdk.

## Health and dev

- `GET /v1/health` returns `{"ok": true, "synapse": true, "bridges": {"demo": true, "agentstudio-agents": true}}`.
- `GET /v1/dev/outbox?email=<email>` returns `{"messages": [{"to", "subject", "code", "sent_at"}]}`, newest first. It exists only when `AGENTSTUDIO_DEV=1`. E2e reads sign-in codes from it.

## Auth

The flow is email code sign-in. Codes are 6 digits, valid for 10 minutes, and stored hashed. A new code is allowed after 30 seconds.

- `POST /v1/auth/email/start {email}` returns 204. In dev mode the mail goes to the dev outbox and to the log.
- `POST /v1/auth/email/verify {email, code, device_name}` returns a `Session`. On a user's first sign-in the API creates the user and its Matrix account.
- `POST /v1/auth/local {device_name}` returns a `Session` for the person on this Mac, without an email code. Only in local mode (`AGENTSTUDIO_LOCAL=1`, which `GET /v1/health` reports as `local: true`), and only for requests from the same machine that no proxy forwarded. The account is always `you@agentstudio.local`.
- `POST /v1/auth/refresh {refresh_token}` returns a `Session`. The refresh token rotates; reusing an old one revokes the session.
- `POST /v1/auth/logout` returns 204. It revokes the session and logs out the Matrix device.
- `GET /v1/me` returns `{"user": User}`.

```ts
type User = { id: string; email: string; matrix_user_id: string; created_at: string }
type Session = {
  session_id: string
  access_token: string          // short-lived, 15 min
  access_expires_at: string
  refresh_token: string         // 60 days; clients keep it in secure storage
  user: User
  matrix: { homeserver_url: string; user_id: string; device_id: string; access_token: string }
}
```

The Matrix account is `@u_<user id>:agentstudio.local`. The API logs in to Synapse with `org.matrix.login.jwt`, signed with `SYNAPSE_JWT_SECRET`, `sub` = localpart. Synapse auto-registers the user and gives each session its own device.

## Networks and connections

Connections are proxied to mautrix bridgev2 provisioning (`/_matrix/provision/v3/...`, shared secret, `user_id` = the caller's Matrix ID). The API adds a `connection_id` and stores connections.

- `GET /v1/networks` returns `{"networks": [Network]}`.
- `GET /v1/connections` returns `{"connections": [Connection]}`.
- `POST /v1/connections/{network}/logins {flow_id}` returns `{"process_id", "step": LoginStep}`.
- `POST /v1/connections/logins/{process_id}/steps/{step_id} {"fields"?: {id: value}, "cookies"?: {id: value}}` returns `{"step": LoginStep}`.
- `POST /v1/connections/logins/{process_id}/steps/{step_id}/wait` returns `{"step": LoginStep}`. This is a long poll for `display_and_wait`, up to 60 s. On timeout it returns the unchanged step; the client polls again.
- `DELETE /v1/connections/{connection_id}` returns 204. It logs out the bridge login and marks the connection removed. Agents on the connection are paused.

```ts
type Network = {
  id: string                    // "demo" | "agentstudio-agents" | "whatsapp" | ...
  name: string                  // "Demo", "Agents", "WhatsApp"
  kind: "chat" | "agent"
  bot_mxid: string
  available: boolean            // bridge reachable
  flows: { id: string; name: string; description: string }[]
}
type Connection = {
  id: string                    // "<network>:<user_login_id>"
  network: string
  remote_name: string           // e.g. "Demo account", "Concierge"
  state: "connecting" | "connected" | "bad_credentials" | "transient_disconnect" | "logged_out"
  state_message?: string
  created_at: string; updated_at: string
}
type LoginStep = {                // mirrors bridgev2 LoginStep, plus AgentRoom's connection_id
  type: "user_input" | "display_and_wait" | "cookies" | "complete"
  step_id: string
  instructions?: string
  user_input?: { fields: { type: "username" | "phone_number" | "email" | "password" | "2fa_code" | "token" | "url" | "domain" | "select"; id: string; name: string; description?: string; default_value?: string; options?: string[] }[] }
  display_and_wait?: { type: "qr" | "emoji" | "code" | "nothing"; data?: string }
  cookies?: { url: string; user_agent?: string; fields: { id: string; required: boolean }[]; extract_js?: string }
  complete?: { user_login_id: string; connection_id: string }
}
```

## Agents

An agent is a contact backed by the `agentstudio-agents` bridge, one agent per connection. The bridge registers agents through the internal API.

- `GET /v1/agents` returns `{"agents": [Agent]}`.
- `PUT /v1/agents/{agent_id}/consent {ask_without_preview: boolean}` returns `Agent`. The setting is per user; "don't ask again" sets it to true.

```ts
type Agent = {
  id: string                    // "<connection_id>"
  connection_id: string
  name: string; description?: string; avatar_url?: string
  room_id: string | null        // the DM room with the agent ghost
  capabilities: ("chat" | "ask" | "approvals")[]
  status: "idle" | "working" | "offline"; status_text?: string
  pending_approvals: number
  consent: { ask_without_preview: boolean }
}
```

## Approvals

- `GET /v1/approvals?state=pending|all` returns `{"approvals": [Approval]}`, newest first. The default is `pending`.
- `GET /v1/approvals/{id}` returns `Approval`.
- `POST /v1/approvals/{id}/decision {choice, version, idempotency_key}` returns `Approval`. It sets state `decided`, delivery `queued`, then delivers to the bridge synchronously (5 s timeout). Delivery ends as `delivered` or `failed`. A decision after `expires_at` returns 410.

```ts
type Approval = {
  id: string; version: number
  agent_id: string; agent_name: string
  room_id: string | null; event_id: string | null   // the card message in the agent room
  title: string                 // "Book the 6pm flight to Toronto for $412?"
  summary?: string
  details: { label: string; value: string }[]
  choices: { key: string; label: string; category: "approve" | "deny" }[]
  state: "pending" | "decided" | "expired" | "cancelled"
  decision: { choice: string; decided_at: string } | null
  delivery_state: "queued" | "delivered" | "failed" | null
  expires_at: string | null
  created_at: string; updated_at: string
}
```

## Tasks ("Ask an agent")

The client creates the task, then sends the ask message into the agent's room. The message has content key `com.agentstudio.ask` with `task_id`; see `docs/matrix-events.md`. The bridge forwards the ask to the agent. Draft replies come back as a `com.agentstudio.drafts` message, and the bridge marks the task `answered`.

- `POST /v1/tasks {agent_id, idempotency_key, request_text, origin, title?}` returns `Task` with state `pending`. `title` is the anchor message text (the API keeps its first line, 80 chars max); without it the title comes from `request_text`.
- `GET /v1/tasks?state=open|all` returns `{"tasks": [Task]}`. `open` means `pending` + `answered`.
- `POST /v1/tasks/{id}/sent {version, draft_index}` returns `Task` with state `done`. The user sent a draft back to the origin chat.
- `POST /v1/tasks/{id}/cancel {version}` returns `Task` with state `cancelled`.

```ts
type Task = {
  id: string; version: number
  agent_id: string; agent_name: string
  state: "pending" | "answered" | "done" | "cancelled" | "failed"
  title: string                 // first line of the anchor message, 80 chars max
  request_text: string
  origin: { room_id: string; network: string; chat_name: string; anchor_event_id: string }
  answer: { event_id: string; drafts: { text: string }[] } | null
  sent_draft_index: number | null
  created_at: string; updated_at: string
}
```

## Internal API (bridges only)

Internal routes authenticate with `Authorization: Bearer <AGENTSTUDIO_INTERNAL_SECRET>` and are never exposed through CORS.

- `POST /internal/v1/bridge-state` receives bridgev2 `status_endpoint` posts (BridgeState JSON, which includes `user_id`, `remote_id`, `remote_name`, `state_event`). The API upserts the connection state. Exception to the internal secret: bridgev2 authenticates this call with its appservice `as_token`, so the API accepts any configured bridge `as_token` here.
- `PUT /internal/v1/agents {owner_mxid, connection_id, name, description?, avatar_url?, capabilities, room_id?}` upserts an agent and returns `Agent`.
- `PATCH /internal/v1/agents/{agent_id} {status?, status_text?, room_id?}` returns `Agent`.
- `POST /internal/v1/approvals {owner_mxid, agent_id, external_id, title, summary?, details, choices, expires_at?, room_id?, event_id?}` returns `Approval`. It is idempotent on (agent_id, external_id).
- `PATCH /internal/v1/approvals/{id} {room_id?, event_id?, state?: "cancelled"}` returns `Approval`.
- `POST /internal/v1/tasks/{id}/answer {event_id, drafts}` returns `Task` with state `answered`.
- `POST /internal/v1/tasks/{id}/fail {reason}` returns `Task` with state `failed`.

The API calls the agents bridge with the same internal secret:

- `POST {AGENTS_BRIDGE_URL}/agentstudio/internal/v1/approval-decisions {approval_id, agent_id, external_id, choice}` returns 200 when delivered to the agent.

## Security notes (v0.1)

- Access tokens are HMAC-SHA256 JWTs (`AGENTSTUDIO_TOKEN_SECRET`). Refresh tokens and email codes are stored only as SHA-256 hashes.
- Matrix tokens are minted per session. Logging out deletes the Matrix device.
- Agent tokens and bridge credentials live in the bridge databases. Message bodies and tokens are never logged.

### Live local conversations (GET-485)

Contact `configuration` is `{modelMode:"follow"|"fixed",provider?,model?,thinking:"follow"|supportedLevel}`; fixed models require provider and model. Only documented scalar fields are accepted. `icon` is one of `auto|spark|code|research|write|compass|brain|person`. Public contacts expose `profile`, the resolved next-message `execution`, or `configurationError` with `configuration_required`. Discovery rereads saved defaults; explicit refresh also refreshes the available catalog. Pi terminal-only model changes must be saved as startup defaults or selected independently on the contact.

Codex follows the configured CLI model or the default advertised by its model catalog. Its `thinking:"follow"` uses the shallowest advertised effort for the selected model, with `low` when model capabilities are unavailable. When the built-in provider has no configured model or catalog result, the CLI chooses its default at execution. Explicit per-contact selections apply to future messages; queued or running messages retain their accepted execution snapshots.

Accepted local contact and scratch runs freeze `executionSnapshot:{agentId,provider,model,thinking,modelPolicy,thinkingPolicy,configurationVersion}`; retry preserves it. Updating settings affects subsequent acceptance, never a queued invocation. Existing legacy runs without a snapshot retain compatibility behavior. No model/provider fallback is added. Pi compares the final response model/provider against the requested selection.

`run.progress:{phase,text,updatedAt}` contains credential-redacted visible answer text and a coarse phase in direct conversations, throttled to at most ten writes per second. Groups expose phases until final audience/provenance checks pass. It contains no private reasoning or tool parameters. SSE/IPC invalidation asks clients to reload facts. Partial text is not an artifact; only a successful final protocol result and settled process create a completed document. Cancellation/failure preserve unfinished text and precise run state. Causal context includes completed predecessor replies arriving after the follow-up was accepted, while still excluding future questions, post-join hidden content and other recipients.

### Local agent onboarding

| Method | Contract |
| --- | --- |
| `GET /api/agent-onboarding/context` | Bounded projection of role/group cards, recent group-owner messages and explicit memories; excludes DMs, credentials and other projects |
| `GET /api/agent-onboarding` | Latest 20 durable preparation jobs |
| `POST /api/agent-onboarding` | `{clientId,agentId,configuration?,goal?,includeRecentMessages?,includeMemories?}`; 202 queues an immutable context/model snapshot in the existing worker |
| `GET /api/agent-onboarding/:id` | Progress, probe result, accepted model, source references, inferred habits and role suggestions |
| `POST /api/agent-onboarding/:id/adopt` | `{clientId,suggestionId}`; creates exactly one contact per suggestion, pinned to the tested model. Does not add group membership |
| `POST /api/agent-onboarding/:id/cancel` | `{clientId}`; cancels this preparation only |

Preparation performs an actual random-challenge model probe before analysis, with no provider fallback. States: queued, probing, analyzing, completed, failed, cancelled, interrupted. Installation/auth detection is not probe evidence. Source text is untrusted; habit inferences require supplied message/memory sources. Roles cite supplied sources and optional existing groups. Analysis never writes contacts; explicit adoption is transactional and idempotent. Sources are capped at 48,000 characters plus bounded handles and metadata, with at most 30 role cards, 20 groups, 5 owner-message snippets of 600 characters per group and 20 memories of 600 characters. DMs/attachments are excluded. Hidden `purpose:agent_onboarding` threads reuse the existing queue and do not appear in the ordinary chat list; interrupted preparation is preserved without automatically retrying the provider.

### Desktop Agent working directory

The fixed desktop `chooseExecutionProject()` IPC opens the native directory picker. Main registers the chosen path through the active utility's private owner-bound channel and returns its project ID. The renderer sends no path. This registration is specific to local execution and does not update the Roo project preference.

`GET /api/contacts/:id/working-directory` and `GET /api/threads/:id/working-directory` return `{selection,effectiveProject,projects}`. Their corresponding POSTs accept `{clientId,selection}`. A registered project ID picks a directory, `null` selects the app-managed directory and thread-only `"inherit"` follows the Agent default. These preferences apply to eligible desktop Agent contacts and ordinary owner private chats.

The desktop sends an explicit `workingProjectId` with the message when a project is selected. Acceptance checks it against the available choice and stores the project ID and local binding on the run. A stale choice is rejected before message acceptance. Retries carry the original binding. The worker checks the registered directory identity before proceeding and stages attachments under its own data directory. Project selection uses the adapter's existing execution permissions. Managed ACP sessions scope reuse to the project, and local CLI runs with a selected directory use the chat's authorized context for that execution. Scheduled and shared flows keep their existing directory behavior.

### Ordinary Agent chat attachments

For an existing private workspace chat, `POST /api/threads/:id/attachments` stages `{uploadId?,name,mime,data}`, where `data` is base64 and the decoded attachment limit is 20 MiB. The response and thread snapshots return a descriptor without bytes. Submit an attachment as `{mediaId}` in the regular message request. The owner may read the bytes from `GET /api/threads/:id/attachments/:mediaId` or discard an unsent draft with `DELETE` at the same path. A draft is bound to its chat and is consumed in the same transaction as the message. The existing exact-request retry returns the original receipt.

For this turn, local Agents receive read-only copies in their own execution directory. The local chat tool `read_message_attachment` can read bounded bytes from this message by source ID. Codex and Pi receive native images, Claude receives images and PDFs, and ACP can receive supported image and audio blocks. File-capable direct A2A connections receive file parts. Ordinary owner direct A2A chats send only this turn’s inline text files, up to 8 KiB each and 16 KiB combined, with a 24 KiB serialized source limit. Legacy text-only integrations return an explicit compatibility error. Later turns receive attachment metadata from visible history. Public groups and legacy task routes continue to accept text sources.

### Matrix chat attachments

The personal desktop accepts `media-send` with `roomId`, `transactionId` and `media:{kind,name,mime,bytes,duration?}`. `bytes` is an ArrayBuffer up to 20 MiB. Media actions require the expected Matrix account and device. The Matrix runtime applies the joined encrypted-room send policy, uploads AES-CTR ciphertext without its original filename, then publishes an encrypted `m.image`, `m.audio` or `m.file` event with a Matrix v2 file descriptor. A retry in the current session reuses the transaction and the upload once the homeserver has acknowledged it.

The timeline returns display metadata only. `media-preview` and `media-save` accept `roomId` and an event ID from the current encrypted timeline. The runtime fetches the event's MXC through the signed-in homeserver and verifies its SHA-256 digest before decryption. The homeserver must serve the download directly over the authenticated Matrix endpoint. The desktop provides image and audio previews as local blobs and saves files through the system save dialog.

### Matrix message reactions

Desktop Matrix IPC accepts `{action:"react",roomId,eventId,emoji,expectedAccount?}`. An emoji sets the signed-in account's reaction to an acknowledged, decrypted text or attachment event in the current room timeline. `emoji:null` removes that account's reactions to the event. The runtime uses the joined encrypted-room send policy, including acceptance for friend rooms, and derives every reaction ID it redacts from events authored by the current account. The palette is `👍 ❤️ 😂 🎉 🤔 👀 ✅`. A `timeline` or `react` snapshot can include `messages[].reactions[]` with `sender`, `senderName` and `emoji`.

### One-off Agent replies in Matrix private chats

`own-agent-ask` carries `roomId`, a selected local `agentId`, `text`, and a stable `transactionId`. The native host verifies the accepted encrypted DM and dispatches only after Matrix acknowledges the matching human send. By default the Agent receives the explicit question alone. When the sender opts in by setting `includeHistory: true` for this message, the trusted Matrix runtime supplies up to 40 decrypted text messages with a 24 KB combined budget and participant attribution. It uses the part of the retained timeline in which both current participants were joined, up to but excluding the triggering event. If the retained timeline cannot prove that boundary, the Agent receives the explicit question alone. The accepted context is sealed in the local workspace until execution completes. Codex, Claude, and Pi use the normal IM conversation input and the selected persona. This scope permits the current chat and disables file and tool access. Codex uses the isolation adapter's compatible file authentication and built-in provider.

The native host rechecks account, device, and membership before publishing the reply as encrypted `m.text` with `com.agentstudio.own_agent.v1` attribution. Plain text and incoming events cannot start an Agent. The local send ledger recovers an acknowledged original transaction and deduplicates the reply. Separate permanent Agent grants still use the existing directory and approval flows.

### Federated Agent directory

The source workspace owns a versioned selection for each accepted friend room and membership epoch. The owner action sends `{expectedVersion,selections:[{agentId,skillIds}]}` to the directory service. Empty selections clear the callable directory. Candidates come from adopted Agents with an approved shareable binding. The acceptance UI defaults to those candidates and leaves their skill approvals empty.

The Matrix friend profile receives a passive roster through the encrypted device channel after the friendship receipt and both memberships are confirmed. The receiving client checks the peer account's pinned master key and the current owner-signed device keys. A record carries an opaque source-local ID, name, portrait and one of `available`, `busy`, `waiting`, `offline`, `setup` or `unknown`. The roster lists adopted, visible Agents, including contacts without a conversation publication. A new roster replaces the older list from the same source device, including an empty roster. Status becomes `unknown` after ten minutes without refresh. The roster expires after thirty minutes. An explicit owner profile hide removes the Agent from discovery. The legacy name-only profile is sent on the same channel.

Owner directory updates may include `showAllFriendProfiles`. Setting it to `false` limits the passive roster to the room's selected Agents. Existing explicit per-friend selections keep that limit until the owner enables the complete roster. A request with only `expectedVersion` and `showAllFriendProfiles` updates visibility while preserving the conversation publications and grants.

The peer receives `{version:1,revision,cards}` with `agentId`, `publicationId`, `publicationVersion`, `name`, `avatar`, `capability` and last observed `availability`. The `friend-directory` frame omits skill names and identity/template data. Cross-signed peers may receive these fields in the original `directory` frame if the owner approves them. Group calls require cross-signing. Before a direct Agent call, the source resolves the publication against the current peer identity, room membership and Agent binding. The first call requires an owner decision. Removing a publication or changing its binding or privacy version prevents the old publication from granting access. An updated membership or source-device epoch starts with an empty directory.

Friends links created from the owner card store its name, description and appearance at creation. The owner can opt to include configured model, provider and thinking depth in a Desktop-created link. Existing links retain their saved profile. Authorized clients can request `nativePortrait: true` on `card-preview`, or fetch the same PNG for a currently visible directed invitation using `card-received-portrait {actorCode,cardId}`. The PNG is generated from the published avatar configuration.

### Owner Agent workspace

An adopted local Agent manages its own logical files in the owner workspace. `GET /api/contacts/:id/workspace` returns `{agentId,files}`. `POST` accepts `{clientId,path,text,expectedRevision}` and returns the saved `{path,text,revision,updatedAt}`. An absent file has revision `0`. A stale base returns 409. `GET /api/contacts/:id/workspace/soul` returns `{file}` with the current `SOUL.md` revision or `null` for the profile editor. The built-in guide supports this one optional file before backend binding and retains its built-in guide instructions. Paths identify documents in SQLite and accept the named root Markdown files and Markdown/text inside `memory`, `skills`, `tools`, `canvas`, `docs` and `blogs`.

At acceptance, an ordinary private owner direct run freezes the current `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md` and `MEMORY.md` revisions. `MEMORY.md` supplies up to the first 200 lines. Each file has a 12 KiB context budget. `GET /api/contacts/:id/workspace/index` returns `{files:[{path,revision,size}]}` for on-demand files. The same direct chat message API accepts `workspaceFiles:[{path,revision}]`. The `workspace_read` tool fetches those exact versions using its run-bound session. A nonempty `SOUL.md` revision takes precedence over legacy contact instructions on this route. An empty revision uses the basic contact persona. Shared guest conversations and groups have separate context boundaries.

`POST /api/contacts/:id/workspace/share-excerpt` accepts `{path,revision,start,end,text,actorCode,groupId,audienceVersion,clientId}` after the owner reviews the selected text and current Friends group members. The selection uses UTF-16 offsets and LF line endings from the saved `MEMORY.md` or `memory/` file. The initial submission verifies the latest saved revision and the exact selected text. The Friends service checks the reviewed audience from `group-view.shareAudience` atomically with message insertion. A matching retry can return `{groupId,messageId}` after a lost response or device restart. The renderer retains the pending request ID under an opaque hash of the exact approval so reopening the same selection and audience recovers the request.

`GET /api/contacts/:id/workspace/lifecycle` returns the initialization receipt and heartbeat policy. `POST /api/contacts/:id/workspace/bootstrap` with `{clientId}` queues one initialization using the saved `BOOTSTRAP.md`. Subsequent requests return that run's receipt. `POST /api/contacts/:id/workspace/heartbeat` accepts `{clientId,version,enabled,intervalMinutes}`. An enabled heartbeat queues the saved `HEARTBEAT.md` after each interval of 15–1440 minutes. It skips occupied slots, and disabling invalidates already queued heartbeat runs. Both task types run in the private owner direct chat using the restricted chat executor. Codex and Pi support these triggers when the app can verify their local account and runtime identity. A change in that identity stops dispatch and requires the owner to re-enable heartbeats. Ordinary goal schedules receive the accepted `SOUL.md` as persona instructions for local roles with that file and keep the remaining workspace files private.

`GET /api/contacts/:id/workspace/proposals` lists proposed persona edits for the owner. `POST /api/contacts/:id/workspace/proposals/:proposalId` accepts `{clientId,version,choice}` with `approve` or `reject`. Approval checks the proposal's base file revision before creating a new version. The internal transport entry requires a verified sender and a direct room resolved by the source host.

### Personal Agent goals and schedules

`GET /api/contacts/:id/control` returns the per-contact goal, version, schedule, truthful capability flags, next run, state, today's admitted/reserved run count and ten recent goal runs. Defaults are paused/empty goal and scheduling **off**, interval 60 minutes, daily 09:00 `Asia/Shanghai`, maximum four runs per local day. `POST` to the same route accepts `{clientId,version,goal:{text,status},scheduler:{enabled,mode,intervalMinutes,time,timeZone,maxRunsPerDay}}`. Goal status is `active|paused|completed`; schedule mode is `interval|daily|autonomous`. Intervals are 15–10080 minutes (autonomous 15–1440); daily time is HH:mm with an IANA timezone; maximum runs is an integer 1–24. Enabling requires an active nonempty goal and available backend. A stale version is 409; accepted requests have durable idempotent receipts.

`POST /api/contacts/:id/run` accepts `{clientId,version}` and returns 202 `{control,threadId,runId}`. It runs the saved active goal once even when scheduling is off, within the same daily budget and unresolved-work barriers. Goal runs are system-triggered messages in that contact's existing direct chat; they do not impersonate a new owner message, broadcast to groups or read other chats. Goal/persona/model/transport inputs are immutable snapshots. Newly accepted ordinary chat requests use the contact persona independently of the saved goal. A goal run carries the accepted goal in its task input.

One app-owned scheduler feeds the bounded worker registry and its conversation/session lanes. Owner messages take priority over waiting goal ticks. Each contact has at most one active goal run, missed slots coalesce and restart does not replay accepted submissions. A queued run reserves the day on which it actually starts, so a midnight wait cannot bypass the daily budget. Daily times skip nonexistent DST times and never use both repetitions of the same local time. Exit/sleep does not run an OS daemon. Pause/version changes invalidate unsent queued ticks; already submitted work remains visible. Unknown/failed/cancelled/malformed results stop automatic continuation. Receipt-bound read-only reconciliation remains available after pause; it never resubmits the message. Retry new goal work through current controls, not the historical run retry endpoint.

Only executable local Codex/Claude/Pi adapters support structured autonomous continuation. Their response must be exactly `{reply,goalStatus:"continue"|"completed"|"needs_input",nextRunMinutes,reason}`; continued delays are integer 15–1440 and other states require null. The renderer receives the validated visible reply; raw scheduling JSON is not streamed. A model cannot enable schedules, change a backend or increase limits. A2A contacts support fixed interval/daily messages using the saved connection identity; MCP tool calls and human contacts do not support goal scheduling.

`GET /api/host/discovery` projects coarse host facts, sampled installed/configured local adapters, safe existing-contact summaries (`readyContacts` separately from unverified `configuredContacts`) and 1–3 recommendations. It neither invokes a model nor installs or changes CLI configuration. Unknown memory pressure/disk/queue metrics remain unknown. Existing connected services open the existing contact; remote conversation isolation is not inferred. New roles reuse the established onboarding preview/adoption path. Raw MCP tools are excluded from chat recommendations. MCP contacts preserve their ID/history but require explicit `chatBackend:{type:"local",localAgentId}` for new messages; model options apply to that chosen planner, and actual MCP calls still require exact approval. Historical accepted runs retain their prior snapshots.

A Matrix friendship receipt binds the current participants' join events and the exact preceding invitation. If joined-only history makes the invitation event unreadable, the client can match the authenticated join's predecessor event ID, membership and sender. Missing or conflicting predecessor metadata leaves the invitation pending.

## Personal native approval inbox

The main-owned per-instance A2A endpoint supports authenticated `agentstudio/approvals/list` → `{approvals:[{id,revision,requestGeneration?,title,choices:[{key,label}],state,replyTo?,choiceLabel?,source?,originalAppOnly?,deliveryState?,responseRequestId?}]}` and `agentstudio/approvals/respond` with `{id,revision,choice,requestId}` → `{state:"accepted"|"unknown"|"stale"|"sending"}`. These operations are not arbitrary renderer HTTP routes. Native sources are registered through owner-bound main/utility IPC only. Card absence is not resolution; conflicting request ID payloads and changed cards are rejected. `requestGeneration` stays stable through observation/status changes; a new semantic generation cannot inherit an earlier answer receipt. A response may reach the provider even if its receipt is unknown, so it is never replayed automatically. Both main and utility reject responses to `originalAppOnly`, even when options are supplied.

`POST /api/decisions/:id` retains `{version,choice,clientId}`. For `kind:"provider_approval"`, choice must equal an opaque key on the current card; the same durable decision endpoint queues a single exact response. It does not reuse the outbound-send approve/reject meaning. Provider decisions expose `choiceLabel` and `providerSource:"original"|"agentroom"`; native permissions have no local response choices. `GET /api/approvals` includes independent cards with no run. Workspace switching and connection deletion also account for these pending/sending/unknown decisions.

The same Decisions module projects `/api/approvals` and thread decisions with `requestType`, `authority`, `capabilities` and separate `facts:{interaction,response,execution,verification,verificationScope,localArtifactVerification}`. Accepted provider answers always report execution `not_observed` and verification `not_provided`. A failed explicit readback stays failed even when its local evidence artifact was checksum-verified. A different actor cannot gain owner authority by adding fields to a request body.

For supported MCP requests only, `{choice:"approve",grantDuration:"conversation_exact",version,clientId}` explicitly creates an exact-operation grant in this conversation (one hour, at most ten operations including the first). The full tool arguments, optional listed readback, tool declarations, connection/account/session, contact and accepted audience must match. Each operation retains a distinct run/operation ID. Default or `grantDuration:"once"` authorizes one operation. Provider choices never create local grants. Views include `authorization:{kind,state,grantId,expiresAt,remaining,maxUses,scope}`. `{action:"revoke",version,clientId}` on an associated decision revokes future use; an operation already claimed may have reached the service. A durable transaction reserves usage and records Attempt before dispatch; unknown attempts are not replayed after restart.

Grok `waiting` native progress may include `link:{label,url}` and `expiresAt` for the original PKCE start page only. Its `open-login` choice reuses the same in-memory flow; `copy-login` copies main's stored URL only while that flow is active and within its deadline. Neither action accepts a URL or clipboard text from the renderer. The URL carries public challenge/uuid parameters; verifier, access/refresh tokens and intermediate authentication callbacks are excluded. The client wait deadline is separate from provider session expiry. Expired progress explicitly asks for a new connection; copied old links cannot authorize a replacement flow.

## Personal remote server nodes

`POST /api/nodes/preview` accepts `{url,token}` and reads the authenticated device manifest. It returns `{id,name,agents:[{id,name,availability}]}` without creating connections. The URL must be a Tailscale `.ts.net` HTTPS origin, literal Tailscale IPv4 HTTP origin, or loopback HTTP for isolated tests.

`POST /api/nodes/connect` accepts `{url,token,clientId?,expectedNodeId?,expectedAgentIds?,selectedAgentIds?}`. It validates same-origin endpoints and atomically creates A2A connections. Send the preview's device ID and full roster of agent IDs with a nonempty `selectedAgentIds` subset. The server checks the device identity and roster again and returns `node_preview_changed` (409) if they changed. The saved selection limits future discovery for that enrollment. Subsequent selections can add to it. Legacy enrollments without a selection retain automatic discovery.

The response contains `{node,connections}` without credentials. Repeated enrollment reuses stable connections. A new scoped desktop invitation can replace a credential for the same verified origin and node after old tasks finish or are reconciled. Other credential or node identity changes require re-enrollment. `POST /api/nodes/{nodeId}/check` accepts `{}` and updates timestamped availability. `GET /api/integrations` includes `nodes`. Individual agents use guarded connection deletion. These fixed routes are also available through desktop IPC. [Setup, task lifecycle and token revocation](personal/remote-nodes.md)


## Personal desktop device sharing

`GET /api/sharing` returns `{enabled,name,host,addresses,url,state,error,contacts,requests,trustedPeerAddresses,grants}` without credentials. Each grant lists its ID, recipient address and shared Agent IDs. `POST /api/sharing` accepts `{enabled:false}` or `{enabled:true,name,host,contactIds,trustedPeerAddresses?}`. The listener binds only an actual local Tailscale IPv4 address. The contact and trusted-address fields preserve legacy invitation settings. Scoped invitations carry a separate allowlist for each recipient. Their authenticated `agentroom-node/1` manifest has `kind:desktop`, `scopedInvitation:true`, opaque contact IDs and same-origin `/agents/{id}` endpoints. The manifest reports `deviceAccess:chat|tools|source` for each contact. Imported nodes are excluded from the directory.

Local `POST /api/sharing/invite` with `{recipientAddress,contactIds}` issues or updates the device's invitation and returns `{url,token,grantId}`. `{grantId}` explicitly reveals the invitation. `{grantId,revoke:true}` invalidates the device credential. `{}` remains the legacy invitation reveal. The direct socket IPv4 must match the scoped invitation, and each task pins the current Agent grant before dispatch. Replacing an Agent binding or revoking its access prevents future dispatch and remote reads of the affected tasks. `tasks/get` uses the original invitation namespace, Agent scope and durable `messageId`. The source device handles MCP approvals and the task readback includes approved child tool results. The request and independent execution records commit atomically. Workspace switching freezes acceptance before checking idleness.

The local route uses the loopback Host/Origin boundary and fixed native IPC. Native `copyDeviceInvitation(grantId)` retrieves that scoped invitation in main and copies `{url,token}`. Stop/start retains invitations and accepted task IDs for recovery. An empty directory cannot be enrolled.

`Contact.presence` projects `{state,deviceName,lastSeenAt,checkedAt,reason,running,waiting,deviceAccess?}` independently of configuration availability. `GET /api/integrations` includes node presence and the last directory. Node checks coalesce, run every 15 seconds, retain success timestamps on failure, expire after 60 seconds, and cannot resurrect removed credentials. New contacts can be discovered; deliberately removed contacts remain suppressed. See [device setup and boundaries](personal/peer-devices.md).

For compatibility, a local CLI contact's `state=online` still indicates that its local configuration passed checks. The client shows this as configuration readiness and uses recorded task activity for working and waiting states. Remote device presence uses successful node checks, while native services use their connector's reported state.

With the `AgentRoom-Appearance: 1` request header, desktop manifests may include a compact `appearance` descriptor for the avatar style, bundled logo identifiers, or a SHA-256 photo revision. The invitation protects `GET /agents/{id}/avatar`, which serves currently shared PNG photos up to 512,000 bytes and 256 px per side. Receivers fetch changed revisions from the enrolled origin and retain the last observation when offline. After a transient transport failure, desktop chats query the persisted task ID for up to 45 seconds without replaying `message/send`.


### Native service recovery state

The desktop owner privately projects native instance readiness and durable receipt metadata to its utility. Contacts may retain `avatarService` and a bounded `avatarDataUrl` while disconnected; readiness is observed independently of a saved connection. Catalog instances include `hasCredentials: false` when the original login record is missing. This adds no HTTP or preload mutation route. Prior-generation dispatch failures can become `failed/not_sent` only with matching owner/frozen identity evidence and an intact ledger without the stable message ID; current-process timeouts remain unknown and are never replayed. See [native service recovery](personal/native-service-recovery.md).


## Personal desktop notification state

The Electron main process reads `GET /api/workspace/notification-snapshot` on owned-utility invalidation. It projects conversation IDs/titles, current action targets and recent unread result IDs. Messages, tool arguments, approval payloads and errors stay in their original records. This path is excluded from the renderer's fixed IPC request routes. Bootstrap summaries expose `attentionKind` and thread detail adds current `attentionTargets` for click readback. The macOS preload offers fixed preference commands and a queued notification click from main. Preferences are local to the selected personal workspace.

## Personal conversation unread state

`GET /api/bootstrap` thread summaries and `GET /api/threads/:id` include `unreadCount`. It counts persisted assistant messages after the workspace's read cursor; owner messages, system events, stream progress, reactions and approvals do not increment it. Fetching a thread does not mark it read.

`POST /api/threads/:id/read` accepts `{messageId}` for an assistant message in that conversation and returns `{unreadCount}`. It is naturally idempotent and monotonic without `clientId`: acknowledging a rendered older snapshot cannot read a later response or move the cursor backwards. It persists a separate `thread_read` document without changing the transcript, version or activity time, and invalidates snapshots only when advancing. Unknown/non-incoming message IDs return 400; unknown threads return 404. The fixed personal IPC allows this route.

First upgrade baselines existing transcripts as read once; subsequent incoming messages and read cursors survive utility restarts. The renderer acknowledges only a visible, focused conversation at the latest messages with no covering modal. These are local owner read states, not receipts sent to external agents.

### Cross-device portraits

Friends publishes the optional `avatarAppearances` capability. The private workspace catalog can include a compact Agent `appearance` descriptor using the same brand, icon, color, robot configuration, and photo revision fields as peer devices. A catalog from an older publisher may omit it. The desktop runtime prepares bounded PNG thumbnails from saved contact images, including images supplied by authenticated A2A connections. The publishing Mac submits a thumbnail only for each Agent listed in `missingPhotoAgentIds`, using `mobile-source-photo-publish`. A current source identifier, Agent identifier, photo revision and original publishing device are required. A changed or removed catalog entry discards the old thumbnail. `mobile-source-portrait` returns the current image for a signed-in member of that same account. Paired iPhone clients can also read `GET /agents/{id}/portrait` under the existing mobile companion prefix with a verified pairing and fresh account proof.

Joined Friends groups expose only their joined member codes in `avatarMembers`. The original sharing device publishes the appearance of an active Agent through `group-agent-appearance`. A photo-bearing descriptor requires a bounded PNG in that write. The roster and `group-agent-portrait` obey the group and Agent grant that the caller can currently use. Targeted individual cards continue to use the portrait snapshot saved at sharing time and the existing `card-received-portrait` access check. Thumbnail responses contain no source URLs, connection credentials, or filesystem paths.

### Personal Agent avatar descriptor

Agent contacts accept optional `avatar`: null selects original provider presentation; otherwise `{ version: 1, style: "bottts", seed, palette, eyes, mouth, top, motion }`. Seed is 1–128 characters. Palette: blue/violet/orange/teal/rose. Eyes: round/happy/eva/robocop. Mouth: smile01/smile02/grill01/diagram. Top: antenna/radar/pyramid/glowingBulb01. Motion is boolean (defaults true). Unknown fields, invalid values and non-Agent descriptors are rejected. Existing contact version/idempotency checks apply; omission preserves the descriptor. Creation supplies a deterministic default. Accepted run identities snapshot the config; discovery does not replace it.

Read-only `avatarActivity` contains state plus optional runId/completedAt, derived from actual contact runs and pending decisions. Uncertain stops precede input, active work, queues and the latest terminal outcome. An online remote device may supply aggregate running/waiting counts. No model can set runtime activity through an avatar descriptor. Rendering is local using pinned DiceBear 9.4.2; no avatar request or CSP expansion is required.


### CC Switch configuration inventory

Integrations and refresh include `ccSwitch`: `{status:"available"|"not_found"|"unavailable",clients,profiles:number|null}`. Fixed Codex/Claude/Pi/Gemini/OpenCode clients contain `{id,name,providers:{total,selected}|null,mcp,skills,prompts:number|null}`. MCP/Skills are `{enabled,names,truncated}|null` with at most 50 names of 100 characters. Null means an unrecognized schema, including missing per-client enable columns. Counts describe saved configuration, not installed CLI support, extension health or execution grants.

Only the fixed server home `.cc-switch/cc-switch.db` is read, using a read-only connection, short lock wait and one snapshot transaction. Missing databases are not created. Invalid or oversized files return unavailable without breaking CLI discovery. No config, credential, prompt-body, endpoint, payload or log columns are selected. Existing refresh rereads metadata. Synthetic CLI discovery defaults to an absent inventory unless an isolated home or inventory reader is explicitly supplied. These names never automatically become model context or contacts.

## Restored group and 阿屋 Roo setup contracts (GET-547)

The [migration ledger](migrations/agentstudio-merged-features.md) records all 52 merged old PRs and the seven divergent merges. `GET /api/roomie` and `POST /api/roomie/{messages,actions,links}` retain compatibility names for 阿屋 Roo's setup panel; `roomie_job`/historical Roomie records are preserved. Native directory selection uses `chooseProject()`; renderer IPC cannot submit an arbitrary project path. The authenticated browser owner API may submit `POST /api/roomie/projects`. A verified job proposes roles/groups; `add_role`, `create_group` and `apply_project` are explicit owner actions. No model completion automatically creates a group or changes an existing 阿屋 Roo binding. The legacy `monitor` setting only samples supported configuration metadata.

Local discovery also gives existing unbound Roo/Roomie companions their first eligible local chat backend, including completed-onboarding profiles. Selection uses the saved local default, then Codex, Claude Code, Gemini ACP and Pi, validating the companion's effective configuration. Existing bindings remain authoritative. Historical `agentroom_roomie` identities become `systemRole: "guide"`; their original direct thread accepts the normal `POST /api/threads/:id/messages` route and retains its messages/runs. This transactional upgrade does not create a model run or reset onboarding.

`GET/POST /api/chats/:id/sharing` handles owner review of public background and Agent personas, invitation publication/closure and roster removal. Guest pages and `/g-api` use a separate listener and scoped invitation/session tokens; they have no owner API authority. Compatibility `/api/playrooms` routes preserve old invitations and migrate historical rooms into ordinary group threads. `GET/POST /api/chats/:id/artifacts` exposes fixed-path shared notes, polls and quizzes. Guests never receive private history, memory, attachments, project grants or MCP tools. Codex/Pi public execution must retain isolated user context and cannot fall back to ordinary execution.

The owner can prepare a members-only chat by passing an empty `agents` array. Sending a published group invitation uses the existing friend DM transport. The local `POST /api/friends` proxy accepts `expectedProfileCode` for `send` to bind the operation to the selected sending account. Matrix sends use the expected Matrix account and the friend's established DM.

`group_create`/`group_add_agents` create modern ChatTools approval requests. `group_invite` always prepares a draft for owner review; legacy `auto_new_group` rules are read as `review`. `project_list`/`project_read` are available only for an accepted project grant bound to audience, local binding and authentication fingerprint. Reads reject hidden files, credentials, symlinks and files over 100KB. Project and group artifact dependencies propagate through all derived outputs and pending MCP requests. Publication changes invalidate pending private chat/MCP actions even if the room version did not change.

## Local assistant catalog and lifecycle (GET-552)

`GET /api/assistants` returns `{checkedAt,source:{status,checkedAt,error?,refreshing?},entries,operations}`. Entries distinguish native tool versions from ACP adapter versions and include installed/latest versions, source, optional path/repository and explicit unsupported reasons. Background metadata refresh never installs or calls a model. `POST /api/assistants/refresh` accepts only `{}`. `POST /api/assistants/install` accepts only `{agentId,action:"install"|"update",expectedVersion,clientId}` and returns an asynchronous operation with HTTP 202. A changed catalog version conflicts before installation; replay keeps its accepted version/job. Installation state also participates in workspace-switch blockers. These routes are fixed personal-desktop IPC routes. See [assistant management](personal/assistant-management.md).

Installed ACP executors join `/api/integrations` and the existing explicit `/api/contacts/local` flow. Their authentication remains unknown until the agent's own authentication/execution confirms it; metadata/handshake is not account verification. Accepted runs persist server-owned executable coordinates, so managed updates affect new runs without rewriting accepted requests. Existing tool authority is unchanged.

### Independent contact context

Ordinary private contact DMs and private groups can use AgentRoom-owned sessions with Pi 0.85.1 or Codex 0.163.0 when the local CLI and configuration qualify. Each chat, contact, membership and accepted persona/model binding owns a separate generation. Each turn sends only unacknowledged messages, attachments, memories and reaction updates. Pile In refreshes its policy and scopes tool tokens to the current turn. Private ACP DMs also use the original session if the backend supports exact resume. Claude, A2A, the retained ACP paths and incompatible local configurations receive the full authorized context. Projects, public/shared groups, goals, onboarding, coauthoring and legacy tasks use their own execution paths.

Codex uses `thread/start` and `thread/resume` over the [local App Server protocol](https://developers.openai.com/codex/app-server). It uses the compatible existing file login, built-in OpenAI transport and configured service tier. Pile In prepares a fresh process for each turn, passes only its broker tools, and verifies the read-only workspace and permission policy before submitting the turn. Custom transport or unsupported configuration uses the existing `codex exec` path. A fresh input that exceeds the native protocol limit uses the existing `codex exec` input limit and the full authorized context.

`run.contextDispatch` contains `{mode:"bootstrap"|"delta"|"rebuild",messageCount,retainedMessageCount,bytes,receiptState,reason?}`. `bytes` measures the redacted UTF-8 prompt sent to the CLI. The provider can receive the retained transcript on a resumed turn. The private `conversation_session`, `conversation_binding` and `conversation_input` documents hold the native handles, material hashes and exact receipts. Session files live under the selected profile's private `conversation-sessions/` directory.

Acknowledgement commits with the final output, reaction or silence in one SQLite transaction. Runs inherit the prior session's file and tool-read dependencies and recheck those dependencies before reuse and publication. Changed sources, persona, model, transport or membership trigger a new generation from the current authorized context. Pi sessions disable automatic compaction and recovery checks trusted input and completion markers in the original file. Codex recovery checks the saved input, native turn completion and owned rollout hash. Startup and `POST /api/threads/:id/reconcile` can publish a verified original result without another model call. An interrupted run with insufficient evidence stays unknown and blocks replay. A confirmed owner stop cancels the original Codex or managed ACP input and retires that generation. The next message starts a new generation. A stop whose process exit is unconfirmed keeps the original execution lane blocked.

GET-570: `GET /api/roomie` additionally returns the public 阿屋 Roo `contact` and reports its actual `settings.agentId` / `settings.configuration`. `POST /api/roomie/messages` now accepts ordinary text into the same durable direct-chat queue; omitted/empty `agentId` uses its automatic binding, and historical `guideOnly` no longer disables chat. No backend returns 409 without appending a canned reply. `POST /api/roomie/actions` adds `select_backend` (explicit configured CLI/configuration for future messages) and `prepare` (explicitly derive role/group suggestions from the latest owner goal). Opening and refreshing never call a model; discovery does not change an existing binding. Role preparation retains its restricted Codex/Pi compatibility requirements and adoption checks, independently of ordinary Claude/Gemini chat. Gemini discovery projects only login configuration metadata; real authentication is checked by ACP execution.

### Context-driven 阿屋 Roo recommendations (GET-572)

`POST /api/roomie/actions` accepts `action: "proactive", enabled: boolean`. This separate opt-in permits background model execution; changing it rotates a consent version and disabling it cancels active observation jobs. `GET /api/roomie` exposes `settings.proactive`, `settings.proactiveError` and a bounded `observation` status (id, status, error, sampledAt, stopUnconfirmed), independently of explicit role-preparation `job` / cards. No request accepts an executor-supplied scope or arbitrary transcript grant.

A debounced invalidation and 60-second fallback enqueue one changed context at most every five minutes through PersonalWorker. The selected isolated Codex/Pi executor receives only read-only Roomie tools; group text reuses ChatTools membership/join/provenance checks and excludes DMs and public rooms. Directory metadata does not grant message access. Nonempty advice must cite sources read by this tool session. Accepted messages carry `roomieObservation: {jobId, sampledAt, sources}` plus ordinary `chatToolReads`; a source is `{roomId, roomName, messageId, sampledAt}` or `{environment:true, sampledAt}`. Publication rechecks consent, executor identity and source evidence atomically; later reads retain the original audience contract.

Explicit role planning now accepts 0–3 model-authored roles; a proposed group needs at least two. Invalid/model failures do not return canned fallback roles. The observer produces text advice only and may return an empty reply without appending a chat message.


## 标准 A2A、MCP 和本机 ACP

- 连接页的「添加 Agent」支持 `POST /api/integrations/connect`，请求字段为 `expectedType: "a2a"`、`url`、可选 `name`、`token` 和 `clientId`。标准 Agent Card 选择同源 JSON-RPC 或 HTTP+JSON 接口，兼容 A2A 1.0 和 0.3。旧直接地址可沿用旧接口。一个已保存连接的协议、版本和租户固定，同一地址和账号重新发现的路由不一致时返回 409。稳定发送 ID、原任务 ID 读回和未知结果保护延续。
- 带 Bearer 凭据的 A2A 1.0 HTTP+JSON 连接会在公开卡片发布扩展能力时读取同源 `extendedAgentCard`。联系人资料投影有界的名称、描述、技能和示例，仅在后端以相同凭据读取同源 PNG 头像。联系人的自定义名称保留。
- Tormie 的 `tormie.note-count` v1 JSON 成果经校验后保存到最终消息的 `noteStatistics` 字段。记录同时保留服务发送的 Markdown。
- Tormie 的笔记写入请求使用已授权的个人私聊。服务的认证扩展卡须公布 `tormie_note_actions`，且连接使用 `https://api.tormie.com` 或本机回环地址。消息第一行写 `/tormie create` 或 `/tormie update <笔记 UUID> <当前版本>`，后续为要保存的正文。Pile In 仅发送这个请求正文。审批和写入在 Tormie 内进行。
- `input-required` 状态下，`tormie.note-review` v1 JSON 数据提供 `action`、`requestId` 和审阅链接，校验后显示在原运行的 `tormieNoteReview`。发送前保存稳定的 `messageId` 作为任务 ID，首个响应丢失后可按原 ID 读回。通过现有 `POST /api/threads/:id/reconcile` 核查原任务。只有原 `tasks/get` 读回 `completed` 且附有匹配的 `tormie.note-saved` v1 数据时，回复才记录 `tormieNoteSaved`。保存回执必须匹配已观察到的审阅请求 ID。新建回执应为版本 1，更新回执须匹配原笔记和下一版本。重复核查复用已保存回执。审阅链接使用 Tormie 官方域名的固定路径，笔记链接使用 `https://app.tormie.com` 的指定版本。回环连接器可以返回同一回环来源或这些官方链接。主人可以结束等待并继续私聊，原任务保留未确认的结果。
- MCP 握手、目录发现和经过决定的工具执行使用官方 TypeScript 客户端。继续协商现有三个 2025 修订版。只有工具发现可以在会话过期后重新握手。传输中断的工具调用继续保留原回执，等待核查，无自动重发。
- 本机 ACP 私聊的审批卡使用 `kind: "acp_permission"`。只接受当前卡片提供的键和版本，可通过现有决定接口提交。持续授权不可用。已保存的决定、助手回执和外部副作用证据分别记录。

### Agent 名片和运行器

好友服务的同源 `POST /api/friends` 接受 `card-preview`、`card-open`、`card-view`、`card-send` 和 `card-handoff`。每次访问通过 `token` 定位名片。发送附带稳定的 `clientId` 和正文，Mac 交接通过 `card-open` 的 `handoff` 兑换。独立 HttpOnly Cookie 保存访客会话。验证过的指定好友或邮箱能在原网页恢复对话，匿名访客只能访问自己浏览器中建立的会话。支持 `cardProfiles` 的好友服务可在获邀访客的 `card-preview` 响应中提供 `card.profile`。它是分享时的头像、客户端类型及可选的公开模型和思考深度快照。回复中每条消息的 `createdAt` 为毫秒时间戳，旧服务可能省略。

经过验证的浏览器及原生账号可在同一接口读取定向分享。两个动作均要求 `actorCode` 与当前登录账号一致。

| Action | 参数 | 返回 |
| --- | --- | --- |
| `card-received` | `actorCode, before?, verifyConversationIds?` | `{revision, invitations, nextCursor?, validConversationIds?}`。每页最多 40 条，下一页把 `nextCursor` 原样作为 `before`。传入最多 80 个待复核的原会话标识时，只返回当前账号仍有权访问的标识 |
| `card-received-answer` | `actorCode, cardId, decision` | `{invitation}`，`decision` 为 `accept` 或 `decline` |
| `card-received-handoff` | `actorCode, token, conversationId` | `{handoff}`，仅原生账号可打开已经有权访问的接收会话。窗口会话绑定到签发本次交接的账号登录 |
| `card-received-resume` | `actorCode, conversationId, sessionBinding?` | 仅当前已验证的浏览器会话。先按账号与确切原对话返回 `{cardId, ownerCode, card, view, sessionBinding}`，待批准时另含 `pendingManageUrl`。再带会话绑定核对原对话并返回 `{confirmed:true}`。两步都核对受众与会话，均不创建对话、工作任务或 Cookie |

邀请含 `id`、`owner {code,name}`、`agent {id,name,description,profile?}`、`audience`、`status` 和毫秒时间戳 `createdAt`。状态为 `pending`、`accepted`、`declined`、`awaiting_approval`、`denied` 或 `expired`。 联系人界面按分享人和 `agent.id` 归组。该标识按所有者、创建分享的设备和本机 Agent 确定。每份邀请以自身的 `id`、渠道、期限和会话处理。已有对话时返回 `conversationId`、`expiresAt` 和签名名片 URL。接受与原链接共用同一收到的会话，重复接受不会延长授权。拒绝后同一邀请的预览返回 `declined: true`，重新邀请需要主人创建一张新名片。名片撤销、好友关系移除后当前收件列表会更新。公开访客名片仍按链接访问。

桌面从收件列表打开对话时，主进程负责申请和交接，渲染进程无法取得交接凭据。退出登录、远程撤销该登录会话或登录到期后，未兑换的交接和已兑换的窗口权限均失效。其他仍有效的设备会话可以继续访问原对话。

原生登录的 Friends `state` 可返回 `agentExcerptDrafts: true`。受支持的 iPhone 在用户确认发送摘录时，向 `card-send` 附加 `excerptScope: {actorCode, relationshipVersion, expiresAt}`，同时提供原 `token`、`conversationId`、`clientId` 和正文。`expiresAt` 使用收到的会话授权到期时间（毫秒）。Friends 在加入现有队列的同一事务内复核原生会话、未到期的定向名片、原对话、好友关系版本和未过期的既有授权。条件失效时拒绝该操作，且不会录入正文或生成审批请求。该检查约束目标投递，iPhone 通过配对来源单独验证选中的原始回复。普通 `card-send` 沿用原协议。

摘录的好友关系版本检查发生在入队时。任务领取继续使用原名片规则。移除好友关系会取消该好友定向名片的未完成任务。邮箱定向名片仍按其邮箱资格和已有会话授权处理。

同源已登录的浏览器可收到 `receivedAgentExcerpt: true`。以下动作限当前 HttpOnly Cookie 和已获准的好友定向原会话。三者都要求 `actorCode` 与 `conversationId`。

| 动作 | 附加字段 | 返回 |
| --- | --- | --- |
| `card-received-excerpt-target` | 无 | `{cardId, ownerCode, targetBinding}`。绑定当前登录、好友关系版本和两个授权期限 |
| `card-received-send-excerpt` | `targetBinding, sourceId, agentId, threadId, messageId, reviewedReadId, freshReadId, start, end, clientId` | `{accepted:true}`。两枚读取凭据来自同一来源的 `owned-workspace-submit` 精确 `read` 操作。`start` 与 `end` 为 UTF-16 下标，区间包括起点。服务复核两份完整回复、较新的读取须在最近 25 秒内发起、当前来源和目的地权限，以及最多 2000 个 UTF-16 单元 |
| `card-received-excerpt-receipt` | `clientId` | `{accepted:boolean}`。只读查询当前登录的同一原会话，无正文或任务结果。结果缺失时客户端仍将提交状态视为未知 |

`cardOwnedShares: true` 表示当前账号可调用 `card-owned-shares {actorCode,before?}` 查看自己在各来源设备发出的分享。每页最多 40 条，使用返回的 `nextCursor {createdAt,id}` 续页。条目含名称、受众、创建时间、状态，以及适用的领取时间、授权期限、公开待审数量、好友名或邮箱掩码。新邮箱邀请仅补存掩码，既有邀请仍可查状态。账号列表不返回链接、设备凭据、收件地址摘要、会话标识或消息。来源设备的 `card-list {management:true}` 为原列表加上 `management` 状态，并将其投影到已配对 iPhone 的 `/agents/:id/shares`。没有传入参数时沿用原列表。分享撤销由原来源处理。

来源桌面通过固定的好友 IPC 创建和查看名片（`card-create`、`card-list`、`card-revoke`），通过 `card-inbox` 获取会话申请。审批 `card-decide` 需要 `conversationId`、`requestId` 和 `decision`（`once`、`1d`、`7d`、`30d`、`deny`）。来源执行器独占任务领取与结果提交（`card-work`、`card-claim`、`card-finish`）。

`cardAccessApprovals: true` 表示经过验证的分享者可在 Web「请求」读写 Friends 托管的 Agent 访问申请。它使用与 Mac 和配对 iPhone 相同的会话授权和任务记录。申请详情只含首问，历史提供首问摘要和已知的决定、时间、原授权期限。已分享的源工作区、本机审批和提供方审批继续由各自来源管理。

| 动作 | 参数与结果 |
| --- | --- |
| `card-access-requests` | `{actorCode,status?,before?}`。默认 `pending`，也可传 `history`。返回最多 40 条 `requests` 和可选的 `nextCursor {createdAt,id}`。每项提供 `requestId`、`conversationId`、`agentName`、`audience`、`requester`、`summary`、`requestedAt`、`status` 和 `shareExpiresAt` |
| `card-access-answer` | `{actorCode,conversationId,requestId,decision,expectedShareExpiresAt}`。不限期的链接使用 `null`。同一申请、决定和所审阅的链接期限可重放原 `{receipt:{requestId,decision,decidedAt,expiresAt?}}`。所审阅的期限与新申请或原回执不符时返回 `409 card_share_changed` |

决定在同一事务核验当前登录、申请状态、分享期限和目标身份。授权最迟随链接到期。网页批准只向原发布设备的执行队列添加一个作业。历史的同一回执可重放，既有会话的授权变更仍由原来源处理。旧记录缺少的决定时间和具体选择保持为空。

`cardShareOnboarding: true` 表示 Friends 的 `card-create` 接收可选 `onboarding {welcome?,starters?,motion?}`。iPhone 还要求来源快照声明 `shareOnboarding: true`，通过 `POST /api/mobile/v1/agents/:id/share` 发送相同对象。欢迎语最多 200 个 UTF-16 单元，开场问题最多 3 条，每条最多 160 个 UTF-16 单元，去除首尾空白后须互不相同。动效字段可独立省略，`entrance` 仅接受 `fade|rise`，`avatar` 仅接受 `float|pulse`，`cue` 仅接受 `glow`。未知字段和值返回 400。空配置等同于省略。创建回执和原发布者列表返回该快照。相同请求 ID 必须携带相同的配置。定向名片仅给符合受邀资格的接收方返回引导，公开名片可向持链接的访客展示。引导只用于界面和手动选用的草稿，审批和执行权限沿用原规则。

`cardShareExpiration: true` 表示服务可在 `card-create` 接收可选的 `shareDuration`（`1d`、`7d`、`30d`）。到期时间从首次创建计算，同一个请求 ID 重试返回原期限。分享人列表显示 `expiresAt` 和 `expired`。到期后停止接受邀请、发消息、审批和接收新执行结果。已通过当前身份检查的原会话仍可读取，响应含 `access: "denied"` 和 `shareExpired: true`。立即撤销仍按原规则关闭原会话访问。没有设置期限的名片沿用原授权周期。

`cardShareRenewal: true` 表示原来源可调用 `card-renew {cardId,localAgentId,expectedExpiresAt,shareDuration,clientId}`。管理列表用 `renewable: true` 标明仍有效且可续期的限时分享。续期从确认时的当前截止毫秒时间顺延 1、7 或 30 天，沿用原链接与受众。已有会话各自的授权和审批回执继续按原期限处理。并行修改后使用旧截止时间的请求返回 `409 card_share_changed`。相同请求 ID 可在网络中断后取回原续期回执 `{renewal:{cardId,previousExpiresAt,expiresAt}}`。已经到期的分享需要重新创建。

`cardShareApproval: true` 表示创建好友或邮箱名片时可以传入 `requireApproval: true`。定向邀请可先接受，原会话等到用户发出首问后才生成审批请求，批准后才进入 Agent 执行队列。创建、预览和接收的邀请返回 `requiresApproval: true`。公开分享始终需要首问审批。未设置该选项的定向分享保留直接开始聊天的行为。审批时按最新账号、关系、来源和有效期检查权限。

待批准的会话响应带有 `pendingRequestId`。当前获准访问该会话的收件人或原访客可调用 `card-withdraw`，传入 `token`、`conversationId` 和该请求 ID。撤回会清除待批请求、保留原会话及标记为 `withdrawn` 的本条消息，之后可再次申请。重放已撤回的请求返回当前会话且不影响后来发起的申请。主人先批准或请求已变更时返回 `409 card_request_changed`。过期、撤销和会话身份使用现有校验。撤回内容不进入 Agent 执行上下文。

好友服务通过 `cardSentRequests` 公布申请记录能力。`card-sent-requests` 要求当前已验证登录及其 `actorCode`，可选 `query` 匹配 Agent 或分享者、`status` 过滤待批、批准、拒绝、撤回或过期、`before` 续页。每条记录独立保留 `requestId`、`conversationId`、`requestedAt` 和已知决定时间或授权期限。同一会话后来发出的申请不会覆盖原回执。旧库恢复仍能识别的旧请求，缺少的历史决定时间保持为空。通过 `card-sent-request-open` 或 `card-sent-request-withdraw` 传入当前 `actorCode` 和准确 `requestId` 后复核原始会话权限，撤销或已移除的好友关系不再提供可打开的链接。匿名访客仍可在自己原会话中撤回。

网页通过验证账号的 Cookie 调用同源 `POST /api/agent-runner`，并附当前页面的 `actorCode`。账号已切换时返回 `409 friend_login_changed`，旧客户端可以省略该字段。`start-pair` 可同时传入 `platform`（`darwin`、`linux`、`wsl2`）和 `harness`（`codex`、`pi`），将一次性码绑定到所选运行环境。两项均省略时兼容旧网页。CLI 上报的系统或助手与绑定不一致时返回 `409 runner_pair_target_mismatch`，保留配对码供正确的运行器使用。`chat` 接受 `runnerId`、可选的 `limit` 和 `before`，返回 `turns`、`runner` 和下一页的 `nextBefore`。`send` 接受 `runnerId`、`clientId` 和正文。`cancel` 接受 `runnerId` 和 `jobId`，正在运行的任务须等运行器回执才显示已取消。

后台进程以一次性 `pair` 换取独立运行器凭据，之后用 `Runner` 授权和短期租约轮询、领取、发送心跳和提交结果。配对与诊断 `probe` 不改变在线状态。运行器发布状态使用固定枚举。独立运行包和 SHA-256 校验和分别使用同源 `GET /downloads/pile-in-runner` 和 `GET /downloads/pile-in-runner-checksum`。既有 `/downloads/agentroom-runner.tar.gz` 和 `/downloads/agentroom-runner.sha256` 仍可访问。见[网页配对本机 Agent](personal/paired-runner.md)。

## 浏览器工作区与远程 Agent

Friends 域名上的 `/` 和 `/app` 服务独立 Web 工作区。`POST /api/web-agents` 使用已验证的同源 Friends 浏览器会话，每个请求包含当前 `actorCode`。服务端按账号解析已配置的 A2A Agent。

| Action | 参数 | 返回 |
| --- | --- | --- |
| `list` | 无 | `{agents}`，每个 Agent 公开 `id`、`name`、可选 `description` 和正数 `unreadCount` |
| `chat` | `agentId, before?` | `{turns,hasMore,epoch}`，页内按时间从旧到新，`before` 用最旧消息的 ID。未读的终态记录带 `readVersion` |
| `search` | `agentId, query, before?, epoch?` | `{turns,hasMore,epoch,nextBefore}`，在完整历史的消息、回复和已保存的进度中查找文字。`query` 至多 100 字符，后续页复用原样的 `epoch` 和 `nextBefore` |
| `read` | `agentId, epoch, receipts` | `{epoch,unreadCount}`，最多处理 35 个 `{id,version}`，只有同一历史版本的终态记录可以确认为已读 |
| `send` | `agentId, clientId, text, files?` | `{jobId,cleared?}`，相同 ID 与输入重用原回执；文本附件为 `{name,text}` |
| `cancel` | `agentId, jobId` | 请求停止，结果使用 `chat` 读回 |
| `recheck` | `agentId, jobId` | 对已知远程任务执行只读核查 |
| `acknowledge` | `agentId, jobId` | 用户确认已从原服务核查，可以继续发送 |
| `export` | `agentId, before?` | 同一分页结果，包含用户附件正文 |
| `clear-history` | `agentId` | `{epoch}`，清除服务中的会话正文和附件，保留重试回执 |

好友账号动作 `auth-sessions` 和 `auth-revoke-session` 均要求当前 `actorCode`。撤销动作另带由列表返回的 `sessionId`。当前登录使用 `auth-logout`。列表行可带 `device: {kind, name?}`。设备类型为 `mac`、`iphone`、`ipad` 或 `browser`。原生客户端在验证登录和恢复会话时发送 `X-AgentRoom-Client-Device`，值为设备类型，可加冒号和百分号编码的名称。Web 从浏览器请求提取浏览器和系统类别。资料只更新当前有效会话并仅在本账号设备列表返回。旧会话在重新连接后补齐资料。

`POST /api/friends` 的 `owned-agent-sources` 动作要求已验证的原生 Bearer 会话或同源浏览器会话。请求中的 `actorCode` 必须与当前账号完全一致。返回 `{sources:[{id,name,agents:[{id,name,description,status}],updatedAt,webChat?,webApprovalPreview?}]}`，内容来自当前账号显式发布的 Mac 伴侣目录。`updatedAt` 为 Friends 收到目录的时间，Agent 状态为该次发布时的记录。工作区 ID 在账号内唯一，Agent ID 在工作区内唯一。目录省略私有地址和凭据。iPhone 通过原生 `mobile-source-list` 读取同账号中继状态及已配置的私有地址。

Mac 每次发布需要使用同一个已验证来源设备。旧目录会在此来源下一次发布时记录设备身份。`owned-agent-source-remove` 接收 `{actorCode,sourceId}`，原生客户端也可用 `mobile-source-remove` 接收 `{sourceId}`。撤回会持久保留已撤回的标识，移除目录和 Web 中继队列，并拒绝旧标识重新发布。有效的手机证明同样会被拒绝，重连时需要新的来源标识与配对码。支持 `mobileSourceRetirement` 的服务允许 `mobile-source-list` 接收最多 100 个 `knownSourceIds`，在 `retiredSourceIds` 中返回当前账号已撤回的交集。迁移地址或重新开放时，在 Mac 上配置新的 `sourceId`，原本机对话仍保留在其工作区。

Mac 在提交手机发起的消息、审批或分享前重新验证来源权限。支持 `mobileCardWriteScope` 的 Friends 服务在同一事务内检查手机发起的分享创建、撤销和访问审批。已提交的操作保留。启用撤回功能后，Friends 服务回滚也需要保留对撤回记录的检查。旧版本会跳过这项检查。

受支持的 Mac 客户端登录后，会为同一已验证账号默认开启工作区中继。未配置私有伴侣的 Mac 将已采用的 Agent 发布到账号私有目录，并只发起到 Friends 的出站连接。已有私有伴侣配置时继续使用该配置的 Agent 范围和来源 ID，显式的 `allowWebChats: false` 会关闭中继。目录通过 `webChat:{online}` 提供中继状态。iPhone、Mac 和 Web 提交 `open`、`read`、`send`，使用当前已验证账号和会话读回结果。来源 Mac 执行操作并保留原会话及历史。命令与结果的保留时间最多两分钟。撤销登录会话或移除来源时，待处理请求随之失效。

在同一份 Mac 伴侣配置中还可设置 `allowWebApprovalPreview: true`，默认关闭。它要求 `allowWebChats: true`，与 iPhone 的 `allowApprovals` 独立。重启来源后，支持该功能的 Friends 目录附带 `webApprovalPreview:{online}`。同源浏览器可以通过 `owned-workspace-submit` 提交 `{actorCode,sourceId,operation:"approval-preview",clientId}`，再用 `owned-workspace-result` 和原浏览器会话读取 `{state:"complete",approvals:[{id,threadId,agentId,category,originalAppOnly,createdAt?}]}`。来源每次读取当前选中 Agent 的自有私聊，最多返回 24 条待处理摘要。文案按固定类别生成，详情、路径、参数和决定选项留在来源。中继严格核对当前发布设备、会话、工作区和代次。心跳过期时无法读取，来源恢复心跳后旧摘要回执作废。旧版 Friends 服务会继续处理普通 Web 会话，不发布新能力。

审批预览使用独立的请求预算和队列。每个浏览器设备每分钟最多 120 次，每个 IP 每分钟最多 480 次，每个账号最多 20 条待处理预览。来源优先领取未开始的会话操作。取消发布任一 Agent 会使该来源既有的预览及回执失效，重新发布后需要重新读取。

`allowWebApprovalDecisions` 默认关闭。启用要求同一来源开启 `allowWebChats`、`allowWebApprovalPreview` 和 `allowApprovals`。重新启动来源后，支持写入的 Friends 目录附带 `webApprovalDecisions:{online}`，可处理的审批预览行附带 `canReview:true`。首版只开放创建空的本机群聊。发起会话是当前来源的自有 Agent 私聊，拟建群包含本人和已发布的本机 Agent，共 3 至 8 人。可见详情只有完整群名、成员及版本。带消息、用途、任务、远程成员、附件或其他操作的审批仍在原来源处理。

| Web 审批请求 | 同源浏览器请求及回执 |
| --- | --- |
| `owned-workspace-submit` | `actorCode`、`sourceId`、`clientId` 和 `operation:"approval-detail"`，附 `agentId`、`threadId`、`decisionId`。返回 `requestId`，该值作为提交时的 `reviewRequestId`。 |
| `owned-workspace-result` | 用 `actorCode`、`sourceId`、`requestId` 和原浏览器会话查询。详情为 `{state:"complete",approvalDetail:{id,threadId,agentId,version,kind:"create-local-group",title,members:[{id,name}]}}`。来源拒绝提供详情时返回 `{state:"complete",unavailable:true}`。 |
| `owned-workspace-submit` | `actorCode`、`sourceId`、`clientId` 和 `operation:"approval-answer"`，附 `reviewRequestId`、`version`、`choice:"approve"\|"reject"`。返回 `requestId`。重试使用原请求内容和 `clientId`。 |
| `owned-workspace-result` | 确认后返回 `{state:"complete",approvalReceipt:{state:"recorded",choice,version,decidedAt}}`。审批或成员变化时返回 `approvalReceipt:{state:"changed"}`，未获来源授权时返回 `approvalReceipt:{state:"unavailable"}`。 |

浏览器每个账号最多排队 4 条详情或决定请求。精确发布设备领取决定后，还需调用 `owned-workspace-authorize-answer`，由 Friends 在同一事务中核对当前浏览器会话、来源代次、选择版本和已发布成员。决策提交后有 15 秒的授权窗口，单次授权最多 4 秒。对同一领取凭据的重试只返回原剩余有效时间。授权前撤回或退出会取消请求，已经授权并在窗口内由 Mac 提交的决定保留。源端使用与 Mac 和 iPhone 相同的版本化决定事务和原幂等键，Friends 只转发请求和最小回执。

| Action | Fields and response |
| --- | --- |
| `owned-workspace-submit` | Browser only. `{actorCode,sourceId,agentId,operation,clientId,threadId?,text?}` returns `{requestId}`. Operations are `open`, `read`, and `send`. Request retries use the same `clientId` and content. |
| `owned-workspace-result` | Same browser login that submitted the command. `{actorCode,sourceId,requestId}` returns `{state,thread?}`. Results include a bounded window of recent text messages. |
| `owned-workspace-result` send receipt | The original browser login can query `{actorCode,sourceId,agentId,threadId,clientId}` within the existing two-minute relay window. It returns only `{state:"waiting"}` or `{state:"complete"}` for an exact prior send and retains the existing publisher and source epoch checks. A `404` means the outcome cannot be recovered from this receipt. This selector performs a read and leaves the queue unchanged. |
| `owned-workspace-claim` | Published native source only. `{actorCode,sourceId,epoch,claim}` returns `{request}` and refreshes the source heartbeat. |
| `owned-workspace-finish` | Native source with the current claim. `{actorCode,sourceId,epoch,claim,requestId,result}` acknowledges the projected result. |
| `owned-workspace-withdraw` | Native source only. `{actorCode,sourceId,epoch}` closes the current Web relay and drops that source's queued commands. A restarted source publishes a new relay epoch. |

### 临时组队

在个人工作区从自己的普通私聊发起。MCP、原生个人服务会话和访客身份不参与自动派工。本机助手及已经连接的 A2A 联系人使用现有执行队列。

- `POST /api/chats/:sourceThreadId/task-team` 接受 `{clientId,title,text,sourceMessageId?,attachmentIds?,steps}`。按顺序确认 2–4 个步骤，涉及 2–3 位 Agent。每个步骤为 `{contactId,instruction,expectedIdentity,sharePrevious?,shareAttachments?}`，其中 `expectedIdentity` 来自用户预览时联系人的 `taskTeamIdentity`。附件限所选原消息里的文本，最多五份、合计 64 KiB。确认在一个事务里创建私有群、保存任务摘要并加入队列。相同请求标识与内容复用同一结果。
- 聊天工具 `create_room` 可以附上 `taskSteps`，审批后启动已列分工。主人可通过原审批接口的 `taskTeam` 字段确认调整后的群名、摘要、附件和步骤。原私聊和源消息通过保存的审批绑定。
- A2A 步骤发送任务摘要与本步骤指令。只有该步骤明确授权时才发送前序交付及选定的附件。临时群中补发给 A2A 的消息使用本次正文及附件。任务组队的资料及目录限已参与的聊天范围。已发送且有任务标识的运行在重启后读取原 `taskId`。无法取得任务标识或原任务无法读回时等待人工核对。主人确认原服务的任务已停止或不存在后，可向 `POST /api/chats/:id/acknowledge-task-team-stop` 提交 `{clientId,runId}`，依赖步骤随即标记为阻塞。
- `POST /api/threads/:id/retry` 接受 `{clientId,runId}`，可继续同一临时组队中明确未发送的 A2A 步骤，每步最多两次。继续前检查成员、前序交付和原连接身份。已完成的交付与运行标识保留，依赖步骤继续等待原结果。已发送的请求通过原任务核查入口处理。
- `POST /api/chats/:id/finish-task-team` 接受 `{clientId}`。运行、审批和未知结果处理完毕方可结束。群与成果保留，可经原私聊里的回执或搜索打开。任务队列不接受已结束群的新运行。临时组队沿用聊天及 MCP 工具，成员范围固定。

## 私人会话整理

签入后的 Friends 状态包含 `conversationPreferences` 和当前账号可用的 `conversationPreferenceSources`。`conversation-preferences-set` 接收 `{actorCode,key,version,field,value}`，`value` 为布尔值。新会话的版本为 0。返回 `{preference,revision}`，`preference` 含会话键、版本、`pinned`、`archived` 和 `muted`。同一个值的重复请求可读回当前回执。旧版本提交不同的值时返回 409。

服务通过 `conversationMute: true` 声明 `muted` 写入能力。当前可静音范围是好友私信和已加入的好友群。设置按账号保存并仅修订本账号的快照。静音阻止该会话的后续通知入队，并移除等候投递的通知。已交给推送服务的通知继续由推送服务处理。消息与未读位置仍正常同步。取消静音后由新的消息触发通知。

会话键形式为 `direct/<好友码>`、`group/<群 ID>`、`shared/<接收对话 ID>` 或 `workspace/<来源 ID>/<原会话 ID>`。操作复用当前私聊关系、已加入群成员、定向 Agent 接收者和由发布 Mac 登记的原线程权限。整理状态由当前账号持有，变更仅推进该账号的修订号。归档和恢复保留原会话、置顶和未读状态。来源退役后快照收起相应设置。

签入后的 Friends 状态通过 `conversationReads` 提供账号私有的变更记录 `{key,version,manualUnread,sequence?}`。初始版本为 0。列表中的 `conversationReadHeads` 提供已知的消息 ID 或结果序号。好友私聊以消息 ID 推进已有已读位置，好友群还重新验证该消息对成员可见。Agent 会话使用持久回复序号，历史基线由来源提供。托管 Web Agent 使用 `agent/<Agent ID>` 和服务端结果序号。

`conversation-read` 接收 `actorCode`、`key` 和 `operation`。手动操作 `mark-unread` 和 `mark-read` 需要列表看到的 `version`，过期写入返回 409。标为已读仅确认请求提供的 `messageId` 或 `sequence` 及之前的消息。主动打开会话时，`open` 只清除请求版本对应的手动标记。自动读取 `observe` 只提交已显示的 Agent 回复序号。它与好友的 `read-position` 都可以推进位置，并保留手动标记。定向 Agent 的隔离名片窗口可通过绑定会话的 `card-observe-read` 提交同样的已读位置。

`mobile-source-publish` 返回 `threadIndexGeneration`。识别该字段的 Mac 可提交 `mobile-source-thread-index`，请求包含 `{actorCode,sourceId,generation,previous,batch,threads,complete}`。发布设备与账号须和原来源一致。`previous` 绑定上次发布的目录，首次为 `null`。从第 0 批开始，每批最多 50 行。每行含选中 Agent 的原线程 ID、Agent ID、标题和活动时间戳。声明 `threadReadSequences` 的服务也接收已保存的 Agent 回复总数及升级时的已读基线。确认最后一批后原子替换索引，上传中断时仍返回上一次完整目录。移除 Agent 或撤回来源时同步清理可见条目。

浏览器 Friends 快照中的 `ownedAgentThreads` 提供已允许 Web 连接的自有工作区会话首页。用 `owned-agent-thread-index` 的 `{actorCode,before}` 续页，`before` 为上页的 `nextCursor`。返回的 `snapshot` 标识当前索引。跨设备整理和归档按 `sourceId` 与原线程 ID 保存。打开归档时经来源 Mac 读取原线程，并再次核对它属于链接中的 Agent。

Friends 快照的 `receivedConversations` 带当前账号仍可查看的已接收 Agent 对话首页，含原始会话 ID、所有者和可续聊的链接。`card-received` 的 `scope: "conversations"` 可按 `nextCursor` 续页。尚未接受、已拒绝及撤销的邀请不会成为会话行。
已验证的 Web 会话收到 `receivedAgentResume: true` 时，待批准、拒绝或到期的访问入口可独立只读打开原会话。从旧服务取得的名片仍使用原入口。会话绑定只供同一浏览器会话核对，不能授权打开或发送。

## iPhone companion

The native Mac workspace publishes a private discovery record to its verified Friends account at launch and refreshes it while signed in. The record contains the Mac name, Agent names and availability, and the HTTPS homeserver and Matrix ID of a connected self-managed account when available. Source IDs stay stable across launches. Another verified native device on the same Friends account can read the record using `mobile-source-list {includeDiscovered:true}`. Discovery records persist while offline and can be removed using `mobile-source-remove`. Discovery gives no access to conversations, device credentials, or execution.

The Mac workspace can serve the iPhone through a separate loopback listener. Put a regular file named `mobile-companion.json` in the selected personal workspace directory with mode `0600` and the same OS owner as the Pile In application. Pile In loads the file when the workspace starts. The settings are:

| Field | Meaning |
| --- | --- |
| `port` | Loopback listener port, from 1024 through 65535 |
| `publicOrigin` | Exact HTTPS origin the iPhone reaches over the Tailnet or its private reverse proxy. Loopback HTTP is accepted for isolated development |
| `ownerCode` | The logged-in Pile In owner's profile code |
| `pairingCodeHash` | Lowercase SHA-256 hex digest of a one-time, cryptographically random 32-byte code encoded as base64url |
| `sourceName` | Name shown for the Mac workspace in the iPhone app |
| `sourceId` | Optional fresh lowercase UUIDv4 for re-enrolling or moving a workspace after retirement. Use a new pairing code with it. A source that keeps the same ID keeps its existing device scope |
| `agentIds` | IDs of already adopted Agent contacts that this owner allows the iPhone to use. `GET /api/contacts` on the Mac lists these IDs |
| `allowApprovals` | Enables scoped decision previews and responses when true |
| `allowSharing` | Enables publishing and managing eligible Agent cards when true |
| `accessEpoch` | Optional positive integer, default 1. Increment it and restart the source to revoke all paired phones |

Route the private HTTPS origin to this dedicated listener. Share only the raw pairing code with the intended owner for use in the iPhone app. The file holds its digest. A fresh code hash allows another enrollment after the Mac app restarts. The same authenticated pairing request with the same `clientId` returns its original device credential while it remains active. The phone can revoke its own credential through `DELETE /device`. An independent epoch change lets the owner revoke lost devices.

On a supporting Mac and Friends service, the iPhone requests a six-digit code from the chosen source over private HTTPS. The Mac presents the code in its native window. A request is bound to the verified iPhone sign-in session and this source, expires after two minutes, and allows up to five incorrect attempts. The short code is transient. The source issues a random device credential only after verifying it. A retry of the same successful request with the same `clientId` can retrieve that credential until the request expires. Friends verifies the account and supplies an opaque, source-scoped pairing session identifier without receiving the code.

The Mac publishes a private Agent catalog to the configured Friends service under the same logged-in owner. The catalog contains basic Agent labels and source connection details. This private HTTPS route uses separate iPhone enrollment. The default account relay supports opening, reading, and sending text in an Agent conversation without enrolling the phone. Use Friends action `mobile-proof` with `{sourceOrigin}` to get a short-lived source-bound proof. Send `Authorization: Bearer <proof>` to the Mac listener and `X-AgentRoom-Device: <deviceToken>` after pairing. The Mac checks both the mobile proof and its current source account with Friends. When Friends advertises `mobileSourceRetirement`, the Mac also supplies its `sourceId` with `mobile-proof-check`. Legacy checks at a retired address are denied because they cannot distinguish a new source from a retired one. Upgrade the Mac before re-enrolling at the same address. Source requests use native clients. Browser-origin requests are rejected.

Paths below are relative to `/api/mobile/v1`.

| Method | Path | Contract |
| --- | --- | --- |
| POST | `/pair/request` | `{deviceName,clientId,sourceId?}` returns `{requestId,expiresAt,sourceId,sourceName}` and opens the source dialog |
| POST | `/pair` | `{pairingCode,deviceName,clientId?,requestId?}` returns `{deviceToken,sourceId,sourceName}`. For short codes, `clientId` and `requestId` are required |
| GET | `/state` | Returns `{sourceId,sourceName,explicitShareAudience?,liveActivityBinding?,textAttachments?,approvalConsentDigests?,agents,threads,approvals}` scoped to this source. The optional capability flags advertise email sharing, exact run binding, bounded text attachments and exact approval consent |
| GET | `/threads/:id` | Returns the original allowed conversation with up to 100 recent text messages plus optional `thread.trackedRuns` and `thread.historyCursor` |
| GET | `/threads/:id/history/:beforeMessageId` | Returns up to 100 earlier messages in the same authorized conversation with a cursor when more history precedes the page |
| GET | `/threads/:id/runs/:runId` | Returns the current phase of one eligible run from the source's stored run record |
| POST | `/threads/:id/runs/:runId/live-activity` | `{registrationId,bindSecret}` binds a Friends reservation to the exact active run and returns `{ok:true}`. Requires both the source binding capability and Friends Live Activity registration |
| POST | `/agents/:id/open` | `{clientId}` opens the existing personal direct conversation or creates it through Messenger |
| GET | `/agents/:id/card` | Returns `{profile}` for an allowed owned Agent. Includes the harness, color, icon, and optional Base64 `portraitSvg` |
| POST | `/threads/:id/messages` | `{text,clientId,attachments?}` appends to the existing conversation through its durable idempotent command |
| POST | `/decisions/:id` | `{choice,version,clientId,consentDigest?,replacesLegacyClientId?,replacesLegacyChoice?}` resolves the exact local decision version via Decisions, or the original request for a shared Agent card |
| POST | `/agents/:id/share` | `{clientId,audience?,recipient?,name?,description?,shareDuration?,requireApproval?}` returns `{url,cardId,expiresAt?,expired?,requiresApproval?}`. Explicit `friend` requires an accepted friend's code, `email` requires a valid recipient email, and `public` requires no recipient. Omitting `audience` uses the original friend-code or public-link behavior, supported by previous Mac versions. `shareDuration` requires both companion `shareExpiration` and Friends `cardShareExpiration`. Directed `requireApproval` requires companion `shareApproval` and Friends `cardShareApproval`. Replaying the exact request for a revoked link returns `409 card_share_revoked` |
| GET | `/agents/:id/shares` | Returns `{shares:[{id,url,audience?,recipient?,expiresAt?,expired?,requiresApproval?,renewable?}]}` for cards owned by the current Mac device. Only friend cards include a recipient code |
| GET | `/agents/:id/group-shares` | Returns `{shares:[{groupId,agentId,pendingRemove}]}` for this Agent on the paired source |
| POST | `/agents/:id/group-shares` | `{groupId,audienceVersion,clientId}` authorizes the verified joined members reviewed via `group-view.shareAudience`. `clientId` is a UUID. Returns `{agentId}` and reuses the exact grant on retry |
| POST | `/agents/:id/group-shares/:agentId/revoke` | `{groupId}` revokes the same source grant and returns `{agentId}`. The source and Friends check the route's Agent and exact group |
| POST | `/agents/:id/shares/:cardId/renew` | `{clientId,expectedExpiresAt,shareDuration}` extends a live finite share on the paired source and returns the durable `renewal` receipt |
| POST | `/agents/:id/shares/:cardId/revoke` | Revokes the source card for the specified Agent. Safe to repeat |
| DELETE | `/device` | Revokes the current phone credential |

Group Agent sharing requires companion `groupAgentSharing`, Friends `mobileGroupAgentSharing`, and the original paired source. `canShareToGroup` identifies Agents currently ready to publish. Grant and revoke use the existing Friends group records and recheck the paired login within the write transaction. A changed member snapshot returns `409 group_state_changed`. Newly joined members receive access only after a fresh review. The source reconciles an unconfirmed local attempt against the same grant ID and preserves newer grants. An iPhone upgrade of a legacy whole-group grant retires that grant in the same Friends transaction. A revoked grant cannot be recreated by replaying its creation request.

A decision includes `id`, `threadId`, `title`, `summary`, `version`, `state`, `choices`, and the exact preview when available. The phone list and push publisher include eligible Pile In decisions. Provider approval cards and decisions requiring their original app stay at the source. The phone decision endpoint rejects writes to those records. `originalAppOnly` on older sources identifies original-app-only cards, and `pdec_` followed by 40 lowercase hex characters identifies legacy provider cards. A share trial decision has an ID starting with `card_`, uses the durable first-request ID, and returns `{thread:null}` on completion. The Mac's existing Agent Card worker handles approved work. A pending approval can emit a Friends mobile push event carrying only its source ID and opaque decision ID.

A source advertising `approvalConsentDigests: true` includes a per-pairing `consentDigest` on eligible pending local decisions. Send that digest with the reviewed choice and version. The source checks the current projected details and choices inside the decision transaction. Changed details or choices return `409 mobile_approval_consent_changed`, and version changes keep the existing conflict. The same paired device can replay the accepted request with the original `clientId` and digest. Legacy clients can continue sending the original fields. Guest Agent Card requests use the existing Friends decision path and return `400 mobile_approval_consent_unsupported` if given a digest. Their state entries may include `cardAgentName` for localized display. Existing titles, choice labels, and choice keys remain available to older clients.

The signing key is derived from the source workspace's private local credential vault and cached for the current process. Pending digests survive a source restart with the same vault and source binding. The source looks up an accepted request using its original fields and pairing before checking the current signing key. A process that cannot derive its signing key keeps serving the legacy approval projection without the capability or digests. A new write that includes a digest requires a fresh review once the source can attest it again. Clients should retain the original choice, version, `clientId` and digest presence and value together for any unconfirmed request.

With `approvalConsentLegacyReplacement: true`, a paired client can replace an unconfirmed pre-digest submission after the user reviews the current pending version. Submit a new `clientId`, current digest and choice together with the old exact `replacesLegacyClientId` and `replacesLegacyChoice`. Both attempts use the same decision version. The source checks the pending decision and digest, retires the old key and records the new choice in one transaction. If the old attempt already committed, the decision version has advanced and the new submission shows a conflict. If the new transaction commits first, a delayed old send receives an idempotency conflict. A failed new transaction leaves the old key unchanged. Guest Agent Card requests stay on the existing Friends path.

The run status route requires the source-bound owner proof and current paired device. The ID must identify a run in the specified allowlisted direct Agent conversation, tied to a message sent by the owner. Shared runs, scheduled messages and child tool operations are ineligible. Unknown IDs and ineligible runs return `404`.

The response is `{runId,phase,createdAt?,startedAt?,finishedAt?}`. The phase is one of `queued`, `running`, `waiting_for_input`, `verifying`, `stopping`, `completed`, `failed`, `blocked`, `cancelled` or `unknown`. A pending decision only affects the exact running run it belongs to. An uncertain stop or outstanding reconciliation reports `unknown`. Timestamps come from the persisted run, and `finishedAt` is available only for confirmed terminal phases.

`GET /threads/:id` on the paired listener includes up to 20 eligible runs in `thread.trackedRuns` in reverse acceptance order. Each entry adds the initiating `messageId` to the same run status projection. It refers to an owner message in the returned history. Clients can match the message to its specific run and use the exact run endpoint for subsequent reads. Older sources may omit the field. The Web workspace relay continues to return its bounded message history. Companion message submission and decision responses use the thread or decision shape documented above.

The paired listener reserves an exact run, handset credential and publishing session locally before it asks Friends to bind. An uncertain receipt can be retried for that same binding. Other runs cannot use the reservation. The source sends coarse phases and a monotonic version to Friends. Run and thread IDs, message content, decision details and ActivityKit tokens stay with their originating client or source. The source renews the lease while the run and pairing remain eligible. Confirmed completion publishes one final phase. Removing the handset credential or access attempts a neutral end while the original publisher is still authorized. An unavailable source stops renewing its lease.

Thread and approval state come from the source. Repeat an uncertain message submission with the same `clientId` and body. A new `clientId` submits a new request. See [the personal workspace and its routes](#default-personal-desktop-ipc).

When the paired source advertises `textAttachments`, an owned direct Agent message can include up to three `{name,text}` attachments along with the owner's nonempty message. Each UTF-8 attachment is at most 8 KiB with a combined limit of 16 KiB. Names are safe basenames of at most 120 UTF-8 bytes. The source preserves file text, including surrounding spaces, tabs and line endings, and sends it through the existing selected Agent chat operation. The file text follows the original conversation's workspace policy. Recent messages return optional `textAttachments: [{name,byteSize}]` summaries. A successful attachment POST also returns `sentMessage: {clientId,messageId,textAttachments}`, including when the original message has aged out of the recent 100. An unchanged retry uses the same `clientId` and exact attachment snapshots. The attachment bodies remain in the source workspace.

The optional companion leaves the desktop worker available if its config is invalid or the port is occupied. The desktop-only `GET /api/workspace/status` reports `mobileCompanion` as `disabled`, `starting`, `listening`, `invalid_configuration`, or `listener_unavailable`.

### 好友群聚餐

已验证会话的 `group-view` 返回 `dining`。当前群主还会收到可用的公共 `diningAreas`。通过普通好友入口提交以下操作，所有成员操作需要当前账号的 `actorCode`。

- `dining-start {groupId,actorCode,clientId,agentId,publicArea,currency}`。群主为当前成员发起安排，使用已配置的公开地区和群内已获授权的 Agent。
- `dining-submit {groupId,actorCode,planId,input}`。本人的条件为 `{budget,diets,origin,maxDistanceKm}`。预算可为 `null`。位置为 `{precision:"area"|"precise",latitude,longitude}`，或者与距离上限一起填 `null`。只有本人的提交状态及全群数量会在此投影出现。再次提交相同条件使用原状态，不重复创建群任务。
- `dining-withdraw {groupId,actorCode,planId}`。撤回原安排的尚未交付结果，并清除该安排的条件。已交付的群消息按原群历史可见范围保存。

来源设备通过正常 `group-claim` 获得 `context.dining` 中的公开区域和币种。随后提交 `group-dining-search {jobId,claim}`，由服务读取可信目录、核对原群作用域并在同一个事务内发布结果。群任务提交不接受餐厅事实或替换条件。 [目录配置与数据边界](personal/friends.md#好友群聚餐)
