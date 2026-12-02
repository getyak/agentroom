import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { AgentCardHost } from './agent-card-host.mjs';
import { APIError, PersonalStore } from './store.mjs';

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'agentroom-agent-cards-'));
  const codes = new Map();
  let now = Date.now();
  const options = {
    dataDir: temp, clock: () => now,
    sendCode: async (email, code) => { codes.set(email, code); },
  };
  let service = await openFriendsService(options);
  t.after(async () => {
    await service.close();
    await rm(temp, { recursive: true, force: true });
  });
  async function raw(action, fields = {}, authorization = {}) {
    const url = `http://127.0.0.1:${service.port}/api/friends`;
    const res = await fetch(url, {
      method: 'POST', headers: { Origin: service.origin, 'Content-Type': 'application/json', ...authorization },
      body: JSON.stringify({ action, ...fields }),
    });
    return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
  }
  async function ok(...args) {
    const res = await raw(...args);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }
  async function login(email, browser = false) {
    const identity = browser ? {} : { Authorization: `Bearer ${randomBytes(32).toString('base64url')}` };
    const { challengeId } = await ok('auth-start', { email }, identity);
    const result = await raw('auth-verify', { challengeId, code: codes.get(email), name: email.split('@')[0] }, identity);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return { ...result.body, auth: browser ? { Cookie: result.cookie.split(';')[0] } :
      { Authorization: `Bearer ${result.body.sessionToken}` } };
  }
  async function open(card, fields = {}, auth = {}) {
    const result = await raw('card-open', { token: card.token, ...fields }, auth);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.match(result.cookie, /HttpOnly; SameSite=Strict/);
    return { ...result.body, auth: { ...auth, Cookie: [auth.Cookie, result.cookie.split(';')[0]].filter(Boolean).join('; ') } };
  }
  const create = (auth, fields = {}) => ok('card-create', {
    clientId: randomUUID(), localAgentId: 'local_codex', name: 'Codex', description: '聊聊书', audience: 'public', ...fields,
  }, auth);
  return { raw, ok, open, create, login, databasePath: join(temp, 'friends.sqlite'), advance: ms => { now += ms; }, get now() { return now; }, async restart() {
    const previous = service;
    service = await openFriendsService({ ...options, origin: previous.origin });
    await previous.close();
  } };
}

test('expired approvals cannot hide an active visitor authorization from the owner inbox', async t => {
  const f = await fixture(t);
  const owner = await f.login('retention-owner@example.test');
  const { card } = await f.create(owner.auth);
  const db = new DatabaseSync(f.databasePath);
  try {
    const conversation = db.prepare(`INSERT INTO agent_card_conversations
      (id,card_id,nickname,access,request_id,decision,expires_at,created_at,updated_at) VALUES (?,?,?,'allowed',?,?,?,?,?)`);
    const message = db.prepare(`INSERT INTO agent_card_messages
      (id,conversation_id,client_id,role,text,status,created_at) VALUES (?,?,?,'visitor','Synthetic request','pending',?)`);
    const add = (id, decision, updatedAt, expiresAt) => {
      const request = randomUUID();
      conversation.run(id, card.id, 'Visitor', request, decision, expiresAt, updatedAt, updatedAt);
      message.run(request, id, request, updatedAt);
    };
    db.exec('BEGIN');
    add('active-older-grant', '30d', f.now - 86_400_000, f.now + 10_000);
    for (let i = 0; i < 80; i++) add(`expired-grant-${i}`, 'once', f.now - 7_200_000 + i, f.now - 3_600_000 + i);
    db.exec('COMMIT');
  } finally { db.close(); }
  const { requests } = await f.ok('card-inbox', {}, owner.auth);
  assert.equal(requests.length, 80);
  assert.deepEqual([requests[0].id, requests[0].status], ['active-older-grant', 'allowed']);
  assert(requests.slice(1).every(item => item.status === 'expired'));
});

test('a person can feature only an active public Agent conversation link they own', async t => {
  const f = await fixture(t);
  const owner = await f.login('showcase-owner@example.test');
  const other = await f.login('showcase-other@example.test');
  const id = 'a'.repeat(64);
  const { code } = owner.profile;
  await f.ok('profile-agent-visibility', { agentId: id, name: '书友', visible: true }, owner.auth);
  const { card: foreign } = await f.create(other.auth);
  const { card: restricted } = await f.create(owner.auth, { audience: 'email', recipient: 'showcase-other@example.test' });
  const { card: published } = await f.create(owner.auth);
  const update = card => ({ actorCode: code, bio: '', presence: 'hidden',
    agents: [{ id, description: '聊聊书', sample: '阅读笔记', cardToken: card.token }] });
  assert.equal((await f.raw('profile-update', update(foreign), owner.auth)).status, 400);
  assert.equal((await f.raw('profile-update', update(restricted), owner.auth)).status, 400);
  await f.ok('profile-update', update(published), owner.auth);
  const { link } = await f.ok('invite', { clientId: randomUUID() }, owner.auth);
  const invite = { token: new URLSearchParams(new URL(link.url).hash.slice(1)).get('invite') };
  const preview = async () => (await f.ok('preview', invite)).socialProfile.agents[0];
  assert.equal((await preview()).cardToken, published.token);
  await f.ok('card-revoke', { cardId: published.id }, owner.auth);
  assert.deepEqual(await preview(), { name: '书友', description: '聊聊书', sample: '阅读笔记' });
});

test('shared profile is scoped to the intended recipient and pinned at creation', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner@example.test');
  const recipient = await f.login('reader@example.test', true);
  const stranger = await f.login('stranger@example.test', true);
  const profile = { harness: 'pi', color: 'teal', icon: 'code',
    model: { name: 'shared-model+qa@local', provider: 'openai', thinking: 'medium' } };
  const clientId = randomUUID();
  const fields = { clientId, audience: 'email', recipient: 'reader@example.test', profile };
  const share = await f.create(owner.auth, fields);
  const { token } = share.card;

  for (const auth of [{}, stranger.auth]) {
    const preview = await f.ok('card-preview', { token }, auth);
    assert.equal(preview.eligible, false);
    assert.equal(preview.card.profile, undefined);
  }
  const preview = await f.ok('card-preview', { token }, recipient.auth);
  assert.deepEqual(preview.card.profile, profile);
  assert.deepEqual(await f.create(owner.auth, { ...fields, profile: { model: profile.model,
    icon: profile.icon, color: profile.color, harness: profile.harness } }), share);
  const changed = { ...fields, name: 'Codex', description: '聊聊书', localAgentId: 'local_codex',
    profile: { ...profile, color: 'blue' } };
  assert.equal((await f.raw('card-create', changed, owner.auth)).status, 409);
  const privateFields = { ...changed, clientId: randomUUID(), profile: { ...profile, quota: 1 } };
  assert.equal((await f.raw('card-create', privateFields, owner.auth)).status, 400);
  const opened = await f.open(share.card, {}, recipient.auth);
  const { handoff } = await f.ok('card-handoff', { token }, opened.auth);
  const app = await f.open(share.card, { handoff });
  assert.deepEqual((await f.ok('card-preview', { token }, app.auth)).card.profile, profile);
});

test('public visitor approval is scoped to conversation, survives restart, supports handoff and expires', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner@example.test');
  const clientId = randomUUID();
  const { card, url } = await f.create(owner.auth, { clientId });
  assert.match(url, /\/friends#card=[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(await f.create(owner.auth, { clientId }), { card, url });
  const listed = (await f.ok('card-list', {}, owner.auth)).cards[0];
  assert.equal(listed.url, url);
  assert.equal(listed.clientId, clientId);
  assert.equal((await f.raw('card-create', { clientId, audience: 'public' })).status, 403);
  const { token } = card;
  assert.deepEqual((await f.ok('card-preview', { token })).card, {
    name: 'Codex', description: '聊聊书', ownerName: 'owner', audience: 'public',
  });
  assert.equal((await f.raw('card-view', { token })).status, 401);
  const visitor = await f.open(card, { nickname: '读者' });
  const other = await f.open(card, { nickname: '读者' });
  assert.notEqual(visitor.conversation.id, other.conversation.id);
  assert.equal((await f.ok('card-preview', { token }, visitor.auth)).canResume, true);
  const staleTab = { token, conversationId: visitor.conversation.id };
  for (const [action, fields] of [['card-view', staleTab], ['card-handoff', staleTab],
    ['card-send', { ...staleTab, clientId: randomUUID(), text: '旧页草稿' }]]) {
    const response = await f.raw(action, fields, other.auth);
    assert.equal(response.status, 409);
    assert.equal(response.body.error.code, 'card_conversation_changed');
  }
  const invalidConversation = await f.raw('card-view', { token, conversationId: 'wrong' }, other.auth);
  assert.equal(invalidConversation.status, 400);
  assert.deepEqual((await f.ok('card-view', { token, conversationId: other.conversation.id }, other.auth)).messages, []);

  const send = { token, clientId: randomUUID(), text: '最近看过什么书？' };
  assert.equal((await f.raw('card-send', send, { ...visitor.auth, Origin: 'https://unrelated.example.test' })).status, 403);
  assert.equal((await f.ok('card-send', send, visitor.auth)).access, 'pending');
  assert.equal((await f.ok('card-send', send, visitor.auth)).messages.length, 1);
  assert.equal((await f.raw('card-send', { ...send, text: '重用标识' }, visitor.auth)).status, 409);
  assert.equal((await f.ok('card-work', {}, owner.auth)).jobs.length, 0);
  assert.equal((await f.ok('card-view', { token }, other.auth)).access, 'unrequested');
  assert.equal((await f.ok('card-view', { token }, other.auth)).messages.length, 0);

  const [request] = (await f.ok('card-inbox', {}, owner.auth)).requests;
  assert.equal(request.id, visitor.conversation.id);
  assert.equal(request.status, 'pending');
  assert.equal(request.text, send.text);
  assert.equal(request.requestedAt, f.now);
  const decision = { conversationId: request.id, requestId: request.requestId, decision: 'once' };
  assert.equal((await f.raw('card-decide', decision, visitor.auth)).status, 403);
  assert.equal((await f.ok('card-decide', decision, owner.auth)).requests[0].expiresAt, f.now + 3600_000);
  assert.equal((await f.ok('card-decide', decision, owner.auth)).requests[0].expiresAt, f.now + 3600_000);

  const [job] = (await f.ok('card-work', {}, owner.auth)).jobs;
  const claim = { jobId: job.id, claim: randomBytes(32).toString('base64url') };
  assert.equal((await f.raw('card-finish', { ...claim, text: '提前发布' }, owner.auth)).status, 403);
  assert.equal((await f.ok('card-claim', claim, owner.auth)).context.request, send.text);
  assert.equal((await f.raw('card-claim', { ...claim, claim: randomBytes(32).toString('base64url') }, owner.auth)).status, 403);

  await f.restart();
  assert.equal((await f.ok('card-claim', claim, owner.auth)).context.request, send.text);
  await f.ok('card-finish', { ...claim, text: '《海边的卡夫卡》' }, owner.auth);
  await f.ok('card-finish', { ...claim, text: '《海边的卡夫卡》' }, owner.auth);

  const { handoff } = await f.ok('card-handoff', { token }, visitor.auth);
  const secondCard = (await f.create(owner.auth)).card;
  assert.equal((await f.raw('card-open', { token: secondCard.token, handoff })).status, 409);
  const app = await f.open(card, { handoff });
  assert.deepEqual(app.conversation, visitor.conversation);
  assert.deepEqual(app.messages.map(item => item.text), [send.text, '《海边的卡夫卡》']);
  assert.ok(app.messages.every(message => message.createdAt === f.now));
  assert.equal((await f.raw('card-open', { token, handoff })).status, 409);

  const next = { token, clientId: randomUUID(), text: '这本书讲什么？' };
  assert.equal((await f.ok('card-send', next, app.auth)).busy, true);
  const [followup] = (await f.ok('card-work', {}, owner.auth)).jobs;
  const followClaim = { jobId: followup.id, claim: randomBytes(32).toString('base64url') };
  assert.deepEqual((await f.ok('card-claim', followClaim, owner.auth)).context.history, [
    { role: 'visitor', text: send.text }, { role: 'agent', text: '《海边的卡夫卡》' },
  ]);
  f.advance(3600_001);
  assert.equal((await f.raw('card-finish', { ...followClaim, text: '晚到的回复' }, owner.auth)).status, 403);
  const expired = await f.ok('card-view', { token }, app.auth);
  assert.equal(expired.access, 'unrequested');
  assert.equal(expired.messages.at(-1).status, 'failed');
  const [historic] = (await f.ok('card-inbox', {}, owner.auth)).requests;
  assert.deepEqual([historic.requestId, historic.status, historic.decision, historic.requestedAt],
    [request.requestId, 'expired', 'once', request.requestedAt]);
  assert.equal((await f.raw('card-decide', { ...decision, decision: 'deny' }, owner.auth)).status, 409);
  assert.equal((await f.raw('card-finish', { ...followClaim, text: '延误结果' }, owner.auth)).status, 403);
  assert.equal((await f.ok('card-send', { ...next, clientId: randomUUID() }, app.auth)).access, 'pending');
  assert.equal((await f.raw('card-decide', decision, owner.auth)).status, 409);
  const renewed = (await f.ok('card-inbox', {}, owner.auth)).requests[0];
  await f.ok('card-decide', { ...decision, requestId: renewed.requestId, decision: 'deny' }, owner.auth);
  assert.equal((await f.ok('card-view', { token }, app.auth)).access, 'denied');
  assert.equal((await f.raw('card-send', { ...next, clientId: randomUUID() }, app.auth)).status, 403);
});

test('email and friend invitations require a matching verified account and allow direct chat', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner@example.test');
  const email = (await f.create(owner.auth, { audience: 'email', recipient: ' Guest@example.test ' })).card;
  assert.equal(Object.hasOwn(email, 'recipient'), false);
  assert.equal((await f.ok('card-preview', { token: email.token })).authRequired, true);
  assert.equal((await f.raw('card-open', { token: email.token })).status, 401);
  const wrong = await f.login('wrong@example.test', true);
  assert.equal((await f.raw('card-open', { token: email.token }, wrong.auth)).status, 403);
  const guest = await f.login('guest@example.test', true);
  assert.equal((await f.ok('card-preview', { token: email.token }, guest.auth)).eligible, true);
  const conversation = await f.open(email, {}, guest.auth);
  assert.equal(conversation.access, 'allowed');
  const cardCookie = { Cookie: conversation.auth.Cookie.split('; ').at(-1) };
  assert.equal((await f.raw('card-view', { token: email.token }, cardCookie)).status, 401);
  const { handoff } = await f.ok('card-handoff', { token: email.token }, conversation.auth);
  const delegated = await f.open(email, { handoff });
  assert.equal((await f.ok('card-view', { token: email.token }, delegated.auth)).conversation.id, conversation.conversation.id);
  assert.equal((await f.ok('card-send', { token: email.token, clientId: randomUUID(), text: '你好' }, conversation.auth)).busy, true);
  assert.equal((await f.ok('card-work', {}, owner.auth)).jobs.length, 1);
  const swapped = { Cookie: wrong.auth.Cookie + '; ' + conversation.auth.Cookie.split('; ').at(-1) };
  assert.equal((await f.raw('card-view', { token: email.token }, swapped)).status, 403);
  assert.equal((await f.raw('card-list', {}, guest.auth)).status, 403);

  assert.equal((await f.raw('card-create', {
    clientId: randomUUID(), localAgentId: 'local_codex', name: 'Codex', audience: 'friend', recipient: guest.profile.code,
  }, owner.auth)).status, 403);
  const { relationship } = await f.ok('request', { code: guest.profile.code, version: 0 }, owner.auth);
  const accepted = await f.ok('respond', { code: owner.profile.code, version: relationship.version, decision: 'accept' }, guest.auth);
  const friend = (await f.create(owner.auth, { audience: 'friend', recipient: guest.profile.code })).card;
  const friendChat = await f.open(friend, {}, guest.auth);
  assert.equal(friendChat.access, 'allowed');
  await f.ok('card-send', { token: friend.token, clientId: randomUUID(), text: '朋友的任务' }, friendChat.auth);
  const job = (await f.ok('card-work', {}, owner.auth)).jobs.find(row => row.cardId === friend.id);
  const claim = { jobId: job.id, claim: randomBytes(32).toString('base64url') };
  await f.ok('card-claim', claim, owner.auth);
  await f.ok('respond', { code: owner.profile.code, version: accepted.relationship.version, decision: 'remove' }, guest.auth);
  assert.equal((await f.raw('card-open', { token: friend.token }, friendChat.auth)).status, 403);
  assert.equal((await f.raw('card-finish', { ...claim, text: '失效的回复' }, owner.auth)).status, 403);
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs.map(job => job.cardId), [email.id]);
  const otherRequest = await f.ok('request', { code: owner.profile.code, version: accepted.relationship.version + 1 }, guest.auth);
  await f.ok('respond', { code: guest.profile.code, version: otherRequest.relationship.version, decision: 'accept' }, owner.auth);
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs.map(job => job.cardId), [email.id]);
  assert.equal((await f.ok('card-view', { token: friend.token }, friendChat.auth)).messages[0].status, 'denied');
});

test('anonymous quotas and pending requests stay scoped to each card', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner@example.test');
  const victim = (await f.create(owner.auth)).card;
  const noisy = (await f.create(owner.auth)).card;
  const victimGuest = await f.open(victim);
  await f.ok('card-send', { token: victim.token, clientId: randomUUID(), text: '同一地址的正常访客' }, victimGuest.auth);
  f.advance(1);
  const guests = [];
  for (let i = 0; i < 24; i++) {
    const guest = await f.open(noisy);
    guests.push(guest);
    await f.ok('card-send', { token: noisy.token, clientId: randomUUID(), text: `访客 ${i}` }, guest.auth);
  }
  assert.equal((await f.raw('card-open', { token: noisy.token })).status, 429);
  assert.equal((await f.open(victim)).access, 'unrequested');
  const { requests } = await f.ok('card-inbox', {}, owner.auth);
  assert.equal(requests.length, 25);
  assert.deepEqual(requests.slice(0, 2).map(row => row.cardId), [noisy.id, victim.id]);
  f.advance(86_400_001);
  assert.equal((await f.ok('card-inbox', {}, owner.auth)).requests.length, 0);
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs, []);
  const expired = await f.ok('card-view', { token: noisy.token }, guests[0].auth);
  assert.equal(expired.access, 'unrequested');
  assert.equal(expired.messages[0].status, 'failed');
  assert.equal((await f.ok('card-send', {
    token: noisy.token, clientId: randomUUID(), text: '续发请求',
  }, guests[0].auth)).access, 'pending');
});

test('aged anonymous attempts are pruned and an approved conversation keeps its messages', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner@example.test');
  const { card } = await f.create(owner.auth);
  const { token } = card;
  const empty = await f.open(card);
  const neverAllowed = await f.open(card);
  const trustedGuest = await f.open(card);
  await f.ok('card-send', { token, clientId: randomUUID(), text: '后来过期' }, neverAllowed.auth);
  await f.ok('card-send', { token, clientId: randomUUID(), text: '留存的申请' }, trustedGuest.auth);
  const { id, requestId } = (await f.ok('card-inbox', {}, owner.auth)).requests.find(row => row.id === trustedGuest.conversation.id);
  await f.ok('card-decide', { conversationId: id, requestId, decision: 'once' }, owner.auth);
  const [job] = (await f.ok('card-work', {}, owner.auth)).jobs;
  const claim = { jobId: job.id, claim: randomBytes(32).toString('base64url') };
  await f.ok('card-claim', claim, owner.auth);
  await f.ok('card-finish', { ...claim, text: '留存的回复' }, owner.auth);
  f.advance(86_400_001);
  await f.open(card);
  assert.equal((await f.raw('card-view', { token }, empty.auth)).status, 401);
  assert.equal((await f.ok('card-view', { token }, neverAllowed.auth)).messages.length, 1);
  f.advance(7 * 86_400_000);
  await f.open(card);
  assert.equal((await f.raw('card-view', { token }, neverAllowed.auth)).status, 401);
  assert.deepEqual((await f.ok('card-view', { token }, trustedGuest.auth)).messages.map(row => row.text),
    ['留存的申请', '留存的回复']);
});

test('approval and withdrawal bind to source device, support day grants and stop an in-flight reply', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner@example.test');
  f.advance(60_001);
  const otherDevice = await f.login('owner@example.test');
  assert.equal(owner.profile.code, otherDevice.profile.code);
  for (const [decision, days] of [['1d', 1], ['7d', 7], ['30d', 30]]) {
    const { card } = await f.create(owner.auth);
    const guest = await f.open(card);
    await f.ok('card-send', { token: card.token, clientId: randomUUID(), text: '请回复' }, guest.auth);
    assert.equal((await f.ok('card-inbox', {}, otherDevice.auth)).requests.length, 0);
    assert.equal((await f.ok('card-list', {}, otherDevice.auth)).cards.length, 0);
    const request = (await f.ok('card-inbox', {}, owner.auth)).requests.find(row => row.cardId === card.id);
    const input = { conversationId: request.id, requestId: request.requestId, decision };
    assert.equal((await f.raw('card-decide', input, otherDevice.auth)).status, 404);
    await f.ok('card-decide', input, owner.auth);
    assert.equal((await f.ok('card-view', { token: card.token }, guest.auth)).expiresAt, f.now + days * 86_400_000);
    const job = (await f.ok('card-work', {}, owner.auth)).jobs.find(row => row.cardId === card.id);
    const claim = { jobId: job.id, claim: randomBytes(32).toString('base64url') };
    assert.equal((await f.raw('card-claim', claim, otherDevice.auth)).status, 403);
    await f.ok('card-claim', claim, owner.auth);
    if (days === 7) {
      const staleMobile = { ...input, decision: 'deny', expectedStatus: 'pending' };
      assert.equal((await f.raw('card-decide', staleMobile, owner.auth)).status, 409);
      assert.equal((await f.ok('card-view', { token: card.token }, guest.auth)).access, 'allowed');
      await f.ok('card-decide', { ...input, decision: 'deny' }, owner.auth);
      assert.equal((await f.ok('card-view', { token: card.token }, guest.auth)).access, 'denied');
    } else {
      assert.equal((await f.raw('card-revoke', { cardId: card.id }, otherDevice.auth)).status, 404);
      await f.ok('card-revoke', { cardId: card.id }, owner.auth);
      assert.equal((await f.raw('card-view', { token: card.token }, guest.auth)).status, 404);
    }
    assert.equal((await f.raw('card-finish', { ...claim, text: '迟到结果' }, owner.auth)).status, 403);
  }
});

test('pending question resumes on its source host and a tool read rechecks withdrawal', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner@example.test');
  const dataDir = await mkdtemp(join(tmpdir(), 'agentroom-card-revocation-'));
  await mkdir(join(dataDir, '.codex'));
  await writeFile(join(dataDir, '.codex/auth.json'), JSON.stringify({ OPENAI_API_KEY: 'synthetic-card-test' }), { mode: 0o600 });
  const store = new PersonalStore(dataDir);
  const calls = [];
  const friends = {
    origin: 'https://friends.example.test',
    session: { profileCode: owner.profile.code, credentialRef: 'source-test-session' },
    async act({ action, ...fields }) {
      calls.push(action);
      const { status, body } = await f.raw(action, fields, owner.auth);
      if (status !== 200) throw new APIError(status, body.error.code, body.error.message);
      return body;
    },
  };
  const opening = '京都で一人旅に向く街を教えてください。';
  let decision;
  let executions = 0;
  const reads = [];
  let stopped = false;
  const host = new AgentCardHost(store, friends, null, {
    deps: { home: dataDir, env: { PATH: process.env.PATH } },
    resolveBinding: async () => ({ backend: 'codex', execution: { agentId: 'codex', model: 'synthetic' }, fingerprint: 'test' }),
    async runAgent({ beforeDispatch, signal, toolSession }) {
      executions++;
      await beforeDispatch();
      const read = () => fetch(toolSession.endpoint, { method: 'POST',
        headers: { authorization: `Bearer ${toolSession.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'room_read', arguments: {}, callId: 'same-read' }) });
      const initial = await read();
      reads.push({ status: initial.status, body: await initial.json() });
      await f.ok('card-decide', { ...decision, decision: 'deny' }, owner.auth);
      const after = await read();
      reads.push({ status: after.status, body: await after.json() });
      stopped = signal.aborted;
      return { markdown: 'WITHDRAWN_REPLY' };
    },
  });
  t.after(async () => { await host.close(); store.close(); await rm(dataDir, { recursive: true, force: true }); });

  const { card } = await host.create({ action: 'card-create', clientId: randomUUID(), localAgentId: 'local_codex',
    name: '旅行 Agent', description: '讨论旅行计划', audience: 'public' });
  const visitor = await f.open(card, { nickname: '旅行者' });
  const send = { token: card.token, clientId: randomUUID(), text: opening };
  assert.equal((await f.ok('card-send', send, visitor.auth)).access, 'pending');
  await host.tick();
  assert.equal(executions, 0);

  const [request] = (await f.ok('card-inbox', {}, owner.auth)).requests;
  decision = { conversationId: request.id, requestId: request.requestId, decision: 'once' };
  await f.ok('card-decide', decision, owner.auth);
  await host.tick();

  assert.equal(executions, 1);
  assert.equal(reads[0].status, 200);
  assert.equal(reads[0].body.result.task, opening);
  assert.equal(reads[1].status, 403);
  assert.equal(reads[1].body.error.code, 'card_access_denied');
  assert.equal(reads[1].body.result, undefined);
  assert.equal(stopped, true);
  assert.equal(calls.includes('card-finish'), false);
  const view = await f.ok('card-view', { token: card.token }, visitor.auth);
  assert.equal(view.access, 'denied');
  assert.deepEqual(view.messages.map(({ role, text, status }) => ({ role, text, status })),
    [{ role: 'visitor', text: opening, status: 'denied' }]);
});
