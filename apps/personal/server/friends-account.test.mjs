import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { FriendsClient } from './friends-client.mjs';
import { openFriendsService } from './friends-service.mjs';
import { PersonalStore } from './store.mjs';

async function fixture(t, legacy = false) {
  const root = await mkdtemp(join(tmpdir(), 'agentroom-friends-account-'));
  const dataDir = join(root, 'friends');
  const outbox = new Map();
  const sendCode = async (email, code) => { outbox.set(email, code); };
  let clock = Date.now();
  let service = await openFriendsService({ dataDir, clock: () => clock, ...(legacy ? {} : { sendCode }) });
  const stores = [];
  const listener = () => 'http://127.0.0.1:' + service.port;
  t.after(async () => {
    for (const store of stores) store.close();
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const raw = async (action, fields = {}, auth = {}) => {
    const response = await fetch(listener() + '/api/friends', {
      ...(action && { method: 'POST', body: JSON.stringify({ action, ...fields }) }),
      headers: { Origin: service.origin, 'Content-Type': 'application/json', ...auth },
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
  };
  return {
    raw, outbox, dataDir, get origin() { return listener(); }, advance: ms => { clock += ms; },
    async restart(enableLogin) {
      const previous = service;
      // Keep the vault's logical origin while moving the test listener so that
      // the new deployment never shares the previous fetch connection pool.
      service = await openFriendsService({ dataDir, origin: previous.origin, clock: () => clock, ...(enableLogin ? { sendCode } : {}) });
      await previous.close();
    },
    desktop() {
      const store = new PersonalStore(join(root, randomUUID()));
      stores.push(store);
      return { store, client: fetchRequest => {
        const client = new FriendsClient(store, { origin: service.origin, fetch: fetchRequest });
        client.endpoint = listener() + '/api/friends';
        return client;
      } };
    },
  };
}

async function login(client, outbox, email, name = '新账号') {
  const started = await client.act({ action: 'auth-start', email });
  assert.ok(started.challengeId);
  const state = await client.act({ action: 'auth-verify', challengeId: started.challengeId, code: outbox.get(email.toLowerCase()), name });
  assert.equal(state.auth.signedIn, true);
  assert.ok(!JSON.stringify(state).includes('sessionToken'));
  return state;
}

test('the desktop Friends route forwards only recipient-scoped owned Agent shares', async t => {
  const f = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), 'agentroom-desktop-contact-shares-'));
  let app;
  t.after(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });
  const { createPersonalServer } = await import('./index.mjs');
  app = await createPersonalServer({
    dataDir: root, port: 0, friendsOrigin: f.origin, autoGroupNetwork: false,
    assistantManager: false, discoverLocalAgents: async () => ({ agents: [] }),
  });
  await app.listen();
  const action = async (action, fields = {}) => {
    const response = await fetch(`http://127.0.0.1:${app.address().port}/api/friends`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...fields }),
    });
    return { status: response.status, body: await response.json() };
  };
  const email = 'desktop-owner@example.test';
  const { body: { challengeId } } = await action('auth-start', { email });
  const owner = await action('auth-verify', { challengeId, code: f.outbox.get(email), name: 'Desktop owner' });
  assert.equal(owner.status, 200);
  const actorCode = owner.body.profile.code;
  const peer = await login(f.desktop().client(), f.outbox, 'desktop-peer@example.test');
  const recipientCode = peer.profile.code;
  const scoped = await action('card-owned-shares', { actorCode, recipientCode });
  assert.equal(scoped.status, 200);
  assert.deepEqual(scoped.body.shares, []);
  assert.equal((await action('card-owned-shares', { actorCode })).status, 400);
  assert.equal((await action('card-owned-shares', { actorCode: recipientCode, recipientCode: actorCode })).status, 409);
});

test('request inbox decisions stay bound to the displayed browser account', async t => {
  const f = await fixture(t);
  const browser = async name => {
    const email = `${name}@example.test`;
    const started = await f.raw('auth-start', { email });
    const signed = await f.raw('auth-verify', { challengeId: started.body.challengeId, code: f.outbox.get(email), name });
    assert.equal(signed.status, 200);
    assert.equal(signed.body.requestActors, true);
    const auth = { Cookie: signed.cookie.split(';')[0] };
    return { code: signed.body.profile.code, call: (action, fields) => f.raw(action, fields, auth) };
  };
  const [owner, other, inviter, requester] = await Promise.all(
    ['request-owner', 'request-other', 'request-inviter', 'request-sender'].map(browser));
  for (const person of [owner, other]) {
    const friend = await inviter.call('request', { code: person.code, version: 0 });
    assert.equal(friend.status, 200);
    const accepted = await person.call('respond', { code: inviter.code, version: friend.body.relationship.version, decision: 'accept' });
    assert.equal(accepted.status, 200); // Older clients can omit actorCode.
    assert.equal((await requester.call('request', { code: person.code, version: 0 })).status, 200);
  }
  const create = title => inviter.call('group-create', { title, people: [owner.code, other.code], clientId: randomUUID() });
  const [first, second] = await Promise.all([create('Join this group'), create('Decline this group')]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const firstGroup = first.body.room.id, secondGroup = second.body.room.id;
  const current = await owner.call();
  const incoming = current.body.relationships.find(item => item.person.code === requester.code);
  assert.equal(incoming.direction, 'incoming');
  assert.equal(current.body.rooms.filter(room => room.membership === 'invited').length, 2);
  const friendDecision = { actorCode: owner.code, code: requester.code, version: incoming.version, decision: 'accept' };
  const groupDecision = { actorCode: owner.code, groupId: firstGroup, decision: 'join' };

  for (const [action, fields] of [['respond', friendDecision], ['group-answer', groupDecision]]) {
    const stale = await other.call(action, fields);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'friend_login_changed');
    const anonymous = await f.raw(action, fields);
    assert.equal(anonymous.status, 409);
    assert.equal(anonymous.body.error.code, 'friend_login_changed');
  }
  assert.equal((await owner.call('respond', { ...friendDecision, version: incoming.version + 1 })).status, 409);
  assert.equal((await owner.call('respond', friendDecision)).body.relationship.state, 'accepted');
  assert.equal((await owner.call('group-answer', groupDecision)).body.room.membership, 'joined');
  assert.equal((await owner.call('group-answer', { ...groupDecision, groupId: secondGroup, decision: 'decline' })).body.room.membership, 'declined');
  const fresh = (await owner.call()).body;
  assert.equal(fresh.rooms.some(room => room.id === secondGroup), false);
  assert.equal(fresh.relationships.some(item => item.person.code === requester.code && item.state === 'pending'), false);

  const untouched = (await other.call()).body;
  assert.equal(untouched.relationships.some(item => item.person.code === requester.code && item.state === 'pending'), true);
  assert.equal(untouched.rooms.some(room => room.id === firstGroup && room.membership === 'invited'), true);
  assert.equal((await other.call('respond', { ...friendDecision, actorCode: other.code, decision: 'decline' })).body.relationship.state, 'declined');
  assert.equal((await other.call('group-answer', { groupId: firstGroup, decision: 'join' })).status, 200);
});

test('private contact preferences follow the owner between sessions and can classify a received Agent owner', async t => {
  const f = await fixture(t);
  const mac = f.desktop().client(), friend = f.desktop().client(), inviter = f.desktop().client();
  const ownerEmail = 'contact-preferences-owner@example.test';
  const { profile: owner } = await login(mac, f.outbox, ownerEmail, 'Owner');
  const { profile: peer } = await login(friend, f.outbox, 'contact-preferences-peer@example.test', 'Friend');
  const { profile: agentOwner } = await login(inviter, f.outbox, 'contact-preferences-inviter@example.test', 'Agent owner');
  const { relationship } = await mac.act({ action: 'request', code: peer.code, version: 0 });
  await friend.act({ action: 'respond', code: owner.code, version: relationship.version, decision: 'accept' });

  const preference = {
    code: peer.code, alias: '林同学', note: '下周确认资料', labels: ['研究', '朋友'],
    labelsSet: true, favorite: true, hidden: false,
  };
  const command = { action: 'contact-preferences-set', actorCode: owner.code, version: 0, ...preference };
  const first = await mac.act(command);
  const { labelsSet, ...previousProtocolPreference } = preference;
  const stored = { ...previousProtocolPreference, version: 1 };
  assert.deepEqual(first.contactPreference, stored);
  assert.equal(first.labelsSet, labelsSet);
  assert.equal((await mac.act(command)).revision, first.revision);
  const { labelsSet: omittedByOlderClient, ...olderCommand } = command;
  assert.equal(omittedByOlderClient, true);
  assert.equal((await mac.act(olderCommand)).revision, first.revision);
  assert.deepEqual((await friend.state()).contactPreferences, []);

  f.advance(61_000);
  const start = await f.raw('auth-start', { email: ownerEmail });
  const verified = await f.raw('auth-verify', { challengeId: start.body.challengeId, code: f.outbox.get(ownerEmail) });
  const browser = { Cookie: verified.cookie.split(';')[0] };
  assert.deepEqual(verified.body.contactPreferences, [stored]);
  assert.equal(verified.body.contactLabelOverrides, true);
  assert.deepEqual(verified.body.contactLabelsSet, [peer.code]);
  const oldReplyFields = new Set(['code', 'version', 'alias', 'note', 'labels', 'favorite', 'hidden']);
  assert.ok(Object.keys(verified.body.contactPreferences[0]).every(key => oldReplyFields.has(key)));
  const { action, ...fields } = command;
  assert.equal((await f.raw(action, { ...fields, actorCode: peer.code }, browser)).status, 409);
  assert.equal((await f.raw(action, { ...fields, note: 'stale edit' }, browser)).status, 409);

  const receivedOwner = { code: agentOwner.code, alias: 'Agent 来源', note: '', labels: ['研究'], labelsSet: true, favorite: false, hidden: true };
  assert.equal((await f.raw(action, { ...receivedOwner, actorCode: owner.code, version: 0 }, browser)).status, 404);
  await inviter.act({ action: 'card-create', audience: 'email', recipient: ownerEmail, clientId: randomUUID(),
    localAgentId: 'agent_pi', name: 'Research Agent' });
  assert.equal((await f.raw(action, { ...receivedOwner, actorCode: owner.code, version: 0 }, browser)).status, 200);

  const hidden = await f.raw(action, { ...fields, version: 1, hidden: true }, browser);
  assert.deepEqual(hidden.body.contactPreference, { ...stored, version: 2, hidden: true });
  assert.deepEqual((await inviter.state()).contactPreferences, []);
  assert.equal((await friend.state()).relationships.find(item => item.person.code === owner.code).state, 'accepted');
  const aliasOnly = await f.raw(action, { ...fields, alias: '研究伙伴', version: 2, labels: [], labelsSet: false, hidden: true }, browser);
  assert.deepEqual(aliasOnly.body.contactPreference, { ...stored, alias: '研究伙伴', version: 3, hidden: true });

  const legacy = { code: owner.code, alias: 'Original Mac contact', note: '', labels: [], favorite: false, hidden: false };
  const legacyCommand = { action, actorCode: peer.code, ...legacy };
  const legacyAlias = await friend.act({ ...legacyCommand, version: 0 });
  assert.deepEqual(legacyAlias.contactPreference, { ...legacy, version: 1 });
  assert.equal(legacyAlias.labelsSet, false);
  const cleared = await friend.act({ ...legacyCommand, version: 1, labelsSet: true });
  assert.deepEqual(cleared.contactPreference, { ...legacy, version: 2 });
  assert.equal(cleared.labelsSet, true);
  const legacyTag = await friend.act({ action, actorCode: peer.code, ...cleared.contactPreference, labels: ['Legacy client'] });
  assert.deepEqual(legacyTag.contactPreference, { ...legacy, version: 3, labels: ['Legacy client'] });
  assert.equal(legacyTag.labelsSet, true);
  const legacyClear = await friend.act({ action, actorCode: peer.code, ...legacyTag.contactPreference, labels: [] });
  assert.deepEqual(legacyClear.contactPreference, { ...legacy, version: 4 });
  assert.equal(legacyClear.labelsSet, true);

  const clearOwnerTags = await f.raw(action, { ...receivedOwner, actorCode: owner.code, version: 1, labels: [] }, browser);
  assert.equal(clearOwnerTags.status, 200);
  await f.restart(true);
  const restoredAccount = (await f.raw(undefined, {}, browser)).body;
  const restored = restoredAccount.contactPreferences;
  assert.equal(restored.find(item => item.code === peer.code).hidden, true);
  const { labelsSet: restoredOverride, ...oldOwnerFields } = receivedOwner;
  assert.equal(restoredAccount.contactLabelsSet.includes(agentOwner.code), restoredOverride);
  assert.deepEqual(restored.find(item => item.code === agentOwner.code), { ...oldOwnerFields, labels: [], version: 2 });
  friend.endpoint = f.origin + '/api/friends';
  const restoredLegacy = await friend.state();
  assert.deepEqual(restoredLegacy.contactPreferences, [{ ...legacy, version: 4 }]);
  assert.deepEqual(restoredLegacy.contactLabelsSet, [owner.code]);
});

test('desktop distinguishes an expired local session from signing out', async t => {
  const f = await fixture(t);
  const client = f.desktop().client();
  assert.equal((await client.state()).sessionExpired, undefined);
  await login(client, f.outbox, 'expiring@example.test');
  f.advance(366 * 24 * 60 * 60 * 1000);
  const expired = await client.state();
  assert.equal(expired.auth.signedIn, false);
  assert.equal(expired.profile, null);
  assert.equal(expired.sessionExpired, true);
  assert.equal((await client.state()).sessionExpired, true);
  await login(client, f.outbox, 'expiring@example.test');
  assert.equal((await client.state()).sessionExpired, undefined);
  await client.act({ action: 'auth-logout' });
  assert.equal((await client.state()).sessionExpired, undefined);
});

test('a desktop state read from an earlier session cannot restore its identity after logout', async t => {
  const f = await fixture(t);
  const client = f.desktop().client();
  await login(client, f.outbox, 'outdated-state@example.test');
  const headerReceived = Promise.withResolvers();
  const release = Promise.withResolvers();
  client.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (options.method === 'GET') {
      headerReceived.resolve();
      await release.promise;
    }
    return response;
  };
  const pending = assert.rejects(client.state(), { code: 'friend_login_changed' });
  await headerReceived.promise;
  try { await client.act({ action: 'auth-logout' }); }
  finally { release.resolve(); }
  await pending;
});

test('a late account-bound invitation result is discarded after signing into another account', async t => {
  const f = await fixture(t);
  const client = f.desktop().client();
  const previous = await login(client, f.outbox, 'previous-invite@example.test');
  const received = Promise.withResolvers();
  const deliver = Promise.withResolvers();
  client.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (options.body && JSON.parse(options.body).action === 'invite') {
      received.resolve();
      await deliver.promise;
    }
    return response;
  };
  const pending = assert.rejects(client.actForProfile({ action: 'invite', clientId: randomUUID() }, previous.profile.code),
    { code: 'friend_login_changed' });
  await received.promise;
  try {
    await client.act({ action: 'auth-logout' });
    await login(client, f.outbox, 'new-invite@example.test');
  } finally { deliver.resolve(); }
  await pending;
  assert.equal((await client.state()).invitation, null);
});

test('desktop reads and answers received Agent invitations only for its verified account', async t => {
  const f = await fixture(t);
  const client = f.desktop().client();
  const owner = f.desktop().client();
  await login(owner, f.outbox, 'received-owner@example.test');
  const { card } = await owner.act({
    action: 'card-create', clientId: randomUUID(), localAgentId: 'synthetic-agent', name: '书友',
    audience: 'email', recipient: 'received-user@example.test',
  });
  const other = await login(f.desktop().client(), f.outbox, 'received-other@example.test');
  const read = actorCode => client.act({ action: 'card-received', actorCode });
  const answer = actorCode => client.act({ action: 'card-received-answer', actorCode, cardId: card.id, decision: 'accept' });
  await assert.rejects(read(other.profile.code), { code: 'friend_login_required' });
  await assert.rejects(answer(other.profile.code), { code: 'friend_login_required' });
  const recipient = await login(client, f.outbox, 'received-user@example.test');
  await assert.rejects(read(other.profile.code), { code: 'friend_login_changed' });
  await assert.rejects(answer(other.profile.code), { code: 'friend_login_changed' });
  const { invitations } = await read(recipient.profile.code);
  assert.deepEqual(invitations.map(({ id, status }) => [id, status]), [[card.id, 'pending']]);
  const { invitation } = await answer(recipient.profile.code);
  assert.equal(invitation.status, 'accepted');
  const token = new URLSearchParams(new URL(invitation.url).hash.slice(1)).get('card');
  const { handoff } = await client.openReceivedCard({ actorCode: recipient.profile.code, token, conversationId: invitation.conversationId });
  const opened = await f.raw('card-open', { token, handoff });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.conversation.id, invitation.conversationId);
  assert.equal((await f.raw('card-open', { token, handoff })).status, 409);
});

for (const action of ['card-received', 'card-received-answer', 'card-received-handoff']) {
  test(`desktop discards a late ${action} result after the credential changes`, async t => {
    const f = await fixture(t);
    const received = Promise.withResolvers();
    const deliver = Promise.withResolvers();
    const client = f.desktop().client(async (url, options) => {
      if (options.body && JSON.parse(options.body).action === action) {
        received.resolve();
        await deliver.promise;
        return Response.json({ invitations: [], invitation: {}, handoff: 'a'.repeat(43) });
      }
      return fetch(url, options);
    });
    const first = await login(client, f.outbox, 'received-session@example.test');
    const actorCode = first.profile.code;
    const pending = Promise.resolve().then(() => action === 'card-received-handoff'
      ? client.openReceivedCard({ actorCode, token: 'a'.repeat(43), conversationId: randomUUID() })
      : client.act({ action, actorCode, ...(action === 'card-received-answer' && { cardId: randomUUID(), decision: 'decline' }) }));
    const rejection = assert.rejects(pending, { code: 'friend_login_changed' });
    try {
      await Promise.race([received.promise, rejection]);
      await client.act({ action: 'auth-logout' });
      f.advance(60_000);
      const second = await login(client, f.outbox, 'received-session@example.test');
      assert.equal(second.profile.code, actorCode);
    } finally { deliver.resolve(); }
    await rejection;
  });
}

test('a confirmed display name updates the same account and its existing invitations', async t => {
  const f = await fixture(t);
  const client = f.desktop().client();
  const signedIn = await login(client, f.outbox, 'profile-name@example.test', '旧昵称');
  assert.equal(signedIn.profileNameEditing, true);
  const code = signedIn.profile.code;
  const { link } = await client.act({ action: 'invite', clientId: randomUUID() });
  const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get('invite');
  const update = { action: 'profile-update', actorCode: code, name: '  新昵称  ', bio: '介绍', presence: 'hidden', agents: [] };
  await assert.rejects(client.act({ ...update, actorCode: 'AR-0000-1111-2222' }), { code: 'friend_state_changed' });
  await assert.rejects(client.act({ ...update, name: ' ' }), { code: 'invalid_input' });
  const { socialProfile } = await client.act(update);
  assert.deepEqual(socialProfile.person, { code, name: '新昵称' });
  assert.deepEqual((await client.state()).profile, socialProfile.person);
  const visitor = await f.raw('preview', { token });
  assert.deepEqual(visitor.body.socialProfile.person, socialProfile.person);
  assert.equal(visitor.body.profileNameEditing, undefined);
});

test('mutual follows open private messages without granting friendship permissions', async t => {
  const f = await fixture(t);
  const alice = f.desktop().client(), bob = f.desktop().client();
  const a = (await login(alice, f.outbox, 'follow-a@example.test', 'Alice')).profile.code;
  const b = (await login(bob, f.outbox, 'follow-b@example.test', 'Bob')).profile.code;
  const follow = (client, actorCode, code, following = true) => client.act({ action: 'follow', actorCode, code, following });
  const send = { action: 'send', code: b, text: '你好', clientId: randomUUID() };
  await assert.rejects(follow(alice, b, a), { code: 'friend_state_changed' });
  await follow(alice, a, b);
  await follow(alice, a, b);
  assert.deepEqual((await alice.state()).socialProfile.counts, { following: 1, followers: 0 });
  assert.deepEqual((await bob.state()).socialProfile.counts, { following: 0, followers: 1 });
  assert.equal((await bob.state()).socialContacts[0].followsYou, true);
  await assert.rejects(alice.act(send), { code: 'friend_access_denied' });
  await follow(bob, b, a);
  assert.equal((await alice.state()).socialContacts[0].canMessage, true);
  const receipt = await alice.act(send);
  assert.ok(Number.isSafeInteger((await bob.state()).socialContacts[0].lastMessageAt));
  assert.deepEqual(await alice.act(send), receipt);
  assert.deepEqual((await bob.act({ action: 'messages', code: a })).messages, [receipt.message]);
  assert.deepEqual((await alice.state()).relationships, []);
  await assert.rejects(alice.act({ action: 'profile-agents', code: b }), { code: 'friend_access_denied' });
  await assert.rejects(alice.act({ action: 'group-create', title: '群', people: [b], clientId: randomUUID() }));
  await follow(bob, b, a, false);
  assert.equal((await bob.state()).socialContacts[0].lastMessageAt, undefined);
  await assert.rejects(bob.act({ action: 'messages', code: a }), { code: 'friend_access_denied' });
  await assert.rejects(alice.act(send), { code: 'friend_access_denied' });
  const pending = await alice.act({ action: 'request', code: b, version: 0 });
  await bob.act({ action: 'respond', code: a, version: pending.relationship.version, decision: 'accept' });
  assert.deepEqual((await bob.act({ action: 'messages', code: a })).messages, [receipt.message]);
});

test('verified mutual followers own their DM reactions and share updates with the peer', async t => {
  const f = await fixture(t);
  const alice = f.desktop().client(), bob = f.desktop().client(), outsider = f.desktop().client();
  const a = (await login(alice, f.outbox, 'react-a@example.test', 'Alice')).profile.code;
  const b = (await login(bob, f.outbox, 'react-b@example.test', 'Bob')).profile.code;
  const c = (await login(outsider, f.outbox, 'react-c@example.test', 'Carol')).profile.code;
  for (const [client, actorCode, code] of [[alice, a, b], [bob, b, a], [alice, a, c], [outsider, c, a]]) {
    await client.act({ action: 'follow', actorCode, code, following: true });
  }
  const { message } = await alice.act({ action: 'send', code: b, text: '谁来回应？', clientId: randomUUID() });
  const reaction = { action: 'react', code: a, actorCode: b, messageId: message.id, emoji: '👍', clientId: randomUUID() };
  assert.equal((await f.raw('react', { ...reaction })).status, 401);
  await assert.rejects(bob.act({ ...reaction, actorCode: a }), { code: 'friend_state_changed' });
  await assert.rejects(outsider.act({ ...reaction, actorCode: c }), { code: 'friend_access_denied' });
  await assert.rejects(bob.act({ ...reaction, emoji: 'arbitrary' }), { code: 'invalid_input' });

  const revision = (await alice.state()).revision;
  const outsiderRevision = (await outsider.state()).revision;
  const watch = alice.act({ action: 'watch', revision });
  await bob.act(reaction);
  const updated = (await watch).revision;
  assert.ok(updated > revision);
  assert.equal((await outsider.state()).revision, outsiderRevision);
  const read = async () => (await alice.act({ action: 'messages', code: b })).messages[0].reactions;
  assert.deepEqual(await read(), [{ from: b, emoji: '👍' }]);
  await bob.act(reaction);
  assert.equal((await alice.state()).revision, updated);
  await assert.rejects(bob.act({ ...reaction, emoji: '❤️' }), { code: 'friend_state_changed' });
  f.advance(60_001);
  const started = await f.raw('auth-start', { email: 'react-a@example.test' });
  const verified = await f.raw('auth-verify', { challengeId: started.body.challengeId, code: f.outbox.get('react-a@example.test') });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.messageReactions, true);
  const browser = { Cookie: verified.cookie.split(';')[0] };
  assert.equal((await f.raw('react', { ...reaction, code: b, actorCode: a, clientId: randomUUID() }, browser)).status, 200);
  await bob.act({ ...reaction, emoji: '❤️', clientId: randomUUID() });
  await bob.act(reaction);
  assert.deepEqual(new Map((await read()).map(({ from, emoji }) => [from, emoji])), new Map([[a, '👍'], [b, '❤️']]));
  await bob.act({ ...reaction, emoji: null, clientId: randomUUID() });
  assert.deepEqual(await read(), [{ from: a, emoji: '👍' }]);
  await bob.act({ action: 'follow', actorCode: b, code: a, following: false });
  await assert.rejects(bob.act(reaction), { code: 'friend_access_denied' });
  await bob.act({ action: 'follow', actorCode: b, code: a, following: true });
  const db = new DatabaseSync(join(f.dataDir, 'friends.sqlite'));
  try {
    db.prepare('DELETE FROM messages WHERE id=?').run(message.id);
    assert.equal(db.prepare('SELECT count(*) AS count FROM friend_message_reactions WHERE message_id=?').get(message.id).count, 0);
  } finally { db.close(); }
  await assert.rejects(bob.act(reaction), { code: 'friend_access_denied' });
});

test('verified Friends group reactions follow message visibility and reach joined participants', async t => {
  const f = await fixture(t);
  const owner = f.desktop().client(), member = f.desktop().client(), late = f.desktop().client();
  const a = (await login(owner, f.outbox, 'group-react-owner@example.test', 'Owner')).profile.code;
  const b = (await login(member, f.outbox, 'group-react-member@example.test', 'Member')).profile.code;
  const c = (await login(late, f.outbox, 'group-react-late@example.test', 'Late')).profile.code;
  for (const [client, code] of [[member, b], [late, c]]) {
    const { relationship } = await owner.act({ action: 'request', code, version: 0 });
    await client.act({ action: 'respond', code: a, version: relationship.version, decision: 'accept' });
  }
  const { room: { id: groupId } } = await owner.act({ action: 'group-create', title: '群回应', people: [b, c], clientId: randomUUID() });
  const join = client => client.act({ action: 'group-answer', groupId, decision: 'join' });
  await join(member);
  const { message } = await owner.act({ action: 'group-send', groupId, text: '邀请期消息', clientId: randomUUID() });
  const reaction = { action: 'group-react', groupId, messageId: message.id, actorCode: b, emoji: '🎉', clientId: randomUUID() };
  await assert.rejects(late.act({ ...reaction, actorCode: c }), { code: 'group_access_denied' });
  const oldLateRevision = (await late.state()).revision;
  const revision = (await owner.state()).revision;
  const watch = owner.act({ action: 'watch', revision });
  await member.act(reaction);
  assert.ok((await watch).revision > revision);
  assert.equal((await late.state()).revision, oldLateRevision);
  const read = client => client.act({ action: 'group-view', groupId });
  assert.deepEqual((await read(owner)).messages[0].reactions, [{ from: b, emoji: '🎉' }]);

  const targetAgentId = randomUUID(), claim = randomBytes(32).toString('base64url');
  await owner.act({ action: 'group-agent-add', groupId, agentId: targetAgentId, name: 'Owner Agent' });
  await owner.act({ action: 'group-send', groupId, targetAgentId, text: '邀请期 Agent 请求', clientId: randomUUID() });
  const { jobs: [{ id: jobId }] } = await owner.act({ action: 'group-work' });
  await owner.act({ action: 'group-claim', jobId, claim });
  await join(late);
  const { replyId } = await owner.act({ action: 'group-finish', jobId, claim, text: '在第三位成员加入后完成', failed: false });
  assert.deepEqual((await read(late)).messages, []);
  await assert.rejects(late.act({ ...reaction, actorCode: c }), { code: 'group_access_denied' });
  await assert.rejects(late.act({ ...reaction, actorCode: c, messageId: replyId }), { code: 'group_access_denied' });
  const lateRevision = (await late.state()).revision;
  await member.act({ ...reaction, messageId: replyId, clientId: randomUUID() });
  assert.deepEqual((await read(owner)).messages.at(-1).reactions, [{ from: b, emoji: '🎉' }]);
  await member.act({ ...reaction, emoji: '❤️', clientId: randomUUID() });
  assert.equal((await late.state()).revision, lateRevision);
  await member.act({ ...reaction, emoji: null, clientId: randomUUID() });
  await member.act(reaction);
  assert.equal((await read(owner)).messages[0].reactions, undefined);
  await member.act({ action: 'group-answer', groupId, decision: 'leave' });
  await assert.rejects(member.act(reaction), { code: 'group_access_denied' });
});

test('an invitation shows explicitly featured Agent work and counts, with live presence reserved for friends', async t => {
  const f = await fixture(t);
  const owner = f.desktop().client(), friend = f.desktop().client();
  const a = (await login(owner, f.outbox, 'showcase-a@example.test', 'Alice')).profile.code;
  const b = (await login(friend, f.outbox, 'showcase-b@example.test', 'Bob')).profile.code;
  const featured = 'a'.repeat(64), privateId = 'b'.repeat(64);
  for (const [agentId, name] of [[featured, '路线搭子'], [privateId, '私人助理']]) {
    await owner.act({ action: 'profile-agent-visibility', agentId, name, visible: true });
  }
  const edited = { action: 'profile-update', actorCode: a, bio: '周末去徒步', presence: 'online',
    agents: [{ id: featured, description: '规划周末路线', sample: '从猫猫山徒步到观景台' }] };
  await owner.act(edited);
  const { link } = await owner.act({ action: 'invite', clientId: randomUUID() });
  const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get('invite');
  const preview = () => f.raw('preview', { token });
  const card = (await preview()).body.socialProfile;
  assert.deepEqual(card.agents, [{ name: '路线搭子', description: edited.agents[0].description, sample: edited.agents[0].sample }]);
  assert.equal(card.bio, edited.bio);
  assert.equal(card.presence, undefined);
  assert.equal(card.presenceExpiresInMs, undefined);
  assert.ok(!JSON.stringify(card).includes('私人助理'));
  assert.equal((await friend.act({ action: 'profile-view', code: a, actorCode: b })).socialProfile.presence, undefined);
  const { relationship } = await friend.act({ action: 'request', code: a, version: 0 });
  await owner.act({ action: 'respond', code: b, version: relationship.version, decision: 'accept' });
  await owner.state();
  const read = async () => (await friend.act({ action: 'profile-view', code: a, actorCode: b })).socialProfile;
  const online = await read();
  assert.equal(online.presence, 'online');
  assert.equal(online.presenceExpiresInMs, 45_000);
  f.advance(44_000);
  assert.equal((await read()).presenceExpiresInMs, 1000);
  f.advance(1000);
  const expired = await read();
  assert.equal(expired.presence, undefined);
  assert.equal(expired.presenceExpiresInMs, undefined);
  await owner.act({ ...edited, presence: 'busy' });
  assert.equal((await read()).presence, 'busy');
  await owner.act({ ...edited, presence: 'hidden' });
  const hidden = await read();
  assert.equal(hidden.presence, undefined);
  assert.equal(hidden.presenceExpiresInMs, undefined);
  await owner.act({ action: 'profile-agent-visibility', agentId: featured, visible: false });
  assert.deepEqual((await preview()).body.socialProfile.agents, []);
  await owner.act({ action: 'revoke', inviteId: link.id });
  assert.equal((await preview()).status, 404);
});

test('profile Agent cards are visible only to the owner and accepted verified friends', async t => {
  const f = await fixture(t);
  const owner = f.desktop().client(), friend = f.desktop().client(), stranger = f.desktop().client();
  const { profile } = await login(owner, f.outbox, 'card-owner@example.test');
  const peer = (await login(friend, f.outbox, 'card-friend@example.test')).profile;
  await login(stranger, f.outbox, 'card-stranger@example.test');
  const agentId = 'a'.repeat(64);
  assert.equal((await f.raw('profile-agents', { code: profile.code })).status, 401);
  assert.deepEqual((await owner.state()).profileAgents, []);
  assert.throws(() => owner.act({ action: 'profile-agent-visibility', agentId, name: '写作伙伴', visible: true, instructions: 'private' }), { code: 'invalid_input' });
  await owner.act({ action: 'profile-agent-visibility', agentId, name: '写作伙伴', visible: true });
  assert.deepEqual((await owner.state()).profileAgents, [{ id: agentId, name: '写作伙伴' }]);
  await assert.rejects(stranger.act({ action: 'profile-agents', code: profile.code }), { code: 'friend_access_denied' });
  const pending = await friend.act({ action: 'request', code: profile.code, version: 0 });
  await assert.rejects(friend.act({ action: 'profile-agents', code: profile.code }), { code: 'friend_access_denied' });
  const accepted = await owner.act({ action: 'respond', code: peer.code, version: pending.relationship.version, decision: 'accept' });
  assert.deepEqual(await friend.act({ action: 'profile-agents', code: profile.code }), { agents: [{ name: '写作伙伴' }] });
  assert.equal((await friend.act({ action: 'lookup', code: profile.code })).agents, undefined);
  const revision = (await friend.state()).revision;
  await owner.act({ action: 'profile-agent-visibility', agentId, visible: false });
  assert.deepEqual(await friend.act({ action: 'profile-agents', code: profile.code }), { agents: [] });
  assert.ok((await friend.state()).revision > revision);
  await owner.act({ action: 'profile-agent-visibility', agentId, name: '写作伙伴', visible: true });
  await owner.act({ action: 'respond', code: peer.code, version: accepted.relationship.version, decision: 'remove' });
  await assert.rejects(friend.act({ action: 'profile-agents', code: profile.code }), { code: 'friend_access_denied' });
});

test('verified browser and desktop sessions recover the same friend code, requests and messages', async t => {
  const f = await fixture(t, true);
  const a = f.desktop(), b = f.desktop();
  const aLegacy = await a.client().act({ action: 'register', clientId: randomUUID(), name: '原来的 A' });
  const bLegacy = await b.client().act({ action: 'register', clientId: randomUUID(), name: '原来的 B' });
  const pending = await a.client().act({ action: 'request', code: bLegacy.profile.code, version: 0 });
  await b.client().act({ action: 'respond', code: aLegacy.profile.code, version: pending.relationship.version, decision: 'accept' });
  await a.client().act({ action: 'send', code: bLegacy.profile.code, text: '现有聊天', clientId: randomUUID() });

  const { room } = await a.client().act({ action: 'group-create', title: '旧群', people: [bLegacy.profile.code], clientId: randomUUID() });
  await b.client().act({ action: 'group-answer', groupId: room.id, decision: 'join' });
  const agentId = randomUUID();
  await a.client().act({ action: 'group-agent-add', groupId: room.id, agentId, name: '现有 Codex' });
  await b.client().act({ action: 'group-send', groupId: room.id, targetAgentId: agentId, text: '现有任务', clientId: randomUUID() });

  await f.restart(true);
  const signedOut = await a.client().state();
  assert.deepEqual(signedOut.auth, { required: true, available: true, signedIn: false });
  assert.equal(signedOut.profile, null);
  await assert.rejects(a.client().act({ action: 'messages', code: bLegacy.profile.code }), { code: 'friend_login_required' });
  const linked = await login(a.client(), f.outbox, 'Person-A@example.test');
  assert.deepEqual(linked.profile, aLegacy.profile);
  assert.equal((await a.client().state()).relationships[0].state, 'accepted');
  assert.equal((await a.client().act({ action: 'group-work' })).jobs[0].agentId, agentId);

  f.advance(60_001);
  const started = await f.raw('auth-start', { email: 'person-a@example.test' });
  const verified = await f.raw('auth-verify', { challengeId: started.body.challengeId, code: f.outbox.get('person-a@example.test') });
  assert.equal(verified.status, 200);
  assert.match(verified.cookie, /HttpOnly; SameSite=Strict/);
  assert.equal(verified.body.sessionToken, undefined);
  assert.deepEqual(verified.body.profile, aLegacy.profile);
  const browser = { Cookie: verified.cookie.split(';')[0] };
  assert.equal((await f.raw('messages', { code: bLegacy.profile.code }, browser)).body.messages[0].text, '现有聊天');
  const credential = browser.Cookie.split('=')[1];
  assert.equal((await f.raw('group-work', {}, { Authorization: 'Bearer ' + credential })).status, 401);

  await a.client().act({ action: 'auth-logout' });
  assert.equal((await a.client().state()).profile, null);
  assert.equal((await f.raw(undefined, {}, browser)).body.profile.code, aLegacy.profile.code);
  const loggedOut = await f.raw('auth-logout', {}, browser);
  assert.match(loggedOut.cookie, /Max-Age=0/);
  assert.equal((await f.raw('messages', { code: bLegacy.profile.code }, browser)).status, 401);
});

test('verification codes are bound to the requesting login and expire or stop after repeated failures', async t => {
  const f = await fixture(t);
  const a = { Authorization: 'Bearer ' + randomBytes(32).toString('base64url') };
  const b = { Authorization: 'Bearer ' + randomBytes(32).toString('base64url') };
  const email = 'verify@example.test';
  const start = () => f.raw('auth-start', { email }, a);
  const initial = await start();
  assert.equal(initial.status, 200);
  assert.equal((await start()).status, 429);
  const code = f.outbox.get(email);
  const claim = { challengeId: initial.body.challengeId, code, name: '验证账号' };
  assert.equal((await f.raw('auth-verify', claim, b)).status, 422);
  const guess = code === '000000' ? '111111' : '000000';
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await f.raw('auth-verify', { ...claim, code: guess }, a)).status, 422);
  }
  assert.equal((await f.raw('auth-verify', claim, a)).status, 422);
  f.advance(60_001);
  const next = await start();
  const recovery = { challengeId: next.body.challengeId, code: f.outbox.get(email) };
  f.advance(600_001);
  assert.equal((await f.raw('auth-verify', recovery, a)).status, 422);
  assert.equal((await f.raw('register', { name: '绕过登录', clientId: randomUUID() }, a)).status, 401);
});

test('two desktop sessions on the same account cannot claim or remove each other’s Codex', async t => {
  const f = await fixture(t);
  const a = f.desktop().client(), otherMac = f.desktop().client(), b = f.desktop().client();
  const aState = await login(a, f.outbox, 'alice@example.test', 'Alice');
  const bState = await login(b, f.outbox, 'bob@example.test', 'Bob');
  f.advance(60_001);
  assert.deepEqual((await login(otherMac, f.outbox, 'alice@example.test')).profile, aState.profile);
  const pending = await a.act({ action: 'request', code: bState.profile.code, version: 0 });
  await b.act({ action: 'respond', code: aState.profile.code, version: pending.relationship.version, decision: 'accept' });
  const { room } = await a.act({ action: 'group-create', title: '两台设备', people: [bState.profile.code], clientId: randomUUID() });
  await b.act({ action: 'group-answer', groupId: room.id, decision: 'join' });
  const agentId = randomUUID();
  await a.act({ action: 'group-agent-add', groupId: room.id, agentId, name: 'Alice 的 Codex' });
  await b.act({ action: 'group-send', groupId: room.id, targetAgentId: agentId, text: '你好', clientId: randomUUID() });
  assert.equal((await otherMac.act({ action: 'group-work' })).jobs.length, 0);
  const [job] = (await a.act({ action: 'group-work' })).jobs;
  const claim = randomBytes(32).toString('base64url');
  await assert.rejects(otherMac.act({ action: 'group-claim', jobId: job.id, claim }), { status: 403 });
  await assert.rejects(otherMac.act({ action: 'group-agent-remove', groupId: room.id, agentId }), { status: 403 });
  assert.equal((await a.act({ action: 'group-claim', jobId: job.id, claim })).context.request, '你好');
});

test('source Agent sharing pins verified recipients, the Agent, and its authorizing device', async t => {
  const f = await fixture(t);
  const source = f.desktop().client(), bob = f.desktop().client(), late = f.desktop().client(), otherMac = f.desktop().client();
  const codes = await Promise.all([[source, 'source'], [bob, 'bob'], [late, 'late']].map(async ([client, name]) =>
    (await login(client, f.outbox, `${name}@example.test`, name)).profile.code));
  const [owner, recipient, notYetJoined] = codes;
  for (const [client, code] of [[bob, recipient], [late, notYetJoined]]) {
    const { relationship } = await source.act({ action: 'request', code, version: 0 });
    await client.act({ action: 'respond', code: owner, version: relationship.version, decision: 'accept' });
  }
  f.advance(60_001);
  assert.equal((await login(otherMac, f.outbox, 'source@example.test')).profile.code, owner);
  const { room: { id: groupId } } = await source.act({ action: 'group-create', title: 'Source share', people: [recipient, notYetJoined], clientId: randomUUID() });
  const agentId = randomUUID();
  const add = { action: 'group-agent-add', groupId, agentId, name: 'Source Agent', access: 'source', recipients: [recipient] };
  assert.equal((await source.act({ action: 'group-view', groupId })).shareRecipients, null);
  await assert.rejects(source.act(add), { status: 409 });
  await bob.act({ action: 'group-answer', groupId, decision: 'join' });
  assert.deepEqual((await source.act({ action: 'group-view', groupId })).shareRecipients, [recipient]);
  await assert.rejects(source.act({ ...add, recipients: [recipient, notYetJoined] }), { status: 409 });

  const legacyId = randomUUID();
  await source.act({ action: 'group-agent-add', groupId, agentId: legacyId, name: add.name });
  await assert.rejects(source.act({ ...add, agentId: legacyId }), { status: 409 });
  const accepted = { agentId, access: 'source', recipients: [recipient] };
  assert.deepEqual(await source.act(add), accepted);
  assert.deepEqual(await source.act(add), accepted);
  await assert.rejects(otherMac.act(add), { status: 403 });
  assert.equal((await bob.act({ action: 'group-view', groupId })).agents.find(agent => agent.id === agentId).canCall, true);

  const send = (client, text = 'Share request') => client.act({ action: 'group-send', groupId, text, targetAgentId: agentId, clientId: randomUUID() });
  await send(bob);
  assert.deepEqual((await otherMac.act({ action: 'group-work' })).jobs, []);
  const [job] = (await source.act({ action: 'group-work' })).jobs;
  assert.deepEqual(job, { id: job.id, groupId, agentId, access: 'source' });
  const claim = { action: 'group-claim', jobId: job.id, claim: randomBytes(32).toString('base64url') };
  await assert.rejects(otherMac.act(claim), { status: 403 });
  const { context } = await source.act(claim);
  assert.equal(context.access, 'source');
  assert.equal(context.requester, recipient);
  assert.deepEqual(context.recipients, [recipient]);
  assert.deepEqual(context.audience, [recipient]);
  await bob.act({ action: 'group-send', groupId, targetAgentId: legacyId, text: 'Legacy request', clientId: randomUUID() });
  const [legacyJob] = (await source.act({ action: 'group-work' })).jobs;
  const legacyClaim = { ...claim, jobId: legacyJob.id };
  await source.act(legacyClaim);
  f.advance(100_000);
  assert.deepEqual((await source.act(claim)).context, context);
  await source.act(legacyClaim);
  f.advance(100_000);
  await assert.rejects(source.act({ ...legacyClaim, action: 'group-finish', text: 'Legacy lease expired', failed: false }), { status: 409 });
  await source.act({ ...claim, action: 'group-finish', text: 'First reply', failed: false });

  const aged = await send(bob, 'Source approval cannot wait forever');
  const [agedJob] = (await source.act({ action: 'group-work' })).jobs;
  const agedClaim = { ...claim, jobId: agedJob.id };
  await source.act(agedClaim);
  // Move the creation time back while leaving the current claim fresh.
  const db = new DatabaseSync(join(f.dataDir, 'friends.sqlite'));
  try {
    const adjustment = 24 * 60 * 60 * 1000 - 1000;
    db.prepare('UPDATE friend_group_jobs SET created_at=created_at-? WHERE id=?').run(adjustment, agedJob.id);
    db.prepare('UPDATE friend_group_messages SET created_at=created_at-? WHERE id=?').run(adjustment, aged.message.id);
  } finally { db.close(); }
  await source.act(agedClaim);
  f.advance(1001);
  await assert.rejects(source.act(agedClaim), { status: 409 });
  await assert.rejects(source.act({ ...agedClaim, action: 'group-finish', text: 'Lifetime expired', failed: false }), { status: 409 });
  assert.equal((await bob.act({ action: 'group-view', groupId })).messages.find(message => message.id === aged.message.id).jobState, 'failed');

  await send(bob, 'In flight');
  const [inFlight] = (await source.act({ action: 'group-work' })).jobs;
  const second = { ...claim, jobId: inFlight.id };
  await source.act(second);
  await send(bob, 'Still queued');
  await late.act({ action: 'group-answer', groupId, decision: 'join' });
  assert.equal((await source.act({ action: 'group-view', groupId })).agents.find(agent => agent.id === agentId).canCall, false);
  const lateView = await late.act({ action: 'group-view', groupId });
  assert.equal(lateView.agents.some(agent => agent.id === agentId), false);
  assert.deepEqual(lateView.messages, []);
  await assert.rejects(send(late), { status: 403 });
  await assert.rejects(send(bob), { status: 403 });
  assert.deepEqual((await source.act({ action: 'group-work' })).jobs, []);
  await assert.rejects(source.act(second), { status: 403 });
  await assert.rejects(source.act({ ...second, action: 'group-finish', text: 'Must stay private', failed: false }), { status: 409 });
  assert.equal((await late.act({ action: 'group-view', groupId })).messages.length, 0);

  await late.act({ action: 'group-answer', groupId, decision: 'leave' });
  await send(bob, 'Requester leaves afterward');
  const [departing] = (await source.act({ action: 'group-work' })).jobs;
  const third = { ...claim, jobId: departing.id };
  await source.act(third);
  await bob.act({ action: 'group-answer', groupId, decision: 'leave' });
  await assert.rejects(source.act(third), { status: 403 });
  await assert.rejects(source.act({ ...third, action: 'group-finish', text: 'Requester left', failed: false }), { status: 409 });
});

test('an unverified room member cannot receive a source Agent grant', async t => {
  const f = await fixture(t, true);
  const source = f.desktop(), recipient = f.desktop();
  const recipientCode = (await recipient.client().act({ action: 'register', name: 'Legacy recipient', clientId: randomUUID() })).profile.code;
  const owner = (await source.client().act({ action: 'register', name: 'Source', clientId: randomUUID() })).profile.code;
  const { relationship } = await source.client().act({ action: 'request', code: recipientCode, version: 0 });
  await recipient.client().act({ action: 'respond', code: owner, version: relationship.version, decision: 'accept' });
  const { room: { id: groupId } } = await source.client().act({ action: 'group-create', title: 'Legacy room', people: [recipientCode], clientId: randomUUID() });
  await recipient.client().act({ action: 'group-answer', groupId, decision: 'join' });
  const add = { action: 'group-agent-add', groupId, agentId: randomUUID(), name: 'Source Agent', access: 'source', recipients: [recipientCode] };
  await assert.rejects(source.client().act(add), { status: 401 });
  await f.restart(true);
  await login(source.client(), f.outbox, 'verified-source@example.test');
  assert.equal((await source.client().act({ action: 'group-view', groupId })).shareRecipients, null);
  await assert.rejects(source.client().act(add), { status: 409 });
  const revision = (await source.client().state()).revision;
  await login(recipient.client(), f.outbox, 'verified-recipient@example.test');
  assert.ok((await source.client().state()).revision > revision);
  assert.deepEqual((await source.client().act({ action: 'group-view', groupId })).shareRecipients, [recipientCode]);
  assert.equal((await source.client().act(add)).access, 'source');
});

test('turning off mail delivery keeps existing sessions and the sign-in requirement', async t => {
  const f = await fixture(t);
  const a = f.desktop();
  const original = await login(a.client(), f.outbox, 'test@example.test');
  await f.restart(false);
  const state = await a.client().state();
  assert.deepEqual(state.auth, { required: true, available: false, signedIn: true });
  assert.deepEqual(state.profile, original.profile);
  assert.equal((await f.raw('auth-start', { email: 'test@example.test' })).status, 503);
  assert.equal((await f.raw('register', { name: '不同账号', clientId: randomUUID() })).status, 401);
});

test('the first valid code signs a browser into the existing account and preserves its unlinked card', async t => {
  const f = await fixture(t, true);
  const owner = f.desktop();
  const primary = await owner.client().act({ action: 'register', name: '桌面名片', clientId: randomUUID() });
  const oldBrowser = await f.raw('register', { name: '网页旧名片', clientId: randomUUID() });
  const legacyCookie = oldBrowser.cookie.split(';')[0];
  const legacy = { Cookie: legacyCookie };
  await f.restart(true);
  await login(owner.client(), f.outbox, 'owner@example.test');
  f.advance(60_001);

  const challenge = await f.raw('auth-start', { email: 'owner@example.test' }, legacy);
  const verify = { challengeId: challenge.body.challengeId, code: f.outbox.get('owner@example.test'), name: '新输入的昵称' };
  const loginResult = await f.raw('auth-verify', verify, legacy);
  assert.equal(loginResult.status, 200);
  assert.deepEqual(loginResult.body.profile, primary.profile);
  const signedIn = { Cookie: legacyCookie + '; ' + loginResult.cookie.split(';')[0] };
  assert.deepEqual((await f.raw(null, {}, signedIn)).body.profile, primary.profile);
  assert.equal((await f.raw('auth-verify', verify, legacy)).body.error.code, 'friend_login_invalid_code');
  assert.match((await f.raw('auth-logout', {}, signedIn)).cookie, /^agentroom_account=;/);

  const second = await f.raw('auth-start', { email: 'browser@example.test' }, legacy);
  const recovered = await f.raw('auth-verify', { challengeId: second.body.challengeId, code: f.outbox.get('browser@example.test') }, legacy);
  assert.deepEqual(recovered.body.profile, oldBrowser.body.profile);
});

test('desktop restores the existing account session and can still verify its unlinked card afterwards', async t => {
  const f = await fixture(t, true);
  const desktop = f.desktop();
  const legacy = await desktop.client().act({ action: 'register', name: '本机旧名片', clientId: randomUUID() });
  await f.restart(true);
  const email = 'existing@example.test';
  const existing = await login(f.desktop().client(), f.outbox, email, '已有账号');
  f.advance(60_001);

  const signedIn = await login(desktop.client(), f.outbox, email);
  assert.deepEqual(signedIn.profile, existing.profile);
  const reopened = desktop.client();
  assert.deepEqual((await reopened.state()).profile, existing.profile);
  await reopened.act({ action: 'auth-logout' });

  const recovered = await login(desktop.client(), f.outbox, 'legacy@example.test');
  assert.deepEqual(recovered.profile, legacy.profile);
});

test('a POST waiting for its body must authenticate after logout', async t => {
  const f = await fixture(t);
  const bootstrap = { Authorization: 'Bearer ' + randomBytes(32).toString('base64url') };
  const email = 'slow-request@example.test';
  const started = await f.raw('auth-start', { email }, bootstrap);
  const verified = await f.raw('auth-verify', { challengeId: started.body.challengeId, code: f.outbox.get(email) }, bootstrap);
  const session = { Authorization: 'Bearer ' + verified.body.sessionToken };
  let pendingRequest;
  const result = new Promise((resolve, reject) => {
    pendingRequest = request(f.origin + '/api/friends', {
      method: 'POST', headers: { ...session, 'Content-Type': 'application/json' },
    }, response => { response.resume(); resolve(response.statusCode); });
    pendingRequest.once('error', reject);
  });
  try {
    pendingRequest.write('{"action":');
    assert.equal((await f.raw('auth-logout', {}, session)).status, 200);
    pendingRequest.end('"group-work"}');
    assert.equal(await result, 401);
  } finally { pendingRequest.destroy(); }
});

test('a verified source Mac can recover legacy ownership if the first login response was lost', async t => {
  const f = await fixture(t, true);
  const device = { Authorization: 'Bearer ' + randomBytes(32).toString('base64url') };
  const original = await f.raw('register', { name: '源设备旧账号', clientId: randomUUID() }, device);
  await f.restart(true);
  const email = 'recovered@example.test';
  const verifyEmail = async () => {
    const started = await f.raw('auth-start', { email }, device);
    return f.raw('auth-verify', { challengeId: started.body.challengeId, code: f.outbox.get(email) }, device);
  };
  const first = await verifyEmail();
  assert.deepEqual(first.body.profile, original.body.profile);
  assert.equal(first.body.legacyLinked, true);
  f.advance(60_001);
  const retry = await verifyEmail();
  assert.deepEqual(retry.body.profile, original.body.profile);
  assert.equal(retry.body.legacyLinked, true);
});


test('an inbox decision bound to another profile leaves the pending friendship intact', async t => {
  const f = await fixture(t, true);
  const alice = f.desktop().client(), bob = f.desktop().client();
  const first = await alice.act({ action: 'register', clientId: randomUUID(), name: 'Alice' });
  const second = await bob.act({ action: 'register', clientId: randomUUID(), name: 'Bob' });
  const pending = await alice.act({ action: 'request', code: second.profile.code, version: 0 });
  const command = { action: 'respond', code: first.profile.code, version: pending.relationship.version, decision: 'accept' };
  await assert.rejects(bob.actForProfile(command, first.profile.code), { code: 'friend_login_changed' });
  assert.equal((await bob.state()).relationships[0].state, 'pending');
  const accepted = await bob.actForProfile(command, second.profile.code);
  assert.equal(accepted.relationship.state, 'accepted');
});

test('verified desktop friend decisions use one write and no account snapshot', async t => {
  const f = await fixture(t);
  const alice = f.desktop().client();
  const bob = f.desktop().client();
  const a = await login(alice, f.outbox, 'alice@example.test', 'Alice');
  const b = await login(bob, f.outbox, 'bob@example.test', 'Bob');
  const { relationship } = await alice.act({ action: 'request', code: b.profile.code, version: 0 });
  const command = { action: 'respond', code: a.profile.code, version: relationship.version, decision: 'accept' };

  const requests = [];
  const send = bob.fetch;
  bob.fetch = (url, options) => {
    requests.push({ method: options.method, body: options.body && JSON.parse(options.body) });
    return send(url, options);
  };
  await assert.rejects(bob.actForProfile(command, a.profile.code), { code: 'friend_login_changed' });
  await assert.rejects(bob.actForProfile({ ...command, actorCode: a.profile.code }, b.profile.code), { code: 'friend_login_changed' });
  assert.deepEqual(requests, []);
  const result = await bob.actForProfile(command, b.profile.code);
  assert.equal(result.relationship.state, 'accepted');
  assert.deepEqual(requests, [{ method: 'POST', body: command }]);
});

test('email discovery requires explicit opt-in and returns only an exact public identity and friendship', async t => {
  const f = await fixture(t);
  const alice = f.desktop().client();
  const bob = f.desktop().client();
  const email = 'bob+room@example.test';
  const a = await login(alice, f.outbox, 'alice@example.test', 'Alice');
  const b = await login(bob, f.outbox, email, 'Bob');
  const search = (client, value) => client.act({ action: 'lookup-email', email: value, actorCode: client.session.profileCode });
  const set = enabled => bob.act({ action: 'set-email-discovery', enabled, actorCode: b.profile.code });

  assert.equal(a.emailDiscovery, false);
  assert.equal(b.emailDiscovery, false);
  assert.equal((await bob.state()).emailDiscovery, false);
  assert.deepEqual(await search(alice, email), { person: null });
  await assert.rejects(set('true'), { status: 400 });

  assert.deepEqual(await set(true), { emailDiscovery: true });
  assert.equal((await bob.state()).emailDiscovery, true);
  assert.equal((await alice.state()).emailDiscovery, false);
  assert.deepEqual(await search(bob, email), { person: null });
  assert.deepEqual(await search(alice, 'bob@example.test'), { person: null });
  await assert.rejects(search(alice, 'bob+room'), { status: 400 });
  const match = await search(alice, '  BOB+ROOM@EXAMPLE.TEST  ');
  assert.deepEqual(match, { person: { code: b.profile.code, name: 'Bob' }, relationship: null });
  const { relationship } = await alice.act({ action: 'request', code: match.person.code, version: match.relationship?.version ?? 0 });
  assert.equal(relationship.state, 'pending');
  assert.deepEqual(await search(alice, email), { person: match.person, relationship });

  assert.deepEqual(await set(false), { emailDiscovery: false });
  assert.deepEqual(await search(alice, email), { person: null });
});

test('email discovery filters blocked relationships without disclosing the block', async t => {
  const f = await fixture(t);
  const alice = f.desktop().client();
  const bob = f.desktop().client();
  const email = 'blocked-bob@example.test';
  const { profile: viewer } = await login(alice, f.outbox, 'blocked-alice@example.test');
  const { profile } = await login(bob, f.outbox, email);
  await bob.act({ action: 'set-email-discovery', enabled: true, actorCode: profile.code });
  await alice.act({ action: 'request', code: profile.code, version: 0 });
  const db = new DatabaseSync(join(f.dataDir, 'friends.sqlite'));
  try {
    db.exec("UPDATE relationships SET state='blocked'");
  } finally {
    db.close();
  }
  assert.deepEqual(await alice.act({ action: 'lookup-email', email, actorCode: viewer.code }), { person: null });
});

test('anonymous and legacy profiles cannot use verified email discovery', async t => {
  const f = await fixture(t, true);
  const legacy = f.desktop().client();
  await legacy.act({ action: 'register', name: 'Legacy', clientId: randomUUID() });
  assert.equal((await legacy.state()).emailDiscovery, undefined);
  assert.equal((await f.raw()).body.emailDiscovery, undefined);
  assert.equal((await f.raw('lookup-email', { email: 'bob@example.test' })).status, 401);
  assert.equal((await f.raw('set-email-discovery', { enabled: true })).status, 401);
  await assert.rejects(legacy.act({ action: 'lookup-email', email: 'bob@example.test' }), { status: 401 });
  await assert.rejects(legacy.act({ action: 'set-email-discovery', enabled: true }), { status: 401 });
});

test('verified accounts created before email discovery default to private and retain their choice across restarts', async t => {
  const f = await fixture(t);
  const owner = f.desktop();
  const email = 'old-account@example.test';
  const original = await login(owner.client(), f.outbox, email);
  const db = new DatabaseSync(join(f.dataDir, 'friends.sqlite'));
  try {
    db.exec('DROP TABLE IF EXISTS friend_email_discovery');
  } finally {
    db.close();
  }
  await f.restart(true);
  const state = await owner.client().state();
  assert.deepEqual(state.profile, original.profile);
  assert.equal(state.emailDiscovery, false);

  await owner.client().act({ action: 'set-email-discovery', enabled: true, actorCode: original.profile.code });
  await f.restart(true);
  await owner.client().act({ action: 'auth-logout' });
  f.advance(60_001);
  const browser = await f.raw('auth-start', { email });
  const verified = await f.raw('auth-verify', { challengeId: browser.body.challengeId, code: f.outbox.get(email) });
  assert.equal(verified.status, 200);
  assert.deepEqual(verified.body.profile, original.profile);
  assert.equal(verified.body.emailDiscovery, true);
  assert.equal((await f.raw(undefined, {}, { Cookie: verified.cookie.split(';')[0] })).body.emailDiscovery, true);
});

test('email discovery limits repeated lookups across sessions for the same account', async t => {
  const f = await fixture(t);
  const a = f.desktop().client();
  const b = f.desktop().client();
  const email = 'rate-limit@example.test';
  await login(a, f.outbox, email);
  f.advance(60_001);
  await login(b, f.outbox, email);
  const search = client => client.act({ action: 'lookup-email', email: 'missing@example.test', actorCode: client.session.profileCode });
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.deepEqual(await search(attempt % 2 ? a : b), { person: null });
  }
  await assert.rejects(search(a), { status: 429 });
  await assert.rejects(search(b), { status: 429 });
});

test('email discovery limits lookups across accounts on a single ingress IP', async t => {
  const f = await fixture(t);
  const clients = [];
  for (const identifier of ['one', 'two', 'three', 'four']) {
    const client = f.desktop().client();
    await login(client, f.outbox, `ingress-${identifier}@example.test`);
    clients.push(client);
  }
  const search = client => client.act({ action: 'lookup-email', email: 'missing@example.test', actorCode: client.session.profileCode });
  for (const client of clients.slice(0, 3)) {
    for (let attempt = 0; attempt < 10; attempt++) {
      assert.deepEqual(await search(client), { person: null });
    }
  }
  await assert.rejects(search(clients[3]), { status: 429 });
});

test('the desktop client drops an email result from an ended session before delivering it to the renderer', async t => {
  const f = await fixture(t);
  const old = f.desktop();
  const { promise: responded, resolve: didRespond } = Promise.withResolvers();
  const { promise: deliver, resolve: release } = Promise.withResolvers();
  const client = old.client(async (url, options) => {
    const response = await fetch(url, options);
    if (options.body && JSON.parse(options.body).action === 'lookup-email') {
      didRespond(response.status);
      await deliver;
    }
    return response;
  });
  const { profile } = await login(client, f.outbox, 'previous@example.test');
  const pending = client.act({ action: 'lookup-email', email: 'missing@example.test', actorCode: profile.code });
  const completion = assert.rejects(pending, { code: 'friend_login_changed' });
  try {
    assert.equal(await responded, 200);
    await client.act({ action: 'auth-logout' });
    const next = await login(client, f.outbox, 'next@example.test');
    assert.equal(next.emailDiscovery, false);
  } finally {
    release();
    await completion;
  }
});

test('the desktop client drops a read position from an ended session', async t => {
  const f = await fixture(t);
  const { promise: responded, resolve: didRespond } = Promise.withResolvers();
  const { promise: deliver, resolve: release } = Promise.withResolvers();
  const client = f.desktop().client(async (url, options) => {
    const response = await fetch(url, options);
    if (options.body && JSON.parse(options.body).action === 'read-position') {
      didRespond(response.status);
      await deliver;
    }
    return response;
  });
  const peer = f.desktop().client();
  const { profile } = await login(client, f.outbox, 'previous-reader@example.test');
  const { profile: sender } = await login(peer, f.outbox, 'read-position-peer@example.test');
  const { relationship } = await peer.act({ action: 'request', code: profile.code, version: 0 });
  await client.act({ action: 'respond', code: sender.code, version: relationship.version, decision: 'accept' });
  const { message } = await peer.act({ action: 'send', code: profile.code, text: 'First', clientId: randomUUID() });
  const pending = client.act({ action: 'read-position', actorCode: profile.code, code: sender.code, messageId: message.id });
  const completion = assert.rejects(pending, { code: 'friend_login_changed' });
  try {
    assert.equal(await responded, 200);
    await client.act({ action: 'auth-logout' });
    await login(client, f.outbox, 'next-reader@example.test');
  } finally {
    release();
    await completion;
  }
});

test('a stale browser tab cannot look up friends, change privacy or sign out for the current cookie', async t => {
  const f = await fixture(t);
  const browserLogin = async (email, name) => {
    const start = await f.raw('auth-start', { email });
    const verified = await f.raw('auth-verify', { challengeId: start.body.challengeId, code: f.outbox.get(email), name });
    assert.equal(verified.status, 200);
    return { profile: verified.body.profile, headers: { Cookie: verified.cookie.split(';')[0] } };
  };
  const first = await browserLogin('tab-old@example.test', 'Old profile');
  const second = await browserLogin('tab-new@example.test', 'New profile');
  const actorCode = first.profile.code;
  for (const [action, fields] of [
    ['set-email-discovery', { enabled: true }],
    ['lookup-email', { email: 'tab-old@example.test' }],
    ['request', { code: first.profile.code, version: 0 }],
    ['invite', { clientId: randomUUID() }],
    ['auth-logout', {}],
  ]) {
    const result = await f.raw(action, { ...fields, actorCode }, second.headers);
    assert.equal(result.status, 409, action);
    assert.equal(result.body.error.code, 'friend_login_changed', action);
  }
  const state = await f.raw(undefined, {}, second.headers);
  assert.equal(state.body.auth.signedIn, true);
  assert.equal(state.body.emailDiscovery, false);
  assert.deepEqual(state.body.relationships, []);
  assert.equal(state.body.invitation, null);
  for (const [action, fields] of [
    ['set-email-discovery', { enabled: true }],
    ['lookup-email', { email: 'tab-old@example.test' }],
  ]) {
    assert.equal((await f.raw(action, fields, second.headers)).body.error.code, 'friend_login_changed');
  }
});

test('the desktop rejects a deferred logout after a different account signs in', async t => {
  const f = await fixture(t);
  const { promise: responded, resolve: didRespond } = Promise.withResolvers();
  const { promise: deliver, resolve: release } = Promise.withResolvers();
  const client = f.desktop().client(async (url, options) => {
    const response = await fetch(url, options);
    if (options.body && JSON.parse(options.body).action === 'auth-logout') {
      didRespond(response.status);
      await deliver;
    }
    return response;
  });
  await login(client, f.outbox, 'ending-session@example.test');
  const pending = client.act({ action: 'auth-logout' });
  const completion = assert.rejects(pending, { code: 'friend_login_changed' });
  try {
    assert.equal(await responded, 200);
    const next = await login(client, f.outbox, 'replacement-session@example.test');
    assert.deepEqual((await client.state()).profile, next.profile);
    release();
    await completion;
    assert.deepEqual((await client.state()).profile, next.profile);
  } finally {
    release();
    await completion;
  }
});

test('a scoped action rejects its previous account error after a new login', async t => {
  const f = await fixture(t);
  const { promise: started, resolve: start } = Promise.withResolvers();
  const { promise: deliver, resolve: release } = Promise.withResolvers();
  const client = f.desktop().client(async (url, options) => {
    if (options.body && JSON.parse(options.body).action === 'invite') {
      start();
      await deliver;
      return Response.json({ error: { code: 'friend_login_required' } }, { status: 401 });
    }
    return fetch(url, options);
  });
  const former = await login(client, f.outbox, 'former-directory-actor@example.test');
  const pending = client.actForProfile({ action: 'invite', clientId: randomUUID() }, former.profile.code);
  const completion = assert.rejects(pending, { code: 'friend_login_changed' });
  try {
    await started;
    const current = await login(client, f.outbox, 'current-directory-actor@example.test');
    release();
    await completion;
    assert.deepEqual((await client.state()).profile, current.profile);
  } finally { release(); }
});
