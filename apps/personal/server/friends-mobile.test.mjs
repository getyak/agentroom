import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { digest } from './store.mjs';

const sourceOrigin = 'https://workspace.example';
const sourceId = 'sample-source';
const appleServerRetryMinimum = 15 * 60_000;
const randomToken = () => randomBytes(32).toString('base64url');

async function fixture(t, push = null) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agentroom-friends-mobile-'));
  const codes = new Map();
  const notices = [];
  let clock = Date.now();
  const start = () => openFriendsService({
    dataDir, iosAppId: 'TESTTEAM12.com.getyak.agentroom.ios', clock: () => clock, sendCode: (email, code) => { codes.set(email, code); },
    sendPush: async (token, payload, collapseId) => {
      notices.push({ token, payload, collapseId });
      return push ? push(notices.length, payload) : 200;
    },
  });
  let service = await start();
  t.after(async () => { await service.close(); await rm(dataDir, { recursive: true, force: true }); });

  async function call(action, token, values = {}, { cookie, origin = service.origin } = {}) {
    const response = await fetch(service.origin + '/api/friends', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(origin && { Origin: origin }),
        ...(cookie && { Cookie: cookie }),
        ...(token && { Authorization: 'Bearer ' + token }) },
      body: JSON.stringify({ action, ...values }),
    });
    const accountCookie = response.headers.getSetCookie()[0]?.split(';')[0];
    return { status: response.status, ...(await response.json()), ...(accountCookie && { cookie: accountCookie }) };
  }

  async function login(name, browser = false) {
    const proof = browser ? null : randomToken();
    const email = name + '@example.test';
    const { challengeId } = await call('auth-start', proof, { email });
    const result = await call('auth-verify', proof, { challengeId, code: codes.get(email), name });
    assert.equal(result.status, 200);
    return { token: result.sessionToken, code: result.profile.code, cookie: result.cookie };
  }

  async function restart() {
    await service.close();
    service = await start();
  }

  return { call, login, notices, restart, databasePath: join(dataDir, 'friends.sqlite'),
    origin: () => service.origin, now: () => clock, addTime: ms => { clock += ms; } };
}

async function joinedGroup(call, sender, recipient) {
  assert.equal((await call('request', sender.token, { code: recipient.code, version: 0 })).status, 200);
  assert.equal((await call('respond', recipient.token, { code: sender.code, version: 1, decision: 'accept' })).status, 200);
  const { room } = await call('group-create', sender.token, {
    title: 'Friends group', people: [recipient.code], clientId: randomUUID(),
  });
  assert.equal((await call('group-answer', recipient.token, { groupId: room.id, decision: 'join' })).status, 200);
  return room.id;
}

test('associated domains open contact cards alongside invitations and Agent cards', async t => {
  const { origin } = await fixture(t);
  const response = await fetch(origin() + '/.well-known/apple-app-site-association');
  assert.equal(response.status, 200);
  const { applinks } = await response.json();
  assert.deepEqual(applinks.details[0].components, ['invite', 'card', 'contact'].map(field => ({
    '/': '/friends', '#': field + '=*',
  })));
});

test('mobile proof is usable only to verify the named source and ends at logout or expiry', async t => {
  const { call, login, addTime } = await fixture(t);
  const user = await login('owner');
  assert.equal((await call('mobile-proof', null, { sourceOrigin })).status, 401);
  const { proof } = await call('mobile-proof', user.token, { sourceOrigin });
  assert.match(proof, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await call('mobile-proof-check', proof, { sourceOrigin })).profile.code, user.code);
  assert.equal((await call('mobile-proof-check', proof, { sourceOrigin: 'https://another.example' })).status, 401);
  assert.equal((await call('mobile-source-list', proof)).status, 401);
  addTime(60_001);
  assert.equal((await call('mobile-proof-check', proof, { sourceOrigin })).status, 401);
  const next = await call('mobile-proof', user.token, { sourceOrigin });
  await call('auth-logout', user.token);
  assert.equal((await call('mobile-proof-check', next.proof, { sourceOrigin })).status, 401);
});

test('the private mobile directory is scoped to the same account and pins source origin', async t => {
  const { call, login } = await fixture(t);
  const owner = await login('owner'), other = await login('other');
  const snapshot = { sourceId, sourceOrigin, sourceName: 'My Mac', agents: [
    { id: 'roo', name: 'Roo', description: 'Private directory entry', status: 'available' },
  ] };
  assert.equal((await call('mobile-source-publish', owner.token, snapshot)).status, 200);
  assert.deepEqual((await call('mobile-source-list', owner.token)).sources[0].agents, snapshot.agents);
  assert.deepEqual((await call('mobile-source-list', other.token)).sources, []);
  assert.equal((await call('mobile-source-publish', owner.token, { ...snapshot, sourceOrigin: 'https://different.example' })).status, 409);
  assert.equal((await call('mobile-source-publish', owner.token, {
    ...snapshot, agents: [{ ...snapshot.agents[0], credential: 'not-a-directory-field' }],
  })).status, 400);
  assert.equal((await call('mobile-source-remove', other.token, { sourceId })).status, 200);
  assert.equal((await call('mobile-source-list', owner.token)).sources.length, 1);
  assert.equal((await call('mobile-source-remove', owner.token, { sourceId })).status, 200);
  assert.deepEqual((await call('mobile-source-list', owner.token)).sources, []);
});

test('repeated publication of a source uses the original workspace device', async t => {
  const { call, login, addTime } = await fixture(t);
  const source = await login('owner');
  addTime(61_000);
  const otherDevice = await login('owner');
  assert.equal(otherDevice.code, source.code);
  const published = { sourceId, sourceOrigin, sourceName: 'My Mac', agents: [] };
  assert.equal((await call('mobile-source-publish', source.token, published)).status, 200);
  assert.equal((await call('mobile-source-publish', otherDevice.token, { ...published, sourceName: 'Other Mac' })).status, 409);
  assert.equal((await call('mobile-source-publish', source.token, { ...published, sourceName: 'Renamed Mac' })).status, 200);
  const { sources } = await call('owned-agent-sources', otherDevice.token, { actorCode: source.code });
  assert.equal(sources[0].name, 'Renamed Mac');
  assert.equal(Object.hasOwn(sources[0], 'publisherDevice'), false);
});

const portraitAppearance = { color: 'violet', icon: 'auto', avatar: {
  version: 1, style: 'bottts', seed: 'synthetic-portrait', palette: 'violet', eyes: 'happy',
  mouth: 'smile01', top: 'antenna', motion: false,
} };

test('workspace avatar metadata and native portraits are scoped to the owning account', async t => {
  const { call, login } = await fixture(t);
  const owner = await login('avatar-owner'), outsider = await login('avatar-outsider');
  const agentId = 'agent-with-avatar';
  const agent = { id: agentId, name: 'Illustrated Agent', description: '', status: 'ready', appearance: portraitAppearance };
  assert.equal((await call('mobile-source-publish', owner.token, { sourceId, sourceOrigin, sourceName: 'Private Mac', agents: [agent] })).status, 200);
  assert.deepEqual((await call('mobile-source-list', owner.token)).sources[0].agents[0].appearance, portraitAppearance);
  assert.match((await call('mobile-source-portrait', owner.token, { sourceId, agentId })).portraitPng, /^iVBORw0KGgo/);
  assert.equal((await call('mobile-source-portrait', outsider.token, { sourceId, agentId })).status, 404);
  assert.equal((await call('mobile-source-remove', owner.token, { sourceId })).status, 200);
  assert.equal((await call('mobile-source-portrait', owner.token, { sourceId, agentId })).status, 404);
});

test('native workspace photos follow the current revision and have a device-bound publisher', async t => {
  const { call, login, addTime } = await fixture(t);
  const owner = await login('photo-owner');
  const agentId = 'photo-agent';
  const agent = { id: agentId, name: 'Photo Agent', description: '', status: 'ready', appearance: portraitAppearance };
  const publish = (portrait, actor = owner) => call('mobile-source-publish', actor.token, {
    sourceId, sourceOrigin, sourceName: 'Private Mac', agents: [{ ...agent, appearance: portrait }],
  });
  await publish(portraitAppearance);
  assert.match((await call('mobile-source-portrait', owner.token, { sourceId, agentId })).portraitPng, /^iVBORw0KGgo/);
  // A detailed 88px desktop thumbnail fits the wire limit at its original size.
  const { default: sharp } = await import('sharp');
  const image = await sharp(randomBytes(88 * 88 * 4), { raw: { width: 88, height: 88, channels: 4 } }).png().toBuffer();
  const portraitPng = image.toString('base64');
  assert.ok(image.length <= 32_000);
  const portrait = { color: 'teal', icon: 'auto', avatar: null, photo: '1'.repeat(64) };
  assert.deepEqual((await publish(portrait)).missingPhotoAgentIds, [agentId]);
  assert.equal((await call('mobile-source-portrait', owner.token, { sourceId, agentId })).portraitPng, undefined);
  const photo = { actorCode: owner.code, sourceId, agentId, revision: portrait.photo, portraitPng };
  addTime(61_000);
  const second = await login('photo-owner');
  assert.equal((await call('mobile-source-photo-publish', second.token, photo)).status, 404);
  assert.equal((await call('mobile-source-photo-publish', owner.token, { ...photo, portraitPng: 'iVBORw0KGgo=' })).status, 400);
  assert.equal((await call('mobile-source-photo-publish', owner.token, photo)).status, 200);
  assert.match((await call('mobile-source-portrait', second.token, { sourceId, agentId })).portraitPng, /^iVBORw0KGgo/);
  assert.deepEqual((await publish(portrait)).missingPhotoAgentIds, []);
  assert.equal((await publish(portraitAppearance)).status, 200);
  assert.deepEqual((await publish(portrait)).missingPhotoAgentIds, [agentId]);
  assert.equal((await publish({ ...portrait, photo: '2'.repeat(64) })).status, 200);
  assert.equal((await call('mobile-source-portrait', second.token, { sourceId, agentId })).portraitPng, undefined);
  assert.equal((await call('mobile-source-photo-publish', owner.token, photo)).status, 409);
});

test('only current group members with the Agent grant can read its avatar and only the publishing device can update it', async t => {
  const { call, login, addTime } = await fixture(t);
  const owner = await login('group-owner'), peer = await login('group-peer'), outsider = await login('group-outsider');
  const groupId = await joinedGroup(call, owner, peer);
  const agentId = randomUUID();
  assert.equal((await call('group-agent-add', owner.token, { groupId, agentId, name: 'Agent', access: 'source', recipients: [peer.code] })).status, 200);
  assert.deepEqual((await call('group-view', peer.token, { groupId })).room.avatarMembers, [owner.code, peer.code].sort());
  const fields = { groupId, agentId };
  const update = { ...fields, appearance: portraitAppearance };
  assert.equal((await call('group-agent-appearance', owner.token, update)).status, 200);
  assert.deepEqual((await call('group-view', peer.token, { groupId })).agents[0].appearance, portraitAppearance);
  const { portraitPng } = await call('group-agent-portrait', peer.token, fields);
  assert.match(portraitPng, /^iVBORw0KGgo/);
  const photo = { color: 'teal', icon: 'auto', avatar: null, photo: '1'.repeat(64) };
  assert.equal((await call('group-agent-appearance', owner.token, { ...fields, appearance: photo, portraitPng })).status, 200);
  assert.deepEqual((await call('group-view', peer.token, { groupId })).agents[0].appearance, photo);
  assert.match((await call('group-agent-portrait', peer.token, fields)).portraitPng, /^iVBORw0KGgo/);
  assert.equal((await call('group-agent-portrait', outsider.token, fields)).status, 403);
  addTime(61_000);
  const otherDevice = await login('group-owner');
  assert.equal((await call('group-agent-appearance', otherDevice.token, update)).status, 403);
  assert.equal((await call('group-agent-remove', owner.token, fields)).status, 200);
  assert.equal((await call('group-agent-portrait', peer.token, fields)).status, 403);
});

test('only the pinned verified account can read the owned Agent catalog', async t => {
  const { call, login, now, addTime } = await fixture(t);
  const owner = await login('owner');
  addTime(60_001);
  const browser = await login('owner', true);
  const stranger = await login('stranger', true);
  const agents = [{ id: 'roo', name: 'Roo', description: 'Research Agent', status: 'ready' }];
  assert.equal(browser.code, owner.code);
  assert.equal((await call('mobile-source-publish', owner.token, { sourceId, sourceOrigin, sourceName: 'My Mac', agents })).status, 200);

  const actor = { actorCode: owner.code };
  const native = await call('owned-agent-sources', owner.token, actor, { origin: null });
  const web = await call('owned-agent-sources', null, actor, browser);
  const expected = [{ id: sourceId, name: 'My Mac', agents, updatedAt: new Date(now()).toISOString() }];
  assert.deepEqual(native, { status: 200, sources: expected });
  assert.deepEqual(web, { status: 200, sources: expected });
  assert.deepEqual((await call('mobile-source-list', owner.token)).sources, [{ ...expected[0], origin: sourceOrigin }]);
  assert.equal((await call('mobile-source-list', null, {}, browser)).status, 401);

  assert.equal((await call('owned-agent-sources', null, actor)).status, 401);
  const { proof } = await call('mobile-proof', owner.token, { sourceOrigin });
  assert.equal((await call('owned-agent-sources', proof, actor)).status, 401);
  assert.equal((await call('owned-agent-sources', owner.token)).status, 409);
  assert.equal((await call('owned-agent-sources', null, { actorCode: owner.code.toLowerCase() }, browser)).status, 409);
  assert.equal((await call('owned-agent-sources', null, actor, stranger)).status, 409);
  assert.deepEqual((await call('owned-agent-sources', null, { actorCode: stranger.code }, stranger)).sources, []);
  assert.equal((await call('owned-agent-sources', null, actor, { ...browser, origin: null })).status, 403);
  assert.equal((await call('owned-agent-sources', null, actor, { ...browser, origin: 'https://unrelated.example' })).status, 403);
  assert.equal((await call('owned-agent-sources', null, { ...actor, sourceOrigin }, browser)).status, 400);
  assert.equal((await call('auth-logout', null, actor, browser)).status, 200);
  assert.equal((await call('owned-agent-sources', null, actor, browser)).status, 401);
});

test('the private thread index commits complete snapshots from the publishing Mac and authorizes the original thread only', async t => {
  const { call, login, now, addTime, restart } = await fixture(t);
  const mac = await login('index-owner');
  addTime(61_000);
  const phone = await login('index-owner');
  addTime(61_000);
  const browser = await login('index-owner', true);
  const outsider = await login('other-owner', true);
  const actorCode = mac.code;
  const agent = { id: 'agent_pi', name: 'Pi', description: '', status: 'ready' };
  const publish = agents => call('mobile-source-publish', mac.token, { sourceId, sourceOrigin, sourceName: 'Owner Mac', agents });
  const index = (device = browser, fields = {}) => call('owned-agent-thread-index', null, { actorCode: device.code, ...fields }, device);
  const write = (generation, batch, threads, complete, owner = mac, previous = null) =>
    call('mobile-source-thread-index', owner.token, { actorCode, sourceId, generation, previous, batch, threads, complete });
  const preference = (thread, version = 0) => call('conversation-preferences-set', phone.token, {
    actorCode, key: `workspace/${sourceId}/${thread}`, version, field: 'archived', value: true,
  });
  const first = await publish([agent]);
  assert.equal(first.status, 200);
  assert.equal(first.threadIndexGeneration, null);
  const initial = randomUUID();
  const live = { id: 'thread_live', agentId: agent.id, title: 'Original thread', updatedAt: now(), readSequence: 5, readBaseline: 3 };
  const older = { id: 'thread_older', agentId: agent.id, title: 'Another original thread', updatedAt: now() - 1000 };
  assert.equal((await write(initial, 0, [live], false, phone)).status, 404);
  assert.equal((await write(initial, 0, [{ ...live, agentId: 'unpublished' }], false)).status, 400);
  assert.equal((await write(initial, 0, [{ ...live, readSequence: -1 }], false)).status, 400);
  assert.equal((await write(initial, 0, [{ ...live, readBaseline: 6 }], false)).status, 400);
  assert.equal((await write(initial, 0, [live], false)).status, 200);
  assert.equal((await write(initial, 0, [older], false)).status, 409);
  assert.equal((await preference(live.id)).status, 403);
  assert.equal((await write(initial, 2, [older], true)).status, 409);
  assert.equal((await write(initial, 1, [older], true)).status, 200);
  assert.equal((await write(initial, 1, [older], true)).status, 409);
  assert.equal((await preference(live.id)).status, 200);
  assert.equal((await preference('forged')).status, 403);
  assert.deepEqual((await index()).threads, []);

  const hello = { actorCode, sourceId, epoch: 1, claim: randomToken() };
  assert.equal((await call('owned-workspace-claim', mac.token, hello)).status, 200);
  const ready = await index();
  assert.deepEqual(ready.threads.map(thread => [thread.sourceId, thread.id, thread.online]), [[sourceId, live.id, true], [sourceId, older.id, true]]);
  assert.deepEqual((await index(browser, { before: { updatedAt: live.updatedAt, sourceId, threadId: live.id } })).threads.map(thread => thread.id), [older.id]);
  assert.deepEqual(ready.threads.map(thread => [thread.readSequence, thread.readBaseline]), [[5, 3], [undefined, undefined]]);
  assert.deepEqual((await index(outsider)).threads, []);
  assert.equal((await index(outsider, { actorCode })).status, 409);
  addTime(61_000);
  const offline = await index();
  assert.deepEqual(offline.threads.map(thread => thread.online), [false, false]);
  assert.equal(offline.snapshot, ready.snapshot);

  const pending = randomUUID();
  assert.equal((await write(pending, 0, [{ ...live, readSequence: 6, readBaseline: 6 }], false, mac, initial)).status, 200);
  assert.equal((await index()).threads.length, 2);
  assert.equal((await index()).threads[0].readSequence, 5);
  assert.equal((await write(randomUUID(), 0, [], true)).status, 409);
  await restart();
  assert.equal((await index()).threads.length, 2);
  assert.equal((await write(pending, 1, [], true, mac, initial)).status, 200);
  assert.deepEqual((await index()).threads.map(thread => [thread.readSequence, thread.readBaseline]), [[6, 3]]);
  assert.equal((await preference(older.id)).status, 403);
  assert.equal((await publish([])).status, 200);
  assert.deepEqual((await index()).threads, []);
  assert.equal((await publish([agent])).status, 200);
  assert.equal((await preference(live.id, 1)).status, 403);
  assert.equal((await call('owned-agent-source-remove', null, { actorCode, sourceId }, browser)).status, 200);
  assert.equal((await write(randomUUID(), 0, [], true, mac, pending)).status, 403);
});

test('owned thread cursors keep every older chat even when timestamps are equal', async t => {
  const { call, login, now, addTime } = await fixture(t);
  const mac = await login('many-threads');
  addTime(61_000);
  const browser = await login('many-threads', true);
  const agentId = 'agent_pi', actorCode = mac.code, generation = randomUUID();
  const threads = Array.from({ length: 53 }, (_, i) => ({
    id: 'thread-' + String(i + 1).padStart(3, '0'), agentId, title: 'Original history', updatedAt: now(),
  }));
  assert.equal((await call('mobile-source-publish', mac.token, { sourceId, sourceOrigin, sourceName: 'Mac',
    agents: [{ id: agentId, name: 'Pi', description: '', status: 'ready' }] })).status, 200);
  assert.equal((await call('mobile-source-thread-index', mac.token, { actorCode, sourceId, generation, previous: null,
    batch: 0, threads: threads.slice(0, 50), complete: false })).status, 200);
  assert.equal((await call('mobile-source-thread-index', mac.token, { actorCode, sourceId, generation, previous: null,
    batch: 1, threads: threads.slice(50), complete: true })).status, 200);
  assert.equal((await call('owned-workspace-claim', mac.token, { actorCode, sourceId, epoch: 1, claim: randomToken() })).status, 200);
  const first = await call('owned-agent-thread-index', null, { actorCode }, browser);
  assert.equal(first.threads.length, 50);
  const second = await call('owned-agent-thread-index', null, { actorCode, before: first.nextCursor }, browser);
  assert.equal(second.threads.length, 3);
  assert.equal(second.nextCursor, undefined);
  assert.equal(second.snapshot, first.snapshot);
  assert.deepEqual([...first.threads, ...second.threads].map(thread => thread.id), threads.map(thread => thread.id).reverse());
  await call('owned-workspace-withdraw', mac.token, { actorCode, sourceId, epoch: 1 });
  assert.deepEqual((await call('owned-agent-thread-index', null, { actorCode }, browser)).threads, []);
});

test('the owned catalog reflects renames and removal by source ID and keeps duplicate names', async t => {
  const { call, login, now, addTime } = await fixture(t);
  const owner = await login('owner');
  const agent = { id: 'roo', name: 'Roo', description: '', status: 'unknown' };
  const first = { sourceId, sourceOrigin, sourceName: 'My Mac', agents: [agent, { ...agent, id: 'roo-copy' }] };
  const second = { ...first, sourceId: 'second-source', sourceOrigin: 'https://another.example' };
  const publish = snapshot => call('mobile-source-publish', owner.token, snapshot);
  const list = () => call('owned-agent-sources', owner.token, { actorCode: owner.code });
  assert.equal((await publish(first)).status, 200);
  assert.equal((await publish(second)).status, 200);
  let result = await list();
  assert.deepEqual(result.sources?.map(source => [source.id, source.name]), [[sourceId, 'My Mac'], ['second-source', 'My Mac']]);
  assert.deepEqual(result.sources[0].agents, first.agents);
  const originalObservation = result.sources[1].updatedAt;

  addTime(1000);
  const renamed = { ...first, sourceName: 'Renamed Mac', agents: [{ ...agent, name: 'Renamed Roo' }] };
  assert.equal((await publish(renamed)).status, 200);
  result = await list();
  assert.deepEqual(result.sources, [
    { id: 'second-source', name: 'My Mac', agents: second.agents, updatedAt: originalObservation },
    { id: sourceId, name: 'Renamed Mac', agents: renamed.agents, updatedAt: new Date(now()).toISOString() },
  ]);
  assert.equal((await call('mobile-source-remove', owner.token, { sourceId })).status, 200);
  assert.deepEqual((await list()).sources, [result.sources[0]]);
});

test('retirement persists past publisher retries and revokes the Web relay and iPhone proof', async t => {
  const { call, login, restart, addTime } = await fixture(t);
  const mac = await login('owner');
  addTime(61_000);
  const web = await login('owner', true);
  const outsider = await login('outsider', true);
  const actor = { actorCode: mac.code, sourceId };
  const agent = { id: 'roo', name: 'Roo', description: '', status: 'ready' };
  const snapshot = { sourceId, sourceOrigin, sourceName: 'Mac source', agents: [agent] };
  const hello = { ...actor, epoch: 1, claim: randomToken() };
  const submit = { ...actor, agentId: agent.id, operation: 'open', clientId: randomUUID() };
  const remove = session => call('owned-agent-source-remove', null, actor, session);
  const publish = (fields = snapshot) => call('mobile-source-publish', mac.token, fields);
  const verify = (proof, id) => call('mobile-proof-check', proof, { sourceOrigin, ...(id && { sourceId: id }) });

  assert.equal((await publish()).status, 200);
  const { proof } = await call('mobile-proof', mac.token, { sourceOrigin });
  assert.equal((await verify(proof)).status, 200);
  assert.equal((await call('owned-workspace-claim', mac.token, hello)).status, 200);
  const { requestId } = await call('owned-workspace-submit', null, submit, web);
  assert.equal((await call('owned-workspace-claim', mac.token, hello)).request.id, requestId);
  assert.equal((await remove({ ...web, origin: 'https://other.example' })).status, 403);
  assert.equal((await remove(outsider)).status, 409);
  assert.equal((await remove(web)).status, 200);
  assert.equal((await remove(web)).status, 200);

  assert.deepEqual((await call('mobile-source-list', mac.token)).sources, []);
  assert.equal((await call('owned-workspace-result', null, { ...actor, requestId }, web)).status, 404);
  assert.equal((await call('owned-workspace-claim', mac.token, { ...hello, epoch: 2 })).status, 404);
  assert.equal((await call('owned-workspace-finish', mac.token, { ...hello, requestId, result: { unavailable: true } })).status, 404);
  assert.equal((await verify(proof)).status, 403);
  assert.equal((await verify(proof, sourceId)).error?.code, 'mobile_source_retired');
  assert.deepEqual((await call('mobile-source-list', mac.token, { knownSourceIds: ['other', sourceId, sourceId] })).retiredSourceIds, [sourceId]);
  assert.equal((await call('mobile-source-list', mac.token, { knownSourceIds: [false] })).status, 400);
  assert.deepEqual((await call('mobile-source-list', (await login('another-native')).token, { knownSourceIds: [sourceId] })).retiredSourceIds, []);
  assert.equal((await publish()).error?.code, 'mobile_source_retired');

  await restart();
  assert.equal((await publish({ ...snapshot, sourceOrigin: 'https://new-address.example' })).error?.code, 'mobile_source_retired');
  const fresh = { ...snapshot, sourceId: 'fresh-source' };
  assert.equal((await verify(proof, fresh.sourceId)).status, 403);
  assert.equal((await publish(fresh)).status, 200);
  assert.equal((await verify(proof, fresh.sourceId)).status, 200);
  assert.equal((await verify(proof)).status, 403, 'a legacy proof must not restore access to a retired source at the same address');
  assert.equal((await verify(proof, sourceId)).status, 403);
  assert.deepEqual((await call('mobile-source-list', mac.token)).sources.map(source => source.id), [fresh.sourceId]);
});

test('a verified Web session receives the result only from its opted-in workspace device', async t => {
  const { call, login, addTime } = await fixture(t);
  const mac = await login('workspace-owner');
  addTime(61_000);
  const otherMac = await login('workspace-owner');
  addTime(61_000);
  const web = await login('workspace-owner', true);
  addTime(61_000);
  const secondTab = await login('workspace-owner', true);
  const outsider = await login('outsider', true);
  const actor = { actorCode: mac.code, sourceId };
  const worker = (action, values, device = mac) => call('owned-workspace-' + action, device.token, { ...actor, ...values });
  const browser = (action, values, device = web, profile = actor) =>
    call('owned-workspace-' + action, null, { ...profile, ...values }, device);
  const hello = { ...actor, epoch: 1, claim: randomToken() };
  const selected = { id: 'agent_pi', name: 'Pi', description: '', status: 'ready' };
  await call('mobile-source-publish', mac.token, { sourceId, sourceOrigin, sourceName: 'Mac source', agents: [selected] });
  const unopenedSource = sourceId + '_unopened';
  await call('mobile-source-publish', mac.token, { sourceId: unopenedSource, sourceOrigin, sourceName: 'Another source', agents: [selected] });
  assert.equal((await worker('withdraw', { sourceId: unopenedSource, epoch: 1 })).status, 200);
  assert.equal((await worker('claim', { ...hello, sourceId: unopenedSource })).status, 409);
  const open = { agentId: selected.id, operation: 'open', clientId: randomUUID() };
  assert.equal((await browser('submit', open)).status, 503);
  assert.equal((await worker('claim', hello, otherMac)).status, 404);
  assert.equal((await browser('claim', hello)).status, 401);
  assert.deepEqual(await worker('claim', hello), { status: 200, request: null });
  assert.equal((await worker('submit', { ...open, agentId: 'unpublished' })).status, 404);
  assert.equal((await browser('submit', open, outsider, { ...actor, actorCode: outsider.code })).status, 404);
  assert.equal((await browser('submit', { ...open, agentId: 'unpublished' })).status, 404);
  const admitted = await browser('submit', open);
  assert.equal(admitted.status, 200);
  assert.equal((await browser('submit', open)).requestId, admitted.requestId);
  assert.equal((await browser('submit', { ...open, operation: 'read', threadId: 'other' })).status, 409);
  const scope = { requestId: admitted.requestId };
  assert.equal((await browser('result', scope, secondTab)).status, 404);
  assert.deepEqual(await browser('result', scope), { status: 200, state: 'waiting' });
  const claimed = await worker('claim', hello);
  assert.deepEqual(claimed.request, { id: admitted.requestId, ...open });
  assert.deepEqual(await worker('claim', { ...hello, claim: randomToken() }), { status: 200, request: null });

  const thread = { id: 'thread_owner', agentId: selected.id, title: 'Mac thread', messages: [] };
  const answer = { ...hello, ...scope, result: { thread: { ...thread, privateMetadata: 'ignored' } } };
  assert.equal((await worker('finish', { ...answer, claim: randomToken() })).status, 404);
  assert.equal((await worker('finish', answer)).status, 200);
  assert.equal((await worker('finish', answer)).status, 200);
  assert.deepEqual(await browser('result', scope), { status: 200, state: 'complete', thread });

  const send = { ...open, operation: 'send', threadId: thread.id, clientId: randomUUID(), text: 'Continue on the same Mac' };
  const withdrawn = await browser('submit', send);
  assert.equal(withdrawn.status, 200);
  assert.equal((await worker('withdraw', { epoch: 1 })).status, 200);
  assert.equal((await browser('result', scope)).status, 404);
  assert.equal((await browser('result', { requestId: withdrawn.requestId })).status, 404);
  assert.equal((await browser('submit', send)).status, 404);
  assert.equal((await worker('claim', hello)).status, 409);
  const reenrolled = { ...hello, epoch: 2 };
  assert.deepEqual(await worker('claim', reenrolled), { status: 200, request: null });
  const queued = await browser('submit', send);
  const nextClaim = await worker('claim', reenrolled);
  assert.equal(nextClaim.request.id, queued.requestId);
  assert.equal((await call('auth-logout', null, { actorCode: mac.code }, web)).status, 200);
  assert.equal((await worker('finish', { ...answer, epoch: 2, requestId: queued.requestId })).status, 404);
  assert.deepEqual(await worker('claim', reenrolled), { status: 200, request: null });
  assert.equal((await browser('result', scope)).status, 401);
  const sourceLogoutRequest = await browser('submit', open, secondTab);
  assert.equal(sourceLogoutRequest.status, 200);
  assert.equal((await call('auth-logout', mac.token, { actorCode: mac.code })).status, 200);
  assert.equal((await browser('result', { requestId: sourceLogoutRequest.requestId }, secondTab)).status, 404);
  assert.equal((await browser('submit', { ...open, clientId: randomUUID() }, secondTab)).status, 503);
  const catalog = await call('owned-agent-sources', null, { actorCode: mac.code }, secondTab);
  assert.deepEqual(catalog.sources.find(source => source.id === sourceId).webChat, { online: false });
});

test('revoking a native login removes its claimed workspace work without disabling another login', async t => {
  const { call, login, addTime } = await fixture(t);
  const mac = await login('workspace-sessions');
  addTime(61_000);
  const phone = await login('workspace-sessions');
  addTime(61_000);
  const other = await login('workspace-sessions');
  const actor = { actorCode: mac.code, sourceId };
  const agent = { id: 'agent_pi', name: 'Pi', description: '', status: 'ready' };
  const presence = { ...actor, epoch: 1, claim: randomToken() };
  const opening = { ...actor, agentId: agent.id, operation: 'open', clientId: randomUUID() };
  assert.equal((await call('mobile-source-publish', mac.token, { sourceId, sourceName: 'Mac source', agents: [agent] })).status, 200);
  assert.deepEqual(await call('owned-workspace-claim', mac.token, presence), { status: 200, request: null });
  const { requestId } = await call('owned-workspace-submit', phone.token, opening);
  assert.ok(requestId);
  assert.equal((await call('owned-workspace-claim', mac.token, presence)).request.id, requestId);
  assert.equal((await call('owned-workspace-result', other.token, { ...actor, requestId })).status, 404);

  const { sessions } = await call('auth-sessions', phone.token, { actorCode: mac.code });
  const { id: sessionId } = sessions.find(session => session.current);
  assert.equal((await call('auth-revoke-session', other.token, { actorCode: mac.code, sessionId })).status, 200);
  assert.equal((await call('owned-workspace-finish', mac.token, { ...presence, requestId, result: { unavailable: true } })).status, 404);
  assert.deepEqual(await call('owned-workspace-claim', mac.token, presence), { status: 200, request: null });
  assert.equal((await call('owned-workspace-result', phone.token, { ...actor, requestId })).status, 401);

  const admitted = await call('owned-workspace-submit', other.token, opening);
  assert.equal(admitted.status, 200);
  assert.notEqual(admitted.requestId, requestId);
  assert.equal((await call('owned-workspace-claim', mac.token, presence)).request.id, admitted.requestId);

  addTime(30_001);
  const catalog = await call('mobile-source-list', other.token);
  assert.deepEqual(catalog.sources.find(source => source.id === sourceId).webChat, { online: false });
  assert.equal((await call('owned-workspace-submit', other.token, { ...opening, clientId: randomUUID() })).status, 503);
});

test('owned Web approval previews require exact publisher, session, epoch and fresh opt-in', async t => {
  const { call, login, now, addTime, restart, databasePath } = await fixture(t);
  const mac = await login('approval-owner');
  addTime(61_000);
  const otherMac = await login('approval-owner');
  addTime(61_000);
  const web = await login('approval-owner', true);
  addTime(61_000);
  const secondTab = await login('approval-owner', true);
  const outsider = await login('approval-outsider', true);
  const scope = { actorCode: mac.code, sourceId };
  const worker = (action, values, device = mac) => call('owned-workspace-' + action, device.token, { ...scope, ...values });
  const browser = (action, values, session = web, actorCode = mac.code) =>
    call('owned-workspace-' + action, null, { ...scope, ...values, actorCode }, session);
  const publish = agents => call('mobile-source-publish', mac.token, { sourceId, sourceOrigin, sourceName: 'Approval Mac', agents });
  const catalog = () => call('owned-agent-sources', null, { actorCode: mac.code }, web);
  const agent = { id: 'agent_pi', name: 'Pi', description: '', status: 'ready' };
  assert.equal((await publish([agent])).status, 200);
  const hello = { epoch: 1, claim: randomToken() };
  assert.deepEqual(await worker('claim', hello), { status: 200, request: null });
  const previousSchema = new DatabaseSync(databasePath);
  try { previousSchema.exec('ALTER TABLE owned_workspace_presence DROP COLUMN approval_preview_seen_at'); }
  finally { previousSchema.close(); }
  await restart();
  assert.deepEqual((await catalog()).sources[0].webChat, { online: true });
  assert.equal((await catalog()).sources[0].webApprovalPreview, undefined);
  const command = () => ({ operation: 'approval-preview', clientId: randomUUID() });
  assert.equal((await browser('submit', command())).status, 404);
  const optedIn = { ...hello, epoch: 2, approvalPreview: true };
  assert.equal((await worker('claim', optedIn, otherMac)).status, 404);
  assert.equal((await browser('claim', optedIn)).status, 401);
  assert.equal((await worker('claim', { ...optedIn, approvalPreview: 'true' })).status, 400);
  assert.deepEqual(await worker('claim', optedIn), { status: 200, request: null });
  assert.deepEqual((await catalog()).sources[0].webApprovalPreview, { online: true });
  assert.equal((await browser('submit', command(), outsider, outsider.code)).status, 404);
  assert.equal((await browser('submit', command(), outsider)).status, 409);
  assert.equal((await worker('submit', command())).status, 404);
  assert.equal((await browser('submit', { ...command(), agentId: agent.id })).status, 400);
  const request = command();
  const submitted = await browser('submit', request);
  assert.equal(submitted.status, 200);
  const { requestId } = submitted;
  assert.deepEqual((await worker('claim', optedIn)).request, { id: requestId, ...request });
  assert.equal((await browser('result', { requestId }, secondTab)).status, 404);
  const summary = { id: 'dec_test', threadId: 'thread_test', agentId: agent.id, category: 'provider',
    originalAppOnly: true, createdAt: '2026-01-04T00:00:00.000Z' };
  const finish = { ...optedIn, approvalPreview: undefined, requestId };
  assert.equal((await worker('finish', { ...finish, result: { approvals: [{ ...summary, agentId: 'unpublished' }] } })).status, 400);
  assert.equal((await worker('finish', { ...finish, result: { approvals: [{ ...summary, category: 'freeform' }] } })).status, 400);
  assert.equal((await worker('finish', { ...finish, result: { approvals: [{ ...summary, preview: 'private-body', choices: ['repair'], title: '/private/path' }] } })).status, 200);
  assert.deepEqual(await browser('result', { requestId }), { status: 200, state: 'complete', approvals: [summary] });
  const pending = await browser('submit', command());
  assert.equal((await worker('claim', optedIn)).request.id, pending.requestId);
  assert.equal((await publish([{ ...agent, name: 'Renamed Pi' }])).status, 200);
  assert.deepEqual(await browser('result', { requestId }), { status: 200, state: 'complete', approvals: [summary] });
  assert.equal((await publish([])).status, 200);
  assert.equal((await browser('result', { requestId })).status, 404);
  assert.equal((await publish([agent])).status, 200);
  assert.equal((await browser('result', { requestId })).status, 404);
  assert.equal((await worker('finish', { ...finish, requestId: pending.requestId, result: { approvals: [summary] } })).status, 404);
  const restored = await browser('submit', command());
  assert.equal((await worker('claim', optedIn)).request.id, restored.requestId);
  assert.equal((await worker('finish', { ...finish, requestId: restored.requestId, result: { approvals: [summary] } })).status, 200);
  assert.deepEqual(await browser('result', { requestId: restored.requestId }), { status: 200, state: 'complete', approvals: [summary] });
  addTime(30_001);
  assert.deepEqual((await catalog()).sources[0].webApprovalPreview, { online: false });
  // A rolled-back Friends broker can refresh the ordinary heartbeat only.
  const olderBroker = new DatabaseSync(databasePath);
  try { olderBroker.prepare('UPDATE owned_workspace_presence SET seen_at=? WHERE source_id=?').run(now(), sourceId); }
  finally { olderBroker.close(); }
  assert.deepEqual((await catalog()).sources[0].webChat, { online: true });
  assert.deepEqual((await catalog()).sources[0].webApprovalPreview, { online: false });
  assert.equal((await browser('result', { requestId: restored.requestId })).status, 503);
  assert.equal((await browser('submit', command())).status, 503);
  assert.deepEqual(await worker('claim', optedIn), { status: 200, request: null });
  assert.equal((await browser('result', { requestId: restored.requestId })).status, 404);
  const disabled = { ...hello, epoch: 3 };
  assert.deepEqual(await worker('claim', disabled), { status: 200, request: null });
  assert.equal((await worker('claim', optedIn)).status, 409);
  assert.equal((await worker('finish', { ...finish, result: { approvals: [summary] } })).status, 404);
  assert.equal((await browser('result', { requestId })).status, 404);
  assert.equal((await browser('submit', command())).status, 404);
  assert.equal((await catalog()).sources[0].webApprovalPreview, undefined);
  const reopened = { ...optedIn, epoch: 4 };
  assert.deepEqual(await worker('claim', reopened), { status: 200, request: null });
  const revoked = await browser('submit', command());
  assert.equal(revoked.status, 200);
  const claimed = await worker('claim', reopened);
  assert.equal(claimed.request.id, revoked.requestId);
  assert.equal((await call('owned-agent-source-remove', null, scope, web)).status, 200);
  assert.equal((await worker('finish', { ...finish, epoch: 4, requestId: revoked.requestId, result: { approvals: [summary] } })).status, 404);
  assert.equal((await browser('result', { requestId: revoked.requestId })).status, 404);
  assert.deepEqual((await catalog()).sources, []);
  assert.equal((await publish([agent])).status, 403);
});

test('owned Web room approvals require a private reviewed action and a bounded publisher authorization', async t => {
  const { call, login, addTime } = await fixture(t);
  const mac = await login('web-room-owner');
  addTime(61_000);
  const otherMac = await login('web-room-owner');
  addTime(61_000);
  const web = await login('web-room-owner', true);
  addTime(61_000);
  const otherBrowser = await login('web-room-owner', true);
  const outsider = await login('web-room-outsider', true);
  const scope = { actorCode: mac.code, sourceId };
  const native = (operation, fields, device = mac) => call('owned-workspace-' + operation, device.token, { ...scope, ...fields });
  const browser = (operation, fields, device = web) => call('owned-workspace-' + operation, null, { ...scope, ...fields }, device);
  const agent = id => ({ id, name: id, description: '', status: 'ready' });
  assert.equal((await call('mobile-source-publish', mac.token, { sourceId, sourceOrigin, sourceName: 'Mac',
    agents: [agent('agent_pi'), agent('agent_codex')] })).status, 200);
  const source = { epoch: 1, claim: randomToken() };
  const heartbeat = { ...source, approvalPreview: true, approvalDecisions: true };
  const detail = { operation: 'approval-detail', agentId: 'agent_pi', threadId: 'thread_owned', decisionId: 'dec_owned', clientId: randomUUID() };
  const review = { id: detail.decisionId, agentId: detail.agentId, threadId: detail.threadId, version: 1, kind: 'create-local-group',
    title: '本机协作', members: [{ id: 'agent_codex', name: 'Codex' }, { id: 'agent_pi', name: 'Pi' }, { id: 'self', name: '本人' }] };
  assert.equal((await native('claim', { ...source, approvalPreview: true })).status, 200);
  assert.equal((await browser('submit', detail)).status, 404);
  assert.equal((await native('claim', heartbeat, otherMac)).status, 404);
  assert.equal((await native('claim', heartbeat)).status, 200);
  assert.equal((await browser('submit', detail, outsider)).status, 409);
  assert.equal((await browser('submit', { ...detail, actorCode: outsider.code }, outsider)).status, 404);
  const { requestId: reviewRequestId } = await browser('submit', detail);
  assert.ok(reviewRequestId);
  assert.deepEqual((await native('claim', heartbeat)).request, { id: reviewRequestId, ...detail });
  const detailResult = { approvalDetail: { ...review, preview: '/private/path' }, reviewTag: 'a'.repeat(64) };
  assert.equal((await native('finish', { ...source, requestId: reviewRequestId, result: { ...detailResult,
    approvalDetail: { ...review, members: [...review.members, { id: 'friend', name: 'Friend' }] } } })).status, 400);
  assert.equal((await native('finish', { ...source, requestId: reviewRequestId, result: detailResult })).status, 200);
  assert.deepEqual(await browser('result', { requestId: reviewRequestId }), { status: 200, state: 'complete', approvalDetail: review });
  assert.equal((await browser('result', { requestId: reviewRequestId }, otherBrowser)).status, 404);
  const answer = { operation: 'approval-answer', reviewRequestId, version: 1, choice: 'approve', clientId: randomUUID() };
  assert.equal((await browser('submit', answer, otherBrowser)).status, 404);
  assert.equal((await browser('submit', { ...answer, grantDuration: 'conversation_exact' })).status, 400);
  assert.equal((await browser('submit', { ...answer, version: 2 })).status, 409);
  const { requestId } = await browser('submit', answer);
  assert.ok(requestId);
  assert.equal((await browser('submit', answer)).requestId, requestId);
  assert.equal((await browser('submit', { ...answer, choice: 'reject' })).status, 409);
  assert.equal((await native('claim', heartbeat)).request.id, requestId);
  const gate = () => native('authorize-answer', { ...source, requestId });
  const receipt = { approvalReceipt: { state: 'recorded', choice: 'approve', version: 2, decidedAt: '2026-01-04T00:00:00.000Z' } };
  assert.equal((await native('finish', { ...source, requestId, result: receipt })).status, 400);
  const initial = await gate();
  assert.equal(initial.status, 200);
  assert.ok(initial.validForMs > 0 && initial.validForMs <= 5000);
  addTime(500);
  assert.equal((await gate()).validForMs, initial.validForMs - 500);
  assert.equal((await native('authorize-answer', { ...source, claim: randomToken(), requestId })).status, 404);
  addTime(initial.validForMs);
  assert.equal((await gate()).status, 404);
  assert.equal((await native('finish', { ...source, requestId, result: receipt })).status, 200);
  assert.deepEqual(await browser('result', { requestId }), { status: 200, state: 'complete', ...receipt });
  const timedOut = await browser('submit', { ...answer, clientId: randomUUID() });
  addTime(15_001);
  assert.equal((await native('claim', heartbeat)).request.id, timedOut.requestId);
  assert.equal((await native('authorize-answer', { ...source, requestId: timedOut.requestId })).status, 404);
  const unavailable = { approvalReceipt: { state: 'unavailable' } };
  assert.equal((await native('finish', { ...source, requestId: timedOut.requestId, result: unavailable })).status, 200);
  const pending = await browser('submit', { ...answer, clientId: randomUUID() });
  assert.equal((await native('claim', heartbeat)).request.id, pending.requestId);
  assert.equal((await call('auth-logout', null, { actorCode: mac.code }, web)).status, 200);
  assert.equal((await native('authorize-answer', { ...source, requestId: pending.requestId })).status, 404);
});

test('stalled approval previews across 20 sources preserve interactive workspace capacity', async t => {
  const { call, login, addTime } = await fixture(t);
  const mac = await login('workspace-budget');
  addTime(61_000);
  const web = await login('workspace-budget', true);
  const agent = { id: 'agent_pi', name: 'Pi', description: '', status: 'ready' };
  const sources = Array.from({ length: 20 }, (_, index) => `budget-${index}`);
  const claim = { epoch: 1, claim: randomToken(), approvalPreview: true };
  const browser = (action, sourceId, fields) =>
    call('owned-workspace-' + action, null, { actorCode: mac.code, sourceId, ...fields }, web);
  const worker = (action, sourceId, fields) =>
    call('owned-workspace-' + action, mac.token, { actorCode: mac.code, sourceId, ...fields });
  for (const sourceId of sources) {
    assert.equal((await call('mobile-source-publish', mac.token, { sourceId, sourceOrigin, sourceName: sourceId, agents: [agent] })).status, 200);
    assert.deepEqual(await worker('claim', sourceId, claim), { status: 200, request: null });
  }
  const requests = await Promise.all(sources.map(sourceId => browser('submit', sourceId,
    { operation: 'approval-preview', clientId: randomUUID() })));
  assert.ok(requests.every(result => result.status === 200));
  assert.equal((await browser('submit', sources[0], { operation: 'approval-preview', clientId: randomUUID() })).status, 429);
  let limited = false;
  for (let index = 0; index < 200 && !limited; index++) {
    const source = index % sources.length;
    const result = await browser('result', sources[source], { requestId: requests[source].requestId });
    if (result.status === 429) limited = true;
    else assert.deepEqual(result, { status: 200, state: 'waiting' });
  }
  assert.equal(limited, true);

  const interactive = { operation: 'open', agentId: agent.id, clientId: randomUUID() };
  const submitted = await browser('submit', sources[0], interactive);
  assert.equal(submitted.status, 200);
  assert.deepEqual(await worker('claim', sources[0], claim), { status: 200, request: { id: submitted.requestId, ...interactive } });
  assert.deepEqual(await browser('result', sources[0], { requestId: submitted.requestId }), { status: 200, state: 'waiting' });
  const { approvalPreview, ...lease } = claim;
  const thread = { id: 'thread_budget', agentId: agent.id, title: 'Conversation', messages: [] };
  assert.equal((await worker('finish', sources[0], { ...lease, requestId: submitted.requestId, result: { thread } })).status, 200);
  assert.deepEqual(await browser('result', sources[0], { requestId: submitted.requestId }), { status: 200, state: 'complete', thread });
});

test('mobile pushes contain no message content and deduplicate source and friend receipts', async t => {
  const { call, login, notices, origin, addTime } = await fixture(t);
  const owner = await login('owner'), friend = await login('friend');
  const phone = 'af'.repeat(32);
  assert.equal((await call('mobile-push-register', friend.token, { token: phone })).status, 200);
  await call('request', owner.token, { code: friend.code, version: 0 });
  assert.equal((await call('respond', friend.token, { code: owner.code, version: 1, decision: 'accept' })).status, 200);
  const message = { code: friend.code, text: 'personal content outside push', clientId: randomUUID() };
  assert.equal((await call('send', owner.token, message)).status, 200);
  assert.equal((await call('send', owner.token, message)).status, 200);
  assert.equal((await call('mobile-inbox', friend.token)).entries[0].text, message.text);
  assert.equal((await call('mobile-inbox', owner.token)).entries[0].code, friend.code);
  assert.equal((await call('mobile-inbox', null)).status, 401);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].token, phone);
  assert.equal(notices[0].payload.kind, 'friend');
  assert.equal(notices[0].payload.noticeId, owner.code);
  assert.equal(notices[0].payload.recipientCode, friend.code);
  assert.equal(notices[0].payload.recipientService, digest(origin()));
  assert.ok(!JSON.stringify(notices).includes(message.text));

  const event = { sourceId, noticeId: 'approval-1', kind: 'approval' };
  assert.equal((await call('mobile-push-event', friend.token, event)).status, 400);
  await call('mobile-source-publish', friend.token, { sourceId, sourceOrigin, sourceName: 'Workspace', agents: [] });
  addTime(60_001);
  const separateSession = await login('friend');
  assert.equal(separateSession.code, friend.code);
  assert.equal((await call('mobile-push-event', separateSession.token, event)).status, 400);
  await call('mobile-push-event', friend.token, event);
  await call('mobile-push-event', friend.token, event);
  assert.equal(notices.length, 2);
  assert.equal(notices[1].payload.sourceId, sourceId);
  assert.equal(notices[1].payload.kind, 'approval');
  assert.equal(notices[1].payload.recipientCode, friend.code);
  assert.equal(notices[1].payload.recipientService, digest(origin()));
  await call('auth-logout', friend.token);
  await call('send', owner.token, { ...message, clientId: randomUUID() });
  assert.equal(notices.length, 2);
});

test('legacy approval publication is scoped once the original source device republishes', async t => {
  const { call, login, addTime, databasePath, notices } = await fixture(t);
  const publisher = await login('owner');
  addTime(60_001);
  const second = await login('owner');
  const source = { sourceId, sourceOrigin, sourceName: 'Old workspace', agents: [] };
  await call('mobile-push-register', publisher.token, { token: 'b1'.repeat(32) });
  await call('mobile-source-publish', publisher.token, source);
  const db = new DatabaseSync(databasePath);
  try { db.prepare('UPDATE mobile_sources SET publisher_device=NULL WHERE source_id=?').run(sourceId); }
  finally { db.close(); }
  const event = { sourceId, noticeId: 'legacy-source-approval', kind: 'approval' };
  assert.equal((await call('mobile-push-event', second.token, event)).status, 200);
  assert.equal(notices.length, 1);
  assert.equal((await call('mobile-source-publish', publisher.token, source)).status, 200);
  assert.equal((await call('mobile-push-event', second.token, { ...event, noticeId: 'after-republish' })).status, 400);
  assert.equal(notices.length, 1);
});

test('a new Friends group message notifies each joined recipient device once with a scoped route', async t => {
  const { call, login, notices, addTime, databasePath, origin } = await fixture(t);
  const sender = await login('sender');
  const recipient = await login('recipient');
  addTime(60_001);
  const otherPhone = await login('recipient');
  const invited = await login('invited');
  addTime(60_001);
  const olderPhone = await login('recipient');
  assert.equal(otherPhone.code, recipient.code);
  const phones = ['aa', 'ab', 'ac', 'ad'].map(value => value.repeat(32));
  for (const [index, account] of [sender, recipient, otherPhone, invited].entries()) {
    assert.equal((await call('mobile-push-register', account.token, { token: phones[index], groupMessages: 1 })).status, 200);
  }
  // A rolled-back server can still write the original two-column registration.
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare('INSERT INTO mobile_push_devices VALUES (?,?)').run(digest(olderPhone.token), 'ae'.repeat(32));
  } finally { db.close(); }
  for (const account of [recipient, invited]) {
    assert.equal((await call('request', sender.token, { code: account.code, version: 0 })).status, 200);
    assert.equal((await call('respond', account.token, { code: sender.code, version: 1, decision: 'accept' })).status, 200);
  }
  const title = 'Private room name';
  const { room } = await call('group-create', sender.token, { title, people: [recipient.code, invited.code], clientId: randomUUID() });
  const groupId = room.id;
  assert.equal((await call('group-answer', recipient.token, { groupId, decision: 'join' })).status, 200);

  const message = { groupId, text: 'Private body outside push', clientId: randomUUID() };
  const first = await call('group-send', sender.token, message);
  assert.equal(first.status, 200);
  assert.equal((await call('group-send', sender.token, message)).message.id, first.message.id);
  assert.equal((await call('group-view', recipient.token, { groupId })).messages[0].text, message.text);
  assert.equal((await call('group-view', invited.token, { groupId })).status, 403);
  assert.deepEqual(notices.map(notice => notice.token).sort(), [phones[1], phones[2]]);
  assert.ok(notices.every(({ collapseId }) => /^[a-f0-9]{64}$/.test(collapseId)));
  assert.notEqual(notices[0].collapseId, notices[1].collapseId);
  for (const { payload } of notices) {
    assert.deepEqual(payload, {
      aps: { alert: { title: 'AgentRoom', body: '收到一条好友群消息' }, sound: 'default', 'thread-id': `group-${groupId}` },
      kind: 'group', noticeId: groupId, recipientCode: recipient.code, recipientService: digest(origin()),
    });
  }
  assert.equal((await call('group-answer', recipient.token, { groupId, decision: 'leave' })).status, 200);
  assert.equal((await call('group-send', sender.token, { ...message, clientId: randomUUID() })).status, 200);
  assert.equal(notices.length, 2);
});

test('a failed group push outbox write rolls back the message and its revision', async t => {
  const { call, login, notices, databasePath } = await fixture(t);
  const sender = await login('sender'), recipient = await login('recipient');
  const groupId = await joinedGroup(call, sender, recipient);
  assert.equal((await call('mobile-push-register', recipient.token, { token: 'af'.repeat(32), groupMessages: 1 })).status, 200);
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  const revision = code => db.prepare('SELECT version FROM friend_revisions WHERE code=?').get(code).version;
  const prior = revision(recipient.code);
  db.exec(`CREATE TRIGGER fixture_outbox_failure BEFORE INSERT ON mobile_push_group_delivery
    BEGIN SELECT RAISE(ABORT, 'fixture outbox write failed'); END`);
  const input = { groupId, text: 'Commit together', clientId: randomUUID() };
  assert.equal((await call('group-send', sender.token, input)).status, 500);
  assert.deepEqual((await call('group-view', recipient.token, { groupId })).messages, []);
  assert.equal(revision(recipient.code), prior);
  assert.equal(notices.length, 0);

  db.exec('DROP TRIGGER fixture_outbox_failure');
  assert.equal((await call('group-send', sender.token, input)).status, 200);
  assert.equal((await call('group-view', recipient.token, { groupId })).messages.length, 1);
  assert.equal(revision(recipient.code), prior + 1);
  assert.equal(notices.length, 1);
});

test('account conversation mute syncs privately and keeps direct and group messages unread', async t => {
  const { call, login, notices, origin, addTime } = await fixture(t);
  const sender = await login('sender'), recipient = await login('recipient');
  addTime(60_001);
  const web = await login('recipient', true);
  const stranger = await login('stranger');
  const groupId = await joinedGroup(call, sender, recipient);
  assert.equal((await call('mobile-push-register', recipient.token, { token: 'b3'.repeat(32), groupMessages: 1 })).status, 200);
  const snapshot = async auth => (await fetch(origin() + '/api/friends', { headers: auth })).json();
  const webState = () => snapshot({ Cookie: web.cookie });
  const nativeState = account => snapshot({ Authorization: 'Bearer ' + account.token });
  const update = (key, version, value) => call('conversation-preferences-set', null,
    { actorCode: recipient.code, key, version, field: 'muted', value }, { cookie: web.cookie });
  const directKey = 'direct/' + sender.code;
  const groupKey = 'group/' + groupId;
  assert.equal((await update(directKey, 0, true)).status, 200);
  assert.equal((await update(groupKey, 0, true)).status, 200);
  assert.equal((await webState()).conversationMute, true);
  assert.deepEqual((await nativeState(recipient)).conversationPreferences.map(row => [row.key, row.muted]),
    [[directKey, true], [groupKey, true]]);
  assert.deepEqual((await nativeState(sender)).conversationPreferences, []);
  assert.equal((await call('conversation-preferences-set', stranger.token, {
    actorCode: stranger.code, key: groupKey, version: 0, field: 'muted', value: true,
  })).status, 403);

  const send = (action, fields) => call(action, sender.token, { ...fields, text: 'Incoming', clientId: randomUUID() });
  const direct = await send('send', { code: recipient.code });
  const group = await send('group-send', { groupId });
  assert.equal(direct.status, 200);
  assert.equal(group.status, 200);
  const inbox = (await webState()).friendInbox;
  assert.equal(inbox.direct.find(row => row.code === sender.code)?.unread, true);
  assert.deepEqual(inbox.groupUnread, [groupId]);
  assert.deepEqual(notices, []);

  assert.equal((await update(directKey, 0, false)).status, 409);
  const pinned = await call('conversation-preferences-set', recipient.token, {
    actorCode: recipient.code, key: directKey, version: 1, field: 'pinned', value: true,
  });
  assert.deepEqual(pinned.preference, { key: directKey, version: 2, pinned: true, archived: false, muted: true });
  assert.equal((await update(directKey, 2, false)).status, 200);
  assert.equal((await send('send', { code: recipient.code })).status, 200);
  assert.deepEqual(notices.map(({ payload }) => payload.kind), ['friend']);
});

test('muting and unmuting a group drops its queued alerts while another push is in flight', { timeout: 10_000 }, async t => {
  const inFlight = Promise.withResolvers(), delivered = Promise.withResolvers();
  let directDeliveries = 0;
  t.after(() => inFlight.resolve(200));
  const { call, login, notices, addTime } = await fixture(t, (attempt, payload) => {
    if (attempt === 1) return inFlight.promise;
    if (payload.kind === 'friend' && ++directDeliveries === 2) delivered.resolve();
    return 200;
  });
  const sender = await login('sender'), recipient = await login('recipient');
  addTime(60_001);
  const second = await login('recipient');
  const groupId = await joinedGroup(call, sender, recipient);
  assert.equal((await call('mobile-push-register', recipient.token, { token: 'b4'.repeat(32), groupMessages: 1 })).status, 200);
  assert.equal((await call('mobile-push-register', second.token, { token: 'b5'.repeat(32), groupMessages: 1 })).status, 200);
  const sendGroup = () => call('group-send', sender.token, { groupId, text: 'Durable message', clientId: randomUUID() });
  assert.equal((await sendGroup()).status, 200);
  assert.equal(notices.length, 1);
  addTime(1);
  assert.equal((await sendGroup()).status, 200);
  const mute = (version, value) => call('conversation-preferences-set', recipient.token, {
    actorCode: recipient.code, key: 'group/' + groupId, version, field: 'muted', value,
  });
  assert.equal((await mute(0, true)).status, 200);
  assert.equal((await mute(1, false)).status, 200);
  addTime(1);
  assert.equal((await call('send', sender.token, { code: recipient.code, text: 'Direct alert', clientId: randomUUID() })).status, 200);
  inFlight.resolve(200);
  await delivered.promise;
  assert.deepEqual(notices.map(({ payload }) => payload.kind), ['group', 'friend', 'friend']);
  assert.equal((await call('group-view', recipient.token, { groupId })).messages.length, 2);
});

test('Friends alerts waiting for transport skip exact messages already read on another session', { timeout: 5000 }, async t => {
  const inFlight = Promise.withResolvers(), drained = Promise.withResolvers();
  t.after(() => inFlight.resolve(200));
  const { call, login, notices, addTime } = await fixture(t, (_, payload) => {
    if (payload.noticeId === 'held-push') return inFlight.promise;
    if (payload.noticeId === 'after-the-messages') drained.resolve();
    return 200;
  });
  const sender = await login('sender'), recipient = await login('recipient');
  addTime(60_001);
  const web = await login('recipient', true);
  assert.equal(web.code, recipient.code);
  const groupId = await joinedGroup(call, sender, recipient);
  assert.equal((await call('mobile-push-register', recipient.token, { token: 'bd'.repeat(32), groupMessages: 1 })).status, 200);
  assert.equal((await call('mobile-source-publish', recipient.token, { sourceId, sourceOrigin, sourceName: 'Workspace', agents: [] })).status, 200);
  const approval = noticeId => call('mobile-push-event', recipient.token, { sourceId, noticeId, kind: 'approval' });
  assert.equal((await approval('held-push')).status, 200);
  assert.deepEqual(notices.map(({ payload }) => payload.kind), ['approval']);

  const send = async (action, fields) => {
    addTime(1);
    const result = await call(action, sender.token, { ...fields, text: 'Synthetic message', clientId: randomUUID() });
    assert.equal(result.status, 200);
    return result.message.id;
  };
  for (const [action, target, readTarget] of [
    ['send', { code: recipient.code }, { code: sender.code }],
    ['group-send', { groupId }, { groupId }],
  ]) {
    const older = await send(action, target);
    const seen = await send(action, target);
    await send(action, target);
    const cursor = { actorCode: recipient.code, ...readTarget };
    const [advanced, stale] = await Promise.all([
      call('read-position', null, { ...cursor, messageId: seen }, { cookie: web.cookie }),
      call('read-position', recipient.token, { ...cursor, messageId: older }),
    ]);
    assert.equal(advanced.messageId, seen);
    assert.equal(stale.status, 200);
    assert.equal((await call('read-position', recipient.token, cursor)).messageId, seen);
  }
  addTime(1);
  assert.equal((await approval('after-the-messages')).status, 200);
  inFlight.resolve(200);
  await drained.promise;
  assert.deepEqual(notices.map(({ payload }) => [payload.kind, payload.noticeId]), [
    ['approval', 'held-push'], ['friend', sender.code], ['group', groupId], ['approval', 'after-the-messages'],
  ]);
  assert.ok(notices.every(({ payload }) => !Object.hasOwn(payload, 'messageId')));
});

test('a same-account read cancels exact DM and group alert retries after service restart', { timeout: 5000 }, async t => {
  const { call, login, notices, restart, databasePath, addTime } = await fixture(t, attempt => attempt <= 2 ? 503 : 200);
  const sender = await login('sender'), recipient = await login('recipient');
  addTime(60_001);
  const web = await login('recipient', true);
  const groupId = await joinedGroup(call, sender, recipient);
  assert.equal((await call('mobile-push-register', recipient.token, { token: 'be'.repeat(32), groupMessages: 1 })).status, 200);
  const send = (action, fields) => call(action, sender.token, { ...fields, text: 'Synthetic message', clientId: randomUUID() });
  const direct = await send('send', { code: recipient.code });
  const group = await send('group-send', { groupId });
  assert.equal(direct.status, 200);
  assert.equal(group.status, 200);
  assert.deepEqual(notices.map(({ payload }) => payload.kind), ['friend', 'group']);
  const cursor = { actorCode: recipient.code };
  assert.equal((await call('read-position', null, { ...cursor, code: sender.code, messageId: direct.message.id },
    { cookie: web.cookie })).messageId, direct.message.id);
  assert.equal((await call('read-position', recipient.token, { ...cursor, groupId, messageId: group.message.id })).messageId, group.message.id);

  addTime(appleServerRetryMinimum);
  await restart();
  assert.deepEqual(notices.map(({ payload }) => payload.kind), ['friend', 'group']);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.equal(db.prepare(`SELECT
      (SELECT count(*) FROM mobile_push_delivery) + (SELECT count(*) FROM mobile_push_group_delivery) AS count`).get().count, 0);
  } finally { db.close(); }
  assert.equal((await send('send', { code: recipient.code })).status, 200);
  assert.equal((await send('group-send', { groupId })).status, 200);
  assert.deepEqual(notices.map(({ payload }) => payload.kind), ['friend', 'group', 'friend', 'group']);
  assert.equal(new Set(notices.map(({ collapseId }) => collapseId)).size, 4);
});

test('queued legacy DM and group alerts keep retrying when their exact message identity is unknown', { timeout: 5000 }, async t => {
  const { call, login, notices, restart, databasePath, addTime } = await fixture(t, attempt => attempt <= 2 ? 503 : 200);
  const sender = await login('sender'), recipient = await login('recipient');
  const groupId = await joinedGroup(call, sender, recipient);
  assert.equal((await call('mobile-push-register', recipient.token, { token: 'bf'.repeat(32), groupMessages: 1 })).status, 200);
  for (const [action, target, readTarget] of [
    ['send', { code: recipient.code }, { code: sender.code }],
    ['group-send', { groupId }, { groupId }],
  ]) {
    const result = await call(action, sender.token, { ...target, text: 'Legacy alert', clientId: randomUUID() });
    assert.equal(result.status, 200);
    const { messageId } = await call('read-position', recipient.token, {
      ...readTarget, actorCode: recipient.code, messageId: result.message.id,
    });
    assert.equal(messageId, result.message.id);
  }
  assert.deepEqual(notices.map(({ payload }) => payload.kind), ['friend', 'group']);
  const db = new DatabaseSync(databasePath);
  try { db.exec('DROP TABLE mobile_push_message_events'); }
  finally { db.close(); }

  addTime(appleServerRetryMinimum);
  await restart();
  assert.deepEqual(notices.slice(2).sort((a, b) => a.payload.kind.localeCompare(b.payload.kind)),
    notices.slice(0, 2).sort((a, b) => a.payload.kind.localeCompare(b.payload.kind)));
});

test('leaving a Friends group discards queued group pushes before transport delivery', { timeout: 5000 }, async t => {
  const firstDelivery = Promise.withResolvers();
  const directDelivery = Promise.withResolvers();
  t.after(() => firstDelivery.resolve(200));
  const { call, login, notices, addTime } = await fixture(t, (attempt, payload) => {
    if (attempt === 1) return firstDelivery.promise;
    if (payload.kind === 'friend') directDelivery.resolve();
    return 200;
  });
  const sender = await login('sender'), recipient = await login('recipient');
  const groupId = await joinedGroup(call, sender, recipient);
  assert.equal((await call('mobile-push-register', recipient.token, { token: 'af'.repeat(32), groupMessages: 1 })).status, 200);
  const input = { groupId, text: 'Group message', clientId: randomUUID() };
  assert.equal((await call('group-send', sender.token, input)).status, 200);
  assert.equal(notices.length, 1);
  addTime(1);
  assert.equal((await call('group-send', sender.token, { ...input, clientId: randomUUID() })).status, 200);
  assert.equal((await call('group-answer', recipient.token, { groupId, decision: 'leave' })).status, 200);
  addTime(1);
  assert.equal((await call('send', sender.token, { code: recipient.code, text: 'DM is still allowed', clientId: randomUUID() })).status, 200);
  firstDelivery.resolve(200);
  await directDelivery.promise;
  assert.deepEqual(notices.map(({ payload }) => payload.kind), ['group', 'friend']);
});

test('an APNs 5xx group alert waits a full 15 minutes after the response across Friends restarts', { timeout: 5000 }, async t => {
  const firstResponse = Promise.withResolvers();
  const retried = Promise.withResolvers();
  t.after(() => firstResponse.resolve(503));
  const { call, login, notices, restart, databasePath, now, addTime } = await fixture(t, attempt => {
    if (attempt === 1) return firstResponse.promise;
    retried.resolve();
    return 200;
  });
  const sender = await login('sender'), recipient = await login('recipient');
  const groupId = await joinedGroup(call, sender, recipient);
  assert.equal((await call('mobile-push-register', recipient.token, { token: 'af'.repeat(32), groupMessages: 1 })).status, 200);
  const input = { groupId, text: 'Retry after restart', clientId: randomUUID() };
  assert.equal((await call('group-send', sender.token, input)).status, 200);
  assert.equal(notices.length, 1);
  addTime(4_000);
  firstResponse.resolve(503);
  assert.equal((await call('group-view', recipient.token, { groupId })).status, 200);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const delivery = db.prepare('SELECT next_at,attempt FROM mobile_push_group_delivery').get();
    assert.equal(delivery.attempt, 1);
    assert.equal(delivery.next_at, now() + appleServerRetryMinimum);
  } finally { db.close(); }

  addTime(appleServerRetryMinimum - 1);
  await restart();
  assert.equal(notices.length, 1, 'no transport attempt one millisecond before the persisted floor');
  addTime(1);
  await restart();
  await retried.promise;
  assert.equal((await call('group-send', sender.token, input)).status, 200);
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[0], notices[1]);
  assert.match(notices[0].collapseId, /^[a-f0-9]{64}$/);
});

test('APNs throttling and an unknown network outcome keep the short alert retry', async t => {
  for (const outcome of ['throttled', 'network']) {
    await t.test(outcome, async t => {
      const { call, login, notices, restart, addTime } = await fixture(t, attempt => {
        if (attempt > 1) return 200;
        if (outcome === 'throttled') return 429;
        throw new Error('Synthetic APNs connection loss');
      });
      const owner = await login('owner');
      await call('mobile-push-register', owner.token, { token: 'aa'.repeat(32) });
      await call('mobile-source-publish', owner.token, { sourceId, sourceOrigin, sourceName: 'Workspace', agents: [] });
      const event = { sourceId, noticeId: 'durable-retry', kind: 'approval' };
      assert.equal((await call('mobile-push-event', owner.token, event)).status, 200);
      assert.equal(notices.length, 1);
      addTime(1_000);
      await restart();
      assert.equal((await call('mobile-push-event', owner.token, event)).status, 200);
      assert.equal(notices.length, 2);
      assert.deepEqual(notices[0], notices[1]);
    });
  }
});

test('an eligible queued legacy notification receives the account and service scope before replay', async t => {
  const { call, login, notices, addTime, restart, databasePath, origin } = await fixture(t, () => 503);
  const owner = await login('owner');
  await call('mobile-push-register', owner.token, { token: 'ac'.repeat(32) });
  await call('mobile-source-publish', owner.token, { sourceId, sourceOrigin, sourceName: 'Workspace', agents: [] });
  const event = { sourceId, noticeId: 'pre-upgrade-receipt', kind: 'approval' };
  assert.equal((await call('mobile-push-event', owner.token, event)).status, 200);
  assert.equal(notices.length, 1);
  const db = new DatabaseSync(databasePath);
  try { db.exec("UPDATE mobile_push_delivery SET payload=json_remove(payload, '$.recipientCode', '$.recipientService')"); }
  finally { db.close(); }
  addTime(appleServerRetryMinimum);
  await restart();
  assert.equal(notices.length, 2);
  assert.equal(notices[1].payload.recipientCode, owner.code);
  assert.equal(notices[1].payload.recipientService, digest(origin()));
  const after = new DatabaseSync(databasePath, { readOnly: true });
  try { assert.deepEqual(JSON.parse(after.prepare('SELECT payload FROM mobile_push_delivery').get().payload), notices[1].payload); }
  finally { after.close(); }
});

test('a queued direct notification is dropped when the pair loses messaging access', async t => {
  const { call, login, notices, addTime, restart, databasePath } = await fixture(t, () => 503);
  const owner = await login('owner'), friend = await login('friend');
  await call('mobile-push-register', friend.token, { token: 'aa'.repeat(32) });
  const { relationship: pending } = await call('request', owner.token, { code: friend.code, version: 0 });
  const { relationship } = await call('respond', friend.token, { code: owner.code, version: pending.version, decision: 'accept' });
  assert.equal((await call('send', owner.token, { code: friend.code, text: 'A synthetic direct message', clientId: randomUUID() })).status, 200);
  assert.equal(notices.length, 1);
  assert.equal((await call('respond', friend.token, { code: owner.code, version: relationship.version, decision: 'remove' })).status, 200);
  assert.equal((await call('messages', friend.token, { code: owner.code })).status, 403);
  addTime(appleServerRetryMinimum);
  await restart();
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS count FROM mobile_push_delivery').get().count, 0); }
  finally { db.close(); }
  assert.equal(notices.length, 1);
});

test('a queued approval notification is dropped when its source is retired', async t => {
  const { call, login, notices, addTime, restart, databasePath } = await fixture(t, () => 503);
  const owner = await login('owner');
  await call('mobile-push-register', owner.token, { token: 'aa'.repeat(32) });
  await call('mobile-source-publish', owner.token, { sourceId, sourceOrigin, sourceName: 'Workspace', agents: [] });
  const event = { sourceId, noticeId: 'queued-before-removal', kind: 'approval' };
  assert.equal((await call('mobile-push-event', owner.token, event)).status, 200);
  assert.equal(notices.length, 1);
  const deliveryCount = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try { return db.prepare('SELECT count(*) AS count FROM mobile_push_delivery').get().count; }
    finally { db.close(); }
  };
  assert.equal(deliveryCount(), 1);
  assert.equal((await call('mobile-source-remove', owner.token, { sourceId })).status, 200);
  addTime(appleServerRetryMinimum);
  await restart();
  assert.equal(deliveryCount(), 0);
  assert.equal((await call('mobile-push-event', owner.token, event)).status, 400);
  assert.equal(notices.length, 1);
});

test('same-account native devices discover Mac catalogs without getting a pairing origin', async t => {
  const { call, login, addTime } = await fixture(t);
  const mac = await login('catalog-owner');
  addTime(60_000);
  const phone = await login('catalog-owner');
  const stranger = await login('catalog-stranger');
  const matrix = { origin: 'https://matrix.example.test:8448', userId: '@owner:matrix.example.test' };
  const snapshot = { actorCode: mac.code, sourceId: 'mac-default', sourceName: 'My Mac', matrix,
    agents: [{ id: 'codex', name: 'Codex', description: '', status: 'available' }] };
  const discover = token => call('mobile-source-list', token, { includeDiscovered: true });

  assert.equal((await call('mobile-source-discover', mac.token, snapshot)).status, 200);
  assert.deepEqual((await discover(phone.token)).sources.map(({ id, origin, online, agents }) =>
    ({ id, origin, online, agents })), [{ id: snapshot.sourceId, origin: undefined, online: true, agents: snapshot.agents }]);
  assert.deepEqual((await discover(phone.token)).matrixConnections, [matrix]);
  assert.deepEqual((await discover(stranger.token)).sources, []);
  assert.deepEqual((await discover(stranger.token)).matrixConnections, []);
  const legacy = await call('mobile-source-list', phone.token);
  assert.deepEqual(legacy.sources, []);
  assert.equal(legacy.matrixConnections, undefined);
  assert.equal((await call('mobile-source-discover', mac.token, {
    ...snapshot, matrix: { ...matrix, origin: 'http://matrix.example.test' },
  })).status, 400);
  assert.equal((await call('mobile-source-discover', mac.token, {
    ...snapshot, matrix: { ...matrix, accessToken: 'unexpected' },
  })).status, 400);
  assert.equal((await call('mobile-source-discover', stranger.token, snapshot)).status, 409);
  assert.equal((await call('mobile-source-discover', phone.token, snapshot)).status, 409);
  assert.equal((await call('mobile-source-publish', mac.token, {
    sourceId: snapshot.sourceId, sourceName: snapshot.sourceName, agents: snapshot.agents, sourceOrigin,
  })).status, 409);
  assert.equal((await call('mobile-source-thread-index', mac.token, { actorCode: mac.code, sourceId: snapshot.sourceId,
    generation: 'test', previous: null, batch: 0, threads: [], complete: true })).status, 404);

  addTime(120_000);
  assert.equal((await discover(phone.token)).sources[0].online, false);
  assert.equal((await call('mobile-source-remove', phone.token, { sourceId: snapshot.sourceId })).status, 200);
  assert.deepEqual((await discover(phone.token)).sources, []);
  assert.deepEqual((await discover(phone.token)).matrixConnections, []);
  assert.equal((await call('mobile-source-discover', mac.token, snapshot)).status, 403);
});

test('retiring a paired Mac removes its suppressed discovery catalog and Matrix hint', async t => {
  const { call, login } = await fixture(t);
  const mac = await login('retired-discovery');
  const agents = [{ id: 'codex', name: 'Codex', description: '', status: 'ready' }];
  const discovery = { actorCode: mac.code, sourceId: 'auto-discovery', sourceName: 'My Mac', agents,
    matrix: { origin: 'https://matrix.example.test', userId: '@owner:matrix.example.test' } };
  const active = { sourceId, sourceOrigin, sourceName: 'My Mac', agents };

  assert.equal((await call('mobile-source-discover', mac.token, discovery)).status, 200);
  assert.equal((await call('mobile-source-publish', mac.token, active)).status, 200);
  const list = () => call('mobile-source-list', mac.token, { includeDiscovered: true });
  assert.deepEqual((await list()).sources.map(row => row.id), [sourceId]);
  assert.deepEqual((await list()).matrixConnections, [discovery.matrix]);
  assert.equal((await call('mobile-source-remove', mac.token, { sourceId })).status, 200);
  assert.deepEqual((await list()).sources, []);
  assert.deepEqual((await list()).matrixConnections, []);
  assert.equal((await call('mobile-source-discover', mac.token, discovery)).status, 403);
});

test('relay returns scoped workspace history cursors and projected send acknowledgements', async t => {
  const { call, login, addTime } = await fixture(t);
  const mac = await login('workspace-history');
  addTime(61_000);
  const phone = await login('workspace-history');
  const other = await login('outsider-history');
  const actor = { actorCode: mac.code, sourceId };
  const agent = { id: 'agent_pi', name: 'Pi', description: '', status: 'ready' };
  const presence = { ...actor, epoch: 1, claim: randomToken() };
  const threadScope = { ...actor, agentId: agent.id, threadId: 'thread' };
  const older = { ...threadScope, operation: 'history', beforeMessageId: 'anchor', clientId: randomUUID() };
  assert.equal((await call('mobile-source-publish', mac.token, { sourceId, sourceName: 'Mac history', agents: [agent] })).status, 200);
  assert.equal((await call('owned-workspace-claim', mac.token, presence)).status, 200);
  assert.equal((await call('owned-workspace-submit', phone.token, { ...older, operation: 'read' })).status, 400);
  assert.equal((await call('owned-workspace-submit', other.token, older)).status, 409);
  const first = await call('owned-workspace-submit', phone.token, older);
  assert.equal(first.status, 200);
  const { request } = await call('owned-workspace-claim', mac.token, presence);
  assert.equal(request.operation, 'history');
  assert.equal(request.beforeMessageId, 'anchor');
  const user = { id: 'first', text: 'Cached on the Mac', role: 'user', createdAt: new Date().toISOString() };
  const page = { id: 'thread', agentId: agent.id, title: 'History', messages: [user], truncated: true, historyCursor: user.id };
  const finish = { ...presence, requestId: first.requestId, result: { thread: page } };
  assert.equal((await call('owned-workspace-finish', mac.token, { ...finish,
    result: { thread: { ...page, historyCursor: 'not-visible' } } })).status, 400);
  assert.equal((await call('owned-workspace-finish', mac.token, finish)).status, 200);
  assert.equal((await call('owned-workspace-result', phone.token, { ...actor, requestId: first.requestId })).thread.historyCursor, user.id);

  const send = await call('owned-workspace-submit', phone.token, {
    ...threadScope, operation: 'send', text: 'Cached on the Mac', clientId: randomUUID(),
  });
  assert.equal(send.status, 200);
  await call('owned-workspace-claim', mac.token, presence);
  assert.equal((await call('owned-workspace-finish', mac.token, {
    ...presence, requestId: send.requestId, result: { thread: { ...page, sentMessageId: user.id } },
  })).status, 200);
  assert.equal((await call('owned-workspace-result', phone.token, { ...actor, requestId: send.requestId })).thread.sentMessageId, user.id);
});
