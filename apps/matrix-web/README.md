# Matrix Web

This standalone browser app opens already joined standard Matrix rooms encrypted with Megolm. It has its own Matrix device and direct homeserver connection. Friends authorizes entry and binds the browser session. It does not receive the Matrix token, encryption keys, or messages.

## Build and serve

Build `@agentstudio/matrix-web` separately from the ordinary Web workspace. Set the three environment variables to distinct, exact origins. Supply one or two comma-separated homeserver origins. Paths, trailing slashes and wildcards are rejected.

```sh
AGENTROOM_MATRIX_WEB_ORIGIN=https://encrypted.example.org \
AGENTROOM_MATRIX_WEB_FRIENDS_ORIGIN=https://friends.example.org \
AGENTROOM_MATRIX_WEB_HOMESERVERS=https://matrix.example.net \
pnpm --filter @agentstudio/matrix-web build
```

Serve `dist` only on the configured HTTPS origin. Apply the generated `_headers` rules on every response, including where the static host does not consume that file. Serve `.wasm` as `application/wasm`. The generated HTML carries the same resource CSP. The HTTP header also blocks framing. Publish no additional content on this origin. Use a top-level link from Friends with `rel="noopener"` when opening a new tab. Configure Friends to allow this exact Web origin, and keep Web and Friends on sibling HTTPS hosts of the same site so the host-only Friends cookie is available to credentialed authorization. Configure the allowed homeserver to permit the browser origin through CORS. The browser will refuse redirects and any request outside the selected Matrix origin and API paths.

The app verifies the full Matrix user ID and its dedicated browser device on login, restoration, visibility changes, reconnect and periodic foreground checks. A successful Friends check permits SDK traffic for at most 30 seconds from the start of the request. The app stops sync immediately when the tab hides, freezes or goes offline, then verifies both accounts before restarting. A transient failure keeps the device and tab credentials. Definitive Friends revocation hides the workspace, erases the tab’s credentials and attempts a bounded, direct Matrix logout even if authorization has already been canceled. The same cleanup applies to a newly issued device whose login is canceled or denied before it can be trusted. If a browser closes or loses the connection before Matrix confirms logout, its device can be checked in another Matrix client.

The browser uses a single Web Lock and an encrypted SDK IndexedDB namespace scoped to the Friends account, origins, Matrix ID and Matrix device. The session token and random storage key live in the tab’s session storage. The origin keeps only the current namespace hash in local storage so reload can restore the same device. A competing tab cannot open another writer. Retirement removes the namespace marker before waiting up to 1.5 seconds for IndexedDB cleanup. A blocked delete can finish later against the retired namespace while a new device opens its own store.

Device status refers to the browser device. For an existing account, the Devices panel can request a SAS comparison with another own device. It shows cross-signing verification only when the SDK reports it. Room authorship displays the full Matrix ID. Standard encrypted rooms display original text and eligible encrypted JPEG or PNG image messages.

Select **查看加密图片** to open an image. The app checks live membership, the original Megolm event and the current session around the download. Its selected homeserver serves the authenticated Matrix media endpoint, including federated media. The browser checks the ciphertext hash and v2 encryption metadata, then validates dimensions before decoding. The limits are 8 MiB of ciphertext, 8,192 pixels per dimension and 16 megapixels. The preview is a single image scaled to at most 2,048 pixels on its longest side. It stays in memory. While the viewer is open, proof of current membership and the original event must be refreshed within 20 seconds. The viewer closes when the tab loses authorization, the conversation changes or the original event becomes unavailable. Animated images, edits and plaintext media remain outside the viewer.

Select the filename on an original encrypted `.txt` or `.md` attachment to preview up to 64 KiB of UTF-8. The browser downloads the encrypted bytes from its signed-in homeserver and shows the literal text in memory. Before revealing an attachment, the final Friends and original-event checks share a four-second limit. The preview checks again while open and clears when it observes a redaction, room change or access loss. [Matrix file messages](https://spec.matrix.org/v1.19/client-server-api/#mfile) · [Encrypted attachments](https://spec.matrix.org/v1.19/client-server-api/#encryptedfile)

## Verification

Run `pnpm --filter @agentstudio/matrix-web test` for policy, storage, authority, room/message projections and encrypted image proofs and bounds. The `dev/matrix-web-browser-acceptance.mjs` script uses an isolated loopback first-party origin, a synthetic Friends authorization endpoint and two real loopback Synapse homeservers. An independent device for the same synthetic account compares and confirms the browser’s SAS. The script checks the uploaded cross-signature and confirms the browser retains trust on reload. The SAS and credentials stay out of evidence. Run it only with a managed `DEV_ARTIFACT_DIR`, `AGENTROOM_MATRIX_TEST_PYTHON` and the locally available desktop browser tooling. The loopback build is enabled only by `vite build --mode test`. The intended HTTPS deployment has its own acceptance checks.

In a joined standard encrypted room, **加载更早消息** opens an earlier page on demand. It checks the selected room's own membership, the independent Matrix device and the current Friends browser session before opening older history. Conversation changes or lost authorization stop the active request. The viewport keeps its position and the browser exposes up to 300 timeline events. Earlier encrypted images use the same explicit preview and event checks when eligible. History keys still follow the Matrix device's existing key availability.

Encrypted replies show a short reference when the original has already loaded in the same room. Select the reference to focus the original. An unavailable or removed original shows a generic state. The page omits legacy quoted fallback and does not retrieve a message on selecting its reference.

Choose **回复** on an original loaded message to quote it in the composer. The browser checks the room and account, then verifies the original encrypted event immediately before dispatch. The final Friends and original checks share a four-second limit. The typed body is encrypted. Matrix servers see the related event ID as part of the standard relationship. A redaction can still arrive after Matrix returns the final event check. When a removal is observed before dispatch, the text stays in the composer and the reply is blocked. Select **移除引用** to send the draft as a new message. [Matrix rich replies](https://spec.matrix.org/v1.19/client-server-api/#rich-replies) · [Matrix event relationships](https://spec.matrix.org/v1.19/client-server-api/#forming-relationships-between-events)

Text writes leave the browser as scoped Megolm room events. The transport checks the exact room and transaction, rejects plaintext event paths or extra clear content, and rechecks current room membership, Matrix device and Friends account immediately before dispatch. Leaving the conversation cancels a pending local write. If the send response is lost, retry the unchanged draft in its original authorized room to reuse the exact Matrix transaction. The browser can confirm its own matching event once it arrives. Clearing the editor starts a separate draft. An already-dispatched write is subject to Matrix server handling.

### Send an encrypted photo

When built with `AGENTROOM_MATRIX_WEB_IMAGE_SEND=1`, an eligible joined encrypted room offers **添加图片**. Choose one static PNG or JPEG (up to 8 MiB, 16 megapixels and 8192 pixels per edge), review the locally normalized preview, and choose **发送图片**. The preview preserves the image format and reduces the longest edge to at most 2048 pixels. The image and preparation state stay in this tab. Changing rooms, losing permission or closing the composer removes the preview.

The browser reserves a media ID on the signed-in Matrix homeserver and uploads only attachment ciphertext. The original filename stays out of the requests. An authenticated readback verifies an already-uploaded media ID after a lost upload response. A lost room-event response is retried with the original Matrix transaction. An upload may outlive a canceled send as orphaned ciphertext on the homeserver. Image sending requires the standard reservation and authenticated upload endpoints. Text and image viewing remain available in a build without this flag.

Set the same flag for `dev/matrix-web-browser-acceptance.mjs` to check image sending. It chooses both formats through the picker, drops upload and room-event replies for the PNG, and independently decrypts the destination bytes through the other Synapse.
