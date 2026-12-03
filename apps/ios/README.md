# AgentRoom for iPhone

The native SwiftUI client uses system Liquid Glass navigation and controls. Build with Xcode 27.2 or a compatible newer SDK. The deployment target is iOS 26.0.

Open `AgentRoom.xcodeproj` and choose the AgentRoom scheme. After adding or removing source files, regenerate the checked-in project with `xcodegen generate --spec apps/ios/project.yml` from the repository root.

GitHub Actions compiles the unsigned Simulator target when a pull request changes the native project. The signed Simulator UI tests and a configured iPhone verify system notification delivery separately.

## Contact and Agent actions

Long-press a Friends or Chats row to preview it and open its available actions. Friends supports contact tags, pinning, archiving, sharing, marking a direct chat read, and confirmed removal of accepted friends. Show archived contacts from the list or its filter. One-way follows appear in Friends; messaging follows the existing relationship rules.

Use **Connect encrypted contacts** in Friends to add the iPhone to the same Matrix account. Pull to refresh the directory. Share a Friends contact as an AgentRoom web card or a verified encrypted contact as a Matrix profile link. In Agents, long-press an eligible owned Agent to share it using the existing audience controls. Share links and QR images use the system share sheet. Copy, QR, and browser actions all use the same URL.

## Release versioning

For each iPhone update published to testers or the App Store, increment the third component of `MARKETING_VERSION` (for example, `0.1.0` becomes `0.1.1`). Increase `CURRENT_PROJECT_VERSION` for each new upload independently. Keep `project.yml` and the checked-in Xcode project in sync. The app and Live Activity share both version values.

## Connect it

1. The iPhone app opens the AgentRoom Friends service at `https://agentroom-friends.roamorrow.com` by default. For a self-hosted service with sign-in enabled, enter its HTTPS origin in the signed-out app or set the Xcode build setting `AGENTROOM_FRIENDS_URL` for your distribution.
2. Sign in with the existing AgentRoom account. Scan a friend's invitation with the camera or from Photos, or enter a friend code. Accepted Friends conversations can send and receive messages independently of the Mac. Use New Group to invite friends. Group invitations appear in Inbox. In a group with eligible Agents, select one from the composer to ask it directly.
3. Sign the Mac and iPhone into the same verified Friends account. On supported versions, go to **Agents** and open an Agent in your Mac workspace. The account connection opens the original conversation and supports text messages while the source Mac is online. The Mac continues to run the Agent. An offline workspace remains visible.
4. Pair a workspace to use configured capabilities such as attachments, approvals, sharing, and Live Activities. Connect the iPhone to the source's private network, open the Mac under **Account → Workspaces**, and tap **Request connection**. Enter the six digits displayed by AgentRoom on that Mac to open the paired workspace. For older sources, use **Pair a workspace** with the manual address and enrollment code. See the [mobile companion contract](../../docs/api.md#iphone-companion).

In **Account → Workspaces**, swipe a workspace row and choose **Revoke access** to remove it from the account directory and stop its remote access. **Disconnect** removes that iPhone's manual pairing. To revoke a signed-in device, use **Account → Sign-in devices**. Invitees can open their verified Agent Card links in the app. Public guest links open the existing web conversation, with the owner approving the visitor’s first question.

For a paired Agent with sharing enabled, open its profile and choose Share Agent. Use an accepted friend, an email the invitee can verify, or a public link. Sharing shows who can start a chat before and after creation. Anyone holding the link can preview the card. Update the source Mac to enable email sharing when pairing with an older version. Turn on **Require approval for the first message** to let an invited friend accept the share before authorizing their first message. The request appears in Inbox. The recipient can read the conversation while the request waits for approval. Existing active links and revocation are available in Manage Shares.

Targeted Agent invitations also appear in the signed-in inbox and under the verified sender in Contacts. Accept or decline there. Opening an accepted Agent uses the same conversation as the existing share link.

On iPhone, Apple and Google open the system authentication session. Using the same verified email on Mac or iPhone opens the same Friends profile and relationships. Email codes remain available on servers that send them. See the [Friends OAuth setup](../../docs/personal/friends.md#启用-apple-和-google-登录).

iPhone saves the Friends session in Keychain and checks it on cold launch. A valid session opens Chats. If the service is temporarily unreachable, the app keeps the session, opens Chats without restored private data, and retries. An expired or revoked session returns to sign-in. The signed-out screen loads the configured service's sign-in options before showing provider buttons or an email form.

### Avatars

Chats, contacts, Agent lists, conversation titles, and message authors use the same avatar for the same identity. Friends accounts use bundled portraits selected by the stable Friends code. Group portraits use joined members and refresh when the roster changes. Agent icons and custom portraits come from the original workspace or from the share the account can read. Accepted individual cards retain the portrait saved when the owner shared them. Group Agents follow the currently authorized grant and its latest published appearance. A temporarily unavailable picture is retried while it remains visible.

Encrypted Matrix rooms and message authors use the room and sender thumbnails supplied by the active Matrix account. The app requests bounded thumbnails through its signed-in homeserver and discards them when the Matrix session changes.

While the app is active, Friends changes wake an account-scoped request and refresh the account, chat previews and the open Friends conversation. Older servers and interrupted connections use periodic refresh. A paired workspace refreshes independently over its own connection.

With a Friends server that returns the shared inbox, direct chats and joined groups show an unread dot from the signed-in account’s snapshot. The iPhone advances the caller’s private read position when the newest message is visible in the active conversation, then refreshes the inbox. New messages preserve the reader’s place in older history. Servers with the previous mobile read API continue to sync direct chats. Earlier services use the iPhone’s local direct unread state.

In an open Friends conversation, a revision refreshes the timeline once the account state is available. Inbox previews and Agent invitation checks can finish independently. When you send text in a direct chat or a group, the iPhone stores the pending message locally, shows **Sending…**, and clears the editor so you can start the next draft. Further sends queue in order in that conversation while the first request finishes. A confirmed message uses the server’s message ID. A supporting Friends server can also confirm delivery through the timeline using the same request ID. If the result remains unknown, **Retry sending** reuses the original ID. **Remove from queue** clears the local copy after confirmation. A definitive rejection on the original attempt can be restored to the editor. After a group access change, review the pending message before continuing.

With a Friends server that supports replies, press and hold a direct or group message and choose Reply. The composer shows the quote before sending. Tap a loaded quote to return to its message.

With account drafts enabled on the Friends server, an unfinished text message can follow the same verified account between devices. The iPhone saves unsynced edits in protected local storage and retries when the conversation is available. If two devices edit one draft, the composer keeps the current iPhone text and offers both versions. Selected photos, files and excerpt handoffs use their existing conversation controls.

In a direct chat or joined group, scroll to the top and tap **Load older messages** when the Friends server has more history available. Earlier messages appear above the current reading position. Photos still open on demand, and a quote can jump to its original once that message is loaded. When reading earlier messages, **Jump to latest message** returns to the end of the conversation. Agent replies render headings, lists, quotes, and code in separate blocks. Code can scroll horizontally when a line is wider than the bubble. In Friends, group and Agent conversations, messages have date dividers and show the time on the last consecutive message from the same sender in each minute. The private read marker advances when the newest message from the current timeline is visible. If the server confirms loss of access to a group, the app clears the open timeline and discards responses started under that earlier membership. Older servers continue to show their latest available messages.

The paperclip appears after a [Friends server](../../docs/personal/friends.md#好友私信图片) confirms `directImageEligible: true` for the current direct chat between verified, accepted friends. Select one photo, add an optional caption or quote, then tap Send. The iPhone prepares a JPEG within the server’s limits. Retry keeps the original photo, caption, quote and receipt. Removing the photo explicitly returns its caption to the text draft. The app keeps a photo draft in memory for the open conversation if the server pauses new sends.

Tap **Open photo** to fetch a historical photo. Before presenting it, the app checks that the current account remains signed in and the friendship is unchanged. The system share sheet is available after the photo opens. Images stay downloadable when the server pauses new photo sending. The app clears its private photo state when the account, conversation or friendship changes. Older servers continue with the text composer.

## Review and confirm requests

Open a request in Inbox or from its notification. Review the source and request details before choosing a response. If the signed-in session, paired source, available choice or details change, the confirmation closes and asks you to review the current request. Before sending a paired-source decision, iPhone re-reads the request from that Mac and checks the original reviewed details and version.

History shows the recorded decision alongside the delivery, execution and verification facts the source provides. Requests marked **Continue in the original app** still need to be handled there.

## Send text files to your Agent

In an owned Agent conversation on a paired Mac that supports text attachments, choose **Attach text files**. Add a message and up to three nonempty UTF-8 files, with each file up to 8 KiB and 16 KiB total. The conversation shows the names and sizes. File contents travel directly to the paired Mac with the message, and the composer keeps selected contents in memory for the open conversation.

When a send can't be confirmed, **Retry message with attachments** resends the original message and files with the same request ID. The source receipt confirms that request even after the message has moved beyond the recent timeline. When the source pauses attachments, the draft stays in place until retry or explicit removal. Older Mac sources keep the ordinary text composer.

## Take an Agent reply excerpt to a Friends Agent

On a reply in your own paired Agent conversation, tap **Choose excerpt for Agent** and select up to 2,000 UTF-16 units of text. Pick the target from your current Friends inbox page of received Agent conversations with active access. **Use as draft** checks the exact reply, friendship and target conversation, then opens that conversation with an editable draft if its composer is empty. **Cancel** closes the picker. **Discard** or leaving the destination clears the draft in memory.

Only the destination’s **Send** shares the edited text. The app waits for the Friends checks before re-reading the reply from the paired source, then submits the scoped send. The Friends service checks the existing targeted access and friendship again before queuing it. The source check and Friends send use separate services, so a source revocation immediately after the final successful read can race the send. An unsupported Friends service omits the excerpt action. An unconfirmed send can be retried with the same request ID while its draft remains open. A logout, pairing change or observed loss of the target grant closes the scoped draft.

If the initial send fails before dispatch or the conversation reports that it is busy, the draft remains editable. After a send with an uncertain result, retries keep the attempted text and request ID until the send is confirmed or the draft is discarded.

## Track an Agent run

In a paired Mac Agent conversation, choose **Track run** below the owner message that started an eligible run. One run can be tracked at a time. When iOS allows Live Activities, its phase appears on the Lock Screen and Dynamic Island. **Stop tracking run** in the conversation ends the activity. Sources without run status support keep the usual conversation controls.

The activity shows a generic label and phase. Tapping it rechecks the exact run using the signed-in account and paired source before opening the original conversation. When the signed iPhone build and both services support background updates, Friends reserves a registration, the paired Mac binds it to that owned run, and the iPhone sends the per-activity APNs token to Friends. The paired Mac never receives the token. The Lock Screen and Dynamic Island may then update while the app is suspended. Older services or an unavailable initial registration use foreground updates. When the display becomes stale, an authorized foreground read can refresh it.

The app ends the activity after a terminal phase, confirmed loss of access, sign-out, or source disconnection. Stopping tracking leaves the run in progress. A revoked registration requires another explicit **Track run** action. The app keeps token-version receipts in the iPhone's protected Keychain and retries a pending rotation when the app can access it again.

## Connections

Private workspaces are intended for an authorized Tailnet or equivalent private HTTPS network. Debug builds can use loopback HTTP for isolated simulator tests. AgentRoom credentials and the mobile device token are saved in Keychain. The source receives an origin-specific short-lived proof alongside its own paired-device token.

## Signed links and push

- Universal Links are optional. Set `AGENTROOM_IOS_APP_ID=TEAMID.com.getyak.agentroom.ios` for Friends to serve the association response. Set the build setting `AGENTROOM_FRIENDS_DOMAIN` and enable the Associated Domains capability. `Support/Links.entitlements` contains the links capability.
- For push, set `AGENTROOM_APNS_KEY_PATH`, `AGENTROOM_APNS_KEY_ID`, `AGENTROOM_APNS_TEAM_ID`, `AGENTROOM_APNS_ENV` and optionally `AGENTROOM_APNS_TOPIC` on Friends. Enable the matching capability and signing configuration in Xcode. Set `AGENTROOM_PUSH_ENV` to `development` for sandbox or `production` for TestFlight distribution. For a signed archive, pass `AGENTROOM_APP_ENTITLEMENTS=Support/Distribution.entitlements` to `xcodebuild`. This setting applies only to the main app. The Live Activity extension uses its own bundle identifier and provisioning profile. `Support/Push.entitlements` is available for a push-only build.
- Users can enable notifications from their settings. Push carries a generic hint and record IDs. New iPhone clients register to receive Friends group messages alongside existing direct messages and source approvals. A direct or group notification opens its conversation after the Friends server confirms access and returns its messages. An unavailable server leaves the notification unopened. The app rereads the approval from its source before displaying a decision.

In Account → Matrix, choose **Connect AgentRoom Matrix** when the signed-in Friends service provides a managed Matrix account. The iPhone checks that the same verified Friends sign-in authorized both the request and the resulting new device. For a self-managed account discovered from a Mac, select it to fill the homeserver and Matrix ID and then verify with its password. You can also enter the homeserver and ID yourself. The settings page keeps one Matrix session per Friends account on this iPhone. Use **Disconnect Matrix** to replace that session. Each connection uses its own device and encrypted SDK store. Chats → Encrypted Chats shows joined standard Megolm rooms. Restore History uses an existing homeserver key backup and its recovery key. Old room-key file import and device verification remain desktop workflows.

If a connection becomes invalid after issuance, the iPhone checks the candidate account and device at its Matrix homeserver and attempts to remove only that device. Device management on the homeserver can show a registration when the response was lost or cleanup could not be confirmed. Signing out of Friends stops Matrix work on this iPhone. The saved Matrix session is available again under the same verified Friends account. Disconnect Matrix removes the saved session and requests removal of this Matrix device.

In a standard encrypted room, **Queued** means the Matrix SDK accepted the message locally. If the app cannot confirm submission after calling the SDK, it keeps the draft and asks the user to check the conversation. Opening another room does not cancel messages already accepted by the SDK. [Send state and cancellation design](../../docs/personal/ios-matrix-send-design.md).

Joined AgentRoom Matrix contact rooms appear in **Contact rooms**. Once iPhone syncs an encrypted contact room and finds its receipt, the contact also appears in **Friends** with its Matrix identity. For a legacy receipt, iPhone uses the signed-in account's existing private pointer, checks the exact encrypted event from the recipient, and matches its historical join events to the current two-person membership. This opens read-only history. **Encrypted history** reads the conversation via the Matrix SDK, including earlier text after the device restores its keys. Browsing the history leaves its Matrix read position alone. Sending through the standard Matrix composer remains available in standard rooms.

To inspect friendship acceptance, the app uses the signed-in Matrix account's private pointer to find the recipient's original encrypted `m.notice`. The check binds the notice to the current two-person membership and original invitation. It checks the referenced event as unredacted ciphertext from the same recipient in the same room. The iPhone reads the SDK's strict shield for the historical notice. The legacy event's decrypted type and the sender's current device trust are outside this check. [Matrix room account data](https://spec.matrix.org/latest/client-server-api/#get_matrixclientv3useruseridroomsroomidaccount_datatype).

**Acceptance notice checked** shows the peer Matrix ID in a read-only panel. Relationship, transcript, sending and Agent permissions each require their own authorization. Rooms without a pointer for the signed-in account show **Acceptance notice unavailable**. The app clears the result on access loss or leaving the screen. A successful check expires after 45 seconds, so a withdrawal after the last check may remain visible until expiry. **Check acceptance notice** runs the check again.

Encrypted image messages with a Matrix encrypted file descriptor appear as attachment rows with any filename and caption. Choose **Preview image** to open a supported JPEG or PNG. The iPhone fetches the encrypted bytes directly from its signed-in Matrix homeserver, verifies the checksum before decryption, and checks the current room membership and original event again before showing the image. The preview stays in memory and closes when the message is withdrawn, the conversation closes or the homeserver confirms loss of authorization. A temporary connection failure preserves the open preview. It accepts attachments up to 8 MiB and 16 million pixels.

In a standard encrypted Matrix room, tap the filename on a supported `.txt` or `.md` attachment to preview it. The original message must still be visible and the encrypted file must declare a size from 1 byte to 64 KiB. The iPhone checks the current Matrix device, room membership and original event before fetching and again before showing the verified UTF-8 as plain text. While open, it rechecks access and closes on expired proof, a change to the event, leaving the room, switching accounts or putting the app in the background.

In standard encrypted rooms, a reply can show a short excerpt from an eligible original message already loaded in that room. An eligible image appears as **Image attachment** in the quote. Tap the quote to jump to the original in the current timeline. If the original is missing, edited, withdrawn or ineligible, the reply shows **Quoted message unavailable**. The quote uses the original message's plain text. Resolving or opening it uses the loaded timeline, so the user can still choose **Load earlier messages** to retrieve older history. [Matrix rich replies](https://spec.matrix.org/latest/client-server-api/#rich-replies).

For server verification, run `node --test apps/personal/server/friends-mobile.test.mjs apps/personal/server/mobile-companion.test.mjs apps/personal/server/mobile-companion-http.test.mjs` after installing workspace dependencies.

On the Mac, compile `apps/ios/Sources/RoomModels.swift`, `apps/ios/Sources/RoomOwnedTextAttachments.swift`, and `apps/ios/LiveActivityShared/AgentRunActivityAttributes.swift` with `swiftc -swift-version 6 -enable-bare-slash-regex`. Include one of `dev/agentroom-ios-read-position-test.swift`, `apps/ios/Tests/RoomFriendsHistoryModelsTest.swift`, or `apps/ios/Tests/RoomOwnedTextAttachmentsTest.swift` as the entry point, then run the resulting executable. These cover the inbox fallback, scoped history paging, and attachment content, retry snapshots, and metadata compatibility.

Compile `apps/ios/Tests/RoomDirectNoticeTest.swift` with the same models and phase declaration to check notification navigation with a cached timeline, delayed authority responses, and a newer notification.

Compile `apps/ios/Tests/RoomApprovalNoticeTest.swift` with the same sources and flags to verify that an approval notification opens the current request only after the original paired source responds to a new read for the active account. The test covers overlapping background and notification reads. Unavailable requests leave the current screen in place.

In a Friends direct chat or joined group, use the reaction menu below a message to choose one of seven emoji, change your choice, or remove it. The menu shows the confirmed counts and marks your choice. If the outcome is uncertain, **Retry reaction** repeats the original request. The menu appears when the signed-in Friends service advertises `messageReactions`.

Compile `dev/agentroom-ios-friends-reaction-test.swift` with the same model sources and Swift flags to verify legacy capability handling, direct and group reaction counts, request fields, and retry classification. On a signed iPhone build with a supporting service, send a message between two test accounts, choose a reaction in the direct chat and group, and check the other client for the same counts. Replace and remove the reaction. The controls expose the selection and counts to VoiceOver.

Compile `apps/ios/Tests/RoomContactProfileModelsTest.swift` with the same sources and flags to verify Friends name precedence over invitation metadata, relationship and messaging eligibility, hostname-only display, and account-bound contact routes.

Account → Sign-in devices reads the current Friends account’s session list. It marks the current device and shows Mac computer names, iPhone or iPad labels, and recognizable browser and system names. A short session reference and sign-in date help distinguish similar devices. Older sessions acquire device details when their client next checks its sign-in. Select **Sign out device** and confirm to end another listed Friends session. Returning to the foreground refreshes the list. If the service cannot confirm the result, iPhone reads the current list before reporting its status. Compile `apps/ios/Sources/RoomAccountSessions.swift` and `apps/ios/Tests/RoomAccountSessionsTest.swift` together in Swift 6 mode to check row validation and removal confirmation.

For approval consent, compile `apps/ios/Tests/RoomApprovalConsentTest.swift` with the same model sources and add `apps/ios/Sources/RoomApprovalConsent.swift`. It covers same-version changes to the source request and digest, pairing and session changes, original-app-only requests, independent outcome facts, and exact retry fields across receipt encoding.

When the paired source advertises approval consent digests, iPhone checks the scoped digest with the reviewed details and sends it with an eligible local decision. If the source reports that the reviewed details changed, reopen the request to review its current details. An explicit retry of a current pending request uses a fresh proof and the original fields and ID. A fresh review of a different valid digest for the same pending request and version gets a new request ID. If an earlier unconfirmed request had no digest, a supporting source can replace it in the same transaction as recording the reviewed decision when iPhone can identify the old request and choice exactly. If the source lacks that capability or the old choice is unavailable, check the result on the source Mac. An older source can still receive the original legacy body. If the latest source projection already shows a resolved request, iPhone displays that state. Guest Agent Card requests offer **Allow this conversation**, **Decline**, and a duration menu. A supporting Mac companion supplies the Agent name for localized request titles. Run `AgentRoomUITests/AgentRoomAcceptanceTests/testGuestApprovalPresentation` with a fresh fixture to verify the English controls, cancel a decline, and confirm a one-day approval. Set `AGENTROOM_IOS_REAL_MODEL` to check the resulting guest reply with real Codex.

The `AgentRoomUITests` scheme target exercises the client against isolated loopback Friends and companion services. On the managed Mac, use a registered `ai-test-agentroom-ios…` artifact, start `node dev/agentroom-ios-fixture.mjs` with its path as `DEV_ARTIFACT_DIR`, and run the AgentRoom scheme on the selected simulator with `AGENTROOM_UI_FIXTURE_URL` set to the contents of the artifact's private `fixture-url` file. Keep simulator app signing enabled so the test exercises the normal Keychain path. Create a fresh fixture for each run. To add the Matrix round trip, set `AGENTROOM_MATRIX_TEST_PYTHON` to a Synapse-capable Python interpreter and install the desktop workspace dependencies. That test uses a separate loopback homeserver and verifies the ciphertext type and plaintext readback across the iPhone and a JavaScript SDK peer.

Run `testFriendsTextAppearsBeforeReceipt`, `testFriendsTimelineRefreshesWhileInboxPreviewWaits`, and `testFriendsTimelineConfirmsCommittedTextBeforeSendResponse` against the loopback fixture. The tests hold the send request, the inbox preview, and the response after the service commits the message.

Run `AgentRoomUITests/AgentRoomAcceptanceTests/testSignInStartsOnlyAfterAccountStateIsKnown` with a fresh fixture to check sign-in options, silent session restoration and expired-session recovery. The fixture holds the startup responses so the test can inspect the screen while requests are in flight.

For the real-inference run, set `AGENTROOM_IOS_REAL_MODEL` to a Codex model available to the test host when starting the fixture. Run `AgentRoomUITests/AgentRoomAcceptanceTests/testFriendsAndSourceJourney` against that fixture. It uses the host's authorized Codex installation in three isolated workspaces. The test verifies a completed run in the original Mac chat, an email-addressed Agent invitation from a separate owner, first-message approval, and return to the original chat, a scoped group reply, and a guest reply after approval on iPhone. It also verifies that a newly joined group member cannot see the Agent or its prior reply, that the wider membership suspends further calls, and that the guest request does not even queue a run before approval. The deterministic run covers a deliberately delayed invitation revalidation while the user types. Both runs use isolated Friends identities and an in-memory login-code mailbox. Real email delivery, push delivery and the shipping iPhone build have their own acceptance checks.

Run `AgentRoomUITests/AgentRoomAcceptanceTests/testGroupAgentPortraitFollowsTheSharingAccount` with a fresh `AGENTROOM_IOS_GROUP_TIMELINE=1` fixture. It opens an authorized group Agent in the member sheet, observes the actual PNG reaching iPhone, and verifies a new PNG after the Agent owner changes its appearance.

Run `AgentRoomUITests/AgentRoomAcceptanceTests/testRequestedWorkspacePairingAgentAndApproval` with a fresh `AGENTROOM_IOS_ACCOUNT_WORKSPACE=1` fixture so the Mac advertises both connection paths. The test taps `room-source-request`, reads the code from the fixture's Mac prompt callback, and requires `room-paired-workspace` after entering the digits. It opens an Agent in the paired workspace, verifies the reply in the original source conversation, and checks that the iPhone approval reaches the source.

Keep the `.xcresult` bundle in the managed artifact. The test attaches screenshots of chat, the Agent owner's profile, sharing and the approval receipt for visual review.

Run `AgentRoomUITests/AgentRoomAcceptanceTests/testOwnedChatVisuals` with the real model fixture for a focused review of the iPhone timeline. It captures a verified reply from the paired Mac Agent and a Markdown reply. Review message alignment, the timestamp at each message group’s end, and the Markdown layout with the everyday text size and with larger text in dark mode.

Run `AgentRoomUITests/AgentRoomAcceptanceTests/testOwnedAgentMarkdownBlocks` with a fresh real-model fixture to verify rendered headings, lists, quotes and code blocks in the paired iPhone conversation. The host regression in `Tests/RoomAgentMarkdownTest.swift` covers parsing, including nesting and inline formatting. Compile it with `Sources/RoomAgentMarkdown.swift` using `swiftc -parse-as-library -swift-version 6`.

Run `AgentRoomUITests/AgentRoomAcceptanceTests/testFriendsGroupMessageTimes` with a fresh `AGENTROOM_IOS_GROUP_TIMELINE=1` fixture to review timestamp placement. Three verified Friends accounts create a group, and the fixture verifies the same-minute, next-minute, and changed-sender messages against the Friends server. The test checks that every bubble retains its spoken timestamp and captures the visual grouping.

Set `AGENTROOM_MATRIX_TEST_BACKUP=1` to create a historical encrypted message and backup before the iPhone connects, then verify recovery as part of the same test.

Set `AGENTROOM_MATRIX_TEST_FEDERATION=1` to place the JavaScript SDK peer on a second loopback Synapse authority. Each fixture server allows federation with its exact peer and trusts only that peer's ephemeral TLS certificate. The fixture joins the iPhone's account to the peer's standard encrypted room and checks the event type on both servers. The UI test checks the image filename and caption, explicitly previews the image, and confirms redaction removes both the attachment and its open preview. A second image renders before the fixture revokes only the iPhone's Matrix device, which closes the active preview. The test also checks that a clear attachment and a plaintext event with an encrypted file descriptor stay hidden. Desktop UI federation has its own `dev/federated-im-acceptance.mjs` journey.

The same iPhone journey opens a federated encrypted `.md` attachment, checks the literal text before redaction, then waits for the preview and its timeline action to disappear. The test checks that two fixtures with unencrypted attachment metadata have no visible filename.

The standalone `Tests/RoomMatrixContactEvidenceTest.swift` check can be compiled on the host with `Sources/RoomMatrixContactEvidence.swift` using `swiftc -parse-as-library -swift-version 6`. It checks the membership, room policy and receipt data contract without requiring a simulator. End-to-end notice verification also needs the desktop publisher and a notice that meets the SDK's strict historical shield check on the receiving Matrix device.

Compile `Tests/RoomMatrixRepliesTest.swift` with `Sources/RoomMatrixReplies.swift` using the same flags to check loaded and unavailable originals, duplicate IDs, bounded excerpts, and legacy image reply fallback removal.

Compile `Tests/RoomMatrixSendStateTest.swift` with `Sources/RoomMatrixSendState.swift` and `Sources/RoomMatrixReplies.swift` in Swift 6 mode. The model checks draft revisions, unknown outcomes, exact original reply targets, and explicit removal after an unavailable reply.

The federated iPhone journey verifies a reply to one exact plain-text event against both homeservers and an independent peer decryption. It also checks that an incoming reply cannot be selected as a target, and that a draft stays editable after the original is redacted. Tap **Remove reply** before choosing to send that draft as a separate ordinary message.

Compile `Tests/RoomMatrixTextFileTest.swift` with `Sources/RoomMatrixEncryptedTextFile.swift` and `Sources/RoomMatrixEncryptedImage.swift` using `swiftc -swift-version 6`. This checks exact encrypted event identity, bounded descriptors, checksum and UTF-8 failures, and proof expiry. A device acceptance run should also open a file from a federated peer and confirm that dropping the connection, redacting the event, or switching accounts clears the viewer.

### Live Activity acceptance

On the Mac, compile `apps/ios/Sources/RoomModels.swift`, `apps/ios/Sources/RoomOwnedTextAttachments.swift`, `apps/ios/LiveActivityShared/AgentRunActivityAttributes.swift` and `apps/ios/Tests/RoomLiveActivityModelsTest.swift` with `swiftc -swift-version 6 -enable-bare-slash-regex` and run the resulting executable. This covers mixed service versions, environment mapping, exact session and pairing scope, token rotation receipts, startup recovery after an interrupted binding, and the phase and stale-state presentation.

On a supported iPhone, check that the Lock Screen and expanded Dynamic Island lead with the current phase, and that compact and minimal presentations have distinguishable glyphs for waiting for input, blocked, and failed. Check English and Simplified Chinese with large text. When the activity becomes stale, each presentation shows or announces “Waiting for a status update.” VoiceOver reads the Agent run name and its current phase together. Tapping each presentation opens the same tracked run after the app checks access.

Use a fresh fixture with `AGENTROOM_IOS_TEST_LIVE_ACTIVITY=1` and select only `AgentRoomUITests/AgentRoomAcceptanceTests/testExactRunLiveActivity`. This run uses the deterministic fixture and requires `AGENTROOM_IOS_REAL_MODEL` to be unset. The test signs in and pairs normally, holds one source run to queue a second, and selects the second run's Track button. The fixture waits for the app's authenticated exact-run reads in both queued and running phases. The Stop button appears only after ActivityKit accepts the request. Stopping tracking restores the second run's button while its source execution is still active. The fixture then serves the older companion response, verifies the conversation still loads without a Track button, and finishes the run.

Use the managed Mac mini simulator. Before running, confirm its host, simulator name and full UDID with `hostname`, `dev-ios-session select --profile primary` and `xcrun simctl list devices available`. Enable Live Activities for AgentRoom on the selected simulator. With the opted-in fixture running and `DEV_ARTIFACT_DIR` set to that fixture's managed directory, run the focused signed Debug test:

```sh
dev-ios-session run --profile primary --udid "$AGENTROOM_TEST_UDID" -- \
  xcodebuild test -project apps/ios/AgentRoom.xcodeproj -scheme AgentRoom \
  -destination "platform=iOS Simulator,id=$AGENTROOM_TEST_UDID" \
  -derivedDataPath "$DEV_ARTIFACT_DIR/DerivedData-LiveActivity" \
  -resultBundlePath "$DEV_ARTIFACT_DIR/LiveActivity.xcresult" \
  -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- \
  -only-testing:AgentRoomUITests/AgentRoomAcceptanceTests/testExactRunLiveActivity \
  "AGENTROOM_UI_FIXTURE_URL=$(cat "$DEV_ARTIFACT_DIR/fixture-url")"
```

The test records whether SpringBoard exposes the generic activity label. To verify the system UI on a compatible simulator, pause the Xcode test runner at `tap(stop)` in `testExactRunLiveActivity` so the source run is still held. Navigate out of the chat, then show the Lock Screen or expand Dynamic Island and confirm the generic label and phase. Tap the activity and confirm AgentRoom opens the paired chat. Resume the test and confirm the system activity disappears while the source run continues.

Background APNs acceptance requires a signed iPhone build whose `AgentRoomPushEnvironment` matches the enabled Friends registry, and a paired Mac advertising Live Activity binding. On that device, track a held owned run, lock the iPhone, and advance and finish the run on the Mac. Check phase changes and dismissal while AgentRoom stays suspended. Repeat with **Stop tracking run** and with a source revocation. Confirm the run proceeds after the former, and that the old activity cannot reopen a chat after the latter. The loopback simulator test covers the foreground fallback. It does not provide Apple delivery evidence.
