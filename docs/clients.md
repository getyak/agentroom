# Clients: screens, behaviour and test ids

## Native iPhone client

Signed-in users can open and continue their own Mac Agent conversations from Agents and Chats. The source workspace shows whether it is online. Manual private pairing remains available in Settings → Workspaces for a configured direct source.

On the Mac, Contacts → My Workspaces (我的工作区) opens `im-owned-workspace-catalog` from `im-owned-workspaces-open`. It lists other sources by workspace ID. The original remote chat opens in `im-owned-workspace-chat`, and recent Chat rows use `im-owned-chat-<sourceId>-<threadId>` with `im-owned-conversations-more` for pagination. The Web workspace continues to open the same original chat from its Agents workspace directory.

Native acceptance uses SwiftUI accessibility identifiers and the actual target simulator. The Friends service is the account authority. The paired Mac workspaces use the [companion API](api.md#iphone-companion).

| Flow | Stable identifiers |
|---|---|
| Apple and Google login | `room-login-apple`, `room-login-google`, `room-login-email-option` |
| Email verification | `room-login-email`, `room-login-code`, `room-login-submit` |
| Settings and notifications | `room-account`, `room-notification-enable`, `room-notification-settings`, `room-notification-preview`, `room-live-activity-settings` |
| Account sign-in devices | `room-account-sessions-open`, `room-account-sessions`, `room-account-session-current`, `room-account-session-other`, `room-account-sessions-refresh`, `room-account-sessions-empty`, `room-account-sessions-unsupported`, `room-account-sessions-error`, `room-account-session-revoke`, `room-account-session-revoke-confirm`, `room-account-session-change-status` |
| Chats | `room-chat-list`, `room-chat-<id>`, `room-chat-detail`, `room-chat-latest`, `room-message-composer`, `room-message-send` |
| iPhone tab actions and chat filters | `room-tab-more`, `room-compose`, `room-add-friend`, `room-account`, `room-scan`, `room-chat-filter`, `room-chat-scope-<all\|agents\|people>`, `room-chat-archive` |
| Chat row actions | `room-chat-pinned-<id>`, `room-chat-pin`, `room-chat-archive-action`, `room-chat-mute`, `room-chat-mark-read`, `room-chat-mark-unread`, `room-chat-share` |
| Agent directory actions | `room-agent-pinned-<id>`, `room-agent-row-pin`, `room-agent-row-archive`, `room-agent-row-remove`, `room-agent-confirm-remove`, `room-agent-cancel-remove`, `room-agent-row-share`, `room-agent-view-<active\|archived\|removed>`, `room-agent-share-identity`, `room-agent-share-done` |
| Contact directory actions | `room-contact-pinned-<id>`, `room-contact-pin-action`, `room-contact-archive-action`, `room-contact-share-action`, `room-contact-details-action`, `room-contact-remove-action`, `room-contact-pinned-matrix-<roomId>`, `room-matrix-contact-pin-action`, `room-matrix-contact-archive-action`, `room-matrix-contact-share-action` |
| Agent Markdown blocks | `room-agent-markdown-heading`, `room-agent-markdown-list-item`, `room-agent-markdown-quote`, `room-agent-markdown-code` |
| Friends message history | `room-chat-load-older`, `room-chat-load-older-error` |
| Friends direct photos | `room-friend-photo-picker`, `room-friend-photo-draft`, `room-friend-photo-remove`, `room-friend-photo-error`, `room-friend-photo-open-<messageId>`, `room-friend-photo-preview`, `room-friend-photo-retry`, `room-friend-photo-share` |
| Friends message replies | `room-message-reply`, `room-reply-preview`, `room-cancel-reply`, `room-reply-quote`, `room-reply-load-<messageId>` |
| Friends message reactions | `room-friend-reactions-<messageId>`, `room-friend-reaction-choice-<emoji>`, `room-friend-reaction-remove`, `room-friend-reaction-retry` |
| Workspace and Agent | `room-source-address`, `room-source-code`, `room-source-submit`, `room-agent-list`, `room-agent-<id>`, `room-open-agent-chat` |
| Agent list filters | `room-agent-filter`, `room-agent-scope-<all\|mine\|shared>`, `room-agent-status-<status>`, `room-agent-filter-reset`, `room-agent-filter-empty` |
| Owned Agent text files | `room-owned-text-attachment-picker`, `room-owned-text-attachment-draft`, `room-owned-text-attachment-remove-<index>`, `room-owned-text-attachment-status`, `room-owned-text-attachment-<messageId>-<index>` |
| Owned Agent excerpt draft | `room-agent-excerpt-open-<messageId>`, `room-agent-excerpt-text`, `room-agent-excerpt-select-all`, `room-agent-excerpt-target-<cardId>`, `room-agent-excerpt-insert`, `room-agent-excerpt-cancel`, `room-agent-excerpt-draft`, `room-agent-excerpt-discard` |
| Account draft conflict | `room-account-draft-conflict`, `room-account-draft-keep-local`, `room-account-draft-use-remote` on iPhone. Web and Mac use `account-draft-conflict`, `account-draft-keep-local`, `account-draft-use-remote`. |
| iPhone Agent sharing | `room-agent-share-audience-<audience>`, `room-agent-share-choose-friend`, `room-agent-share-friend-<code>`, `room-agent-share-email`, `room-agent-share-receipt-<audience>`, `room-agent-share-link`, `room-agent-share-active-<audience>-<id>`, `room-revoke-share-<id>`, `room-confirm-share-revoke`. Audience identifiers use `friend`, `email`, `public`, or `unknown` for a legacy active share |
| Friends and QR | `room-friend-list`, `room-friend-query`, `room-friend-lookup`, `room-send-friend-request`, `room-my-qr`, `room-friend-code-done`, `room-start-scanner`, `room-pick-friend-code-photo` |
| Friends list filters | `room-contact-filter`, `room-contact-scope-<all\|favorites\|encrypted>`, `room-contact-tag-filter`, `room-contact-tag-<key>`, `room-show-hidden-contacts`, `room-contact-filter-reset`, `room-contact-filter-empty` |
| Friends contact details | `room-agent-owner-<ownerCode>`, `room-agent-owner-detail`, `room-chat-contact`, `room-contact-identity`, `room-contact-bio`, `room-contact-more`, `room-contact-friend-code`, `room-contact-service`, `room-contact-details-done`, `room-contact-private-alias`, `room-contact-private-note`, `room-agent-owner-message` |
| Featured Friends Agents on iPhone | `room-contact-featured-agent-<index>`, `room-contact-featured-agent-open-<index>` |
| Sharing and approvals | `room-share-agent`, `room-create-agent-share`, `room-manage-shares`, `room-approval-list`, `room-inbox-empty`, `room-inbox-history`, `room-approval-detail`, `room-approval-title`, `room-approval-duration`, `room-choice-<id>`, `room-confirm-choice`, `room-approval-resolved-state` |
| Approval consent and source facts | `room-approval-changed`, `room-approval-response`, `room-approval-execution`, `room-approval-verification` |
| Friends groups | `room-group-create`, `room-group-title`, `room-group-member-<friendCode>`, `room-group-create-submit`, `room-approval-group-invite/<groupId>`, `room-choice-join`, `room-choice-decline`, `room-group-roster-button` |
| Group Agent targeting | `room-group-agent-picker`, `room-group-agent-everyone`, `room-group-agent-<agentId>` |
| Matrix account and recovery | `room-matrix-account`, `room-matrix-connect-managed`, `room-matrix-homeserver`, `room-matrix-user`, `room-matrix-password`, `room-matrix-login`, `room-matrix-recovery-key`, `room-matrix-recover` |
| Encrypted Matrix rooms | `room-matrix-chats`, `room-matrix-room-list`, `room-matrix-chat-<id>`, `room-matrix-message-composer`, `room-matrix-message-send`, `room-matrix-send-unknown`, `room-matrix-load-earlier` |
| Matrix reply references | `room-matrix-reply-jump-<messageId>`, `room-matrix-reply-load-<messageId>`, `room-matrix-reply-unavailable-<messageId>` |
| iPhone Matrix reply draft | `room-matrix-reply-to-<eventId>`, `room-matrix-reply-draft`, `room-matrix-reply-draft-remove`, `room-matrix-reply-draft-unavailable` |
| Unsupported encrypted Matrix attachment | `room-matrix-unsupported-attachment-<messageId>` |
| Matrix encrypted text file preview | `room-matrix-text-file-<messageId>`, `room-matrix-text-file-preview`, `room-matrix-text-file-content` |
| Matrix contact account and acceptance notice | `room-matrix-contact-<roomId>`, `room-matrix-contact-more`, `room-matrix-contact-id`, `room-matrix-contact-server`, `room-matrix-contact-details-done`, `room-matrix-contact-checking`, `room-matrix-contact-unavailable`, `room-matrix-contact-retry`, `room-matrix-contact-checked` |

The iPhone tab bar labels each root page. The top toolbar shows its frequent actions and opens search on demand. The More menu holds Settings, QR, and Agent link actions where available. The Chats filter holds chat type, archive, and encrypted chats. The list heading changes to Archived chats when that filter is active. In direct and group chats, tapping the conversation name opens contact details or group members. Chat rows show a preview when there is a message, and an empty timeline shows loading or retry feedback while history is unavailable.

The iPhone Friends contact profile shows the biography and featured Agents published on the signed-in Friends service when available. An Agent's public card opens through the same service's share flow. The contact's Friends code and service are available in the ellipsis sheet. For encrypted Matrix contacts, the ellipsis sheet holds the acceptance notice and its confirmed identity. Encrypted history stays available from the contact profile.

Friends avatars use the same Friends code in chat lists, conversation titles, contact cards, group rosters and message authors. Group rows compose portraits from joined members. Agent appearance follows the authorized workspace, accepted card or group grant. The encrypted room roster and timeline display Matrix thumbnails when the active Matrix session can read them.

Chats, Friends, and Agents align compact portraits and titles in rounded rows. The pinned strip scrolls with its list. Chat rows include the Agent workspace when available. Rows open on tap and keep their swipe and long-press actions. Chat rows show the latest available message on one line, with an ellipsis at the trailing edge if needed. Visible conversations that do not carry message text in the inbox fetch it through the existing authorized conversation read. Preview reads do not mark a conversation as read. Chat timestamps and unread indicators sit at the trailing edge. Contacts with a direct chat also have a contact details button.

Known workspace connectivity and Agent availability appear on the lower-right corner of the portrait. A filled dot indicates online or ready, and a ring indicates offline. VoiceOver reads the status. Friends and rows with unknown connectivity have no presence mark. Setup, sign-in, and access states remain in the Agent subtitle.

Friends and Agents have a filter menu in the navigation bar. Friends can show favorites or encrypted contacts, narrow Friends records by private tag, and include hidden contacts on demand. Encrypted contacts have their own section and use the encrypted scope independently of Friends preferences. That scope also exposes setup when needed. Agent ownership and status filters combine with search by name, workspace or owner, and description. Clearing filters keeps the current search. Switching accounts clears the search and filters.

New chat can create a Friends group and invite accepted friends. The invite appears in Inbox. Joining opens the existing server conversation and shows messages within its membership history. The group roster identifies the owner and available Agents. The composer starts with Everyone selected. A user can select an authorized Agent for one send, and a confirmed send returns the composer to Everyone.

Eligible owner messages in direct paired Agent chats expose `room-track-run-<runId>` when iOS allows Live Activities. The chat toolbar uses `room-stop-tracking-run` for the selected run. A system activity tap rechecks the exact run before opening the chat. The activity shows a generic label and a distinct phase symbol. Settings can send a generic local test notification using the current iOS authorization.

## Pile In account on macOS, iOS, and Web

The macOS personal login appears in Me, Settings → Account, and Add Friend. It uses the system browser for Apple and Google, with a separate email-code option. The native iPhone workspace uses the system authentication session, and the Web workspace opens a browser sign-in window. All three read the same Friends account using the same verified email. The compatible Expo client has a Friends directory and a separate legacy Matrix entry.

| Surface | `data-testid` / `testID` |
| --- | --- |
| Mac and Friends Web providers | `friends-account-login`, `friends-account-apple`, `friends-account-google`, `friends-account-email-option` |
| Mac and Friends Web navigation | `friends-account-methods`, `friends-account-cancel`, `friends-account-change-email`, `friends-account-enter-email` |
| Native iPhone account sign-in | `room-login`, `room-login-apple`, `room-login-google`, `room-login-email-option`, `room-login-methods`, `room-login-email`, `room-login-code`, `room-login-submit`, `room-login-resend`, `room-login-change-email`, `room-login-enter-email` |
| Expo iOS login and handoff | `friends-mobile-login`, `friends-mobile-apple`, `friends-mobile-google`, `friends-mobile-email-option`, `friends-mobile-email`, `friends-mobile-code`, `friends-mobile-send`, `friends-mobile-verify`, `friends-mobile-error`, `friends-mobile-retry` |
| Expo iOS signed-in account and contacts | `friends-mobile-account`, `friends-mobile-contacts`, `friends-mobile-contact-<code>`, `friends-mobile-logout` |
| Expo iOS workspace switch | `friends-mobile-matrix`, `signin-open-friends`, `settings-open-friends` |

## Agent chat actions (GET-542)

`kind:chat_action` reuses `personal-decision` and its approve/reject controls, with the actual requesting contact, readable operation, exact members/recipient and message preview. No group is created before owner approval. Successful cards show `personal-chat-action-result` and `personal-chat-action-open`, which opens the saved target conversation. The original chat also retains a result receipt; target messages identify the requesting Agent. Reload preserves the group, sender and first message. `dev/chat-tools-acceptance.mjs` verifies this journey and a 390px layout with isolated synthetic data.

## A2A profiles and Tormie notes

Add Agent uses the advertised name when the optional name is blank. Contact profiles show the service's description, skills and examples in `im-a2a-profile` / `im-a2a-skill`. A verified PNG from the authorized card appears in the existing contact avatar. Chat replies render Tormie note results in `im-note-statistics` with the snapshot time, scope and `im-note-statistics-source` link. A visible note credits the connected Agent and describes Pile In’s format and link checks. The reply uses ordinary Markdown when structured data is unavailable.

In a private chat with an authorized Tormie contact, `im-draft-tormie-note` places the selected message in the composer as an editable create request. Send submits the draft for review. Use `im-tormie-note-review` to open the original Tormie review page, then reconcile the original task from its status row. Use `im-tormie-note-dismiss` to end the local wait and continue the conversation while leaving the original outcome unverified. A verified create or update shows `im-tormie-note-saved` with a versioned link in `im-tormie-note-open`.

## Nango and MCP access (GET-538)

Settings → Connections offers separate Agent and tool entries. Add Agent opens the existing local picker or its registry tab, accepts a typed A2A address, and links to the device invitation flow. Personal-service sign-in and the default local assistant settings remain available. Add Tool accepts a typed MCP address or uses the existing Nango OAuth setup. The advanced panel still offers address auto-detection and manual protocol selection. Settings labels installation, detected login, and adapter support separately. When the selected conversation contains a matching run record, its latest recorded status and time appear alongside that Agent or connection.

Tools have a collapsed editor for each MCP connection. Credentials are password inputs held in memory only. Connection defaults choose agents and conversations; chat details (`im-results`) can override agents in just that chat without changing defaults or other chat overrides. Connection-wide enable/tool filters are labeled explicitly. Saving uses a version and replayable client ID; clean editors follow refreshed versions, unsaved editors keep drafts and require an explicit reload after conflicts.

| Surface | `data-testid` |
| --- | --- |
| Nango form and secret fields | `personal-nango-toggle`, `personal-nango-form`, `personal-nango-base-url`, `personal-nango-api-key`, `personal-nango-integration-id`, `personal-nango-connection-id` |
| Nango filter / submission | `personal-nango-tools-toggle`, `personal-nango-tools`, `personal-nango-save`, `personal-nango-cancel`, `personal-nango-error`, `personal-nango-new-attempt` |
| Explicit session renewal | `personal-nango-session-ID`, `personal-nango-expiry-ID`, `personal-nango-renew-ID`, `personal-nango-renew-error-ID`, `personal-nango-renew-new-attempt-ID`, `personal-nango-renew-receipt-ID`, `personal-nango-removal-receipt-ID` |
| Recovery readback / explicit local retirement | `personal-nango-recovery`, `personal-nango-recovery-refresh`, `personal-nango-recovery-retire-ID`, `personal-nango-recovery-cleanup-pending` |
| Global / current-chat access | `personal-mcp-access`, `personal-chat-mcp-access`, `personal-mcp-access-refresh`, `personal-mcp-access-error` |
| Connection editor | `personal-mcp-access-ID-toggle`, `personal-mcp-access-ID-enabled`, `personal-mcp-access-ID-contact-CONTACT`, `personal-mcp-access-ID-thread-THREAD` |
| Save / recovery / override | `personal-mcp-access-ID-save`, `personal-mcp-access-ID-reload`, `personal-mcp-access-ID-error`, `personal-mcp-access-ID-notice`, `personal-mcp-access-ID-version-changed`, `personal-mcp-access-ID-use-default-contacts` |

`dev/mcp-access-acceptance.mjs` uses a synthetic Nango server and isolated workspace to exercise real form submission, token isolation, scope persistence, conflict recovery, renewal, per-chat overrides and 390px layout. `dev/mcp-native-acceptance.mjs` runs the Nango create/read/scope/renew/delete journey through the real fixed Electron IPC with a hidden window and isolated profile. Provider account acceptance is separate.

## First conversation: 阿屋 Roo (GET-518)

New workspaces open one persistent guide DM, identified by the product mascot. Configuration detection is distinct from successful execution. Existing profiles keep their normal entry; Settings → 测试与引导 deliberately reopens the guide without clearing data. The inline guide uses existing contact/discovery/connection/role flows and approvals.

In a new Mac workspace, Roo can open the configured official Matrix welcome room. After the app confirms membership, `workspace-official-welcome` shows the welcome message and `workspace-official-welcome-open` opens the room. An unresolved join exposes `workspace-official-welcome-retry`. The person’s marked join appears as a contact card in the room, where another member can use the existing add-contact action. [Official welcome room](matrix-events.md#official-welcome-room)

Existing unbound Roo and historical Roomie companions use the saved local default, then Codex, Claude Code and Pi when eligible. This works after onboarding is complete. The original Roomie conversation and identity survive the upgrade, and its settings show the selected local model through the normal Agent information card. A later authentication/configuration failure keeps the selected backend and exposes its current state.

| Surface | `data-testid` |
| --- | --- |
| Guide / backend | `workspace-guide`, `workspace-guide-backend` |
| Environment / local contacts | `workspace-guide-discover`, `workspace-guide-local` |
| Connections/device requests / roles | `workspace-guide-connect`, `workspace-guide-roles` |
| Owner name / finish / saved | `workspace-owner-name`, `workspace-guide-finish`, `workspace-guide-completed` |

`node dev/agentroom-acceptance.mjs` and `--native` check guide entry/actions and profile isolation. The old welcome remains a fallback for bootstrap fixtures without a guide.

Personal device sharing lives under Settings → Connections. `device-sharing`, `device-sharing-form`, `device-sharing-name`, `device-sharing-address`, `device-sharing-recipient`, `device-share-{contactId}`, `device-sharing-save`, `device-sharing-disable`, `device-sharing-resume`, `device-sharing-state`, `device-sharing-edit-grant`, `device-sharing-reveal`, `device-sharing-hide-invite`, `device-sharing-revoke`, `device-sharing-url`, `device-sharing-token`, `device-sharing-copy`, `device-sharing-retire-legacy`, and `device-sharing-open-request` cover the host flow. The existing `personal-node-*` enrollment IDs remain compatible. `personal-node-paste` and `personal-node-invitation` accept an explicitly pasted invitation without clipboard-read permission. Avatar `im-presence-dot` retains `data-state=online|reconnecting|offline|attention|unknown` for the raw API projection. Its `data-status` describes the visible signal and can also be `working`, `waiting` or `configured`. Contact rows, `im-contact-presence` in contact details and settings, and `im-header-status` in direct chats expose the same readable status with source information. Contact details show the source device's last successful check when live presence is unavailable. Local-only people have no online badge. See the [device setup and readiness limits](personal/peer-devices.md).

Mac Matrix friend rows and cards expose `matrix-contact-presence` with `data-state=online|unavailable|offline`. Friend chat headers use `im-header-status` and avatars use `im-presence-dot` for known online and offline states. `matrix-share-presence` is the account settings toggle for the current device.

Personal automatic Bot avatars use `im-avatar` with `data-avatar-source="bot"`; the image uses `im-avatar-image`. An explicit persona icon takes precedence. Native service images arrive as bounded PNG data URLs, with the service brand as fallback.

## Pile In first-use and test mode

The empty chats home offers onboarding without blocking sidebar navigation or legacy links. Settings adds a 测试与引导 tab. Test profiles show a persistent mode label. Test-only reset rotates to a fresh profile; the normal workspace never has that reset button.

| Element | `data-testid` |
| --- | --- |
| Welcome / owner name | `workspace-welcome`, `workspace-owner-name` |
| Start / role setup / connect | `im-welcome-start`, `workspace-welcome-agents`, `workspace-welcome-connect` |
| Preferences / reopen | `personal-tab-testing`, `workspace-tools`, `workspace-reopen-welcome` |
| Enter / reset / return | `workspace-enter-test`, `workspace-reset-test`, `workspace-leave-test` |
| Persistent mode | `workspace-mode` (`data-test-mode`) |

`node dev/agentroom-acceptance.mjs` and `--native` cover welcome persistence, reopen, profile isolation and recovery using synthetic data. Details: [testing](personal/testing.md).

## Local quick add and Agent cards (GET-498)

All Add Contact entries and the welcome local-assistant action open the same local-first picker. Installed, supported assistants with detected login and valid model configuration come first; recent direct chats order otherwise equivalent candidates, then names provide a stable fallback. “最近聊过” is conversation evidence, not execution verification. Each row offers one action: adopt the stable contact and open chat, open an already adopted contact, or check login/configuration. Model errors open the existing contact editor; login goes to connection settings. Unsupported installed adapters are disclosed separately without a chat action. Opening chat sends no greeting and runs no model. Lost adoption receipts reuse the same clientId, failed chat opens preserve adoption, and refresh retains visible rows but disables stale actions until revalidated.

Custom roles and human contacts are secondary picker actions. The role editor places assistant binding before name/instructions; appearance and model/username/biography are disclosed on demand. Closing disclosures retains their values; invalid fields reopen their containing disclosure. Existing connections and backend identity are preserved.

| Surface | `data-testid` |
| --- | --- |
| Welcome / contacts entry | `workspace-welcome-local`, `im-local-add-entry` |
| Picker / fresh check / retry | `im-local-picker`, `im-local-refresh`, `im-local-retry` |
| Candidate / single row action | `im-local-candidate-<agentId>`, `im-local-action-<agentId>` |
| Unsupported disclosure / empty / connect | `im-local-other`, `im-local-empty`, `im-local-connect-empty`, `im-local-connect` |
| Secondary role / human entry | `im-local-customize`, `im-local-human` |
| Editor disclosures | `im-contact-appearance`, `im-contact-advanced` |
| Shared contact/profile card | `im-agent-card`, `im-agent-card-model`, `im-agent-card-thinking`, `im-agent-card-quota`, `im-agent-card-source`, `im-agent-card-refresh`, `im-agent-card-error`, `im-agent-card-capabilities`, `im-agent-card-access`, `im-agent-card-meter`, `im-agent-card-details`, `im-agent-card-details-toggle`, `im-agent-card-history-toggle`, `im-agent-card-history-data`, `im-agent-card-history-retry`, `agent-origin-tag`, `im-contact-business-card`, `im-contact-share` |
| Local human contact card | `im-contact-human-card`, `im-start-chat`, `im-edit-contact` |
| Private labels on personal contact cards | `contact-labels`, `contact-label-edit`, `contact-label-input`, `contact-label-add`, `contact-label-chip-<id>`, `contact-label-choice-<id>` |
| Label filtering and management | `contact-label-filter-toggle`, `contact-label-filter-<id>`, `contact-label-manage`, `contact-label-rename-<id>`, `contact-label-delete-<id>`, `contact-label-confirm-delete`, `contact-label-retry` |
| Agent availability disclosures | `im-agent-group-offline`, `im-agent-group-setup`, `im-start-group-offline`, `im-start-group-setup`. Summaries append `-toggle` |
| 访客对话与公开名片 | `agent-share-conversation`, `agent-share-inbox`, `agent-share-profile-open`, `agent-shared-profile`, `agent-shared-model`, `im-agent-sharing-model` |
| 创建 Agent 分享链接 | `im-agent-sharing-connection`, `im-agent-sharing-retry`, `im-agent-sharing-connection-help`, `im-agent-sharing-create`, `im-agent-sharing-link-<id>`, `im-agent-sharing-link-<id>-copy` |

Personal contact and Agent cards can use the same private labels. Cards show up to three chips and expand to expose the remaining labels. Clicking a chip opens the filtered directory. Multiple selected labels are combined with AND and can be used with the People or Agent filter. Rename applies to the entire workspace and delete shows the number of affected card assignments.

Contact and Agent presence badges show “在线” or “离线” when available. An unobserved or private state has no badge. A2A services with a discovered card use a lightweight Agent Card check every 30 seconds and show offline after two consecutive transport failures. Authentication rejection clears the badge. Saved A2A contacts stay visible while awaiting a signal. The task-progress polling cadence is independent.

The contact directory prioritizes saved, usable Agents, with local execution first. Offline and setup rows collapse when usable Agents exist and expand for matching searches or labels. The compact rows show only the status or a source needed to distinguish a duplicate name. Automatic names omit known provider and device noise, while custom names stay intact. Contact details and the chat-header profile share the Agent card. It shows known adapter capabilities, device access, next-message model and thinking, and reported quota windows with accessible remaining-percentage meters. Zero stays visible, unknown quotas explain the reason, and reset times, credits, source and stale observations stay readable. Source tags identify local and enrolled remote Agents, with the enrolled device name where available. The local Codex account may include a plan and a separate seven-day usage disclosure. Connection and reply details can be expanded. Generated remote handles are listed in connection details. “重新读取” refreshes just this contact and preserves the last available information on failure. The meter, refresh icon and disclosure honor reduced motion. Remote nodes forward only public configuration and usage metadata. Older peers that omit it remain unknown. Isolated synthetic acceptance uses `node dev/local-agent-cards-acceptance.mjs` or `--native` with `AGENTROOM_CARDS_EVIDENCE_DIR`.

Eligible contacts open Friends sharing from `im-contact-share`. The Agent profile, sharing preview and received card use the original Agent name, description and portrait. Desktop and Web expose `agent-card-name` and `agent-share-description`. The native Agent card uses `room-agent-card-name` and `room-agent-card-description`. A Friends link keeps the card details captured when it was created. The basic share form offers a per-link description, welcome message and up to three starter questions. The advanced disclosure previews optional card entrance, portrait motion and a start-button cue. Motion plays briefly and respects Reduce Motion. In an empty writable conversation, selecting a starter fills an empty composer and focuses it for editing. The recipient uses the regular Send button. Desktop selectors include `im-agent-share-description`, `im-agent-share-welcome`, `im-agent-share-starter-{index}`, `im-agent-share-advanced`, `im-agent-share-motion-{entrance|avatar|cue}`, `im-agent-share-preview`, `im-agent-share-replay` and `agent-share-starter-{index}`. iOS uses `room-share-agent-description`, `room-share-agent-welcome`, `room-share-agent-starter-{index}`, `room-share-advanced`, `room-share-motion-{entrance|avatar|cue}`, `room-share-preview`, `room-share-replay` and `room-share-starter-{index}`. Federated friend cards display the owner's chosen avatar, reported availability, collaboration capability and the skill names they shared.

## macOS updates

On packaged personal desktop builds, a compatible newer release adds an update control above Refresh in the lower-left rail. Hover or keyboard focus reveals the version change. Clicking downloads and automatically restarts when the workspace is idle. Pending work shows the waiting card and the option **稍后更新**. Manual checks are available in the Pile In menu.

| Element | `data-testid` |
| --- | --- |
| Update action / version tooltip | `im-update` / `im-update-tooltip` |
| Postpone the queued restart | `im-update-postpone` |
| Manual check feedback | `im-update-status` |

## Personal conversation workspace

The Mac Electron app opens the personal workspace by default. Its renderer shares `apps/personal` UI, uses the dedicated `window.agentStudioPersonal` preload and fixed IPC, and leaves API HTTP to its owned utility. It does not read the old session or start legacy connectors. Personal data belongs to the Electron profile's `personal` directory; the auxiliary web build has separate `.local/personal` data. See [setup](personal/README.md) and [the IPC contract](api.md#default-personal-desktop-ipc).

The existing native window and traffic lights remain. Closing hides it while work continues; Dock activation reopens it, and quit closes its utility. Native menu commands are New (`⌘N`), Search (`⌘K`) and Settings (`⌘,`). macOS Messages informs navigation and reading comfort; Pile In has its own [visual language](personal/visual-language.md). A quiet sidebar frames rounded gray Agent reply bubbles in direct and group chats, including streaming replies, while deep slate-blue outgoing bubbles identify the owner's messages. Contact identity is aligned with the conversation toolbar. There is no top-left app logo. Narrow widths use a single list or chat with Back. Reload/deep links restore the selected chat. A save action opens the native dialog, then reports the saved artifact's byte hash.

| Messenger element | `data-testid` |
| --- | --- |
| App / navigation | `im-app`, `im-nav-chats`, `im-nav-contacts`, `im-nav-discover`, `im-nav-approvals` |
| Discovery / search / connection entry | `discovery-page`, `discovery-search`, `discovery-add` |
| Discovery contacts and public catalog | `discovery-open-local-<contactId>`, `discovery-open-connection-<contactId>`, `discovery-result-<catalogId>` |
| Discovery preview and device selection | `discovery-preview`, `discovery-preview-close`, `discovery-preview-confirm`, `discovery-preview-retry`, `discovery-device-agent-<agentId>`, `discovery-error`, `discovery-notice` |
| New / settings / search / refresh | `im-new`, `im-settings`, `im-search`, `im-refresh` |
| Owner profile / list toolbar / integrated search | `im-profile`, `im-list-toolbar`, `im-search-group` |
| Native window drag strip | `im-window-drag` |
| Filter disclosure / options | `im-filter-toggle`, `im-filter-options` |
| List filters | `im-filter-all`, `im-filter-group`, `im-filter-agent`, `im-filter-human`, `im-filter-history` |
| Conversation filters | `im-filter-pinned`, `im-filter-attention` |
| Pinned conversations / pin toggle | `im-pinned`, `im-pin-<conversationId>` |
| Pin context menu / toggle / reorder | `im-conversation-menu`, `im-menu-pin`, `im-pin-earlier`, `im-pin-later` |
| Chat / contact / approval rows | `im-chat-<id>`, `im-contact-<id>`, `im-approval-<id>` |
| Conversation message preview | `im-chat-preview` (scoped to `im-chat-<id>`) |
| New conversation / group / contact | `im-welcome-start`, `im-new-group`, `im-new-contact`, `im-start-<contactId>` |
| Contact profile / start / edit | `im-contact-detail`, `im-start-chat`, `im-edit-contact` |
| Full provider name / editor source / suggested name | `im-contact-source-name`, `im-contact-name-source`, `im-contact-name-suggestion` |
| Contact editor / fields | `im-contact-editor`, `im-contact-name`, `im-contact-handle`, `im-contact-description`, `im-contact-backend`, `im-contact-instructions`, `im-contact-save` |
| Per-Agent model and thinking depth | `im-agent-options`, `im-model-select`, `im-model-thinking`, `im-profile-refresh`, `im-model-provider`, `im-model-name` |
| Explicit Pi identity / avatar choices | `im-extract-identity`, `im-avatar-icon-<icon>` |
| Live reply slot / partial | `im-response-<runId>`, `im-streaming-message` |
| Group editor / name / members / policy | `im-group-editor`, `im-group-name`, `im-group-search`, `im-member-<contactId>`, `im-policy-<contactId>`, `im-group-save` |
| Automatic group portrait / member tiles | `im-group-avatar-editor`, `im-group-avatar-preview`, `im-group-avatar-collage`, `im-group-member-avatar` |
| Group motif / color | `im-group-motif-<room\|spark\|code\|compass\|leaf\|coffee>`, `im-group-color-<teal\|blue\|violet\|orange\|rose>` |
| Conversation / contact information / create group | `im-main`, `im-chat-info`, `im-promote-group`, `im-back` |
| Messages / content / actions / running state | `im-timeline`, `im-message` (`data-contact-id`), `im-message-content`, `im-message-actions`, `im-reply-message`, `im-run-status` |
| Group task stage evidence | `im-group-task-stage` beside the attributed completed message |
| Group task actions | `im-group-task-cancel`, `im-group-task-reconcile`, `im-group-task-details` inside `im-response-<runId>` |
| Original quoted message / unavailable | `im-reply-quote`, `im-reply-quote-unavailable` |
| Avatar / group sender profile | `im-avatar` (`data-avatar-source`), `im-message-avatar` |
| Desktop working directory in chat / Agent default | `im-chat-working-directory`, `im-agent-working-directory`. Use their `-options`, `-managed`, `-add`, `-retry`, or `-<projectId>` suffixes. The chat also has `-inherit`. |
| Composer / text / send / file / mentions | `im-composer`, `im-message-input`, `im-send`, `im-attach`, `im-mention-open`, `im-mention-list`, `im-mention-<contactId>` |
| Composer tool quick access | `im-open-quick-chat-tools`, `im-quick-chat-tools`, `im-quick-chat-tool-address`, `im-quick-chat-tool-preview`, `im-quick-chat-tool-preview-result`, `im-quick-chat-tool-confirm`, `im-quick-chat-tool-token-toggle`, `im-quick-chat-tool-token` |
| Tool authorization in the active chat | `im-quick-chat-tool-attach-<connectionId>`, `im-quick-chat-tool-agent-<connectionId>-<contactId>`, `im-quick-chat-tool-preview-agent-<contactId>`, `im-quick-chat-tool-enabled-<connectionId>`, `im-quick-chat-tool-error`, `im-quick-chat-tool-notice`, `im-quick-chat-tool-refresh`, `im-quick-chat-tool-unavailable` |
| Pending plain text in an existing local direct chat | `im-pending-chat-send` inside its outgoing `im-message`. The pending row disappears after a confirmed local write or a definitive rejection. An unconfirmed submission keeps its original request for retry. Drafts from before this feature continue to show `im-send-recovery`. |
| Emoji insertion / individual choice | `im-composer-emoji`, `im-composer-emoji-<emoji>` |
| Draft attachment list / item / preview / remove (zero-based index) | `im-draft-files`, `im-draft-file`, `im-draft-preview-<index>`, `im-draft-remove-<index>` |
| Record voice / stop / cancel / attachment preview and download | `im-record`, `im-record-stop`, `im-record-cancel`, `im-attachment-image`, `im-attachment-audio`, `im-attachment-save`, `im-message-attachment`. With a text caption, each file is shown in its own `im-file-message` below the caption. |
| Approvals / return | `im-pending-bar`, `im-approval-open-chat`, `im-approval-receipt`, `im-approval-receipt-history` |
| Relationship approval rows / detail | `im-approval-relationship-people`, `im-approval-relationship-groups`, `im-approval-relationship-agents`, `im-approval-relationship-detail` |
| Relationship actions / failure | `im-approval-accept`, `im-approval-decline`, `im-approval-withdraw`, `im-approval-error`, `im-approval-agent-identity`, `im-approval-agent-outgoing` |
| Approval modes and count | `im-approval-modes`, `im-approval-pending`, `im-filter-outgoing`, `im-filter-history`, `im-approval-count` |
| Approval category and empty state | `im-filter-people`, `im-filter-groups`, `im-filter-agents`, `im-filter-operations`, `im-approval-empty` |
| Resolved incoming Matrix Agent call | `matrix-agent-approval-history`, `matrix-agent-approval-execution` |
| Approval source / contact / original chat | `im-approval-source`, `im-approval-contact`, `im-approval-source-chat` |
| Approval sender in each row and detail | `im-approval-sender-name` (scope to the row or source section) |
| Matrix requester on a local tool decision | `im-approval-matrix-requester` |
| Matrix identity on relationship approvals | `im-approval-matrix-id`, `im-approval-matrix-id-toggle` |
| Related request / expand and collapse | `im-approval-request-text`, `im-approval-request-toggle` |
| History / scratch / mode / recovery | `im-new-notes`, `im-send-options-toggle`, `im-task-mode`, `im-task-connection`, `im-send-recovery` |
| Results / records / artifacts | `im-results`, `im-conversation-details`, `im-artifact`, `im-execution-record`, `im-message-artifact` for a separate Markdown card on explicit tasks and reports |
| Standalone website addresses | `im-web-link-card` in personal, Friends and shared Agent chats. Desktop Matrix retains `matrix-web-link-card`. The isolated shared-Agent Mac window reveals the selectable URL as `im-web-link-address`. |
| Rail / list / skip | `im-rail`, `im-list-panel`, `im-skip` |
| List scroll surface | `im-list-scroll` (a fresh surface when switching sections) |
| Focus reading / reveal list | `im-focus-toggle` (`aria-expanded`, `aria-controls`) |
| Workspace connection and recovery | `im-connection-warning`, `im-reconnect`, `im-error`, `im-dismiss-error` |

The approval page combines Friends and Matrix relationship requests, verified Agent calls and collaboration reviews, visitor requests, local group proposals and capabilities, and workspace operation authorizations. Pending, Sent, and History have visible controls. Search and category filtering apply within each mode. Rows use source-provided timestamps and a stable selection key. The rail counts only requests awaiting the owner's choice. The receipt opens the exact resolved record once it is available. Provider choices and runtime permission cards remain in their source conversation. See [approval center design](personal/approval-center.md).

In History, resolved incoming Matrix Agent calls show the original request, the owner's decision and processing time, and the permission duration when available. The record remains visible after the original chat closes.

The owner profile opens Agent sharing for the current Matrix source account and device, starting on sharing and grants. The Chats icon returns to the regular conversation list and preserves its search and filter. Pending requests are counted on the Approvals icon. Incoming external conversations are absent from the normal chat list. Direct friend Agent callers using compatible devices see the owner disclosure before the first shared send and must acknowledge it. The owner can then open a read-only history of shared requests and replies accepted by the Matrix server for delivery, or filter sharing and grants by Agent. An approval for a shared direct Agent call links to that read-only conversation. Sharing with a verified friend preserves their other selected Agents and advanced sharing options. The external conversation view shows the friend, Agent, number of shared requests, and last use or the latest request time if the Agent has yet to run. The read-only timeline identifies the speaker, timestamps each turn and displays its recorded state when a shared reply is unavailable. The conversation filter and the Agent selected for sharing stay independent. The sharing view puts friends with current grants first, then other shared friends. Grant rows show last use, expiry and remaining uses where available. Active and exhausted grants still in use can be revoked. Other grants are available under History within each friend's entry.

| Agent activity surface | Test IDs |
| --- | --- |
| Navigation | `im-nav-chats`, `im-profile`, `im-me-agent-sharing`, `im-nav-approvals` |
| First direct message | `matrix-agent-owner-disclosure`, `matrix-agent-owner-consent`, `matrix-agent-call-submit` |
| Read-only activity and history | `owner-agent-activity`, `owner-agent-activity-back`, `owner-agent-activity-conversations`, `owner-agent-activity-row`, `owner-agent-activity-history`, `owner-agent-activity-more` |
| Empty results and retry | `owner-agent-activity-empty`, `owner-agent-activity-clear-filter`, `owner-agent-activity-load-error`, `owner-agent-activity-retry` |
| Share with friends and manage grants | `owner-agent-activity-sharing`, `owner-agent-activity-agent`, `owner-agent-activity-friend`, `owner-agent-activity-share`, `owner-agent-activity-grant`, `owner-agent-activity-grant-history`, `owner-agent-activity-revoke`, `owner-agent-activity-mutation-status` |

Local action rows and details identify the requesting Agent, original conversation, and bound request where available. Fallback names preserve an attributable service identity. Relationship details show the person, room or affected Agent and use the domain's existing actions. Matrix Agent calls preserve the explicit duration and selected file revisions. A changed workspace version keeps the conflict visible with the original review controls.

Every personal conversation uses this Messenger shell, including old `?workspace=tasks&thread=…` links and scratch drafts (`?thread=new`). The old workspace parameter is removed without replacing the shell. Historical threads retain their IDs, mode/connection and draft recovery keys; no message is sent during migration. The conversation title opens its contact/group information; the single `im-results` information button opens result versions and execution records. A reply linked to a saved result exposes that result directly and opens the same reader with the original artifact ID. Standalone HTTP(S) URLs use the same local domain-and-path card for human and Agent messages, with external navigation on click where the host allows it. The isolated shared-Agent window reveals the exact address for copying. `im-new-notes` continues the old unsent scratch draft or starts local organization. Native New Chat opens the conversation picker.

Conversation-list message previews render Markdown emphasis, inline code and strikethrough on a single ellipsized line. Headings, lists, tables and code blocks are flattened into inline content with spaces; links show their label and images their alternative text, without adding interactive controls or fetching images inside the conversation button. Approval and running status still take precedence.

Matrix message content uses `matrix-message-text` within `matrix-message`.

In Matrix direct chats, the avatar aligns with the top of the message content. At desktop widths with a mouse or trackpad, reply and reaction controls appear beside the bubble on hover or keyboard focus. Existing reactions stay below the message.

Matrix, local Agent and legacy Friends conversations use the same reaction artwork and compact chips. Chips group identical reactions, show a count from two people, and tint the viewer's own selection. The seven bundled [Fluent Emoji Flat assets](https://github.com/microsoft/fluentui-emoji/tree/1ffb34c752ecf5d402f04cfb4b392c77f57c54bc) retain their MIT license. Reactions are still stored and sent as Unicode. The picker avoids the window edge and returns focus to its trigger when dismissed with Escape.

While a local Agent is preparing, thinking, writing, or saving a reply, a compact status label appears in that reply's slot. It follows the reported phase and clears when the completed reply is shown.

Personal, federated, Friends, guest group and shared Agent composers insert emoji at the caret or replace the selection. The picker returns focus to the draft after insertion. Enter sends and Shift+Enter inserts a newline. Enter during IME composition leaves the draft in the input method.

Completed direct replies display their Markdown content without a sender name, model, per-message time, delivery checkmark or original-artifact link. Groups show a compact sender and trusted owner/friend/AI label. Direct replies have no repeated avatar; groups retain an avatar button with the sender's accessible name and hover title. Incomplete replies, local-only human delivery and actionable run states remain visible. Reply/copy tools appear on hover or keyboard focus; touch devices give them a separate row. Day separators and sidebar update times remain orientation aids. Normal connected status and composer keyboard hints are omitted. Focus mode hides the conversation list while keeping the navigation rail available; its toolbar button and shortcuts reveal the list before changing screens. The message timeline uses a slim, rounded scrollbar with a transparent track (6 CSS pixels in Electron), a muted thumb that becomes clearer on hover or keyboard focus, and stronger visibility in increased-contrast or forced-color modes.

Chat bubbles keep their existing colors, width, padding and rounded shape. Within a bubble, Markdown uses a compact conversation rhythm: 15px text at 1.7 line height, 10px between blocks, 16px before headings and 6px after them, with tighter nested lists. Fenced code has a language label (or “代码”), a separate copy header and a keyboard-focusable horizontal scroll area; copying preserves the code whitespace and excludes the header. Its selectors are `im-code-language`, `im-code-copy` and `im-code-content`. Tables scroll within the bubble. These compact styles are scoped to chat bubbles; reading panels keep their document typography.

The left rail contains the owner's profile, chats, contacts and approvals, with refresh and settings at the bottom. The owner avatar opens My Profile. Selection uses icon color and a soft rounded surface, with no leading bar. The native personal window reserves a 42px drag strip above the three panes for its system traffic lights; all panes start below it, including focus and narrow detail views. The list has no redundant screen heading. Its top row combines a search input, a separate filter disclosure inside the same field surface, and an adjacent plus button. Search and filtering compose without opening each other; opening a conversation preserves the current chat query and filter. Contacts and approvals have their own filter choices, reset when switching screens.

Local conversations, Matrix chats, and friends’ Agent chats share one list. Pinned conversations appear first in saved order, then other conversations appear by most recent activity. Each conversation has one row. Pin or unpin a conversation in its right-click menu (`Shift+F10`) or with its pin button. Move a focused pinned conversation with `Alt+Up/Down` or the menu. `Alt+Left/Right` continues to work. Search and filters apply to both sections. The existing `agentstudio.messenger.pins` preference persists across reloads and synchronizes between windows of the same profile. Matrix pin IDs include the signed-in account; temporarily unavailable pins are retained. A failed local save is reported in the list.

Automatic avatars use bundled official images for Codex/ChatGPT, Claude, Pi, Gemini CLI and OpenCode. Agent identities use rounded square portraits; human contacts remain circular. Native personal-service identities use the existing catalog's exact connection ID to select Grok Bot, Muse, Dots or Cue images; display names are never used to guess a provider. Explicit custom icons and colors remain user-owned. Human contacts use stable local illustrated portraits. Role agents without an explicit portrait use deterministic local Bottts robots; agents never fall back to name initials. Assets load locally without external avatar requests or changes to the renderer CSP. Brand provenance lives in `packages/brand/README.md`. These are product marks, not a claim that a provider verified a persona or supplied a live per-agent portrait.

Group portraits are always composed automatically from current member avatars, including the owner, with at most nine distinct members in membership order. Three members use a large triangle, four use a two-by-two grid, and five to nine use centered rows. Historical groups with fewer than three members show the other member (or the owner when alone). Group information shows a live preview with no picture, motif, color or reset controls. List rows, pinned portraits, headers and empty conversations use the same composition and refresh when membership or contact avatars change. Legacy custom portrait metadata is retained for compatibility but cannot override the member collage. `im-avatar` retains `data-avatar-source="group"`; `data-group-avatar-kind` is `members`, `peer` or `default` (empty fallback), and `data-member-count` identifies the displayed member count. Embedded tiles use `im-group-member-avatar` and `data-member-id`, without activity or presence decorations.

Above 760 CSS pixels, the sidebar button or `⌘` (`Ctrl+` off Mac) hides the list for focused reading. The preference survives reload. Search (`⌘K`) and rail navigation reveal it again; collapsing from inside the list moves keyboard focus to its toggle. Dialogs keep these shortcuts inactive. At 760 CSS pixels and below, the normal list/chat Back flow takes precedence, so a saved focus preference never removes navigation. Navigation uses neutral materials; the macOS personal window uses native sidebar vibrancy that follows window activity, while the reading pane stays opaque. Reduced transparency uses solid surfaces, reduced motion disables transitions, and increased contrast strengthens text and selection. See the [design reference and implementation order](personal/macos-design.md).

The shared reader, connection preferences and decision cards retain these IDs:

| Element | `data-testid` |
|---|---|
| Decision / approve / reject | `personal-decision`, `personal-decision-approve`, `personal-decision-reject` |
| Exact tool or message preview | `personal-decision-preview-open`, `personal-decision-preview` |
| Inline decision (same `data-decision-id` as inbox) | `im-inline-decision` |
| Exact conversation authorization / status / revoke | `personal-decision-approve-conversation`, `personal-decision-grant`, `personal-decision-revoke` |
| Original application instruction / real native opener when available | `personal-decision-original`, `personal-decision-open-original` |
| Reader / save / font / save receipt | `personal-reader`, `personal-reader-download`, `personal-reader-font`, `personal-save-receipt` |
| Modal / close / tabs | `personal-modal`, `personal-modal-close`, `personal-tab-connections`, `personal-tab-memory`, `personal-tab-about` |
| Preferences content / connection jumps | `personal-preference-panel`, `personal-jump-mac`, `personal-jump-agents`, `personal-jump-servers`, `personal-jump-tools`, `personal-connections-heading-tools` |
| Agent sources / jump targets | `personal-add-agent-local`, `personal-add-agent-directory`, `personal-jump-services`, `personal-connections-heading-add-agent`, `personal-connections-heading-remote` |
| Typed and automatic connection entry / recorded run fact | `personal-add-a2a`, `personal-add-mcp`, `personal-own-service`, `personal-connection-run-fact` |
| Native service groups / management | `personal-service-instances-<service>`, `personal-service-instances-toggle-<service>` (more than two instances), `personal-service-remove-<instanceId>` |
| Advanced entry / address fields and actions | `personal-add-connection`, `personal-connection-name`, `personal-connection-type` (advanced only), `personal-connection-url`, `personal-connection-save`, `personal-connection-cancel` |
| Optional Bearer disclosure / password field | `personal-connection-auth-toggle`, `personal-connection-token` |
| Memory / save | `personal-memory-input`, `personal-memory-save` |

`node dev/messenger-acceptance.mjs` tests contacts and direct/group replies, including remote chat without per-message approvals. `node dev/conversation-acceptance.mjs` tests legacy links, exact pending-request migration, creation-response races and historical tools. Both accept `--native` after desktop build, use isolated profiles and synthetic data; the history fixture uses the existing mock keychain switch only for its fresh test profile. `node dev/personal-connect-synthetic.mjs --synthetic` also exercises two direct Muse chat turns through the real native connector against the existing fake service, while retaining an explicit Cue task approval. The complete reading/connection/browser edge checks use the same Messenger IDs.

### Friends

The personal Contacts screen opens Friends through `im-friends-open` or the add-contact picker's `im-local-add-friend`. A configured service hosts the same friends panel at `/friends`. Profile invitations and shared Agents use URL fragments. The landing offers browser continuation, the Mac client, a Mac download and copying the link. Friend requests require an explicit send, and linked Agents open with the target preselected after verifying access through the existing group view.

Confirming a named recipient for an Agent draft saves their exact Friends code for that reply in the local profile. Reopening or reloading restores the confirmed recipient and waits for an explicit retry with the original request ID. If that recipient is unavailable, the draft stays with the original recipient and still requires an explicit retry when the relationship is restored. A new Agent draft requires its own recipient confirmation.

| UI | Test hook |
| --- | --- |
| Public card, registration and search | `friends-panel`, `friends-name`, `friends-register`, `friends-my-code`, `friends-search`, `friends-find`, `friends-result` |
| Friends diagnostic and retry | `friends-error`, `friends-unconfigured`, `friends-retry`, `friends-copy-diagnostic`, `friends-diagnostic-text`, `friends-notice` |
| Email search and account privacy | `friends-email-unavailable`, `friends-email-invite-copy`, `friends-email-discovery` |
| Link and requests | `friends-create-invite`, `friends-invite-url`, `friends-show-invite`, `friends-revoke-invite`, `friends-invite-preview`, `friends-request`, `friends-accept-<code>`, `friends-decline-<code>`, `friends-withdraw-<code>` |
| Share landing | `friends-share-entry`, `friends-share-continue`, `friends-share-desktop`, `friends-share-download`, `friends-share-url`, `friends-share-invalid`, `friends-share-switch-account` |
| Friend conversation | `friends-open-<code>`, `friends-chat`, `friends-message-input`, `friends-send`, `friends-message` |
| Agent draft handoff | `im-draft-to-friend`, `friends-draft-preview`, `friends-draft-recipients`, `friends-draft-select-<code>`, `friends-draft-confirmed-recipient` |
| Friends direct chat | `friends-social-chat-<code>`, `friends-chat`, `friends-friendship-notice`, `friends-chat-contact`, `friends-message-contact`, `friends-message-date` (the latter two in the desktop workspace) |
| Replies in Friends direct messages and groups | `friends-reply-message`, `friends-reply-preview`, `friends-cancel-reply`, `friends-reply-quote` (message rows expose `data-friend-message-id`) |
| Social profile and following | `friends-social-profile`, `friends-following-count`, `friends-follower-count`, `friends-follow`, `friends-social-<code>`, `friends-social-message`, `friends-social-chat-<code>` |
| Profile editing and Agent showcase | `friends-profile-edit`, `friends-profile-editor`, `friends-profile-save`, `friends-featured-add`, `friends-profile-featured-agent`, `friends-profile-agent-link`, `friends-profile-presence` |
| Friend groups | `friends-groups`, `friends-group-new`, `friends-group-title`, `friends-group-pick-<code>`, `friends-group-create`, `friends-group-join-<id>`, `friends-group-open-<id>`, `friends-group-chat`, `friends-group-back` |
| Group Agent sharing and messages | `friends-group-roster-toggle`, `friends-group-codex-picker`, `friends-group-share-recipients`, `friends-group-codex-share`, `friends-group-agent-<id>`, `friends-agent-share-link-<id>`, `friends-agent-share-url`, `friends-shared-agent-status`, `friends-group-target`, `friends-group-input`, `friends-group-send`, `friends-group-message` (`data-agent-id` on Agent replies) |

### 个人 Messenger 的 Matrix 会话

| UI | Test hook |
| --- | --- |
| 好友和账号连接 | `im-friends-open`, `matrix-account`, `matrix-managed-retry`, `personal-tab-account`, `matrix-advanced`, `matrix-connection`, `matrix-login`, `matrix-homeserver`, `matrix-username`, `matrix-password`, `matrix-register-toggle`, `matrix-login-submit`, `matrix-use-managed` |
| 加密历史密钥导出与导入 | `matrix-keys-open`, `matrix-keys-mode`, `matrix-keys-password`, `matrix-keys-confirm`, `matrix-keys-submit`, `matrix-keys-result`, `matrix-keys-error` |
| 退出账号和恢复 | `matrix-logout`, `matrix-forget-session` |
| 好友和邀请 | `friends-search`, `friends-find`, `friends-matrix-result`, `friends-matrix-request`, `friends-matrix-open-chat`, `friends-matrix-invite-open`, `friends-matrix-invite`, `matrix-invitations`, `matrix-invitation`, `matrix-outgoing`, `matrix-accept`, `matrix-reject`, `matrix-friend-remove`, `matrix-friend-remove-confirm`, `matrix-friend-removal-retry`, `matrix-contact-history-open`, `matrix-contact-history` |
| 群聊 | `matrix-group-open`, `matrix-group-title`, `matrix-group-member`, `matrix-group-create` |
| 群 Agent | `matrix-group-agent-open`, `matrix-group-agent-panel`, `matrix-group-agent-own`, `matrix-group-agent-set`, `matrix-group-agent-offer`, `matrix-group-agent-call`, `matrix-group-agent-friend` |
| 好友管理 | `matrix-contact-card`, `matrix-contact-alias`, `matrix-contact-alias-input`, `matrix-contact-alias-save`, `matrix-contact-alias-cancel`, `matrix-contact-note`, `matrix-contact-pin`, `matrix-contact-archive`, `im-archived-contacts-toggle`, `matrix-archived-friends-toggle` |
| 会话和筛选 | `matrix-room-row`, `matrix-chat-back`, `matrix-timeline`, `matrix-message`（`data-message-id` 为 Matrix 事件 ID）, `matrix-composer`, `matrix-send`, `im-filter-agent`, `im-filter-human` |
| 私聊日期分隔与回到最新 | `matrix-chat-date`, `matrix-jump-to-latest`（离开底部时显示；追加新事件后提示有新消息） |
| 复制 Matrix 消息 | 已解密的 `matrix-message` 内使用 `im-message-copy`，反馈使用 `matrix-copy-status` |
| Matrix 资料卡身份 | `matrix-contact-account-toggle`, `matrix-contact-account`, `matrix-contact-mxid`, `matrix-contact-server`, `matrix-contact-copy`, `matrix-contact-copy-status` |
| Matrix 草稿和发送恢复 | `matrix-send-recovery`, `matrix-retry-send`, `matrix-discard-retry`, `matrix-discard-confirm`, `matrix-discard-back`, `matrix-recovery-success` |
| 聊天附件与语音 | `matrix-attach`, `matrix-media-input`, `matrix-record`, `matrix-record-stop`, `matrix-record-cancel`, `matrix-media-draft`, `matrix-media-remove`, `matrix-media-send`, `matrix-message-media`, `matrix-media-preview`, `matrix-media-save`, `matrix-media-image`, `matrix-media-audio` |
| 加密视频占位 | `matrix-unsupported-attachment` |
| Matrix 引用与跳转 | `matrix-reply`, `matrix-composer-quote`, `matrix-cancel-reply`, `matrix-message-quote`, `matrix-message-quote-unavailable` |
| 群聊发送人账号 | `matrix-group-message-sender-toggle`, `matrix-group-message-sender-id` |
| 消息回应 | `matrix-react-<eventId>`, `matrix-react-picker-<eventId>`, `matrix-react-choice-<eventId>-<emoji>`, `matrix-reactions-<eventId>`, `matrix-reaction-<eventId>-<emoji>`, `matrix-reaction-error` |
| 好友名片 | `matrix-contact-row`, `matrix-chat-contact`, `matrix-message-contact`, `matrix-contact-card`, `matrix-contact-send`, `matrix-contact-agent-directory`, `matrix-contact-account`, `matrix-contact-account-toggle`, `matrix-contact-mxid`, `matrix-contact-alias`, `matrix-display-name` |
| 好友 Agent 与兼容预览 | `matrix-contact-agents-open`, `matrix-contact-agents-received`, `matrix-contact-agents-shared`, `matrix-contact-shared-agent`, `matrix-contact-agent-preview`, `matrix-preview-share-edit`, `matrix-preview-share-save`, `matrix-agent-friend-sharing-open` |
| 私聊详情和 @Agent | `matrix-chat-details`, `matrix-chat-details-panel`, `matrix-mention-open`, `matrix-mention-list`, `matrix-mention-option`, `matrix-mention-selected`, `matrix-mention-include-history`（默认关闭，仅用于本次提问）, `matrix-agent-message`, `matrix-own-agent-failure` |
| 好友加密核验 | `matrix-verification`, `matrix-verify-open`, `matrix-verify-setup`, `matrix-verify-start`, `matrix-verify-accept`, `matrix-verify-match`, `matrix-verify-mismatch`, `matrix-verify-cancel` |
| Agent 名片与分享 | `matrix-agent-panel`, `matrix-agent-panel-open`, `matrix-agents-waiting`, `federated-agent-cards`, `federated-agent-card`, `federated-agent-call-open`, `federated-agent-selector`, `federated-agent-select`, `federated-agent-skill-select`, `matrix-agent-share-edit`, `matrix-agent-share-save` |
| Agent 调用与授权 | `matrix-agent-call-form`, `matrix-agent-call-purpose`, `matrix-agent-call-submit`, `matrix-agent-approval`, `matrix-agent-duration`, `matrix-agent-workspace-open`, `matrix-agent-workspace-file`, `matrix-agent-allow`, `matrix-agent-deny`, `matrix-agent-grant`, `matrix-agent-revoke`, `matrix-agent-call-result`, `matrix-agent-result-text`, `matrix-agent-retry` |
| 好友 Agent 文本清单 | `matrix-agent-checklist-open`, `matrix-agent-checklist-file`, `matrix-agent-checklist-preview`, `matrix-agent-checklist-remove` |
| 好友 Agent 回复保存到本机项目 | `matrix-agent-project-save`, `matrix-agent-project-receipt` |
| Agent 文件改动审阅 | `matrix-agent-workspace-edit`, `matrix-agent-workspace-edit-preview`, `matrix-agent-workspace-edit-patch`, `matrix-agent-workspace-edit-apply`, `matrix-agent-workspace-edit-conflict`, `matrix-agent-workspace-edit-dismiss` |
| Agent 身份分享与提案 | `matrix-agent-identity-share-open`, `matrix-agent-identity-share`, `matrix-agent-identity-share-update`, `matrix-agent-identity-open`, `matrix-agent-identity-editor`, `matrix-agent-identity-file`, `matrix-agent-identity-edit`, `matrix-agent-identity-text`, `matrix-agent-identity-send`, `matrix-agent-identity-status`, `matrix-agent-identity-retry`, `matrix-agent-identity-review`, `matrix-agent-identity-approve`, `matrix-agent-identity-reject` |
| Agent 模板 | `matrix-agent-template-share`, `matrix-agent-template-open`, `matrix-agent-template-form`, `matrix-agent-template-name`, `matrix-agent-template-runtime`, `matrix-agent-template-file`, `matrix-agent-template-create` |
| 好友 Agent 会话 | `matrix-agent-chat-row`, `matrix-agent-chat`, `matrix-agent-chat-back`, `matrix-agent-profile-open`, `matrix-agent-message-profile`, `matrix-agent-profile`, `matrix-agent-profile-owner`, `matrix-agent-profile-owner-id`, `matrix-agent-profile-back`, `matrix-agent-result-author` |
| Agent 作品审核 | `matrix-agent-artifact-draft`, `matrix-agent-artifact-file`, `matrix-agent-artifact-save`, `matrix-agent-artifact-dismiss` |

Matrix chat keeps unsent text and quote IDs in the desktop renderer's local storage, partitioned by Matrix account and room. On the original Matrix device, explicit retry reuses the original transaction, recipient and content after the screen reloads. A new device can recover the draft and cannot retry the old transaction. A newer draft is retained when the original send resolves. Discarding an uncertain transaction requires a second confirmation. A definite local Agent rejection before sending clears the attempt, keeps the editable draft, and explicitly reports that the message was unsent.

从聊天标题、消息头像或通讯录打开好友档案时，可以看完「对方共享给我」和「我共享给对方」两个列表。`federated-agent-card` 对应一条授权可见的记录。名片展示已共享的名称、技能和已知状态，允许申请对话的条目提供 `federated-agent-call-open`。`matrix-agents-waiting` 表示尚未收到完整列表。首次请求进入所有者审批，已有授权按其有效期和范围使用。`matrix-agent-show-all-profiles` 可调整这位好友看到的范围。申请与联系人管理的两种服务拓扑见[同服与跨服好友](personal/friendship-parity.md)。

加密好友私聊和群聊可用回形针发送图片、音频和其他文件，也可用麦克风录制并试听语音。单份附件最多 20 MiB，单次录音最多 5 分钟。确认发送后才上传，失败可在当前会话重试同一附件。切换会话会保留当前账号和设备的附件草稿，退出或重启后清除。收到图片或语音后可在气泡中打开，也可用系统对话框保存附件。点已载入的图片（`matrix-media-image-open`）可查看大图（`matrix-image-viewer`）。文件卡显示文件名、扩展名和已知大小，点整张卡片即可保存（`matrix-media-save`）。

Matrix 私聊使用联系人昵称、人物头像和左右气泡。点击聊天标题或对方的消息头像时，名片在点击位置旁打开。联系人列表选中的好友在详情区显示同一张名片。从名片发送消息会回到已有的私聊。「更多资料」可查看完整的 Matrix ID、服务器、备注和共享与加密设置。好友申请通过后，名片同步可见的 Agent 名称。对话目录提供申请、查看待审申请和继续对话入口。「我 → 我的 Agent」可控制展示。好友 Agent 的首条消息进入主人审批，查看名片和申请普通对话均无需手动核验。群 Agent、身份文件和模板沿用加密身份核验。获准后的回复使用与本机 Agent 一样的气泡、Markdown、表格和代码块。在已接受的加密好友私聊中，点击输入栏的「请我的 Agent 回答」可选择已添加的本机 Agent。只有勾选近期私聊记录时，Agent 才会使用本条消息之前已解密且可见的近期消息。回答以标明归属的气泡回到原会话。执行失败时，仅发起者在对应消息下看到简短提示。


## Agent cards in encrypted friend chats

在已建立的 Matrix 好友私聊和加密群聊里，输入 `@` 或点击 `matrix-mention-open` 可以搜索已保存、可分享的 Agent 与已添加的 Matrix 或 Pile In 好友。搜索支持名称、备注和账号标识。输入独立的 Agent 搜索词后，回车直接发送高亮的 Agent 名片。按 Tab 或点结果，先在 `matrix-agent-card-draft` 或 `matrix-contact-card-draft` 预览，再用回车或发送按钮发送。附言可选。已有附言时，第一次回车保留附言并选中名片。`matrix-ask-agent` 仍用于在好友私聊中请本机 Agent 回答。

聊天中的 `matrix-agent-card` 显示头像、名称和简介。所有能看到消息的人都可点卡片，打开 `matrix-agent-card-details` 查看分享时的完整资料。拥有原有分享入口的私聊收件人可在详情通过 `matrix-agent-card-open` 打开 Agent 对话。

单独发送完整的 HTTP(S) 网页地址会显示 `matrix-web-link-card`。卡片只使用地址中的域名和路径，点击后在外部浏览器打开。正文中的地址、已有邀请和回复仍走原消息逻辑。其他卡片类型的呈现和版本设计见[聊天卡片设计](personal/chat-cards.md)。

收到 `matrix-shared-contact-card` 后，可通过 `matrix-shared-contact-add` 核对账号并用 `matrix-shared-contact-confirm` 发送好友申请。已添加的好友可打开原聊天，已发送或收到的申请会显示对应状态。带好友码的 Pile In 名片会打开已保存的联系人档案，或在添加好友页填入好友码。好友码由收件人使用的同一 Friends 服务解析。

## Retained Matrix clients

`AGENTSTUDIO_WORKSPACE=matrix` selects the original desktop renderer and `window.agentStudioDesktop` preload. The IDs and contracts below remain unchanged. In this mode, desktop (Electron) and mobile (Expo) implement the same flows on top of `@agentstudio/core`. E2e tests select elements only by `data-testid`. On React Native the same strings go in `testID`, which react-native-web renders as `data-testid`. The `data-*` attributes below (`data-room-name`, `data-sender`, `data-own`, `data-step-type`, `data-network`, `data-state`) go in react-native-web's `dataSet` prop, so the mobile web build renders the same attributes as desktop (native ignores `dataSet`). The ids below are a contract: do not rename them. Run the cross-client stack suite with `AGENTSTUDIO_WORKSPACE=matrix pnpm test:e2e`; isolated desktop smoke also explicitly selects Matrix mode.

## Startup and configuration

- Server URL comes from these sources, in order:
  - desktop: env `AGENTSTUDIO_SERVER_URL`, then the saved setting, then the default `http://127.0.0.1:18090`
  - mobile: `EXPO_PUBLIC_AGENTSTUDIO_SERVER_URL`, then the same default
- The session (refresh token, matrix credentials) is persisted:
  - desktop: in the Electron `safeStorage`-encrypted file, accessed through preload
  - mobile native: `expo-secure-store`
  - mobile web: `localStorage`
- E2e uses a fresh profile directory or storage each run. Set `AGENTSTUDIO_USER_DATA_DIR` on desktop.

## Screens

### Sign in

| Element | `data-testid` |
|---|---|
| Email input | `signin-email` |
| "Send code" button | `signin-send` |
| Code input | `signin-code` |
| "Sign in" button | `signin-verify` |
| Error text | `signin-error` |

On success the app opens the inbox.

### App shell

| Element | `data-testid` |
|---|---|
| Inbox nav | `nav-inbox` |
| Approvals nav | `nav-approvals` (shows pending count badge `nav-approvals-badge`) |
| Tasks nav | `nav-tasks` |
| Connect nav | `nav-connect` |
| Settings nav | `nav-settings` |

On mobile, these are bottom tabs with the same ids. The chat is a stack screen inside the Inbox tab, so the tab bar stays visible in a chat; leaving the Inbox tab returns it to the chat list, and opening a chat from a chat replaces it (at most one chat is mounted).

### Inbox

| Element | `data-testid` |
|---|---|
| Filter tabs | `inbox-filter-all`, `inbox-filter-agents`; mobile also has `inbox-filter-people` (the Mac app has no People filter for now) |
| List | `chat-list` |
| One row per room | `chat-row` with attribute `data-room-name="<name>"`. On RN the row also has `accessibilityLabel` = the name and a nested `chat-row-name` element with the name. |
| Unread badge in a row | `chat-row-unread` |
| Network label in a row | `chat-row-network` (e.g. "Demo", "Agent") |
| Empty state | `inbox-empty` with a "Connect an account" button `inbox-connect` |

- Rows are sorted by last activity.
- Agent rows show the agent status text (`chat-row-status`) and a "Needs you" marker (`chat-row-needs-you`) when the agent has pending approvals.

### Chat (room view)

| Element | `data-testid` |
|---|---|
| Header with name | `chat-title` (inside `chat-identity`, which also holds the avatar) |
| Connect step that asks for a value (the Cue API key) | `local-login-input`, `local-login-submit`, `local-login-input-error`, `local-login-link` |
| Connect screen: a service's card / its agents button / summary | `local-service-card-{id}`, `local-service-manage-{id}`, `local-service-summary-{id}` |
| A service's agents sheet (rows, close, check for new agents) | `local-sheet`, `local-connector-row`, `local-sheet-close`, `local-sheet-add` |
| Extra button while a connect step waits (e.g. "Use an API key instead") | `local-login-action-{id}` |
| "Waiting on you" row above the list (desktop, All only; agents with a pending approval or at work) | `agent-waiting`, `agent-waiting-item`, `agent-waiting-more` |
| Agents needing attention: banner, its button; a row's status ("Sign in again") | `agent-trouble`, `agent-trouble-fix`, `chat-row-status` |
| One-time note about agents on this Mac | `local-mode-note`, `local-mode-note-ok` |
| Message parts: an image / a file an agent sent; "In Grok Bot" under what the user wrote in the service's app | `message-image`, `message-file`, `message-via` |
| Settings: export diagnostics | `settings-export-diagnostics` |
| Delete a chat (desktop) | `chat-menu` → `chat-delete` → `chat-delete-confirm` (leaves and forgets the room) |
| Notifications from an agent (desktop, agent chats) | `chat-menu` → `chat-notify-all`, `chat-notify-approvals`, `chat-notify-mute` (`role="menuitemradio"`, the current one has `aria-checked="true"`) |
| A real picture in an avatar (person's or agent's own) | `avatar-image` |
| A person's initials, when they have no picture (agents never show initials) | `avatar-initials` |
| Network label | `chat-network` |
| Timeline | `timeline` |
| Each message | `message` with attributes `data-sender` (display name) and `data-own="true\|false"`. On RN, testID `message`. |
| Message body | `message-body` |
| Composer input | `composer-input` |
| Send button | `composer-send` |
| Failed send | `message-failed` |
| Back to the chat list (mobile only) | `chat-back` |

Opening a message's actions (hover menu on desktop, long-press on mobile) shows "Ask an agent" `message-ask`. The mobile web build also shows a small always-visible `message-ask` button beside each askable message, since long-press is awkward with a mouse.

**Approval card** (rendered for a `com.agentstudio.approval` message):

| Element | `data-testid` |
|---|---|
| Card | `approval-card` |
| Title | `approval-title` |
| Details rows | `approval-detail` |
| Choice buttons | `approval-choice-<key>`, e.g. `approval-choice-book` |
| State after decision | `approval-state`, text "Approved: Book" / "Declined: Don't book" / "Expired" |
| Countdown | `approval-expiry`, e.g. "44 min left" |

**Drafts card** (for `com.agentstudio.drafts`):

| Element | `data-testid` |
|---|---|
| Card | `drafts-card` |
| Each draft | `draft-item` |
| "Use" button per draft | `draft-use` |

"Use" opens the origin chat with the draft text placed in its composer, editable and not auto-sent. When the user sends it, the client calls `POST /v1/tasks/{id}/sent`.

### Ask an agent (modal or sheet)

| Element | `data-testid` |
|---|---|
| Agent picker | `ask-agent-<agent name>`, e.g. `ask-agent-Concierge` |
| Request input | `ask-request` (default "Draft a reply") |
| Context preview: up to 5 lines (anchor + 4 prior) with checkboxes | `ask-line` + checkbox `ask-line-toggle` |
| "Don't ask again for this agent" | `ask-dont-ask` |
| Send | `ask-send` |
| Cancel | `ask-cancel` |

- The preview is skipped when the agent's consent says `ask_without_preview`.
- Lines from senders known only by a phone number or email are shown already anonymized (`Person 1`).
- After sending, the app navigates to the agent's chat.

### Approvals screen

| Element | `data-testid` |
|---|---|
| List of pending approvals | `approvals-list` |
| Each approval | an `approval-card` (same component as in chat) |
| Empty state | `approvals-empty` |

### Tasks screen

| Element | `data-testid` |
|---|---|
| Board | `tasks-board` |
| Columns | `tasks-col-pending`, `tasks-col-answered`, `tasks-col-done` |
| Each task | `task-card` with `data-state` |

### Connect

| Element | `data-testid` |
|---|---|
| Network section heading (desktop) / network card (mobile) | `network-<id>`, e.g. `network-demo`, `network-agentstudio-agents` |
| Flow "Connect" button | `flow-<id>`, e.g. `flow-concierge`, `flow-endpoint`, `flow-demo`. On desktop the login runs in a sheet that closes itself 1.5 s after `login-complete`. |
| Login step renderer | `login-step` with attribute `data-step-type` |
| `user_input` fields | `login-field-<id>` |
| Submit | `login-submit` |
| QR / code display | `login-qr`, `login-code` |
| Complete message | `login-complete` |
| Connected accounts list | `connection-row` with `data-network` and `data-state`, plus a remove button `connection-remove` |

### Settings

| Element | `data-testid` |
|---|---|
| Account email | `settings-email` |
| Server URL | `settings-server` |
| Sign out | `settings-signout` |
| Version | `settings-version` |
| System notifications switch (desktop) | `settings-notifications` (a checkbox) |
| Notifications per agent (desktop) | `settings-agent-notify`, one `<select>` per agent with `data-agent-name="<agent name>"` and the values `all`, `approvals`, `mute` |

## Behaviour rules

- **Auto-join:** the client auto-joins invites from bridge bots and ghosts on its own homeserver (see `matrix-events.md`).
- **Hidden rooms:** management rooms with a bridge bot are hidden.
- **Pending approvals:** the badge refreshes when a `com.agentstudio.approval` event arrives, and every 15 s while the app is visible.
- **Sending:** sends are optimistic. On failure the message shows `message-failed` with a retry.
- **Ask anonymization:** handled in `@agentstudio/core` (`buildAskQuote`), so both apps behave the same.

## Notifications and the Dock badge (desktop only)

`@agentstudio/core` decides what to notify (`NotificationCenter` in `notifications.ts`); the renderer hands each notification to the main process through the preload (`agentStudioDesktop.notifications`), which shows it and keeps the settings in `settings.json`.

- **What:**
  - a new approval: the approval's title, with the agent's name as the body; it opens Approvals
  - an agent's reply: the agent's name and the start of the message; it opens the chat
  - an agent that needs a new sign-in or has an error (its connector on this Mac, or an agent reported offline): it opens Connect
  - a message from a person: the chat's name and the message; it opens the chat
- **Priority:** approvals make a sound and stay where the platform allows it. Agent replies and problems are normal notifications. People's messages are silent, and a newer one replaces the older one from the same chat.
- **When not:**
  - nothing from the first sync, and nothing older than 2 minutes when it arrives, by the event's own timestamp (bridge backfill, imported history, catch-up after sleep)
  - edits (`m.replace`)
  - nothing about the chat (or, for approvals, the Approvals screen) the user is looking at in a focused window
  - own messages and bridge bot notices
- **Settings:** a master switch (`settings-notifications`, on by default) and a mode per agent: all notifications, approvals only, or mute (`settings-agent-notify`, or `chat-notify-*` in the chat menu). They are saved by the main process and survive a restart. macOS asks for permission with the first notification; if nothing was shown yet, turning the switch on or the first badge count shows one "Notifications are on" notification so it asks (the Dock badge needs the permission too).
- **Dock badge:** pending approvals plus unread messages in agent chats, the same numbers as `nav-approvals-badge` and the agent rows' `chat-row-unread`. At 0 the badge goes away.
- **Background:** on macOS, closing the window hides it, so the app keeps syncing and notifying until the user quits.
- **Tests:** with `AGENTSTUDIO_TEST_NOTIFICATIONS=1` the main process records notifications and the badge in `globalThis.__agentStudioNotifications` (`{ shown, badge, click(i) }`) instead of showing them; e2e reads them with `electronApp.evaluate`.

## Agents on this Mac (desktop only)

This is a section of the Connect screen for agents connected through the user's own session, running in the Mac app (`docs/connectors.md`).

| Element | `data-testid` |
|---|---|
| Section | `local-agents` |
| Service cards | `local-service-<id>`, one each for `local-service-grokbot`, `local-service-muse` and `local-service-dots` |
| Connect-flow panel | `local-login` |
| Flow status text | `local-login-status` |
| Cancel | `local-login-cancel` |
| Error | `local-login-error` |
| Choice buttons (e.g. which Grok bot) | `local-login-choice-<id>` |
| Connector rows | `local-connector-row`, with `data-service` and `data-status` (`ready`, `starting`, `needs_login`, `error`) |
| Row buttons | `local-connector-open` (shows the service's own window), `local-connector-remove` |

Connecting signs in to the service:

- **Grok Bot:** in the browser.
- **Muse and Dots:** in an Pile In sign-in window.

The app then registers the connector with the agents bridge. After that the agent is a normal contact on every client, but it answers only while the Mac app runs.

Approval cards from connectors use the choice keys the connector sends:

- **Grok Bot:** the widget's values.
- **Page buttons:** `b<index>`.

### Agent onboarding and autonomous group participation

| Surface | `data-testid` |
| --- | --- |
| Contacts / new-chat entry | `im-onboarding-open`, `im-new-onboarding` |
| Preparation dialog | `im-onboarding`, `im-onboarding-agent`, `im-onboarding-goal` |
| Source controls | `im-onboarding-context`, `im-onboarding-recent`, `im-onboarding-memories` |
| Start/progress/cancel | `im-onboarding-start`, `im-onboarding-status`, `im-onboarding-cancel`, `im-onboarding-result`, `im-onboarding-evidence` |
| Suggestions/adoption | `im-role-suggestion`, `im-adopt-role` |

The default member policy is `auto`; each available member reads independently and can answer in its own style with text, a message reaction or silence. Ordinary group queued/running runs have no promised reply bubble; the header reports aggregate activity and execution details retain error records. Completed silent/reaction runs create no chat bubble. Their reasons remain in execution details, and model failure is never displayed as a silence decision. Explicit member policies remain selectable through `im-policy-<contactId>`.

In an owner-only group, send a message such as `让 @pi 复核，再由 @codex 汇总` to give local members ordered tasks. The original message uses the regular composer and timeline. Each assigned member's `im-run-status`, scoped to `im-response-<runId>`, identifies the Agent and any prerequisite still pending. Replies and artifacts use the existing chat and results surfaces. Stop active tasks from their status rows. An uncertain receipt can offer reconciliation of the original execution. Send a fresh message once the issue is resolved to request another execution.

### Contact profiles, goals, schedules and local discovery

Imported contact labels use a compact heading or a stable service label. The original provider name remains searchable in contacts and private conversations, appears on contact-row hover, and can be expanded in the detail or editor. The editor saves an explicit display name and offers an explicit suggested-name action; it never replaces a chosen name silently.

IM preferences use `personal-tab-im`, `im-preferences`, and `im-allow-silence`; silence defaults on and the versioned setting affects subsequent accepted messages. Group information uses `im-group-silence` for inherit/allow/require response. Each message exposes `im-react-<messageId>`, `im-react-picker-<messageId>`, and `im-react-choice-<messageId>-<emoji>`; reaction chips use `im-reactions-<messageId>` / `im-reaction-<messageId>-<emoji>`, actor names in their accessible label/title, and `aria-pressed` for the owner's reaction. Chat bubbles do not show read receipts. Reaction chips show only the emoji for one actor and include a count for two or more actors. Reactions survive reload; acknowledged input receipts remain in execution details. Each participant can select one reaction per message. Choosing another replaces that participant’s reaction. Reaction menus appear on hover or keyboard focus for pointer interfaces, and stay available on touch.

The quiet `im-chat-info` header displays the peer/group and status (`im-header-status`), without model metadata. Clicking a peer opens an in-place profile; clicking a group opens group information. Inspecting member configuration does not change membership. Profile/basic editors preserve the underlying chat, draft and reading position.

| Surface | `data-testid` |
| --- | --- |
| Profile entry / root / basic editor | `im-agent-profile-open`, `im-agent-profile`, `im-agent-basic` |
| Owner Agent workspace and editor | `im-agent-workspace-open`, `im-agent-workspace`, `im-agent-workspace-file`, `im-agent-workspace-text`, `im-agent-workspace-save`, `im-agent-workspace-reset`, `im-agent-workspace-reload` |
| Owner Agent Matrix visibility | `im-agent-federated-visibility` |
| Owner workspace custom files and triggers | `im-agent-workspace-path`, `im-agent-workspace-add`, `im-agent-workspace-lifecycle`, `im-agent-workspace-bootstrap`, `im-agent-workspace-heartbeat-minutes`, `im-agent-workspace-heartbeat` |
| Owner memory selection and Friends group review | `im-agent-workspace-share`, `im-workspace-excerpt`, `im-workspace-excerpt-preview`, `im-workspace-excerpt-room`, `im-workspace-excerpt-audience`, `im-workspace-excerpt-confirm`, `im-workspace-excerpt-refresh`, `im-workspace-excerpt-error` |
| Owner workspace proposals | `im-agent-workspace-proposal`, `im-agent-workspace-proposal-approve`, `im-agent-workspace-proposal-reject` |
| Owner direct chat workspace file picker | `im-workspace-pick`, `im-workspace-versions`, `im-workspace-version` |
| Federated friend Agent cards and sharing selections | `federated-agent-cards`, `federated-agent-card`, `federated-agent-selector`, `federated-agent-select`, `federated-agent-skill-select` |
| Per-member profile | `im-member-profile-<contactId>` |
| Optional Soul editor | `im-agent-soul-open`, `im-agent-soul-editor`, `im-agent-soul-text`, `im-agent-soul-file`, `im-agent-soul-example`, `im-agent-soul-import`, `im-agent-soul-import-pi`, `im-agent-soul-save`, `im-agent-soul-clear`, `im-agent-soul-cancel`, `im-agent-soul-back`, `im-agent-soul-reload`, `im-agent-soul-error`, `im-agent-soul-preview`, `im-agent-soul-notice` |
| Open run plans | `im-agent-runs-open` |
| Goal / status / control state | `im-agent-goal`, `im-agent-goal-status`, `im-agent-control`, `im-agent-state` |
| Schedule fields | `im-agent-schedule-enabled`, `im-agent-schedule-mode`, `im-agent-schedule-time`, `im-agent-schedule-timezone`, `im-agent-schedule-interval`, `im-agent-schedule-limit` |
| Capability / timing | `im-agent-unsupported`, `im-agent-autonomous-hint`, `im-agent-next-run`, `im-agent-last-reason` |
| Mutations / recovery | `im-agent-save`, `im-agent-run-now`, `im-agent-pause`, `im-agent-unsaved`, `im-agent-error`, `im-agent-reload`, `im-agent-notice` |
| Run history / system trigger | `im-agent-history`, `im-agent-run-<runId>`, `im-agent-run-open-<runId>`, `im-schedule-event` |
| MCP explicit planner | `im-contact-chat-backend`, `im-contact-chat-backend-hint` |
| Discovery entry / body / contact | `im-discovery-entry`, `im-host-discovery`, `im-discovery-contact` (`data-contact-id`), `im-discovery-open-<contactId>` |
| Discovery actions / state | `im-discovery-refresh`, `im-discovery-retry`, `im-discovery-empty`, `im-discovery-more`, `im-discovery-prepare`, `im-discovery-connect`, `im-discovery-details` |

Schedules start disabled. Run Now requires a saved active goal. Pause turns off later scheduling and invalidates queued ticks; it does not claim to stop an operation already sent. Save conflict/network errors preserve editing. App exit and Mac sleep suspend scheduling. Fixed remote schedules do not claim structured autonomy. Human contacts remain local-only until an actual messaging transport exists.

The personal approval card (`personal-decision`) also renders `provider_approval` questions from Grok Bot. Its `personal-decision-<opaque key>` buttons retain each provider label. Sending/unknown states disable further choices; resolved cards display the selected label and original-app/AgentRoom source. Native permission cards explain that the action belongs in Grok Bot and synchronize the result without offering a permission grant. Independent cards open their bot’s direct conversation without a synthetic run.

The same card appears in its original chat beside the relevant run, or as a standalone provider request. Inbox and chat share the decision ID, version and command path. Provider delivery says only that the choice was delivered; later execution is not inferred. Supported MCP cards offer explicit exact-operation reuse behind a disclosure (same parameters/readback, one hour, ten operations), show remaining uses/expiry after reload and allow revoking future use. Only an actual available native opener renders the original-app button. `node dev/decisions-acceptance.mjs` checks these paths with an isolated MCP fixture and synthetic provider observations, including a narrow screen; it never approves a real provider request.

### Shared artifact coauthoring (personal desktop)

The `im-nav-library` entry opens the personal materials library. The `im-search` field accepts words and recognized date, favorite, type and conversation cues. Scopes use `library-scope-all/favorites/works`, and filters use `library-source-filter`, `library-kind-filter`, `library-date-filter`. Inferred filters are visible under `library-interpretation`; `library-use-literal` searches the original wording.

`library-material-<materialId>` opens a committed attachment or report. `library-favorite-<materialId>` stars an item. `library-material-preview` offers `library-preview-source` to jump back to the exact message and `library-preview-promote` to open an editable first revision for an eligible document. `library-artifact-<artifactId>` opens the same work across chats. `artifact-agent-handoff` opens a form that lists the recipients and prepares a chat draft after a fixed-version share.

Discussion cards use host-owned records and share the incoming message alignment. The `creation-card` shows the title, status, goal preview and available actions. `creation-show-details` expands the full goal, assignments and authorization limits in `creation-scope`. The decision controls are `creation-approve`, `creation-adjust`, `creation-edit-goal`, `creation-save` and `creation-reject`. A decision binds the displayed version; approving an old card fails rather than executing a changed plan.

The approval inbox calls a proposal with one executor an execution plan and a proposal with multiple executors a co-creation plan. The timeline card names a sole executor. Conversation membership and approval authority do not count as execution assignments.

`library-empty` distinguishes an empty library from no search matches. `library-clear-search` clears the query and restores search focus; `library-start-group` opens an unselected group editor when the library is empty. `library-welcome` explains creating a first work or selecting an existing one; its empty-library action is `library-welcome-start`. A new group from the library does not inherit the last private chat's participant.

`artifact-tool-activity` lists actual scoped tool operations. `artifact-permission-card` opens `artifact-permission-review` into owner-only `artifact-owner-permission`; `artifact-permission-audience` lists exact recipients and `artifact-permission-approve/reject/revoke` decides scope. Private work details use `collaboration-owner-review` / `artifact-owner-work`; `collaboration-stopped-confirm`, `collaboration-abandon` and `collaboration-adopt-saved` reconcile unknown attempts after explicit owner review. `artifact-result-card`, `artifact-open`, `collaboration-stop` and `collaboration-retry` show real contributions and partial/unknown outcomes. `collaboration-blocker` reports repeated tool failures or a delegation cycle without revealing private inputs. Collaboration runs do not expose ordinary chat retry controls.

The `artifact-workspace` contains `artifact-revision-select`, tabs `artifact-tab-preview/files/history/activity/permissions`, isolated `artifact-preview`, `artifact-file`, `artifact-file-content`, `artifact-editor`, `artifact-edit-save`, `artifact-revision`, `artifact-accept`, `artifact-restore` and `artifact-archive`. Native actions use `artifact-reveal` and `artifact-export`. Sharing uses `artifact-share`, `artifact-share-thread`, `artifact-share-paths`, `artifact-share-follow` (unchecked by default), `artifact-share-confirm`, `artifact-share-notice` and `artifact-share-revoke`. Group results and linked cards open their explicit revision in the URL (`artifact` + `revision`); invalid versions never fall back to head. The library opens the latest delivered version. Documents use `artifact-document-preview` for the selected version’s entry, `artifact-document-pending` when the body has yet to be delivered, and `artifact-preview-choice` for ambiguous historical versions. `artifact-open-files` exposes existing files and `artifact-set-entry` saves the owner’s choice as a new version. `artifact-owner-operation` / `artifact-owner-abandon` exposes unknown owner file receipts. Human Finder changes appear in `artifact-local-warning` and are preserved until explicitly coordinated.

### Personal remote server nodes

| Control | data-testid |
| --- | --- |
| Server settings section / add | `personal-remote-nodes`, `personal-node-add` |
| Enrollment form / address / private token / save | `personal-node-form`, `personal-node-url`, `personal-node-token`, `personal-node-save` |
| Node / check / remove agent / error | `personal-node-row`, `personal-node-check`, `personal-node-agent-remove`, `personal-node-error` |

Added agents use the existing contact, direct-message and group test IDs. Connectivity labels are last-check observations rather than continuous presence.

Remote chat distinguishes sending, a confirmed receipt awaiting reply, and a confirmed execution failure. In ordinary conversations, a confirmed failure opens the execution record via `im-run-recovery`. Unknown outcomes with a task ID offer reconciliation of that same task.

Native service recovery keeps the existing `im-run-status` and `im-execution-record` selectors. Group failure labels include the original Bot name, and a known unsent failure reads “未发送”. Unknown runs without a task receipt offer “检查连接”; this opens connection preferences without issuing a task query. `personal-service-instance` includes a safe avatar, while `personal-service-missing` retains an owned legacy connection whose service metadata is unavailable. Missing credential records cannot be removed through a nonexistent native instance.



### macOS notifications in the personal workspace

Enable desktop notifications under Settings → 通知 (`personal-tab-notifications`, `personal-notification-enabled`). `personal-notification-test` submits a native test, `personal-notification-show-name` opts in to conversation names, and `personal-notification-system` opens macOS settings. The native notification contains only an event label and, when enabled, the conversation name. System delivery observes macOS notification and Focus preferences.

The conversation context menu offers `im-notify-default`, `im-notify-attention`, and `im-notify-mute`. Modes apply to that personal conversation's OS delivery. The Dock badge counts distinct conversations with an actionable item, including muted conversations. `im-filter-attention` puts pending work first and new results and unread messages next. In a focused window, update the conversation and list locally without stealing focus. `im-new-results` jumps to the latest persisted reply when viewing history.

A background approval or input request opens the exact current item. A stale notification opens the original chat with `im-notification-notice`. A result opens its saved reply. Group results arriving within five seconds share a silent notification. Stream updates, automatic retries and routine schedule/heartbeat replies stay in the chat. Hiding the window keeps the owned runtime available; startup restores the current Dock count and quietly seeds existing entries. Packaged scenario: `node dev/personal-notification-acceptance.mjs` with a packaged build and a managed evidence directory.

### Unread chat indicators

Long-press a chat row or pinned portrait on iPhone, or right-click a chat on Mac or Web, to mark it read or unread. The unread filter includes both incoming unread messages and manually marked conversations. A manual mark uses an unnumbered dot when there are no unread messages. Supported account conversations sync that mark privately to the same signed-in account. An explicit new visit can clear the mark it observed. A conversation already open on another device can acknowledge new messages while preserving a manual mark set elsewhere.

Incoming completed replies show red count badges on conversation portraits (`im-unread-<id>`) and the chats rail icon (`im-unread-total`). Zero hides the badge; counts above 99 show `99+` while accessible labels retain the exact count. Approval indicators retain their separate appearance. Earlier replies can be expanded with `im-load-more`. The filter `im-filter-unread` combines unread state with the current search and uses “没有未读消息” when empty.

Opening a visible focused chat clears unread only after its latest incoming reply is displayed in the timeline viewport. A late reply inserted beside an earlier question remains unread until that reply is visible. A background/unfocused window, another screen, narrow list view, a covering modal or scrolling through history preserves unread. Reading does not reorder chats. Read state belongs to the SQLite workspace and survives restart; existing transcripts start read on the first upgrade.

### Agent role portraits (GET-517)

`im-avatar-mode-robot` selects local generated portraits; `im-avatar-mode-provider` uses the assistant original image. `im-agent-appearance` contains `im-avatar-preview`, `im-avatar-candidate-0` through `-3`, `im-avatar-regenerate`, `im-avatar-palette-<blue|violet|orange|teal|rose>`, `im-avatar-eyes`, `im-avatar-mouth`, `im-avatar-top`, `im-avatar-motion` and `im-avatar-state-<idle|thinking|working|waiting|completed>`. Previews never run work. The chosen descriptor persists with the contact and accepted run snapshots.

Generated images report `data-avatar-source="bottts"`. Current portraits expose `data-activity` (idle, queued, thinking, working, waiting, completed, attention); history retains accepted appearance and stays still. Thinking breathes, execution or verification orbits, waiting pulses amber, completion confirms once for 1.7 seconds. Uncertain/failed states stay still. Reduced/disabled motion, offscreen portraits and hidden documents stop animation. No percentage or inferred tool call is displayed.

The contact directory includes discovered local agents before adoption, including unavailable entries with an explicit state. The saved address book used for chat selection remains separate. Unsupported or uninstalled Agents cannot start chat through the directory button or double-click; guest and legacy group identities remain outside the personal directory.

Global personal workspace operation errors use `im-error`.


### CC Switch configuration inventory

Connections → 本机助手（`personal-local-runtime-heading`，已知系统显示于 `personal-local-runtime-platform`） includes collapsed `personal-cc-switch` details. Client summaries use `personal-cc-switch-<codex|claude|pi|gemini|opencode>`. Read failure renders `personal-cc-switch-unavailable`, with retry through existing `personal-integrations-refresh`; an absent database renders nothing. MCP/Skills names expand progressively. Unknown schema values say 未识别. Configuration does not grant execution or import extensions into contacts.

## 阿屋 Roo setup and shared groups (GET-547)

The first-launch card uses the Pile In table illustration and shows the backend that 阿屋 Roo will use. Decorative entrances honor reduced motion. The composer and ordinary timeline keep their existing selectors and behavior.

阿屋 Roo's inline card adds `workspace-guide-setup`; `roomie-open` opens that same direct conversation and expands `roo-settings`. Chat uses `im-message-input` / `im-send` and the ordinary timeline. Inline configuration retains `roomie-chat`, `roomie-resources`, `roomie-project-choose`, `roomie-link-add`, `roomie-role-card`, `roomie-add-role`, `roomie-group-card`, `roomie-create-group`, `roomie-apply-project`, `roomie-monitor`, `roomie-cancel` and `roomie-reconcile`; `roomie-prepare` explicitly starts suggestions, while `roomie-backend` / `roomie-save-backend` update the actual 阿屋 Roo chat backend/configuration. The former `roomie-input` / `roomie-send` composer is retired. Reload/reopen retains messages, jobs, drafts and explicit adoptions; old setup drafts transfer only into an empty ordinary draft.

`im-group-editor` with no selection shows `im-pair-hint`; one selection opens/reuses a DM and `im-group-selection-hint` describes the next action. With two or more selected contacts it exposes the group name and automatic member collage. Historical groups can be reduced below three without replacing their IDs. Human `im-avatar` images use bundled fictional portraits (`data-avatar-source="person"`), including the owner and guest identities. Embedded tiles retain GET-546's `im-group-member-avatar` contract and contain no presence/activity ornaments.

`group-sharing-open` opens members, works and sharing; `group-tab-invite`, `group-brief`, `group-prepare`, `group-publish`, `group-copy-invite` cover explicit invitation review. `play-nickname`/`play-join` accept an invitation; `group-guest-chat`, `group-message`/`group-send` display the same scoped conversation; `group-guest-people` toggles its `group-roster`. Member portraits retain their square size beside names in owner and guest rosters. Guest controls cannot stop owner tasks or open private profiles. `dev/integrated-groups-acceptance.mjs` checks owner/guest shared messages, draft preservation, notes/games and removal. `dev/roomie-acceptance.mjs` checks 阿屋 Roo projects, verified suggestions, explicit group adoption and restart persistence.

### Member selection (GET-549)

`im-group-editor` is a bounded two-pane picker (stacked below 680px). `im-group-search` receives focus after opening and searches display names, original source names and @handles without submitting on Enter. `im-group-filter-all`, `im-group-filter-agent`, and `im-group-filter-human` expose `aria-pressed`. `im-group-results` contains stable `im-picker-contact-<id>` rows and native `im-member-<id>` checkboxes. Ready Agents appear first. Offline and setup entries are initially collapsed behind `im-group-unavailable-toggle`. Search expands matching unavailable entries. `im-group-empty` and `im-group-reset-filters` provide recovery.

When editing an existing local group, the people filter includes accepted Pile In and established Matrix friends and accepts their friend code or Matrix ID as a search term. `im-group-invite-friend` opens the scoped sharing review with the selected recipient (`group-invite-recipient`). Once the invite is published and its guest network is reachable, `group-send-friend-invite` sends a link to the friend's existing DM. `group-invite-delivered` confirms sending and the recipient opens it through `group-invitation-link`. The group roster adds the guest when they accept the invitation in the browser.

`im-group-selected` remains independent of filters, with `im-selected-<id>`, `im-member-remove-<id>` and existing `im-member-profile-<id>` controls. `im-group-selection-count` is a polite live region, excluding the owner. Unknown member IDs stay represented. `im-group-settings-toggle` reveals `im-group-silence` and existing `im-policy-<id>` controls. `im-group-name`, `im-group-save`, `im-group-cancel`, `im-group-selection-hint` and `im-group-error` cover name validation, submission, cancellation, progress and retained failure drafts.

### Local assistant management (GET-552)

`im-local-picker` preserves the existing local candidate/action IDs and gains searchable tabs `im-local-tab-local`, `im-local-tab-discover` (with keyboard navigation), `im-local-search`, `im-local-search-clear` and `im-local-reset-search`. Search is the only primary input; no credentials are collected here. Local install/update actions and discover cards use the `im-assistant-` test-ID contract from `AssistantManagement.tsx`; unsupported installs offer an available setup link (`im-assistant-setup-<id>`) and a reason. Catalog freshness and errors remain independent of local discovery. Install/update submits the displayed expectedVersion and original clientId on uncertain-receipt retry. Active operations survive dialog reopen; no background metadata refresh automatically installs or adopts a contact. Header/search/footer remain reachable at narrow/short sizes.

The local tab shows saved ready assistants first, followed by other ready assistants and assistants that need configuration. Unsupported discoveries are grouped under `im-local-other`. The Discover tab puts ready and installed assistants before installable entries, with unavailable entries below. Search reveals matching unavailable entries. Saved assistants and entries with active catalog actions stay visible.

The personal conversation timeline exposes `im-acp-permission-denied` when an ACP run has denied an extra permission request. This status comes from the host, remains visible after completion, and is independent of the assistant's reply text.

Contact execution details open with `im-execution-toggle` and use `im-context-dispatch`: first/bootstrap, delta or rebuilt context, sent/retained message counts, UTF-8 prompt bytes, receipt state and a human-readable rebuild reason. Unsupported adapters show the existing full-context compatibility mode. No session path, handle, tool token or private transcript appears here. Unknown Pi sessions offer “核查原任务” through the existing reconcile action, unless process stop remains unconfirmed; this reads the original receipt without resubmission.

GET-572: `roomie-proactive` controls consented model observation separately from `roomie-monitor`. `roomie-observation-status`, `roomie-observation-cancel` and `roomie-observation-reconcile` expose its lifecycle. Advice in the ordinary timeline has `roomie-advice-sources` (sampled time) and `roomie-advice-source` (open source group). The observer never creates a synthetic owner message.

## 好友账号

桌面设置的 `personal-tab-account`、「我」和好友面板共用启动时预取的 Pile In 账号状态。登录表单使用 `friends-account-login`、`friends-account-email`、`friends-account-start`、`friends-account-code` 和 `friends-account-verify`。「我」和设置页的已登录名片使用 `friends-account-signed-in`。点击好友码 `friends-my-code` 或旁边的 `friends-my-code-copy` 即可复制，退出按钮使用 `friends-account-logout`。

首次引导的 `workspace-welcome-account` 显示账号状态，`workspace-welcome-sign-in` 打开邮箱验证码登录。用户可直接进入本机工作区。「我」的 `im-me-account` 通过 `data-status` 区分检查中、已登录、未登录、会话失效、好友服务不可用、暂时无法发送验证码和未配置。用 `im-me-sign-in` 登录，`im-me-account-retry` 重试服务，`im-me-account-settings` 管理当前账号，`im-me-confirm-sign-out` 确认退出这台设备。

自己的昵称和简介显示在 `im-me-identity`。名片入口使用 `im-me-share`、`im-me-add-friend` 和 `im-me-preview-open`。预览使用 `im-me-preview`、`im-me-preview-visitor`、`im-me-preview-friend`，`im-me-home` 返回。编辑名片时，支持改名的好友服务显示 `friends-profile-name`。从「我」打开加好友会聚焦原有 `friends-search`，需要登录时会在登录后回到搜索。加密账号详情用 `im-me-matrix-settings` 打开。

「我的 Agent」列出本机已发现和已保存的助手。每行的好友名片开关使用 `im-me-agent-visibility-<id>`。好友列表通过 `friends-profile-open-<code>` 打开 `friends-peer-profile`，其中展示的 Agent 名称使用 `friends-peer-profile-agent`。

Mac 和 Web 的 Friends 私聊通过 `friends-chat-contact` 打开当前联系人的同一张名片。名片优先展示头像、姓名、公开简介和该用户分享的 Agent。`friends-peer-more` 展开 `friends-peer-identity` 中的好友码和已知服务主机名，`friends-peer-code-copy` 复制好友码。通过 `friends-peer-profile-back` 返回原私聊时保留草稿及键盘焦点。名片打开期间，私聊正文不可见，收到的消息保留未读。

已登录 Matrix 的桌面工作区在「我」显示可复制的 Matrix ID（`im-me-matrix-id`），并沿用当前账号配置本机 Agent 名片。可见的 Agent 名称通过加密好友通道同步给已互加的好友。好友可从 Matrix 好友列表的 `matrix-friend-profile-open` 查看。名片独立于可调用 Agent 的目录，关闭展示会同步更新。来源设备停止同步后，好友端的名片最迟在 30 分钟后隐藏。

## 我与 Agent 管理

侧栏头像使用 `im-profile`。个人页使用 `im-me`，添加 Agent 使用 `im-me-add-agent`，Agent 行使用 `im-me-agent-<id>`，审批入口使用 `im-me-approvals`。Agent 设置使用 `im-agent-share`、`im-agent-tools-open`、`im-agent-tool-access` 和 `im-agent-approvals`。按连接的按钮使用 `im-agent-tool-<connectionId>-toggle`、`-default` 与 `-revoke`。审批筛选使用 `im-approval-agent-scope` 和 `im-approval-clear-agent`。


本机 ACP 私聊执行中，`im-acp-stop` 停止当前轮。逐次权限卡沿用 `im-inline-decision`，可用选项通过 `personal-decision-once-0` 等顺序键投影，拒绝使用 `personal-decision-reject`。

### Agent 名片与运行器

Mac 在支持的服务上通过 `im-agent-share-duration` 选择分享链接期限，在 `im-agent-share-expiration` 查看截止时间。iPhone 在支持的来源和好友服务上通过 `room-agent-share-duration` 选择，在 `room-agent-share-expiration` 查看。到期后 Web 和 Mac 原对话通过 `agent-share-status` 显示只读说明，iPhone 使用 `room-shared-chat-expired`。

定向分享表单用 `im-agent-share-require-approval` 或 `room-agent-share-require-approval` 启用首问审批。收到的邀请通过 `received-agent-approval-policy` 或 `room-received-agent-approval-policy` 显示分享规则。iPhone 在原会话用 `room-shared-chat-approval-state` 显示等待或拒绝状态。Web 和 Mac 的 Agent 名片窗口在待审批状态显示 `agent-share-withdraw-request`，iPhone 使用 `room-shared-chat-withdraw-request`。撤回后原会话可重新申请，消息显示撤回回执。 Web 请求页与 Mac 审批的已发出入口使用 `sent-agent-requests`，iPhone 从收件箱进入 `room-sent-agent-requests`。列表可按状态与名称筛选，支持直接撤回和打开原会话。

- 桌面 Agent 名字旁 `im-agent-share`，聊天页 `im-chat-agent-share`。分享表单 `im-agent-sharing`，创建链接 `im-agent-sharing-create`，恢复和复制 `im-agent-sharing-link-<id>`。原好友群入口为 `im-agent-group-share`。
- 分享状态在 Mac 使用 `im-agent-sharing-management` 与 `im-agent-sharing-refresh`。iPhone「分享管理」保留 `room-agent-share-active-<audience>-<id>`，内部含分享状态。Web「Agent → 分享管理」用 `web-owned-shares-toggle` 展开当前账号的只读记录，`web-owned-share` 以 `data-share-id` 识别，`agent-share-management-status` 的 `data-status` 表示当前状态。分页和刷新用 `web-owned-shares-more` 与 `web-owned-shares-refresh`。
- Mac 以 `im-agent-share-card` 的 `data-share-id` 定位原链接，再用 `im-agent-share-renew`、`im-agent-share-renew-duration` 和 `im-agent-share-renew-confirm` 续期。iPhone 对应操作为 `room-renew-share-<id>` 和 `room-confirm-share-renew-<duration>`。未收到回执时，`room-retry-share-renew-<id>` 会重放同一请求，关闭并重新打开分享管理后仍可继续。Web 分享记录用 `web-owned-share-expiry` 的 `datetime` 显示账号同步的最新截止时间。
- Web「请求」使用 `web-agent-access` 展示分享者收到的 Agent 访问申请。`web-agent-access-row` 的 `data-request-id` 和 `data-status` 标识原请求及状态。先打开 `web-agent-access-review-open`，再用 `web-agent-access-choice` 和 `web-agent-access-confirm` 确认。回执见 `web-agent-access-receipt`，历史见 `web-agent-access-history`。
- iPhone Agent 资料通过 `room-agent-group-sharing` 进入群分享。群成员页入口为 `room-roster-share-agent-<source-agent-id>`。用 `room-group-sharing-select-<groupId>` 选择群并核对已验证的成员，再用 `room-group-sharing-confirm` 授权。停止分享使用 `room-group-sharing-revoke-<agentId>` 和 `room-group-sharing-confirm-revoke`。
- 访客审批列表 `im-agent-visitor-request-<id>`，详情 `im-agent-visitor-approval`，决定 `im-agent-visitor-once`、`im-agent-visitor-1d`、`im-agent-visitor-7d`、`im-agent-visitor-30d`、`im-agent-visitor-deny`、`im-agent-visitor-withdraw`。
- 网页名片 `agent-share-card`、`agent-share-name`、`agent-share-start`，进入名片对话后使用 Pile In 的双栏 IM 布局，窄屏显示单栏。对话 `agent-share-conversation`、`agent-share-timeline`、`agent-share-empty-title`、`agent-share-message-input`、`agent-share-send`、`agent-share-message-agent`，Mac 交接 `agent-share-open-mac`。
- 网页名片在按下发送时清空输入框并显示 `agent-share-pending-message`。原对话内重试同一条待确认消息时沿用原请求 ID。回执保留发送后输入的新内容。会话切换、访客身份失效或名片撤权时清除草稿及待确认状态。
- 收到的定向分享使用 `received-agent-invitations`。每位分享者为 `received-agent-owner`，`received-agent-owner-code` 显示其实际名称与账号标识。联系人内的 `received-agent-card` 按分享人和 Agent 标识合并。各项授权分别显示渠道、时间和状态。邀请 `received-agent-row` 的 `data-invitation-id` 标识分享，`data-status` 表示其当前状态。`received-agent-access-state` 显示访客访问状态，`received-agent-access-expiry` 显示已开放聊天的到期时间。`received-agent-open` 打开仍可聊天的对话，`received-agent-access` 打开原对话以查看等待批准、拒绝或过期状态。接受、拒绝和分页使用 `received-agent-accept`、`received-agent-decline` 和 `received-agent-more`。
- 通过分享者的 `received-agent-owner-preferences` 展开联系人设置。筛选使用 `received-agent-contact-filter`，显示隐藏者使用 `received-agent-show-hidden`。在 `friend-contact-preferences` 内用 `friend-contact-preferences-edit`、`friend-contact-alias`、`friend-contact-note`、`friend-contact-label`、`friend-contact-label-add`、`friend-contact-label-remove-<name>`、`friend-contact-favorite`、`friend-contact-hide` 和 `friend-contact-preferences-save` 编辑。
- 同一页面中，同一所有者下的两份邀请若名称、分享渠道和显示时间一致，行内的 `received-agent-share-number` 显示分享编号。操作的无障碍描述引用各自的邀请、有效 Agent 名称和准确的所有者。请求页与联系人页沿用各自的时间格式。
- iPhone 的待处理分享入口为 `room-received-agent-inbox`，在联系人中使用 `room-agent-owner-<ownerCode>` 打开 `room-agent-owner-detail`。每个 Agent 卡的标题为 `room-received-agent-card-<agentId>`。接受、拒绝、已开放聊天和状态分别为 `room-received-agent-accept-<id>`、`room-received-agent-decline-<id>`、`room-received-agent-open-<id>` 和 `room-received-agent-status-<id>`。到期时间为 `room-received-agent-expiry-<id>`，查看访问权限为 `room-received-agent-access-<id>`。分页和重试使用 `room-received-agent-more` 与 `room-received-agent-retry`。
- iPhone 的 Friends 私聊可通过 `room-chat-contact` 打开同一联系人详情。详情优先显示好友服务中的当前名称，并显示好友代码、当前服务的主机名及关系状态。私人备注名和笔记独立显示。收到定向 Agent 邀请的联系人可以查看和处理邀请。好友和互相关注的人还可打开私聊。通过详情打开会话后，返回键回到详情。
- iPhone 聊天在键盘弹出时保留最新消息或当前的历史阅读位置。首条有时间的消息、跨日和间隔至少 15 分钟时显示居中时间。向左拖动消息区可查看逐条时间，松手后收起。系统返回手势仍从左侧边缘开始。
- iPhone 长按消息可复制、引用或打开 `room-message-share`，在 `room-chat-forward-share` 中选会话会将正文加入目标草稿。支持回应的 Friends 会话用 `room-message-react` 打开表情；加密会话按当前解密与访问状态提供已有的引用和系统分享能力。
- iPhone 空草稿可通过 `room-chat-dictation` 开始或停止设备端听写。识别结果进入草稿。键盘的发送键与输入栏按钮共用发送路径。通过 `room-chat-add` 按会话能力选择最近照片、照片图库、文件与云盘中的文本文件或联系人链接。
- iPhone 联系人页通过 `room-edit-contact` 调整分类。编辑控件使用 `room-contact-alias`、`room-contact-note`、`room-contact-new-tag`、`room-contact-add-tag`、`room-contact-favorite`、`room-contact-hide`、`room-contact-save` 和 `room-contact-cancel`。列表使用 `room-contact-tag-filter` 和 `room-show-hidden-contacts`。
- 运行器配对 `runner-panel`、`runner-setup-open`、`runner-setup`、`runner-platform`、`runner-platform-<darwin|wsl2|linux>`、`runner-wsl-help`、`runner-harness`、`runner-download`、`runner-install-command`、`runner-pair-start`、`runner-pair-code`、`runner-pair-command`。对话 `runner-open-<id>`、`runner-chat`、`runner-messages`、`runner-message`、`runner-reply-<jobId>`、`runner-send`、`runner-load-older`、`runner-cancel-<jobId>` 、`runner-ask-revoke` 和 `runner-revoke`。

## 浏览器工作区

好友服务同源的 `/` 和 `/app` 打开独立浏览器工作区。邮箱验证码表单沿用 `friends-account-*`。登录前显示 `web-sign-in`，验证后按原 URL 打开相应页面或会话。会话 URL 的 `agent`、`person`、`group` 或 `runner` 参数恢复对应会话。`/friends` 继续接收已有分享链接。

登录后的 `web-workspace` 使用 `web-nav-chats`、`web-nav-contacts`、`web-nav-agents` 和 `web-nav-settings` 切换页面。`web-conversation-search` 搜索会话列表。列表中的 `web-agent-conversation` 和 Agent 页的 `web-agent-open` 都通过 `data-agent-id` 标识同一个远程 Agent。好友私信使用 `web-friend-conversation`。`web-group-conversation` 通过 `data-group-id` 标识好友群，`data-status` 显示已加入或待接受邀请。群详情 `web-group-chat` 沿用好友群消息及授权提示。`web-runner-conversation` 通过 `data-runner-id` 标识本机 Agent，并以 `data-status` 显示运行器状态。`web-runner-chat` 沿用运行器对话、任务状态和取消操作。联系人页仍可查找好友、管理邀请、编辑名片和创建好友群，Agent 页仍可配对设备与进入其会话。

Agent 页的 `web-owned-agent-sources` 显示「我的工作区」。每个 `web-owned-agent-source` 通过 `data-source-id` 标识工作区并显示最近发布时间。该工作区中的 `web-owned-agent` 通过 `data-agent-id` 标识 Agent，`data-status` 为发布时记录的状态。页面可见时定期读取当前账号的目录，`web-owned-agent-sources-refresh` 可以即时刷新。`web-owned-source-remove` 展开该工作区的 `web-owned-source-confirm`，其中 `web-owned-source-remove-cancel` 取消，`web-owned-source-remove-confirm` 确认撤回账号跨设备访问。

已授权 Web 的来源提供 `web-owned-agent-open`。对话使用 `web-owned-workspace-chat` 和 `data-thread-id`，消息使用 `web-owned-chat-message`，输入和发送使用 `web-owned-chat-input`、`web-owned-chat-send`。

浏览器支持转交摘录时，已完整读取的自有 Agent 回复提供 `web-owned-excerpt-open`。用户在 `web-owned-excerpt-source` 选取原文，在 `web-owned-excerpt-target` 选择已获准的好友 Agent 原会话，使用 `web-owned-excerpt-review` 预览，并使用 `web-owned-excerpt-send` 确认。`web-owned-excerpt-result` 表示是否已加入原会话。提交结果未知时可以使用 `web-owned-excerpt-receipt` 查询，或从 `web-owned-excerpt-open-target` 打开原会话。关闭弹窗、导航回原会话或刷新后，从 `web-owned-excerpt-pending` 找回该请求的核对入口。同一标签页只保留核对所需的原请求和会话标识。

刷新时，Web 用当前浏览器会话查询当前浏览记录中的发送标识，确认后读取原 Mac 会话。浏览记录保存操作、账号、来源、Agent 和会话标识、发送时间及对应的草稿版本标记。 `web-owned-chat-send-recovery` 显示核对结果。回执无法恢复时，`web-owned-chat-new-draft` 可以明确开始新草稿。

在窄屏使用 `web-chat-back` 从 Agent 会话返回列表。好友私信和好友群继续使用 `friends-chat-back` 和 `friends-group-back`。

启用独立 Matrix Web 源站后，已验证的浏览器用户在「设置」使用 `web-matrix-open` 打开独立加密会话入口。

独立入口的 `matrix-web-message` 使用 `data-message-id` 标识已加载的事件，仅在原始加密 JPEG 或 PNG 可查看时显示 `matrix-web-image-open`。用户点击后打开 `matrix-web-image-preview`，通过 `matrix-web-image-status` 查看核验进度，`matrix-web-image-content` 显示临时预览，`matrix-web-image-close` 关闭。切换会话、撤回消息或授权失效时预览自动关闭。

原始加密 WAV 音频使用 `matrix-web-audio-open`。打开 `matrix-web-audio-preview` 后通过 `matrix-web-audio-status` 显示核验或播放失败，`matrix-web-audio-content` 提供浏览器播放器，由 `matrix-web-audio-close` 关闭。应用将音频来源保留在当前预览的内存中。撤回、切换会话或授权失效会暂停播放器并释放来源。

标准加密会话中，已解密但无法打开的加密视频会显示「加密附件 · 无法预览」。Web 和 iPhone 的同一占位也用于各端无法播放的加密音频与无法预览的加密文件。Web 标识是 `matrix-web-unsupported-attachment`。占位只保留发送者和消息位置。原消息撤回后，占位随之消失。

启用图片发送构建后，`matrix-web-pick-image` 打开 `matrix-web-image-file` 选图器。选图后由 `matrix-web-image-draft` 展示本地预览 `matrix-web-image-draft-content`，用户按 `matrix-web-send-image` 才开始传送密文。进度、失败或回执状态由 `matrix-web-image-send-status` 读出。使用 `matrix-web-image-cancel` 取消或移除预览。

启用文本文件发送构建后，`matrix-web-pick-text-file` 打开 `matrix-web-text-file-input`。`matrix-web-text-file-draft` 显示本地原文、文件名和目标会话，正文通过 `matrix-web-text-file-draft-content` 查看。用户使用 `matrix-web-send-text-file` 确认传送密文，进度与回执由 `matrix-web-text-file-send-status` 显示，`matrix-web-text-file-cancel` 关闭预览并清除正文。
- **Web Matrix device verification** · `matrix-web-device-details` opens Devices and Security and `matrix-web-device-trust` reports the browser device’s trust. `matrix-web-verification-status` identifies the other device when known. Verification actions use `matrix-web-verification-request`, `matrix-web-verification-accept`, `matrix-web-verification-start`, `matrix-web-verification-match`, `matrix-web-verification-mismatch` and `matrix-web-verification-cancel`. Each ephemeral comparison value has `matrix-web-verification-sas-code`.
- **Web Matrix history** · `matrix-web-load-older` explicitly reveals an earlier encrypted page for the exact selected and still authorized membership. `matrix-web-history-status` announces load, retry or the visible limit. `matrix-web-back` leaves the active room on narrow screens and cancels pending history.
- **Web Matrix replies** · `matrix-web-message-body` identifies the visible message text. `matrix-web-reply-jump` focuses the exact loaded original in the same room, and `matrix-web-reply-missing` labels an unavailable original without repeating fallback text. `matrix-web-message-reply` selects an eligible loaded original and focuses the composer. `matrix-web-reply-draft` shows the selected reference or its unavailable state. `matrix-web-remove-reply` keeps the typed text and clears the reference.
- **Web Matrix encrypted text files** · `matrix-web-file-open` opens a supported encrypted file from its exact timeline event. `matrix-web-file-preview`, `matrix-web-file-content`, `matrix-web-file-status` and `matrix-web-file-close` expose the transient plaintext preview, status and close control.
- **Web Matrix send** · `matrix-web-chat-note` announces the current send result. `matrix-web-access-status` reports loss of the active authorization.

Mac 和 Web 的已验证好友私信在服务允许时显示 `friends-image-input`，选图后可在 `friends-image-draft` 预览或用 `friends-image-draft-remove` 移除，按原发送按钮提交。收到图片后，通过 `friends-image-open-<messageId>` 读取原消息中的图片，`friends-image-preview` 显示预览，`friends-image-download` 保存图片。

好友私信和群聊的未读圆点使用 `web-friends-unread`。Mac 已有私信行使用 `im-friends-unread`，好友面板的群使用 `friends-group-unread`。每个圆点从当前账号的已读位置导出，会话行的可访问名称同步表明未读状态。

Web 会话列表行使用 `web-conversation-row`。整理入口使用 `web-chat-organization-menu`，动作包括 `web-chat-organization-pinned` 和 `web-chat-organization-archived`。归档入口为 `web-chat-archive`。Mac 侧使用 `im-chat-archive` 和右键菜单中的 `im-menu-archive`。iPhone 侧使用 `room-chat-archive`、`room-chat-pin` 和 `room-chat-archive-action`。

好友私聊和群聊使用 `web-chat-organization-muted`、`im-menu-mute` 或 `room-chat-mute` 切换静音。在 Web 和 Mac 上，静音图标分别使用 `web-chat-muted` 和 `im-chat-muted`。会话仍保留未读圆点，可访问名称包含静音状态。

已接收的 Agent 对话在会话列表使用 `web-shared-conversation`、`im-received-chat-<conversationId>` 或 `room-chat-shared/<conversationId>`。各端通过 `web-shared-conversations-more`、`im-shared-conversations-more` 或 `room-shared-chats-more` 续页。归档中的链接继续打开原授权会话。

自有工作区的 Web 会话行使用 `web-workspace-conversation` 和 `data-thread-id`，以 `web-owned-conversations-more` 续页。归档行链接包含来源、Agent 和原线程。恢复后回到会话列表并保留原置顶状态。

Mac 和 Web 的好友私信和群聊在还有更早消息时显示 `friends-older-messages`。加载会保留当前可见消息的位置，加载到历史开头时，按钮的键盘焦点移到原先可见的消息。翻看历史时收到新消息会保留阅读位置。通过 `friends-group-leave` 和 `friends-group-leave-confirm` 退出成功后立即关闭群聊并清除当前历史。

`web-nav-requests` 打开 `/app?view=requests`。待处理页使用 `web-requests`，手动刷新使用 `web-requests-refresh`，空状态使用 `web-requests-empty`。好友申请行 `web-friend-request-<code>` 使用 `web-friend-request-accept` 和 `web-friend-request-decline`。群邀请行 `web-group-invitation-<groupId>` 使用 `web-group-invitation-join` 和 `web-group-invitation-decline`。处理后从服务端重新读取列表，键盘焦点回到请求页标题。

`web-owned-approval-preview` 显示工作区待处理摘要。`web-owned-approval-source` 通过 `data-source-id` 区分来源，`web-owned-approval-row` 通过 `data-approval-id` 区分事项。`web-owned-approval-open` 链接包含 `workspace` 和 `thread` 参数，只读取该条获授权会话。摘要刷新使用 `web-requests-refresh`。

获准处理的创建空群申请通过 `web-owned-approval-review-open` 展开 `web-owned-approval-review`。用户核对 `web-owned-approval-room-title` 与全部 `web-owned-approval-room-member`，再选择 `web-owned-approval-approve` 或 `web-owned-approval-reject`。结果未确认时，`web-owned-approval-answer-retry` 沿用原选择和请求 ID。审批从待处理列表移出后，当前页面仍可核对同一回执。来源撤回或退出当前账号后收起详情。

定向 Agent 邀请的待处理区域为 `web-agent-requests`，沿用 `received-agent-row`、`received-agent-accept`、`received-agent-decline` 和 `received-agent-more`。明确处理后焦点返回该区标题，可从联系人查看后续状态。

有权查看的待批准、拒绝或到期会话可打开 `/friends#received=<conversationId>`。页面两次核对当前登录与原对话后显示记录，并移除失去授权的内容。同站标签页从 Pile In 发起登录或退出时，原对话页收起内容和正在接收的回执。外部 Cookie 变化由下一轮授权检查发现。已获授权的普通「打开对话」仍然进入原发送界面。

- `received-agent-access` — 待批准、拒绝或到期名片的只读入口。
- `received-agent-resume` — 精确原对话状态，获得授权后才带 `data-conversation-id`。
- `received-agent-resume-history` / `received-agent-resume-access` — 原记录和当前访问状态。
- `received-agent-resume-manage-request` — 进入原 Agent 对话，核对和撤回仍在等待批准的申请。
- `received-agent-resume-profile` / `received-agent-resume-back` — 查看名片和返回会话列表。

远程会话使用 `web-agent-chat`、`web-agent-input`、`web-agent-send` 和 `web-agent-message`，消息的 `data-author` 区分 `user` 和 `agent`。草稿和未确认发送按账号及 Agent 保留在当前浏览器标签页，重试复用原请求标识。`web-agent-status` 的 `data-status` 表示排队、运行、失败、停止或结果未知。`web-agent-stop` 请求停止当前任务。结果未知时，`web-agent-recheck` 核查已知的远程任务，`web-agent-acknowledge` 记录用户已在远程服务核对并恢复发送。`web-agent-older` 加载更早消息。`web-agent-search-toggle` 和 `web-agent-search` 搜索完整聊天记录，匹配项在 `web-agent-search-results` 中以 `web-agent-search-turn` 展示，`web-agent-search-more` 加载更早的匹配项。

`web-agent-unread` 统计远程 Agent 的未读终态结果。浏览器获得焦点并在会话时间线中实际显示对应回复或终态提示后，才会提交逐条已读回执。查看搜索结果保留原来的未读状态。

`web-account-profile-link` 显示当前账号并打开设置。设置页使用 `friends-account-logout` 退出当前浏览器。一个标签页发起登录或退出时，同一源站的工作区 `/app` 页和已打开的收到的 Agent 原对话会收起原账号内容。工作区前台标签页在完成后从 Friends 重新核对当前账号，再恢复会话、联系人与审批。`web-sessions` 列出当前账号的登录设备。每个 `web-session` 显示可用的设备名称与类型、登录时间、有效期和会话短编号。未上报资料的旧原生会话显示为未知设备。`data-current="true"` 标识当前浏览器。退出其他设备时依次使用 `web-session-revoke` 和 `web-session-revoke-confirm`。选中后焦点先落在 `web-session-revoke-cancel`，取消时回到同行。支持 `boundSessionRevocation` 的 Friends 服务会用确认时的浏览器会话核对写入和读回。`web-session-revoke-status` 显示已退出或结果未确认，未确认时可刷新设备列表。

设备退出的独立 Chromium 回归使用 `AGENTROOM_FRIENDS_STATIC_DIR` 指向已构建的 Web 目录，用 `AGENTROOM_EVIDENCE_DIR` 保存证据。它覆盖同账号切换、丢失回执、原设备再次授权和 390px 宽度的键盘操作。 [设备退出回归](../dev/web-device-revocation-acceptance.mjs)

远程会话的文本附件使用 `web-agent-attach` 和 `web-agent-file-input`。记录导出使用 `web-agent-export`，单条完成的回复用 `web-agent-download-reply` 下载 Markdown。清空和确认使用 `web-agent-clear`、`web-agent-clear-confirm`。

### 临时组队

| 页面元素 | `data-testid` |
|---|---|
| 私聊入口和组队表单 | `im-task-team-open`、`im-task-team-form` |
| 群名、任务摘要、步骤 | `im-task-team-title`、`im-task-team-summary`、`im-task-team-agent-<index>`、`im-task-team-instruction-<index>`、`im-task-team-add-step` |
| 可发给 A2A 的资料 | `im-task-team-attachment`、`im-task-team-share-previous-<index>`、`im-task-team-share-attachments-<index>` |
| 调整提议、确认和反馈 | `im-task-team-edit`、`im-task-team-start`、`im-task-team-error` |
| 群内进度、继续未发送的步骤、结束和原私聊回执 | `im-task-team-progress`、`im-task-team-retry`、`im-task-team-finish`、`im-task-team-receipt` |
| 无法读回原远端任务时的人工停止确认 | `im-task-team-check-stop`、`im-task-team-confirm-stop` |

好友群的聚餐表单用 `friends-dining`，通过 `friends-dining-toggle` 展开。群主从 `friends-dining-area` 和 `friends-dining-agent` 选择公开地区和 Agent，再点 `friends-dining-start`。参与者可通过 `friends-dining-precision` 选择区域、精确定位或不提供位置，通过 `friends-dining-locate` 取当前位置，或填 `friends-dining-coordinates`。定位就绪通过 `friends-dining-location-ready` 显示。预算、饮食标签和直线距离分别通过 `friends-dining-budget`、`friends-dining-diet-<id>` 和 `friends-dining-distance` 设置。私下提交用 `friends-dining-submit`，撤回用 `friends-dining-withdraw`。

### 发送和同步

按下发送后，当前客户端先接受消息并清空输入框。文字会先以待发消息出现在时间线，后台继续同步好友服务、加密会话或来源工作区。存有下一条草稿时，上一条回执保留新草稿。Friends 私信和群聊按会话排队，以 `friends-pending-message` 显示待发内容。照片与说明一同移动到待发消息，预览为 `friends-pending-image`。通过 `friends-pending-retry` 重试时沿用原请求 ID。尚未确认的发送会保留相应的状态和恢复入口。配对运行器通过 `runner-pending-message` 显示本地消息，回执到达后保留此时正在编辑的新草稿。

## Marketing website

`marketing-open-web` opens the public Web workspace from the hero. In the platform section, `marketing-mac-install` opens the `marketing-install` dialog. The steps `marketing-install-zip`, `marketing-install-move` and `marketing-install-kit` correspond to downloading the ZIP, moving the app into Applications, and opening it. `marketing-install-releases` opens the project's Releases. With JavaScript disabled, the platform link opens Releases directly.
