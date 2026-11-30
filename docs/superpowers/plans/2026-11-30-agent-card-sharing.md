# Agent card sharing and paired harnesses

The owner publishes a name and a shareable description from the Agent's profile. A link can authorize one verified friend or email, or allow anonymous visitors to request approval. No work is dispatched from an unapproved public request. A conversation approval lasts up to an hour. The owner can also allow one, seven or thirty days, deny access, or revoke the card.

- [x] Implement card, invitation and conversation state in Friends. Tie approvals to the originating verified account and device, and make retries idempotent.
- [x] Expose share controls next to the Agent name and surface public requests in desktop Approvals. Dispatch only through the local isolated runner and recheck authority before publishing.
- [x] Serve the public card and chat from the original share URL. Exchange a short-lived, single-use handoff to open the same conversation in an isolated Mac window.
- [x] Pair a Mac or Linux CLI with the verified Friends Web account. Let that account discover and chat with its paired harness, and let it revoke the pairing.
- [x] Check audience matching, browser separation, approval expiry, revocation, retries, and desktop handoff. Exercise a paired process through the same public API and get an independent review.
