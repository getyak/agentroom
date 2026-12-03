import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FriendsAgentHost } from './friends-agent-host.mjs';
import { PersonalStore } from './store.mjs';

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
