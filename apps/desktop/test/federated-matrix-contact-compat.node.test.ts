import assert from "node:assert/strict";
import { test } from "vitest";
import { EventType, MatrixEvent, MsgType, RoomState, RoomStateEvent } from "matrix-js-sdk";
import {
  compatibilityNotice, contactCompatibilityField, isExactEncryptedContactEvent, matchesCompatibilityNotice,
  matchesCompatibilityRoomState, matrixContactRecipientField, publishCompatibilityAttempt, sameContactMembership, type ContactCompatibility,
} from "../src/renderer/matrix/contact-compat";
import { MATRIX_CONTACT_TYPE } from "../src/shared/federated-matrix";

const proof: ContactCompatibility = {
  version: 1, roomId: "!exact:a.example", initiator: "@alice:a.example", recipient: "@bob:b.example",
  membership: { initiatorJoin: "$initiator-join", recipientJoin: "$recipient-join", invitation: "$invitation" },
  receiptId: "$legacy",
};

function notice({
  eventId = "$notice", sender = proof.recipient, roomId = proof.roomId,
  content = compatibilityNotice(proof), encrypted = true, redacted = false,
} = {}) {
  const event = new MatrixEvent({ type: EventType.RoomMessage, event_id: eventId, room_id: roomId, sender,
    content, unsigned: redacted ? { redacted_because: {
      type: EventType.RoomRedaction, event_id: "$fixture-redaction", sender, origin_server_ts: 1,
      content: {}, unsigned: {},
    } } : {} });
  if (encrypted) {
    event.makeEncrypted(EventType.RoomMessageEncrypted,
      { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "fixture" }, "curve-key", "signing-key");
  }
  return event;
}

test("a notice is a distinct persisted encrypted event with exact legacy and member generations", () => {
  const content = compatibilityNotice(proof);
  assert.equal(content.msgtype, MsgType.Notice);
  assert.equal(content.body, "AgentRoom contact accepted.");
  assert.deepEqual(content[contactCompatibilityField], proof);
  assert.ok(matchesCompatibilityNotice(notice(), proof, "$notice"));
  assert.ok(isExactEncryptedContactEvent(notice({ eventId: proof.receiptId }), proof, proof.receiptId));
  assert.equal(matchesCompatibilityNotice(notice({ eventId: proof.receiptId }), proof, proof.receiptId), false);
  assert.equal(matchesCompatibilityNotice(notice(), proof, "$not-returned"), false);
  for (const event of [
    notice({ encrypted: false }), notice({ sender: proof.initiator }), notice({ roomId: "!different:a.example" }),
    notice({ redacted: true }),
    notice({ content: compatibilityNotice({ ...proof, receiptId: "$another" }) }),
    notice({ content: compatibilityNotice({ ...proof, membership: { ...proof.membership, invitation: "$reinvited" } }) }),
  ]) {
    assert.equal(matchesCompatibilityNotice(event, proof, "$notice"), false);
  }
  assert.equal(isExactEncryptedContactEvent(notice({ eventId: proof.receiptId, redacted: true }), proof, proof.receiptId), false);
  assert.equal(sameContactMembership({ ...proof.membership, recipientJoin: "$rejoined" }, proof.membership), false);
});

test("fresh contact state requires the same participants, original policy and exact current event IDs", () => {
  const observed = { initiator: "$alice-profile-state", recipient: "$bob-profile-state" };
  const row = (type: EventType, content: Record<string, unknown>, state_key = "", sender = proof.initiator, event_id = `$${type}`) =>
    ({ type, content, state_key, sender, event_id, room_id: proof.roomId });
  const members = [
    row(EventType.RoomMember, { membership: "join" }, proof.initiator, proof.initiator, observed.initiator),
    row(EventType.RoomMember, { membership: "join" }, proof.recipient, proof.recipient, observed.recipient),
  ];
  const policy = [
    row(EventType.RoomCreate, { type: MATRIX_CONTACT_TYPE, [matrixContactRecipientField]: proof.recipient }),
    row(EventType.RoomEncryption, { algorithm: "m.megolm.v1.aes-sha2" }),
    row(EventType.RoomJoinRules, { join_rule: "invite" }),
    row(EventType.RoomHistoryVisibility, { history_visibility: "joined" }),
  ];
  assert.ok(matchesCompatibilityRoomState([...policy, ...members], proof, observed));
  assert.equal(matchesCompatibilityRoomState([...policy, ...members], proof, { ...observed, recipient: "$after-rejoin" }), false);
  assert.equal(matchesCompatibilityRoomState([...policy.slice(0, 3), ...members], proof, observed), false);
  assert.equal(matchesCompatibilityRoomState([...policy, ...members,
    row(EventType.RoomMember, { membership: "invite" }, "@other:a.example")], proof, observed), false);
  assert.equal(matchesCompatibilityRoomState([...policy, ...members.map(event => ({ ...event, room_id: "!other:a.example" }))],
    proof, observed), false);
});

test("the hint follows persisted encrypted notice verification and a second legacy check", async () => {
  const effects: string[] = [];
  const publication: { eventId?: string } = {};
  let firstRead = true;
  const io = {
    isCurrent: () => true,
    async verifyLegacy() { effects.push("legacy"); return true; },
    async sendNotice() { effects.push("notice"); return "$notice"; },
    async fetchNotice(id: string) {
      effects.push(`read:${id}`);
      if (firstRead) { firstRead = false; throw new Error("not synced"); }
      return notice();
    },
    async setHint(hint: { eventId: string; receiptId: string }) {
      effects.push("hint");
      assert.deepEqual(hint, { eventId: "$notice", receiptId: proof.receiptId });
    },
  };
  await assert.rejects(publishCompatibilityAttempt(proof, publication, io), /not synced/);
  await publishCompatibilityAttempt(proof, publication, io);
  assert.deepEqual(effects, ["legacy", "notice", "read:$notice", "legacy", "read:$notice", "legacy", "hint"]);
});

test("a changed login or redacted legacy receipt cannot index an uploaded notice", async () => {
  for (const revoked of ["before-send", "after-send", "session"] as const) {
    let reads = 0;
    let current = true;
    let sends = 0;
    let hints = 0;
    await publishCompatibilityAttempt(proof, {}, {
      isCurrent: () => current,
      async verifyLegacy() {
        reads++;
        return !(revoked === "before-send" || (revoked === "after-send" && reads === 2));
      },
      async sendNotice() { sends++; return "$notice"; },
      async fetchNotice() {
        if (revoked === "session") current = false;
        return notice();
      },
      async setHint() { hints++; },
    });
    assert.equal(hints, 0);
    assert.equal(sends, revoked === "before-send" ? 0 : 1);
  }
});

test("the SDK member notification sees a joined third account before the next async turn", () => {
  const state = new RoomState(proof.roomId);
  const other = "@third:b.example";
  const observations: string[] = [];
  state.on(RoomStateEvent.Events, () => observations.push(state.getMember(other)?.membership ?? "missing"));
  state.on(RoomStateEvent.Members, () => observations.push(state.getMember(other)?.membership ?? "missing"));
  state.setStateEvents([new MatrixEvent({
    room_id: proof.roomId, event_id: "$third", type: EventType.RoomMember, state_key: other, sender: other,
    content: { membership: "join" },
  })]);
  assert.deepEqual(observations, ["missing", "join"]);
});
