import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { createPersonalServer } from './index.mjs';
import { digest } from './store.mjs';

const token = () => randomBytes(32).toString('base64url');
async function request(url, body, options = {}) {
  const headers = {
    ...(body && { 'Content-Type': 'application/json' }),
    ...(options.token && { Authorization: 'Bearer ' + options.token }),
    ...options.headers,
  };
  const response = await fetch(url, { method: options.method || (body ? 'POST' : 'GET'), headers,
    ...(body && { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
}
async function ok(result) {
  const reply = await result;
  assert.ok(reply.status >= 200 && reply.status < 300, JSON.stringify(reply.body));
  return reply.body;
}

test('iPhone and desktop share a work thread through the opt-in Mac listener with real Friends proof', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-mobile-companion-http-'));
  const codes = new Map();
  let clock = Date.now();
  const sentPush = new EventEmitter(), workspaceEvents = new EventEmitter();
  const pushed = [];
  let friends, app;
  t.after(async () => {
    try { await app?.close(); } finally {
      await friends?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  friends = await openFriendsService({ dataDir: join(directory, 'friends'), clock: () => clock,
    sendCode: async (email, code) => { codes.set(email, code); },
    sendPush: async (deviceToken, payload) => { pushed.push({ deviceToken, payload }); sentPush.emit('push'); return 200; },
  });
  const endpoint = friends.origin + '/api/friends';
  const email = 'source-fixture@example.test';
  const friendsAction = (action, input, credential) => request(endpoint, { action, ...input }, { token: credential });
  async function login(address = email, name = 'Fixture Owner') {
    const identity = token();
    const { challengeId } = await ok(friendsAction('auth-start', { email: address }, identity));
    return ok(friendsAction('auth-verify', { challengeId, code: codes.get(address), name }, identity));
  }
  const phone = await login();
  const pushToken = randomBytes(32).toString('hex');
  await ok(friendsAction('mobile-push-register', { token: pushToken }, phone.sessionToken));
  clock += 60_000;
  const sourceOrigin = 'https://source.example.test';
  const pairingCode = token();
  const execute = async () => ({ markdown: 'Isolated Agent reply' });
  app = await createPersonalServer({
    dataDir: join(directory, 'desktop'), port: 0, friendsOrigin: friends.origin,
    discoverLocalAgents: async () => ({ agents: [{ id: 'pi', name: 'Pi', installed: true, auth: { status: 'configured' },
      execution: { supported: true } }] }),
    executeLocalAgent: execute, onChange: () => workspaceEvents.emit('update'),
    agentCardBinding: async () => ({ backend: 'pi', execution: { agentId: 'pi', provider: 'fixture', model: 'fixture' }, fingerprint: 'fixture' }),
    agentCardExecutor: { execute, close: async () => {} },
    mobileCompanion: { port: 0, publicOrigin: sourceOrigin, ownerCode: phone.profile.code, pairingCodeHash: digest(pairingCode),
      sourceName: 'Fixture Mac', agentIds: ['agent_pi'], allowApprovals: true, allowSharing: true },
  });
  const macAddress = await app.listen();
  const desktop = (path, body) => request('http://127.0.0.1:' + macAddress.port + '/api' + path, body);
  const macStart = await ok(desktop('/friends', { action: 'auth-start', email }));
  const mac = await ok(desktop('/friends', { action: 'auth-verify', challengeId: macStart.challengeId, code: codes.get(email) }));
  assert.equal(mac.profile.code, phone.profile.code);
  await ok(desktop('/contacts/local', { agentIds: ['pi'], clientId: randomUUID() }));
  const initial = await ok(desktop('/chats', { kind: 'direct', memberIds: ['agent_pi'], clientId: randomUUID() }));

  const mobileAddress = app.mobileCompanion.address();
  const mobileBase = 'http://127.0.0.1:' + mobileAddress.port + '/api/mobile/v1';
  const prove = async (origin = sourceOrigin) => (await ok(friendsAction('mobile-proof', { sourceOrigin: origin }, phone.sessionToken))).proof;
  const wrongProof = await prove('https://other-source.example.test');
  const pairing = { pairingCode, deviceName: 'Fixture Phone', clientId: randomUUID() };
  assert.equal((await request(mobileBase + '/pair', pairing, { token: wrongProof })).status, 401);
  assert.equal((await request(mobileBase + '/pair', pairing, { token: phone.sessionToken })).status, 401);
  const proof = await prove();
  const { deviceToken, sourceId } = await ok(request(mobileBase + '/pair', pairing, { token: proof }));
  const mobile = (path, body) => request(mobileBase + path, body, { token: proof, headers: { 'X-AgentRoom-Device': deviceToken } });
  assert.equal((await desktop('/mobile/v1/state')).status, 404);
  const state = await ok(mobile('/state'));
  assert.equal(state.sourceId, sourceId);
  assert.equal(state.explicitShareAudience, true);
  assert.deepEqual(state.agents.map(agent => agent.id), ['agent_pi']);
  assert.deepEqual(state.threads.map(thread => thread.id), [initial.id]);

  const opened = await ok(mobile('/agents/agent_pi/open', { clientId: randomUUID() }));
  assert.equal(opened.thread.id, initial.id);
  const message = { text: 'Continue in the original chat', clientId: randomUUID() };
  await ok(mobile('/threads/' + initial.id + '/messages', message));
  await ok(mobile('/threads/' + initial.id + '/messages', message));
  await until(workspaceEvents, 'update', () => app.store.get('thread', initial.id).messages
    .some(item => item.role === 'assistant' && item.text === 'Isolated Agent reply'));
  const canonical = await ok(desktop('/threads/' + initial.id));
  assert.deepEqual(canonical.messages.filter(item => item.role === 'user').map(item => item.text), [message.text]);

  const share = await ok(mobile('/agents/agent_pi/share', { clientId: randomUUID() }));
  assert.equal((await ok(mobile('/agents/agent_pi/shares'))).shares[0].id, share.cardId);
  const card = (await ok(desktop('/friends', { action: 'card-list' }))).cards[0];
  assert.equal(card.id, share.cardId);

  const visitor = await request(endpoint, { action: 'card-open', token: card.token, nickname: 'Visitor' },
    { headers: { Origin: friends.origin } });
  const openedCard = await ok(visitor);
  const guestHeaders = { Origin: friends.origin, Cookie: visitor.cookie.split(';')[0] };
  const firstQuestion = 'Private fixture question';
  await ok(request(endpoint, { action: 'card-send', token: card.token, conversationId: openedCard.conversation.id,
    clientId: randomUUID(), text: firstQuestion }, { headers: guestHeaders }));
  const notice = await until(sentPush, 'push', () => pushed.find(record => record.payload.kind === 'approval'));
  assert.equal(notice.deviceToken, pushToken);
  assert.equal(notice.payload.sourceId, sourceId);
  assert.equal(JSON.stringify(notice.payload).includes(firstQuestion), false);
  const approval = (await ok(mobile('/state'))).approvals.find(record => record.id === notice.payload.noticeId);
  assert.equal(approval.preview, firstQuestion);
  const response = await ok(mobile('/decisions/' + approval.id, { choice: 'once', version: approval.version, clientId: randomUUID() }));
  assert.equal(response.thread, null);
  assert.equal((await ok(request(endpoint, { action: 'card-view', token: card.token }, { headers: guestHeaders }))).access, 'allowed');

  const revokePath = '/agents/agent_pi/shares/' + share.cardId + '/revoke';
  assert.equal((await desktop('/friends', { action: 'card-revoke', cardId: share.cardId, localAgentId: 'wrong_agent' })).status, 404);
  await ok(mobile(revokePath, {}));
  await ok(mobile(revokePath, {}));
  assert.deepEqual((await ok(mobile('/agents/agent_pi/shares'))).shares, []);

  const recipientEmail = 'mobile-share-recipient@example.test';
  const recipient = await login(recipientEmail, 'Fixture Recipient');
  const input = { clientId: randomUUID(), audience: 'email', recipient: recipientEmail };
  const restricted = await ok(mobile('/agents/agent_pi/share', input));
  assert.deepEqual(await ok(mobile('/agents/agent_pi/share', input)), restricted);
  const { cards: [restrictedCard] } = await ok(desktop('/friends', { action: 'card-list' }));
  assert.equal(restricted.cardId, restrictedCard.id);
  assert.deepEqual((await ok(mobile('/agents/agent_pi/shares'))).shares,
    [{ id: restricted.cardId, url: restricted.url, audience: 'email' }]);
  assert.equal((await friendsAction('card-open', { token: restrictedCard.token }, phone.sessionToken)).status, 403);
  const recipientChat = await ok(friendsAction('card-open', { token: restrictedCard.token }, recipient.sessionToken));
  assert.equal(recipientChat.access, 'allowed');

  await ok(mobile('/agents/agent_pi/shares/' + restricted.cardId + '/revoke', {}));
  const replay = await mobile('/agents/agent_pi/share', input);
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error.code, 'card_share_revoked');
  const conflict = await mobile('/agents/agent_pi/share', { ...input, name: 'Changed while retrying' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'card_request_changed');
  const replacement = await ok(mobile('/agents/agent_pi/share', { ...input, clientId: randomUUID() }));
  assert.notEqual(replacement.cardId, restricted.cardId);

  await ok(friendsAction('auth-logout', {}, phone.sessionToken));
  assert.equal((await mobile('/state')).status, 401);
});

function until(events, event, ready) {
  return new Promise((resolve, reject) => {
    const clean = () => { clearTimeout(timeout); events.off(event, check); };
    const check = () => {
      const result = ready();
      if (result) { clean(); resolve(result); }
    };
    const timeout = setTimeout(() => { clean(); reject(new Error('Fixture event timed out')); }, 6000);
    events.on(event, check);
    check();
  });
}

test('an occupied companion port leaves the desktop workspace available', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-mobile-occupied-'));
  const occupied = createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally {
      await new Promise(resolve => occupied.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });
  app = await createPersonalServer({
    dataDir: directory, port: 0, assistantManager: false,
    discoverLocalAgents: async () => ({ agents: [] }),
    mobileCompanion: {
      port: occupied.address().port, publicOrigin: 'https://source.example.test',
      ownerCode: 'AR-AAAA-BBBB-CCCC', pairingCodeHash: digest(token()),
      sourceName: 'Fixture Mac', agentIds: ['agent_pi'],
    },
  });
  const desktop = await app.listen();
  const workspace = await ok(request('http://127.0.0.1:' + desktop.port + '/api/workspace/status'));
  assert.equal(workspace.mobileCompanion, 'listener_unavailable');
  assert.equal(workspace.blockingRuns, 0);
});
