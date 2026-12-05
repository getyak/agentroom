import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FriendsAgentHost } from './friends-agent-host.mjs';
import { APIError, PersonalStore } from './store.mjs';

test('replacing a Friends group Agent share commits all retirement markers together', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-atomic-group-share-'));
  let store = new PersonalStore(directory);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const kind = 'friend_group_binding';
  const scope = { origin: 'https://friends.test', accountCode: 'AR-AAAA-BBBB-CCCC', groupId: 'group', contactId: 'agent' };
  const friends = { origin: scope.origin, session: { profileCode: scope.accountCode } };
  const old = { ...scope, id: 'old-grant', active: true, access: 'source', shareOrder: 1 };
  const legacy = { ...scope, id: 'legacy-grant', active: true };
  const replacement = { ...scope, id: 'replacement-grant', active: false, access: 'source', shareOrder: 2 };
  const unrelated = { ...old, id: 'unrelated-grant', contactId: 'another-agent' };
  for (const binding of [old, legacy, replacement, unrelated]) store.put(kind, binding);

  const host = new FriendsAgentHost(store, friends);
  host.suspended = true;
  store.db.exec(`CREATE TEMP TRIGGER interrupt_group_share BEFORE UPDATE ON documents
    WHEN NEW.kind = 'friend_group_binding' AND NEW.id = 'legacy-grant' AND json_extract(NEW.body, '$.pendingRemove') = 1
    BEGIN SELECT RAISE(ABORT, 'interrupted group-share replacement'); END`);
  assert.throws(() => host.activateShare(replacement), /interrupted group-share replacement/);

  store.close();
  store = new PersonalStore(directory);
  for (const original of [old, legacy, replacement, unrelated]) assert.deepEqual(store.get(kind, original.id), original);

  const reopenedHost = new FriendsAgentHost(store, friends);
  reopenedHost.suspended = true;
  reopenedHost.activateShare(replacement);
  store.close();
  store = new PersonalStore(directory);
  assert.deepEqual(store.get(kind, replacement.id), { ...replacement, active: true });
  for (const retired of [old, legacy]) {
    assert.deepEqual(store.get(kind, retired.id), { ...retired, active: false, pendingRemove: true });
  }
  assert.deepEqual(store.get(kind, unrelated.id), unrelated);
});

test('a Friends Agent publishes the same verified reply attachment when its completion response is lost', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-group-reply-files-'));
  const store = new PersonalStore(directory);
  const account = 'AR-AAAA-BBBB-CCCC', groupId = 'group', agentId = 'published-agent', jobId = 'job';
  const origin = 'https://friends.test', credentialRef = 'session-fixture';
  const attempts = [];
  let lateCredential, statusReads = 0;
  const friends = { origin, session: { profileCode: account, credentialRef }, async call(input) {
    if (input.action === 'group-claim') return { context: { request: 'Please send notes' } };
    if (input.action === 'group-finish') {
      attempts.push(input);
      if (attempts.length === 1) {
        if (lateCredential) store.vault.secrets.add(lateCredential);
        throw new APIError(503, 'unconfirmed', 'The response disappeared');
      }
      return { state: 'finished', replyId: 'reply', receipt: { version: 1, state: 'committed', clientId: jobId, messageId: 'reply' } };
    }
    if (input.action === 'group-reply-status') {
      statusReads++;
      assert.equal(input.jobId, jobId);
      assert.deepEqual(Object.keys(input).sort(), ['action', 'claim', 'jobId']);
      return { state: 'finished', receipt: { version: 1, state: 'committed', clientId: jobId, messageId: 'reply' } };
    }
    assert.fail(input.action);
  } };
  store.put('friend_group_binding', { origin, accountCode: account, groupId, id: agentId, active: true, contactId: 'agent' });
  const host = new FriendsAgentHost(store, friends);
  host.authorize = () => ({ execution: {} });
  host.executor.execute = async context => {
    assert.equal(context.acceptsReplyFiles, true);
    return { markdown: 'Attached', replyFiles: [{ name: 'Notes.md', text: '# Generated notes' }] };
  };
  t.after(async () => { await host.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  await host.executeJob({ groupId, agentId, id: jobId }, {
    sessionRef: credentialRef, controller: new AbortController(), messageReceiptVersion: 1, friendMediaVersion: 1,
  });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.deepEqual(attempts[0].generatedFiles, [{ name: 'Notes.md', base64: Buffer.from('# Generated notes').toString('base64') }]);

  attempts.length = 0;
  const newlyKnown = 'SYNTHETIC_VAULT_VALUE_DISCOVERED_AFTER_GENERATION';
  host.executor.execute = async () => {
    const replyFiles = [{ name: 'Private.md', text: newlyKnown }];
    store.vault.secrets.add(newlyKnown);
    return { markdown: 'Attachment requested', replyFiles };
  };
  await host.executeJob({ groupId, agentId, id: jobId }, {
    sessionRef: credentialRef, controller: new AbortController(), messageReceiptVersion: 1, friendMediaVersion: 1,
  });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts[0].generatedFiles, undefined);
  assert.match(attempts[0].content.parts[0].text, /未发送附件/);
  assert.equal(JSON.stringify(attempts).includes(newlyKnown), false);

  attempts.length = 0;
  lateCredential = 'SYNTHETIC_VAULT_VALUE_DISCOVERED_AFTER_SEALING';
  host.executor.execute = async () => ({ markdown: 'Attached', replyFiles: [{ name: 'Private.md', text: lateCredential }] });
  await host.executeJob({ groupId, agentId, id: jobId }, {
    sessionRef: credentialRef, controller: new AbortController(), messageReceiptVersion: 1, friendMediaVersion: 1,
  });
  assert.equal(attempts.length, 1);
  assert.equal(statusReads, 1);

  attempts.length = 0;
  lateCredential = 'SYNTHETIC_VALUE_IN_THE_SEALED_CAPTION';
  host.executor.execute = async () => ({ markdown: lateCredential });
  await host.executeJob({ groupId, agentId, id: jobId }, {
    sessionRef: credentialRef, controller: new AbortController(), messageReceiptVersion: 1, friendMediaVersion: 1,
  });
  assert.equal(attempts.length, 1);
  assert.equal(statusReads, 2);
});
