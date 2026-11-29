import assert from "node:assert/strict";
import { test } from "vitest";
import {
  canSendMatrixText, contactAccepted, readMatrixCommand, readMatrixHome,
} from "../src/shared/federated-matrix";

const alice = "@alice:a.example";
const bob = "@bob:b.example";
const carol = "@carol:b.example";
const roomId = "!contact";

test("the Matrix bridge accepts only configured homeserver origins and fixed commands", () => {
  assert.equal(readMatrixHome(" https://a.example/ "), "https://a.example");
  assert.equal(readMatrixHome("http://127.0.0.1:18008"), "http://127.0.0.1:18008");
  for (const url of ["http://a.example", "https://a.example@b.example", "https://a.example/?x=1", "file:///tmp"]) {
    assert.throws(() => readMatrixHome(url));
  }
  assert.deepEqual(readMatrixCommand({ action: "friend-request", mxid: bob }), { action: "friend-request", mxid: bob });
  assert.throws(() => readMatrixCommand({ action: "friend-request", mxid: bob, url: "https://example.org" }));
  assert.throws(() => readMatrixCommand({ action: "send", roomId: "../../account", text: "hi", transactionId: "once" }));
  assert.throws(() => readMatrixCommand({ action: "send", roomId, text: "hi", transactionId: "bad/path" }));
  assert.throws(() => readMatrixCommand({ action: "group-create", title: "Test", members: [bob, bob] }));
  assert.throws(() => readMatrixCommand({ action: "agent-authority" }));
  assert.deepEqual(readMatrixCommand({ action: "register", homeserver: "https://b.example/", username: "bob", password: "fixture" }),
    { action: "register", homeserver: "https://b.example", username: "bob", password: "fixture" });
  assert.throws(() => readMatrixCommand({ action: "register", homeserver: "https://b.example", username: bob, password: "fixture" }));
});

test("ordinary Matrix join and wrong-origin events never activate an AgentRoom contact", () => {
  const membership = { initiatorJoin: "$alice", recipientJoin: "$bob", invitation: "$invite" };
  const room = { roomId, initiator: alice, recipient: bob, joined: [alice, bob], membership };
  const ack = { roomId, sender: bob, initiator: alice, recipient: bob, encrypted: true, membership };
  assert.equal(contactAccepted(room, undefined), false);
  assert.equal(contactAccepted(room, { ...ack, encrypted: false }), false);
  assert.equal(contactAccepted(room, { ...ack, sender: alice }), false);
  assert.equal(contactAccepted(room, { ...ack, roomId: "!another" }), false);
  assert.equal(contactAccepted({ ...room, joined: [alice, bob, carol] }, ack), false);
  assert.equal(contactAccepted({ ...room, joined: [alice] }, ack), false);
  assert.equal(contactAccepted({ ...room, membership: { ...membership, recipientJoin: "$bob-rejoined" } }, ack), false);
  assert.equal(contactAccepted({ ...room, membership: { ...membership, invitation: "$another-invite" } }, ack), false);
  assert.equal(contactAccepted(room, ack), true);
});

test("the normal message action requires encryption and the existing join or contact state", () => {
  const group = { kind: "group" as const, encrypted: true, membership: "join" as const };
  assert.equal(canSendMatrixText(group), true);
  assert.equal(canSendMatrixText({ ...group, encrypted: false }), false);
  assert.equal(canSendMatrixText({ ...group, membership: "invite" }), false);
  assert.equal(canSendMatrixText({ ...group, kind: "contact", accepted: false }), false);
  assert.equal(canSendMatrixText({ ...group, kind: "contact", accepted: true }), true);
});

test("verification IPC binds the action to one room and accepts only a comparison choice", () => {
  assert.deepEqual(readMatrixCommand({ action: "verify-reply", roomId, flowId: "flow-1", comparisonId: "sas-1", matches: false }), {
    action: "verify-reply", roomId, flowId: "flow-1", comparisonId: "sas-1", matches: false,
  });
  assert.throws(() => readMatrixCommand({ action: "verify-reply", roomId, flowId: "flow-1", matches: true }));
  assert.throws(() => readMatrixCommand({ action: "verify-cancel", roomId }));
  assert.throws(() => readMatrixCommand({ action: "verify-reply", roomId, matches: "true" }));
  assert.throws(() => readMatrixCommand({ action: "verify-start", roomId, peer: bob }));
  assert.throws(() => readMatrixCommand({ action: "verify-start", roomId: "https://a.example" }));
});
