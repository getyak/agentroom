import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openFriendsService } from './friends-service.mjs';

async function fixture(t, verified = true) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agentroom-friends-read-'));
  const outbox = new Map();
  let clock = Date.now();
  const service = await openFriendsService({
    dataDir, clock: () => clock,
    ...(verified && { sendCode: async (email, code) => { outbox.set(email, code); } }),
  });
  t.after(async () => { await service.close(); await rm(dataDir, { recursive: true, force: true }); });
  const raw = async (authentication, action, fields = {}) => {
    const response = await fetch(service.origin + '/api/friends', {
      ...(action && { method: 'POST', body: JSON.stringify({ action, ...fields }) }),
      headers: { Origin: service.origin, 'Content-Type': 'application/json', ...authentication },
      signal: AbortSignal.timeout(13000),
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
  };
  return async (name, browser = false) => {
    clock += 60_001;
    const email = `${name}@example.test`;
    let authentication = browser ? {} : { Authorization: `Bearer ${randomBytes(32).toString('base64url')}` };
    const call = (action, fields) => raw(authentication, action, fields);
    const act = async (action, fields) => {
      const { status, body } = await call(action, fields);
      assert.equal(status, 200, action);
      return body;
    };
    let state;
    if (verified) {
      const { challengeId } = await act('auth-start', { email });
      const response = await call('auth-verify', { challengeId, code: outbox.get(email), name });
      assert.equal(response.status, 200);
      state = response.body;
      authentication = browser ? { Cookie: response.cookie.split(';')[0] } : { Authorization: `Bearer ${state.sessionToken}` };
    } else {
      state = await act('register', { name, clientId: randomUUID() });
    }
    const code = state.profile.code;
    return {
      code, call, act,
      read: fields => act('read-position', { actorCode: code, ...fields }),
      revision: async () => (await act()).revision,
      mediaCount: () => {
        const db = new DatabaseSync(join(dataDir, 'friends.sqlite'), { readOnly: true });
        try { return db.prepare('SELECT COUNT(*) AS count FROM friend_message_media').get().count; }
        finally { db.close(); }
      },
    };
  };
}

async function befriend(first, second) {
  const { relationship } = await first.act('request', { code: second.code, version: 0 });
  return (await second.act('respond', { code: first.code, version: relationship.version, decision: 'accept' })).relationship;
}

test('manual unread survives a second open client and only a new visit clears its version', async t => {
  const login = await fixture(t);
  const phone = await login('reader'), web = await login('reader', true), mac = await login('reader'), peer = await login('peer');
  await befriend(phone, peer);
  const key = `direct/${peer.code}`;
  const change = (client, operation, version, extra = {}) => client.act('conversation-read', { actorCode: client.code, key, operation, version, ...extra });
  const marker = async client => (await client.act()).conversationReads.find(item => item.key === key);
  const { message: first } = await peer.act('send', { code: phone.code, text: 'First', clientId: randomUUID() });
  const snapshot = await mac.act();
  assert.deepEqual(snapshot.conversationReads, []);
  assert.deepEqual(snapshot.conversationReadHeads.find(item => item.key === key), { key, messageId: first.id });
  const watched = web.act('watch', { revision: snapshot.revision });
  assert.deepEqual((await change(phone, 'mark-unread', 0)).read, { key, version: 1, manualUnread: true });
  assert.equal((await watched).revision, snapshot.revision + 1);
  await mac.read({ code: peer.code, messageId: first.id });
  assert.deepEqual((await change(web, 'open', 0)).read, { key, version: 1, manualUnread: true });
  assert.deepEqual(await marker(mac), { key, version: 1, manualUnread: true });
  assert.deepEqual((await peer.act()).conversationReads, []);
  assert.deepEqual((await change(web, 'open', 1)).read, { key, version: 2, manualUnread: false });
  assert.equal((await marker(phone)).manualUnread, false);

  await change(mac, 'mark-unread', 2);
  const { message: second } = await peer.act('send', { code: phone.code, text: 'New message', clientId: randomUUID() });
  assert.equal((await phone.call('conversation-read', { actorCode: phone.code, key, operation: 'mark-read', version: 2 })).status, 409);
  assert.deepEqual((await change(phone, 'mark-read', 3, { messageId: first.id })).read, { key, version: 4, manualUnread: false });
  assert.equal((await web.act()).friendInbox.direct.find(row => row.code === peer.code).unread, true);
  await web.read({ code: peer.code, messageId: second.id });
  assert.equal((await mac.act()).friendInbox.direct.find(row => row.code === peer.code).unread, false);
});

test('group heads exclude old history and a list read preserves newer incoming messages', async t => {
  const login = await fixture(t);
  const host = await login('host'), phone = await login('reader'), web = await login('reader', true), peer = await login('outsider');
  await befriend(host, phone);
  const { room } = await host.act('group-create', { title: 'Group', people: [phone.code], clientId: randomUUID() });
  const key = `group/${room.id}`;
  const send = text => host.act('group-send', { groupId: room.id, text, clientId: randomUUID() });
  await send('Before joining');
  await phone.act('group-answer', { groupId: room.id, decision: 'join' });
  assert.equal((await phone.act()).conversationReadHeads.find(item => item.key === key), undefined);
  const { message: first } = await send('Visible');
  const snapshot = (await web.act()).conversationReadHeads.find(item => item.key === key);
  assert.deepEqual(snapshot, { key, messageId: first.id });
  await send('Arrived after action snapshot');
  assert.equal((await peer.call('conversation-read', { actorCode: peer.code, key, operation: 'mark-unread', version: 0 })).status, 403);
  await phone.act('conversation-read', { actorCode: phone.code, key, operation: 'mark-read', version: 0, messageId: snapshot.messageId });
  assert.deepEqual((await web.act()).friendInbox.groupUnread, [room.id]);
  assert.deepEqual((await host.act()).conversationReads, []);
});

test('foreground outgoing receipts are opt-in and appear only to the authenticated sender', async t => {
  const login = await fixture(t);
  const sender = await login('sender');
  const peer = await login('peer');
  const browser = await login('sender', true);
  const peerBrowser = await login('peer', true);
  await befriend(sender, peer);

  const directId = randomUUID();
  const content = { version: 1, parts: [{ type: 'text', text: 'Direct' }] };
  const direct = await sender.act('send', { code: peer.code, content, clientId: directId, receiptVersion: 1 });
  assert.deepEqual(direct.receipt, { version: 1, state: 'committed', clientId: directId, messageId: direct.message.id });
  assert.deepEqual(direct.message.content, content);
  assert.deepEqual(await sender.act('send', { code: peer.code, text: 'Direct', clientId: directId, receiptVersion: 1 }), direct);
  assert.equal((await sender.call('send', { code: peer.code, content: { ...content, version: 2 }, clientId: randomUUID() })).status, 400);
  const ownDirect = await sender.act('messages', { code: peer.code, includeOutgoingReceipts: true });
  assert.equal(ownDirect.messages[0].id, direct.message.id);
  assert.equal(ownDirect.messages[0].outgoingClientId, directId);
  assert.deepEqual(ownDirect.messages[0].receipt, direct.receipt);
  assert.equal((await sender.act('messages', { code: peer.code })).messages[0].outgoingClientId, undefined);
  assert.equal((await peer.act('messages', { code: sender.code, includeOutgoingReceipts: true })).messages[0].outgoingClientId, undefined);
  assert.equal((await browser.act('messages', { code: peer.code, includeOutgoingReceipts: true })).messages[0].outgoingClientId, directId);

  const peerDirect = (await peerBrowser.act('messages', { code: sender.code, includeOutgoingReceipts: true })).messages[0];
  assert.equal(peerDirect.outgoingClientId, undefined);
  assert.equal(peerDirect.receipt, undefined);

  const { room } = await sender.act('group-create', { title: 'Receipts', people: [peer.code], clientId: randomUUID() });
  await peer.act('group-answer', { groupId: room.id, decision: 'join' });
  const groupId = randomUUID();
  const fields = { groupId: room.id, content, clientId: groupId, receiptVersion: 1 };
  const sent = await sender.act('group-send', fields);
  assert.equal((await sender.act('group-send', fields)).message.id, sent.message.id);
  const group = { groupId: room.id, includeOutgoingReceipts: true };
  const ownGroup = await sender.act('group-view', group);
  assert.equal(ownGroup.messages[0].id, sent.message.id);
  assert.equal(ownGroup.messages[0].outgoingClientId, groupId);
  assert.deepEqual(ownGroup.messages[0].receipt, sent.receipt);
  assert.equal((await peer.act('group-view', group)).messages[0].outgoingClientId, undefined);
  assert.equal((await browser.act('group-view', group)).messages[0].outgoingClientId, groupId);
  assert.equal((await peerBrowser.act('group-view', group)).messages[0].outgoingClientId, undefined);
  assert.equal((await peerBrowser.act('group-view', group)).messages[0].receipt, undefined);
});

test('DM read positions are private to one account and older retries leave its shared revision alone', async t => {
  const login = await fixture(t);
  const phone = await login('reader'), web = await login('reader', true), secondPhone = await login('reader'), peer = await login('peer');
  const accepted = await befriend(phone, peer);
  const { message: earlier } = await peer.act('send', { code: phone.code, text: 'First', clientId: randomUUID() });
  const { message: later } = await peer.act('send', { code: phone.code, text: 'Second', clientId: randomUUID() });
  assert.equal(phone.code, web.code);
  assert.equal(earlier.createdAt, later.createdAt);
  const features = await phone.act();
  assert.equal(features.readPositions, true);
  assert.equal(features.mobileInboxReadPositions, true);
  assert.deepEqual(await web.read({ code: peer.code }), { messageId: null });
  const before = await phone.revision(), peerBefore = await peer.revision();
  const watched = web.act('watch', { revision: before });
  assert.deepEqual(await phone.read({ code: peer.code, messageId: later.id }), { messageId: later.id });
  assert.deepEqual(await watched, { revision: before + 1 });
  assert.deepEqual(await web.read({ code: peer.code, messageId: earlier.id }), { messageId: later.id });
  assert.deepEqual(await phone.read({ code: peer.code }), { messageId: later.id });
  const fromPhone = (await phone.act('mobile-inbox')).entries.find(entry => entry.code === peer.code);
  const fromSecondPhone = (await secondPhone.act('mobile-inbox')).entries.find(entry => entry.code === peer.code);
  const fromPeer = (await peer.act('mobile-inbox')).entries.find(entry => entry.code === phone.code);
  assert.equal(fromPhone.readMessageId, later.id);
  assert.equal(fromSecondPhone.readMessageId, later.id);
  assert.equal(fromPeer.readMessageId, undefined);
  assert.equal(await phone.revision(), before + 1);
  assert.deepEqual(await peer.read({ code: phone.code }), { messageId: null });
  assert.equal(await peer.revision(), peerBefore);
  assert.equal((await peer.call('read-position', { actorCode: phone.code, code: phone.code, messageId: later.id })).status, 409);
  assert.equal((await phone.call('read-position', { actorCode: phone.code, code: peer.code, messageId: randomUUID() })).status, 403);
  assert.deepEqual(await web.act('messages', { code: peer.code }), { messages: [earlier, later] });

  await phone.act('respond', { code: peer.code, version: accepted.version, decision: 'remove' });
  assert.equal((await web.call('read-position', { actorCode: web.code, code: peer.code })).status, 403);
  assert.equal((await web.call('read-position', { actorCode: web.code, code: peer.code, messageId: later.id })).status, 403);
});

test('group read positions require membership and reject messages outside the joined history', async t => {
  const login = await fixture(t);
  const host = await login('host'), member = await login('member'), secondDevice = await login('member', true);
  const outsider = await login('outsider');
  await befriend(host, member);
  const { room } = await host.act('group-create', { title: 'Group', people: [member.code], clientId: randomUUID() });
  const groupId = room.id, agentId = randomUUID(), claim = randomBytes(32).toString('base64url');
  await host.act('group-agent-add', { groupId, agentId, name: 'Host Agent' });
  const { message: hidden } = await host.act('group-send', { groupId, targetAgentId: agentId, text: 'Before join', clientId: randomUUID() });
  const { jobs: [{ id: jobId }] } = await host.act('group-work');
  await host.act('group-claim', { jobId, claim });
  const scoped = { actorCode: member.code, groupId };
  assert.equal((await member.call('read-position', scoped)).status, 403);
  await member.act('group-answer', { groupId, decision: 'join' });
  const { replyId } = await host.act('group-finish', { jobId, claim, text: 'Derived from hidden history', failed: false });
  assert.deepEqual((await member.act()).friendInbox.groupUnread, []);
  const { message: visible } = await host.act('group-send', { groupId, text: 'After join', clientId: randomUUID() });
  assert.deepEqual((await secondDevice.act()).friendInbox.groupUnread, [groupId]);
  assert.deepEqual((await outsider.act()).friendInbox.groupUnread, []);
  const before = await member.revision(), hostBefore = await host.revision();
  assert.equal((await member.call('read-position', { ...scoped, messageId: hidden.id })).status, 403);
  assert.equal((await member.call('read-position', { ...scoped, messageId: replyId })).status, 403);
  assert.deepEqual(await member.read({ groupId }), { messageId: null });
  assert.equal(await member.revision(), before);
  assert.deepEqual(await member.read({ groupId, messageId: visible.id }), { messageId: visible.id });
  assert.deepEqual(await secondDevice.read({ groupId }), { messageId: visible.id });
  assert.deepEqual((await secondDevice.act()).friendInbox.groupUnread, []);
  assert.equal(await member.revision(), before + 1);
  assert.equal(await host.revision(), hostBefore);
  assert.deepEqual(await host.read({ groupId }), { messageId: null });
  assert.equal((await outsider.call('read-position', { actorCode: outsider.code, groupId })).status, 403);
  await member.act('group-answer', { groupId, decision: 'leave' });
  assert.equal((await secondDevice.call('read-position', scoped)).status, 403);
  assert.equal((await secondDevice.call('read-position', { ...scoped, messageId: visible.id })).status, 403);
});

test('the private inbox includes accepted contacts without follows and only incoming new messages are unread', async t => {
  const login = await fixture(t);
  const phone = await login('inbox'), web = await login('inbox', true), peer = await login('peer'), outsider = await login('outsider');
  const relationship = await befriend(phone, peer);
  assert.deepEqual((await web.act()).friendInbox.direct, []);
  const { message: first } = await phone.act('send', { code: peer.code, text: 'Own first message', clientId: randomUUID() });
  const when = Date.parse(first.createdAt);
  assert.deepEqual((await web.act()).friendInbox.direct, [{ code: peer.code, lastMessageAt: when, unread: false }]);
  assert.deepEqual((await peer.act()).friendInbox.direct, [{ code: phone.code, lastMessageAt: when, unread: true }]);
  const { message: incoming } = await peer.act('send', { code: phone.code, text: 'An unread message', clientId: randomUUID() });
  const { message: ownLast } = await phone.act('send', { code: peer.code, text: 'Own last message from another device', clientId: randomUUID() });
  assert.deepEqual((await web.act()).friendInbox.direct, [{ code: peer.code, lastMessageAt: when, unread: true }]);
  assert.deepEqual((await outsider.act()).friendInbox.direct, []);
  await phone.read({ code: peer.code, messageId: incoming.id });
  assert.deepEqual((await web.act()).friendInbox.direct, [{ code: peer.code, lastMessageAt: when, unread: false }]);
  assert.deepEqual(await phone.read({ code: peer.code, messageId: ownLast.id }), { messageId: ownLast.id });
  await phone.act('respond', { code: peer.code, version: relationship.version, decision: 'remove' });
  assert.deepEqual((await web.act()).friendInbox.direct, []);
});

test('conversation preferences sync across verified sessions without exposing or restoring inaccessible chats', async t => {
  const login = await fixture(t);
  const phone = await login('organizer'), web = await login('organizer', true);
  const peer = await login('peer'), stranger = await login('stranger');
  const relation = await befriend(phone, peer);
  const key = 'direct/' + peer.code;
  const update = (session, fields) => session.call('conversation-preferences-set', { actorCode: session.code, key, ...fields });
  const initial = await phone.revision(), peerBefore = await peer.revision();
  const pinned = { key, version: 1, pinned: true, archived: false, muted: false };
  assert.equal((await update(phone, { key: key.toLowerCase(), version: 0, field: 'pinned', value: true })).status, 400);
  const result = await update(phone, { version: 0, field: 'pinned', value: true });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.preference, pinned);
  assert.deepEqual((await web.act()).conversationPreferences, [pinned]);
  assert.deepEqual((await peer.act()).conversationPreferences, []);
  assert.equal(await phone.revision(), initial + 1);
  assert.equal(await peer.revision(), peerBefore);

  const archived = { ...pinned, version: 2, archived: true };
  assert.deepEqual((await update(web, { version: 1, field: 'archived', value: true })).body.preference, archived);
  assert.equal((await update(phone, { version: 1, field: 'pinned', value: false })).status, 409);
  assert.deepEqual((await phone.act()).conversationPreferences, [archived]);
  const restored = { ...archived, version: 3, archived: false };
  assert.deepEqual((await update(phone, { version: 2, field: 'archived', value: false })).body.preference, restored);
  assert.deepEqual((await update(web, { version: 3, field: 'archived', value: false })).body.preference, restored);
  assert.equal(await phone.revision(), initial + 3);
  assert.equal((await update(stranger, { version: 0, field: 'pinned', value: true })).status, 403);
  assert.equal((await update(peer, { actorCode: phone.code, version: 0, field: 'pinned', value: true })).status, 409);

  await phone.act('respond', { code: peer.code, version: relation.version, decision: 'remove' });
  assert.deepEqual((await web.act()).conversationPreferences, []);
  assert.equal((await update(web, { version: 3, field: 'archived', value: true })).status, 403);
});

test('conversation drafts sync privately across devices and reject stale writes and clears', async t => {
  const login = await fixture(t);
  const phone = await login('drafter'), web = await login('drafter', true), mac = await login('drafter');
  const peer = await login('peer'), stranger = await login('stranger');
  const relation = await befriend(phone, peer);
  const key = 'direct/' + peer.code;
  const read = (device, fields = {}) => device.call('conversation-draft', { actorCode: device.code, key, ...fields });
  const write = (device, version, text) => device.call('conversation-draft-set', { actorCode: device.code, key, version, text });

  const empty = { key, version: 0, text: '' };
  const first = { key, version: 1, text: '  An unsent idea\n' };
  const next = { key, version: 2, text: 'Editing on the Mac' };
  const cleared = { key, version: 3, text: '' };
  assert.deepEqual((await read(phone)).body.draft, empty);
  assert.equal((await read(stranger)).status, 403);
  assert.equal((await read(peer, { actorCode: phone.code })).status, 409);
  assert.deepEqual((await read(peer, { key: 'direct/' + phone.code })).body.draft,
    { key: 'direct/' + phone.code, version: 0, text: '' });

  const revision = await web.revision(), peerRevision = await peer.revision();
  const watch = web.act('watch', { revision });
  assert.deepEqual((await write(phone, 0, first.text)).body.draft, first);
  assert.deepEqual(await watch, { revision: revision + 1 });
  assert.deepEqual((await read(web)).body.draft, first);
  assert.deepEqual((await read(mac)).body.draft, first);
  assert.equal(await peer.revision(), peerRevision);
  assert.equal(JSON.stringify(await web.act()).includes('An unsent idea'), false);
  assert.deepEqual((await write(web, 0, first.text)).body.draft, first);
  assert.equal(await web.revision(), revision + 1);

  assert.deepEqual((await write(mac, 1, next.text)).body.draft, next);
  assert.equal((await write(phone, 1, 'The phone edits this independently')).status, 409);
  assert.equal((await write(phone, 1, '')).status, 409);
  assert.deepEqual((await read(web)).body.draft, next);
  assert.deepEqual((await write(web, 2, '')).body.draft, cleared);
  assert.equal((await write(mac, 0, first.text)).status, 409);
  assert.deepEqual((await read(phone)).body.draft, cleared);
  assert.equal((await write(phone, 3, 'x'.repeat(30_001))).status, 400);
  assert.equal((await write(phone, 3, null)).status, 400);
  const longDraft = '中'.repeat(30_000);
  assert.equal((await write(phone, 3, longDraft)).body.draft.text, longDraft);
  assert.equal((await write(phone, 4, first.text)).body.draft.version, 5);
  assert.equal((await write(mac, 0, first.text)).status, 409);
  assert.equal((await write(mac, 1, '')).status, 409);

  const editId = randomUUID();
  const delivered = { actorCode: mac.code, key, version: 5, editId };
  await mac.act('conversation-draft-set', { ...delivered, text: 'An edit still in flight when sending' });
  const clear = (device, fields) => device.call('conversation-draft-clear', { actorCode: device.code, key, ...fields });
  assert.equal((await clear(mac, { version: 5, editId: randomUUID() })).status, 409);
  assert.deepEqual((await clear(mac, delivered)).body.draft, { key, version: 7, text: '' });
  assert.equal((await write(mac, 5, 'The older write cannot reappear')).status, 409);
  assert.equal((await clear(peer, delivered)).status, 409);
  const nextEdit = randomUUID();
  assert.equal((await clear(web, { version: 7, editId: nextEdit })).body.draft.version, 8);
  assert.equal((await mac.call('conversation-draft-set', { actorCode: mac.code, key, version: 7,
    text: 'The write that was still in transit', editId: nextEdit })).status, 409);

  await phone.act('respond', { code: peer.code, version: relation.version, decision: 'remove' });
  assert.equal((await read(web)).status, 403);
  assert.equal((await write(mac, 8, 'No access')).status, 403);
});

test('conversation preferences disappear when group, received Agent or owned workspace access is removed', async t => {
  const login = await fixture(t);
  const mac = await login('mac'), phone = await login('phone'), web = await login('phone', true);
  const update = (session, key, version = 0) => session.call('conversation-preferences-set', {
    actorCode: session.code, key, version, field: 'archived', value: true,
  });
  await befriend(mac, phone);
  const { room } = await mac.act('group-create', { title: 'Group', people: [phone.code], clientId: randomUUID() });
  const groupKey = 'group/' + room.id;
  assert.equal((await update(phone, groupKey)).status, 403);
  await phone.act('group-answer', { groupId: room.id, decision: 'join' });
  assert.equal((await update(phone, groupKey)).status, 200);

  const { card } = await mac.act('card-create', {
    clientId: randomUUID(), localAgentId: 'local_agent', name: 'Shared Agent', audience: 'friend', recipient: phone.code,
  });
  const { invitation } = await phone.act('card-received-answer', { actorCode: phone.code, cardId: card.id, decision: 'accept' });
  const sharedKey = 'shared/' + invitation.conversationId;
  const received = await web.act('card-received', { actorCode: web.code, scope: 'conversations' });
  assert.equal(received.invitations[0].conversationId, invitation.conversationId);
  assert.deepEqual((await mac.act('card-received', { actorCode: mac.code, scope: 'conversations' })).invitations, []);
  assert.equal((await update(mac, sharedKey)).status, 403);
  assert.equal((await update(phone, sharedKey)).status, 200);

  const sourceId = randomUUID(), sourceOrigin = 'https://preference-source.example.test';
  const workspaceAgent = { id: 'workspace_agent', name: 'Workspace Agent', status: 'ready', description: '' };
  const workspaceThread = randomUUID();
  await phone.act('mobile-source-publish', { sourceId, sourceOrigin, sourceName: 'Private workspace', agents: [workspaceAgent] });
  await phone.act('mobile-source-thread-index', { actorCode: phone.code, sourceId, generation: randomUUID(), previous: null,
    batch: 0, complete: true, threads: [{ id: workspaceThread, agentId: workspaceAgent.id, title: 'Original private chat', updatedAt: Date.now() }] });
  const workspaceKey = `workspace/${sourceId}/${workspaceThread}`;
  assert.equal((await update(mac, workspaceKey)).status, 403);
  assert.equal((await update(web, workspaceKey)).status, 200);
  const keys = async () => (await web.act()).conversationPreferences.map(preference => preference.key).sort();
  assert.deepEqual(await keys(), [groupKey, sharedKey, workspaceKey].sort());
  assert.deepEqual((await web.act()).conversationPreferenceSources, [sourceId]);

  await phone.act('group-answer', { groupId: room.id, decision: 'leave' });
  await mac.act('card-revoke', { cardId: card.id });
  const before = await web.revision();
  const watched = web.act('watch', { revision: before });
  await phone.act('mobile-source-remove', { sourceId });
  assert.deepEqual(await watched, { revision: before + 1 });
  assert.deepEqual(await keys(), []);
  assert.deepEqual((await web.act('card-received', { actorCode: web.code, scope: 'conversations' })).invitations, []);
  assert.deepEqual((await web.act()).conversationPreferenceSources, []);
  for (const oldKey of [groupKey, sharedKey, workspaceKey]) assert.equal((await update(web, oldKey, 1)).status, 403);
});

test('an archived received conversation remains reachable beyond the first account snapshot page', async t => {
  const login = await fixture(t);
  const recipient = await login('recipient'), newDevice = await login('recipient', true);
  const firstPublisher = await login('first-publisher'), secondPublisher = await login('second-publisher');
  for (const publisher of [firstPublisher, secondPublisher]) {
    for (let index = 0; index < 21; index++) {
      const { card } = await publisher.act('card-create', {
        clientId: randomUUID(), localAgentId: 'local_agent', name: 'Shared Agent',
        audience: 'email', recipient: 'recipient@example.test',
      });
      await recipient.act('card-received-answer', {
        actorCode: recipient.code, cardId: card.id, decision: 'accept',
      });
    }
  }
  // All cards were minted at the same simulated time, so selection uses the stable page boundary.
  const first = (await newDevice.act()).receivedConversations;
  assert.equal(first.invitations.length, 40);
  assert.ok(first.nextCursor);
  const ids = new Set(first.invitations.map(item => item.conversationId));
  const older = await newDevice.act('card-received', {
    actorCode: newDevice.code, scope: 'conversations', before: first.nextCursor,
  });
  assert.equal(older.invitations.length, 2);
  assert.ok(older.invitations.every(item => item.conversationId && !ids.has(item.conversationId)));
  const [old] = older.invitations;
  const key = 'shared/' + old.conversationId;
  await recipient.act('conversation-preferences-set', {
    actorCode: recipient.code, key, version: 0, field: 'archived', value: true,
  });
  const snapshot = await newDevice.act();
  assert.ok(snapshot.conversationPreferences.some(item => item.key === key && item.archived));
  const resumed = await newDevice.act('card-received', {
    actorCode: newDevice.code, scope: 'conversations', before: snapshot.receivedConversations.nextCursor,
  });
  assert.equal(resumed.invitations[0].conversationId, old.conversationId);
});

test('read positions require verified sessions and an exact request scope', async t => {
  const login = await fixture(t);
  const verified = await login('verified');
  assert.equal((await verified.call('read-position', { code: verified.code })).status, 409);
  assert.equal((await verified.call('read-position', { actorCode: verified.code })).status, 400);
  assert.equal((await verified.call('read-position', { actorCode: verified.code, code: verified.code, groupId: 'fg_' + randomUUID() })).status, 400);
  assert.equal((await verified.call('read-position', { actorCode: verified.code, code: verified.code, messageId: null })).status, 400);
  const legacy = await (await fixture(t, false))('legacy');
  const features = await legacy.act();
  assert.equal(features.readPositions, undefined);
  assert.equal(features.mobileInboxReadPositions, undefined);
  assert.equal(features.friendInbox, undefined);
  assert.equal((await legacy.call('read-position', { actorCode: legacy.code, code: legacy.code })).status, 401);
});

test('the read position limit leaves send and a second session usable', async t => {
  const login = await fixture(t);
  const phone = await login('reader'), web = await login('reader', true), peer = await login('peer');
  await befriend(phone, peer);
  const read = { actorCode: phone.code, code: peer.code };
  const statuses = [];
  for (let attempt = 0; attempt < 90; attempt++) {
    statuses.push((await phone.call('read-position', read)).status);
  }
  assert.equal((await phone.call('read-position', read)).status, 429);
  const { message } = await phone.act('send', { code: peer.code, text: 'Still available', clientId: randomUUID() });
  assert.deepEqual(await web.read({ code: peer.code, messageId: message.id }), { messageId: message.id });
  assert.deepEqual(statuses, Array(90).fill(200));
});

test('verified Friends devices page older direct messages in insertion order without changing read state', async t => {
  const login = await fixture(t);
  const phone = await login('history-reader'), web = await login('history-reader', true);
  const peer = await login('history-peer'), other = await login('history-other');
  const accepted = await befriend(phone, peer);
  await befriend(web, other);
  const request = { actorCode: web.code, code: peer.code };
  assert.deepEqual(await web.act('messages', request), { messages: [] });
  const { message: foreign } = await other.act('send', { code: web.code, text: 'Other conversation', clientId: randomUUID() });
  const sent = [];
  for (let index = 0; index < 107; index++) {
    const sender = index % 2 ? web : peer, recipient = index % 2 ? peer : web;
    const { message } = await sender.act('send', {
      code: recipient.code, text: `Message ${index}`, clientId: randomUUID(),
      ...(index === 1 && { actorCode: sender.code, replyTo: sent[0].id }),
    });
    sent.push(message);
  }
  assert.equal(sent[0].createdAt, sent.at(-1).createdAt);
  const reaction = { from: web.code, emoji: '👍' };
  await web.act('react', { ...request, messageId: sent[0].id, emoji: reaction.emoji, clientId: randomUUID() });
  await phone.read({ code: peer.code, messageId: sent[0].id });
  const initial = await phone.act('messages', request);
  assert.deepEqual(initial, { messages: sent.slice(7), historyCursor: sent[7].id });
  const page = { ...request, beforeMessageId: initial.historyCursor };
  const { message: inserted } = await peer.act('send', { code: web.code, text: 'After first page', clientId: randomUUID() });
  const revision = await web.revision();

  const older = await web.act('message-history', page);
  assert.deepEqual(older, { messages: [{ ...sent[0], reactions: [reaction] }, ...sent.slice(1, 7)] });
  assert.deepEqual(await web.act('messages', request), { messages: [...sent.slice(8), inserted], historyCursor: sent[8].id });
  assert.deepEqual(await web.act('message-history', { ...page, beforeMessageId: sent[0].id }), { messages: [] });
  assert.deepEqual(await web.read({ code: peer.code }), { messageId: sent[0].id });
  assert.equal(await web.revision(), revision);

  assert.equal((await web.call('message-history', { ...page, beforeMessageId: foreign.id })).status, 403);
  assert.equal((await web.call('message-history', { ...page, beforeMessageId: randomUUID() })).status, 403);
  assert.equal((await web.call('message-history', { ...page, beforeMessageId: 'bad' })).status, 400);
  assert.equal((await web.call('message-history', request)).status, 400);
  assert.equal((await web.call('message-history', { code: peer.code, beforeMessageId: initial.historyCursor })).status, 409);
  assert.equal((await web.call('message-history', { ...page, groupId: 'fg_' + randomUUID() })).status, 400);
  assert.equal((await peer.call('message-history', page)).status, 409);
  await phone.act('auth-logout', { actorCode: phone.code });
  assert.equal((await phone.call('message-history', page)).status, 401);
  assert.deepEqual(await web.act('message-history', page), older);
  await web.act('respond', { code: peer.code, version: accepted.version, decision: 'remove' });
  assert.equal((await web.call('message-history', page)).status, 403);
});

test('group history rechecks membership and excludes both pre-join rows and replies derived from them', async t => {
  const login = await fixture(t);
  const host = await login('history-host'), member = await login('history-member');
  const secondDevice = await login('history-member', true), writer = await login('history-writer');
  await befriend(host, member);
  await befriend(host, writer);
  const { room } = await host.act('group-create', { title: 'History group', people: [member.code, writer.code], clientId: randomUUID() });
  const groupId = room.id, agentId = randomUUID(), claim = randomBytes(32).toString('base64url');
  const request = { actorCode: member.code, groupId };
  await writer.act('group-answer', { groupId, decision: 'join' });
  await host.act('group-agent-add', { groupId, agentId, name: 'History Agent' });
  const { message: hidden } = await host.act('group-send', { groupId, targetAgentId: agentId, text: 'Private pre-join trigger', clientId: randomUUID() });
  const { jobs: [{ id: jobId }] } = await host.act('group-work');
  await host.act('group-claim', { jobId, claim });
  assert.equal((await member.call('message-history', { ...request, beforeMessageId: hidden.id })).status, 403);
  await member.act('group-answer', { groupId, decision: 'join' });
  const { message: first } = await host.act('group-send', { groupId, text: 'First visible message', clientId: randomUUID() });
  const { replyId } = await host.act('group-finish', { jobId, claim, text: 'Private derived reply', failed: false });
  const sent = [first];
  const writers = [writer, member, host];
  for (let index = 1; index < 207; index++) {
    const sender = writers[index % writers.length];
    const { message } = await sender.act('group-send', {
      groupId, text: `Group message ${index}`, clientId: randomUUID(),
      ...(index === 1 && { actorCode: sender.code, replyTo: first.id }),
      ...(index === 2 && { actorCode: sender.code, replyTo: replyId }),
    });
    sent.push(message);
  }
  const reaction = { from: member.code, emoji: '🎉' };
  await member.act('group-react', { ...request, messageId: first.id, emoji: reaction.emoji, clientId: randomUUID() });
  const initial = await member.act('group-view', request);
  assert.deepEqual(initial.messages, sent.slice(107));
  assert.equal(initial.historyCursor, sent[107].id);
  const page = { ...request, beforeMessageId: initial.historyCursor };
  const revision = await secondDevice.revision();
  const middle = await secondDevice.act('message-history', page);
  assert.deepEqual(middle, { messages: sent.slice(7, 107), historyCursor: sent[7].id });
  const { replyTo, ...visibleWithoutPrivateQuote } = sent[2];
  assert.equal(replyTo, replyId);
  assert.deepEqual(await secondDevice.act('message-history', { ...page, beforeMessageId: middle.historyCursor }), {
    messages: [{ ...first, reactions: [reaction] }, sent[1], visibleWithoutPrivateQuote, ...sent.slice(3, 7)],
  });
  assert.deepEqual(await secondDevice.read({ groupId }), { messageId: null });
  assert.equal(await secondDevice.revision(), revision);

  assert.equal((await secondDevice.call('message-history', { ...page, beforeMessageId: hidden.id })).status, 403);
  assert.equal((await secondDevice.call('message-history', { ...page, beforeMessageId: replyId })).status, 403);
  assert.equal((await secondDevice.call('message-history', { ...page, groupId: 'fg_' + randomUUID() })).status, 403);
  await member.act('group-answer', { groupId, decision: 'leave' });
  assert.equal((await secondDevice.call('message-history', page)).status, 403);
});

test('legacy Friends conversations keep the existing recent-only response', async t => {
  const login = await fixture(t, false);
  const first = await login('legacy-history-one'), second = await login('legacy-history-two');
  await befriend(first, second);
  const sent = [];
  for (let index = 0; index < 101; index++) {
    const sender = index % 2 ? first : second, recipient = index % 2 ? second : first;
    const { message } = await sender.act('send', { code: recipient.code, text: `Legacy message ${index}`, clientId: randomUUID() });
    sent.push(message);
  }
  assert.deepEqual(await first.act('messages', { code: second.code }), { messages: sent.slice(1) });
  assert.equal((await first.call('message-history', {
    actorCode: first.code, code: second.code, beforeMessageId: sent[1].id,
  })).status, 401);
});

test('mobile inbox batches private and group previews at the account revision', async t => {
  const login = await fixture(t);
  const reader = await login('mobile-inbox-reader'), sender = await login('mobile-inbox-sender');
  const outsider = await login('mobile-inbox-outsider'), browser = await login('mobile-inbox-reader', true);
  await befriend(reader, sender);
  const { message: direct } = await sender.act('send', {
    code: reader.code, text: 'Private preview', clientId: randomUUID(),
  });
  const { room } = await sender.act('group-create', {
    title: 'Recent group', people: [reader.code], clientId: randomUUID(),
  });
  await sender.act('group-send', { groupId: room.id, text: 'Before join', clientId: randomUUID() });
  await reader.act('group-answer', { groupId: room.id, decision: 'join' });
  const first = await reader.act('mobile-inbox');
  assert.equal(first.revision, await reader.revision());
  assert.equal(first.entries.find(entry => entry.code === sender.code)?.id, direct.id);
  assert.equal(first.groupEntries.find(entry => entry.groupId === room.id)?.id, undefined);
  const { message: visible } = await sender.act('group-send', {
    groupId: room.id, text: 'Visible latest message', clientId: randomUUID(),
  });
  const changed = await reader.act('mobile-inbox', { revision: first.revision });
  assert.equal(changed.groupEntries.find(entry => entry.groupId === room.id)?.id, visible.id);
  assert.equal(changed.groupEntries.find(entry => entry.groupId === room.id)?.text, visible.text);
  assert.deepEqual(await reader.act('mobile-inbox', { revision: changed.revision }), { revision: changed.revision });
  assert.deepEqual((await outsider.act('mobile-inbox')).groupEntries, []);
  assert.equal((await browser.call('mobile-inbox')).status, 401);
});

test('mobile history resumes from an authorized message in insertion order', async t => {
  const login = await fixture(t);
  const reader = await login('resume-reader'), sender = await login('resume-sender');
  const browser = await login('resume-reader', true);
  await befriend(reader, sender);
  const { message: anchor } = await sender.act('send', { code: reader.code, text: 'Anchor', clientId: randomUUID() });
  const { message: reply } = await sender.act('send', { code: reader.code, text: 'Reply', clientId: randomUUID() });
  const fields = { code: sender.code, actorCode: reader.code, afterMessageId: anchor.id };
  const page = await reader.act('mobile-history-tail', fields);
  assert.deepEqual(page.messages.map(message => message.id), [reply.id]);
  assert.equal(page.more, false);
  assert.deepEqual(await reader.act('mobile-history-tail', { ...fields, afterMessageId: randomUUID() }), { reset: true });
  assert.equal((await browser.call('mobile-history-tail', fields)).status, 401);
  assert.equal((await reader.call('mobile-history-tail', { ...fields, actorCode: sender.code })).status, 409);

  const { room } = await sender.act('group-create', { title: 'Resume', people: [reader.code], clientId: randomUUID() });
  const group = { groupId: room.id, actorCode: reader.code };
  const { message: hidden } = await sender.act('group-send', { groupId: room.id, text: 'Hidden', clientId: randomUUID() });
  assert.equal((await reader.call('mobile-history-tail', { ...group, afterMessageId: hidden.id })).status, 403);
  await reader.act('group-answer', { groupId: room.id, decision: 'join' });
  const reset = await reader.act('mobile-history-tail', { ...group, afterMessageId: hidden.id });
  assert.equal(reset.reset, true);
  assert.equal(typeof reset.historyScope, 'string');
  const { message: joined } = await sender.act('group-send', { groupId: room.id, text: 'Joined', clientId: randomUUID() });
  const { message: after } = await sender.act('group-send', { groupId: room.id, text: 'After', clientId: randomUUID() });
  const groupPage = await reader.act('mobile-history-tail', { ...group, afterMessageId: joined.id });
  assert.deepEqual(groupPage.messages.map(message => message.id), [after.id]);
  assert.equal(typeof groupPage.historyScope, 'string');
  assert.equal((await reader.act()).rooms.find(value => value.id === room.id).historyScope, groupPage.historyScope);
});

test('media commits to the exact conversation and survives receipt loss for humans and Agent replies', async t => {
  const login = await fixture(t);
  const owner = await login('media-owner'), peer = await login('media-peer', true), stranger = await login('media-stranger');
  await befriend(owner, peer);
  async function upload(target, name) {
    const id = randomUUID(), bytes = name === 'second.txt' ? Buffer.alloc(48 * 1024 + 9, 12) : Buffer.from(name);
    const fields = { ...target, actorCode: owner.code, id, name, bytes: bytes.length, mime: 'text/plain',
      sha256: createHash('sha256').update(bytes).digest('hex') };
    assert.deepEqual(await owner.act('media-start', fields), { id, offset: 0 });
    const chunkSize = 48 * 1024;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const chunk = bytes.subarray(offset, offset + chunkSize);
      const part = { actorCode: owner.code, id, offset, base64: chunk.toString('base64') };
      if (offset > 0) {
        const wrong = Buffer.alloc(chunk.length).toString('base64');
        assert.equal((await owner.call('media-append', { ...part, base64: wrong })).status, 400);
        assert.deepEqual(await owner.act('media-start', fields), { id, offset });
      }
      const expected = { id, offset: offset + chunk.length };
      assert.deepEqual(await owner.act('media-append', part), expected);
      assert.deepEqual(await owner.act('media-append', part), expected);
    }
    return { type: 'media', id };
  }
  const directTarget = { code: peer.code };
  const first = await upload(directTarget, 'first.txt');
  const second = await upload(directTarget, 'second.txt');
  const send = { ...directTarget, actorCode: owner.code, clientId: randomUUID(), receiptVersion: 1,
    content: { version: 1, parts: [first, { type: 'text', text: 'Files for review' }, second] } };
  const sent = await owner.act('send', send);
  assert.deepEqual(await owner.act('send', send), sent);
  assert.equal((await owner.call('send', { ...send, content: { version: 1, parts: [second, first] } })).status, 409);
  const directID = sent.message.id;
  const delivered = (await peer.act('messages', { code: owner.code })).messages[0];
  assert.deepEqual(delivered.content.parts.map(part => part.id ?? part.text), [first.id, 'Files for review', second.id]);
  assert.equal(delivered.receipt, undefined);
  const read = { code: owner.code, actorCode: peer.code, messageId: directID, id: first.id, offset: 0 };
  assert.equal(Buffer.from((await peer.act('media-read', read)).base64, 'base64').toString(), 'first.txt');
  assert.equal((await stranger.call('media-read', { ...read, actorCode: stranger.code })).status, 404);

  await befriend(owner, stranger);
  const { room } = await owner.act('group-create', { title: 'Media test', people: [peer.code, stranger.code], clientId: randomUUID() });
  await peer.act('group-answer', { groupId: room.id, decision: 'join' });
  const groupTarget = { groupId: room.id };
  const groupFields = { ...groupTarget, actorCode: owner.code, clientId: randomUUID(), receiptVersion: 1 };
  assert.equal((await owner.call('group-send', { ...groupFields, content: { version: 1, parts: [first] } })).status, 403);
  const humanMedia = await upload(groupTarget, 'human.txt');
  const absentFile = { type: 'media', id: randomUUID() };
  const atomicFailure = await owner.call('group-send', { ...groupFields, content: { version: 1, parts: [humanMedia, absentFile] } });
  assert.equal(atomicFailure.status, 409);
  assert.equal(atomicFailure.body.error.code, 'friend_media_expired');
  assert.deepEqual((await peer.act('group-view', groupTarget)).messages, []);
  const human = await owner.act('group-send', { ...groupFields, content: { version: 1, parts: [humanMedia] } });
  assert.equal((await peer.act('group-view', groupTarget)).messages[0].content.parts[0].id, humanMedia.id);
  assert.equal(human.receipt.messageId, human.message.id);

  const agent = randomUUID();
  await owner.act('group-agent-add', { ...groupTarget, agentId: agent, name: 'File Agent' });
  await peer.act('group-send', { ...groupTarget, text: 'Please share the result', targetAgentId: agent, clientId: randomUUID() });
  const jobId = (await owner.act('group-work')).jobs[0].id;
  const claim = randomBytes(32).toString('base64url');
  await owner.act('group-claim', { jobId, claim });
  const agentFile = await upload(groupTarget, 'agent.txt');
  const answer = { jobId, claim, receiptVersion: 1, failed: false, content: { version: 1, parts: [agentFile] } };
  const posted = await owner.act('group-finish', answer);
  assert.deepEqual(await owner.act('group-finish', answer), posted);
  assert.deepEqual(await owner.act('group-reply-status', { jobId, claim }), { state: 'finished', receipt: posted.receipt });
  assert.equal((await owner.call('group-reply-status', { jobId, claim: randomBytes(32).toString('base64url') })).status, 409);
  const reply = (await peer.act('group-view', groupTarget)).messages.find(message => message.id === posted.replyId);
  assert.equal(reply.agentId, agent);
  const agentRead = { ...groupTarget, actorCode: peer.code, messageId: reply.id, id: agentFile.id };
  assert.equal(Buffer.from((await peer.act('media-read', agentRead)).base64, 'base64').toString(), 'agent.txt');
  const stale = await upload(groupTarget, 'selected before membership change.txt');
  await stranger.act('group-answer', { ...groupTarget, decision: 'join' });
  const denied = await owner.call('group-send', { ...groupFields, clientId: randomUUID(),
    content: { version: 1, parts: [stale] } });
  assert.equal(denied.status, 409);
  assert.equal(denied.body.error.code, 'friend_media_audience_changed');
  assert.deepEqual(await owner.act('group-finish', answer), posted);
  assert.equal((await stranger.call('media-read', { ...agentRead, actorCode: stranger.code })).status, 403);
  await peer.act('group-answer', { ...groupTarget, decision: 'leave' });
  assert.equal((await peer.call('media-read', agentRead)).status, 403);
});

test('a revoked source task cannot persist generated attachment bytes', async t => {
  const login = await fixture(t);
  const owner = await login('source-media-owner'), peer = await login('source-media-peer'), newcomer = await login('source-media-newcomer');
  await befriend(owner, peer);
  await befriend(owner, newcomer);
  const { room } = await owner.act('group-create', { title: 'Revoked upload test', people: [peer.code, newcomer.code], clientId: randomUUID() });
  const groupId = room.id, agentId = randomUUID();
  await peer.act('group-answer', { groupId, decision: 'join' });
  await owner.act('group-agent-add', { groupId, agentId, name: 'Source Agent', access: 'source', recipients: [peer.code] });
  await peer.act('group-send', { groupId, text: 'Prepare notes', targetAgentId: agentId, clientId: randomUUID() });
  const jobId = (await owner.act('group-work')).jobs[0].id, claim = randomBytes(32).toString('base64url');
  await owner.act('group-claim', { jobId, claim });
  await newcomer.act('group-answer', { groupId, decision: 'join' });
  const generatedFiles = [{ name: 'Private source document.md', base64: Buffer.from('Unpublished generated contents').toString('base64') }];
  const rejected = await owner.call('group-finish', { jobId, claim, receiptVersion: 1, failed: false, generatedFiles });
  assert.equal(rejected.status, 409);
  assert.equal(owner.mediaCount(), 0);
  assert.equal((await peer.act('group-view', { groupId })).messages.filter(message => message.agentId).length, 0);
});
