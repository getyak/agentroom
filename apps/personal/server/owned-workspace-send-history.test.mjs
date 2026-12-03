import assert from 'node:assert/strict';
import test from 'node:test';
import { clearDesktopOwnedSendReceipt, clearOwnedSendReceipt, ownedSendReceiptExpired, readDesktopOwnedSendReceipt,
  readOwnedSendReceipt, storeDesktopOwnedSendReceipt, storeOwnedSendReceipt } from '../src/owned-workspace-send-history.ts';

const scope = { actorCode: 'AR-ABCD-1234-5678', sourceId: 'own-source', agentId: 'own-agent', threadId: 'real-thread' };
const receipt = {...scope, clientId: '0c0a78d9-2ec0-47fc-ab23-3648868fbf07', recordedAt: 1729000000000 };
function history(initial) {
  return { state: initial, replaceState(next, title) { assert.equal(title, ''); this.state = structuredClone(next); } };
}

test('this navigation entry keeps the exact pending send without storing body or changing unrelated state', () => {
  const current = history({ outside: { preserved: true } });
  storeOwnedSendReceipt(current, { ...receipt, text: 'fixture private draft', fingerprint: 'avoid weak digests' });
  assert.deepEqual(current.state.outside, { preserved: true });
  assert.ok(!JSON.stringify(current.state).includes('fixture private draft'));
  assert.ok(!JSON.stringify(current.state).includes('avoid weak digests'));
  assert.deepEqual(readOwnedSendReceipt(current.state, { ...scope, threadId: undefined }), receipt);
  assert.deepEqual(readOwnedSendReceipt(current.state, scope), receipt);
  for (const changed of [{actorCode: 'AR-OTHER'}, {sourceId: 'other-source'}, {agentId: 'other-agent'}, {threadId: 'other-thread'}]) {
    assert.equal(readOwnedSendReceipt(current.state, { ...scope, ...changed }), undefined);
  }
  clearOwnedSendReceipt(current, 'irrelevant-operation');
  assert.deepEqual(readOwnedSendReceipt(current.state, scope), receipt);
  clearOwnedSendReceipt(current, receipt.clientId);
  assert.deepEqual(current.state, { outside: { preserved: true } });
  assert.equal(readOwnedSendReceipt(null, scope), undefined, 'a fresh history entry has no prior send');
});

test('history recovery leaves non-record entries and unavailable storage alone', () => {
  const current = history('unrelated primitive');
  storeOwnedSendReceipt(current, receipt);
  assert.equal(current.state, 'unrelated primitive');
  assert.equal(readOwnedSendReceipt(current.state, scope), undefined);
  const failing = { state: null, replaceState() { throw new Error('history restricted'); } };
  assert.doesNotThrow(() => storeOwnedSendReceipt(failing, receipt));
});

test('the browser does not guess at outcomes beyond the relay receipt window', () => {
  assert.equal(ownedSendReceiptExpired(receipt, receipt.recordedAt + 119_999), false);
  assert.equal(ownedSendReceiptExpired(receipt, receipt.recordedAt + 120_000), true);
  assert.equal(ownedSendReceiptExpired(receipt, receipt.recordedAt - 1), true);
});

test('desktop remote chats keep pending sends separate across workspace, thread and account', () => {
  const records = new Map();
  const storage = {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
    removeItem: key => records.delete(key),
  };
  const anotherThread = { ...receipt, threadId: 'older-thread', clientId: 'c01b5917-2286-4c70-ab23-123678d88403' };
  const anotherSource = { ...receipt, sourceId: 'another-mac', clientId: 'ca7297b4-8b36-411c-a3ef-d842d2cec12d' };
  storeDesktopOwnedSendReceipt({ ...receipt, text: 'private draft' }, storage);
  storeDesktopOwnedSendReceipt(anotherThread, storage);
  storeDesktopOwnedSendReceipt(anotherSource, storage);
  assert.deepEqual(readDesktopOwnedSendReceipt(scope, storage), receipt);
  assert.deepEqual(readDesktopOwnedSendReceipt(anotherThread, storage), anotherThread);
  assert.deepEqual(readDesktopOwnedSendReceipt(anotherSource, storage), anotherSource);
  assert.equal(readDesktopOwnedSendReceipt({ ...scope, actorCode: 'AR-OTHER' }, storage), undefined);
  assert.ok(!JSON.stringify([...records.values()]).includes('private draft'));

  clearDesktopOwnedSendReceipt(receipt, storage);
  assert.equal(readDesktopOwnedSendReceipt(scope, storage), undefined);
  assert.deepEqual(readDesktopOwnedSendReceipt({ ...scope, threadId: undefined }, storage), anotherThread);
  assert.deepEqual(readDesktopOwnedSendReceipt(anotherSource, storage), anotherSource);
});
