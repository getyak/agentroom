# Official Welcome Room Implementation Plan

**Goal** Give new Pile In workspaces a real invitation from Roo and introduce the signed-in person with their own Matrix contact card.

**Architecture** Use the existing hosted Matrix service for one operator-configured encrypted room. The trusted desktop main process owns the room ID and federation hints. The runtime joins with the active Matrix account and displays the confirmed membership event as that person’s contact card. Roo shows the room in its existing chat.

**Decision** The welcome card contains the Matrix display name and full Matrix ID. Agent introductions remain manually sent through the existing card and permission flows.

## Delivery

- [x] Add regressions for configured room validation, signed-in identity projection, acknowledged membership, retries, and previously left rooms.
- [x] Connect new-workspace eligibility, the desktop transport, and the Roo chat entry. Make the button open the joined room and reuse the existing card renderer.
- [x] Document room setup, client behavior, and the release switch.
- [ ] Verify the public room and release configuration before enabling the feature in a signed macOS build.
