# AgentRoom Web implementation plan

**Goal**
Open AgentRoom in a browser, sign in to Friends, and chat with a remote Agent or an Agent running on an owned Linux or WSL2 device.

**Architecture**
The published Friends origin serves the browser interface and keeps account-scoped remote chat, existing invites, and device pairing. It dispatches only configured A2A contacts for verified accounts. A paired device uses the existing outbound HTTPS protocol and executes its configured CLI under the runner's isolation policy.

1. Add a browser entry and reuse the Friends account state. Verify that existing links, groups, and guest flows still work.
2. Add a durable remote A2A chat ledger with account grants, bounded provider calls, history cursors, request deduplication, and restart recovery.
3. Publish a portable runner on the Friends origin. Verify Linux and WSL2 detection, pairing, heartbeat, return of real results, reconnect, and revoke.
4. Improve web chat and device usability with readable execution states, scoped drafts, history, and cancellation. Record supported capabilities per route.
5. Run the targeted automated checks and use an isolated deployment and test identity to verify actual email delivery and model responses. Record each OS, exact code revision, and remaining gaps.
