import assert from "node:assert/strict";
import test from "node:test";
import { pendingChatRow, readChatSend, saveChatSend } from "../src/chat-outbox.ts";
import { rejectWorkingDirectory, retryWorkingDirectory } from "../src/conversation-state.ts";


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
  const receipt = { version: 1, state: "committed", clientId: send.clientId, messageId: "canonical" };
  assert.equal(pendingChatRow([...history, { id: "canonical", receipt }], send), undefined);
  assert.equal(pendingChatRow([...history, { id: "other", outgoingClientId: send.clientId, receipt }], send), send);
});

test('a rejected directory can be confirmed again without losing a newer draft or the original file', () => {
  const draft = { text: 'new draft', attachments: [], revision: 7, pending: {
    revision: 6, body: { clientId: 'old-send', text: 'first message', attachments: [{ mediaId: 'fixture-image' }], workingProjectId: 'old-project' },
  } };
  const rejected = rejectWorkingDirectory(draft, 'old-send');
  assert.equal(rejected.text, 'new draft');
  assert.equal(rejected.revision, 7);
  assert.equal(rejected.pending.workingDirectoryRejected, true);
  assert.deepEqual(rejected.pending.body, draft.pending.body);
  const retried = retryWorkingDirectory(rejected.pending, null, 'new-send');
  assert.deepEqual(retried.body, { ...draft.pending.body, clientId: 'new-send', workingProjectId: null });
  assert.equal(retried.workingDirectoryRejected, undefined);
  assert.equal(retryWorkingDirectory(draft.pending, null, 'different-send'), draft.pending);
  assert.equal(rejectWorkingDirectory(draft, 'another-send'), draft);
});
