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

The app verifies the full Matrix user ID and its dedicated browser device on login, restoration, visibility changes, reconnect and periodic foreground checks. Definite authorization loss hides the workspace, stops the SDK and discards tab credentials. A transient check failure pauses display and sending until revalidated. The browser uses a single Web Lock and an encrypted SDK IndexedDB namespace scoped to the Friends account, origins, Matrix ID and Matrix device. The session token and random storage key live in the tab's session storage. Reloading that tab can resume the device; opening another tab while it is active cannot start a competing writer. A closed tab's device can be managed from the homeserver or an existing Matrix client.

Device status refers to the browser device. For an existing account, the Devices panel can request a SAS comparison with another own device. It shows cross-signing verification only when the SDK reports it. Room authorship displays the full Matrix ID. The first version displays encrypted original text and does not render HTML, media, replacement edits, custom AgentRoom rooms or unencrypted events. It does not create rooms, accept invites, restore remote key backups or manage other devices.

## Verification

Run `pnpm --filter @agentstudio/matrix-web test` for policy, storage, authority and room/message projections. The `dev/matrix-web-browser-acceptance.mjs` script uses an isolated loopback first-party origin, a synthetic Friends authorization endpoint and two real loopback Synapse homeservers. Run it only with a managed `DEV_ARTIFACT_DIR`, `AGENTROOM_MATRIX_TEST_PYTHON` and the locally available desktop browser tooling. The loopback build is enabled only by `vite build --mode test`. Deployment under the intended HTTPS hosts and SAS cross-signing with a trusted device have their own acceptance checks.
