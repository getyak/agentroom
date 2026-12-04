import assert from "node:assert/strict";
import test from "node:test";
import { pendingChatRow, readChatSend, saveChatSend } from "../src/chat-outbox.ts";

function storage() {
  const values = new Map();
  return {
    getItem: key => values.get(key),
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}

const send = { clientId: "request-1", text: "hello", replyTo: "original", target: "agent", createdAt: "2026-12-04T00:00:00.000Z" };

test("a locally accepted send keeps its full retry envelope under the exact account and conversation", () => {
  const tab = storage();
  assert.equal(saveChatSend("alice/group/one", send, tab), true);
  assert.deepEqual(readChatSend("alice/group/one", tab), send);
  assert.equal(readChatSend("bob/group/one", tab), undefined);
  assert.equal(readChatSend("alice/group/two", tab), undefined);
  saveChatSend("alice/group/one", undefined, tab);
  assert.equal(readChatSend("alice/group/one", tab), undefined);
});

test("a failed local write is visible to the composer before it clears", () => {
  assert.equal(saveChatSend("alice/group/one", send, { setItem() { throw Error("quota"); } }), false);
});

test("an outgoing timeline preview reconciles by receipt even when two messages have identical text", () => {
  const history = [{ id: "prior", text: "hello", outgoingClientId: "other-request" }];
  assert.equal(pendingChatRow(history, send)?.text, "hello");
  assert.equal(pendingChatRow([...history, { id: "canonical", outgoingClientId: send.clientId }], send), undefined);
});
