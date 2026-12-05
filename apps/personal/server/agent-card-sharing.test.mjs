import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { AgentCardHost } from './agent-card-host.mjs';
import { APIError, PersonalStore } from './store.mjs';
import { checkFriendsRelease } from '../../../dev/check-friends-release.mjs';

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
      method: action ? 'POST' : 'GET', headers: { Origin: service.origin, 'Content-Type': 'application/json', ...authorization },
      body: action ? JSON.stringify({ action, ...fields }) : undefined,
    });
    return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie'), cache: res.headers.get('cache-control') };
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
  const received = (account, before) => ok('card-received', { actorCode: account.profile.code, before }, account.auth);
  return { raw, ok, open, create, login, received, databasePath: join(temp, 'friends.sqlite'), advance: ms => { now += ms; }, get now() { return now; }, async restart() {
    const previous = service;
    service = await openFriendsService({ ...options, origin: previous.origin });
    await previous.close();
  } };
}

test('contact rosters expose only current shares between the exact verified friends', async t => {
  const f = await fixture(t);
  const owner = await f.login('roster-owner@example.test');
  const friend = await f.login('roster-friend@example.test', true);
  const other = await f.login('roster-other@example.test', true);
  const [ownerCode, friendCode, otherCode] = [owner, friend, other].map(account => account.profile.code);
  const owned = (recipientCode, auth = owner.auth) => f.ok('card-owned-shares', { actorCode: ownerCode, recipientCode }, auth);
  const received = (ownerCode, auth = friend.auth) => f.ok('card-received', { actorCode: friendCode, ownerCode }, auth);
  const email = async (recipient, options = {}) => (await f.create(owner.auth, { audience: 'email', recipient, ...options })).card;
  const addressed = await email('roster-friend@example.test', { requireApproval: true });
  const similar = await email('roster-other@example.test', { requireApproval: true });
  assert.deepEqual((await owned(friendCode)).shares, []);
  assert.deepEqual((await received(ownerCode)).invitations, []);
  assert.deepEqual((await f.received(friend)).invitations.map(invitation => invitation.id), [addressed.id]);

  const { relationship } = await f.ok('request', { code: friendCode, version: 0 }, owner.auth);
  const accepted = await f.ok('respond', { code: ownerCode, version: relationship.version, decision: 'accept' }, friend.auth);
  const direct = async options => (await f.create(owner.auth, { audience: 'friend', recipient: friendCode, ...options })).card;
  const anotherGrant = await direct({});
  const distinctAgent = await direct({ localAgentId: 'other-agent' });
  const revoked = await direct({});
  const expired = await direct({ shareDuration: '1d' });
  const declined = await direct({});
  const publicCard = (await f.create(owner.auth)).card;
  await f.open(publicCard, {}, friend.auth);
  await f.ok('card-revoke', { cardId: revoked.id }, owner.auth);
  await f.ok('card-received-answer', { actorCode: friendCode, cardId: declined.id, decision: 'decline' }, friend.auth);
  await f.ok('card-received-answer', { actorCode: friendCode, cardId: expired.id, decision: 'accept' }, friend.auth);
  f.advance(86_400_001);

  const outgoing = (await owned(friendCode)).shares;
  const incoming = (await received(ownerCode)).invitations;
  const expected = [addressed.id, anotherGrant.id, distinctAgent.id].sort();
  assert.deepEqual(outgoing.map(share => share.id).sort(), expected);
  assert.deepEqual(incoming.map(invitation => invitation.id).sort(), expected);
  assert.equal(new Set(incoming.map(invitation => invitation.agent.name)).size, 1);
  assert.equal(new Set(incoming.map(invitation => invitation.agent.id)).size, 2);
  for (const row of incoming) assert.equal(outgoing.find(share => share.id === row.id)?.agentId, row.agent.id);
  assert.equal(incoming.find(invitation => invitation.id === addressed.id).requiresApproval, true);
  assert.deepEqual((await owned(otherCode)).shares, []);
  assert.deepEqual((await received(otherCode)).invitations, []);
  assert.equal((await f.raw('card-owned-shares', { actorCode: ownerCode, recipientCode: friendCode }, other.auth)).status, 409);
  assert.equal((await f.raw('card-received', { actorCode: friendCode, ownerCode }, other.auth)).status, 409);
  assert.ok((await f.ok('card-owned-shares', { actorCode: ownerCode }, owner.auth)).shares.some(share => share.id === similar.id));
  assert.ok((await f.received(friend)).invitations.some(invitation => invitation.id === expired.id));

  await f.ok('respond', { code: ownerCode, version: accepted.relationship.version, decision: 'remove' }, friend.auth);
  assert.deepEqual((await owned(friendCode)).shares, []);
  assert.deepEqual((await received(ownerCode)).invitations, []);
});

test('Agent share onboarding is an audience-scoped, immutable presentation snapshot', async t => {
  const f = await fixture(t);
  const owner = await f.login('guide-owner@example.test');
  const guest = await f.login('guide-guest@example.test', true);
  const stranger = await f.login('guide-stranger@example.test', true);
  const guide = { welcome: 'Bring a messy outline.', starters: ['Summarize this outline', 'Find missing sections'],
    motion: { entrance: 'rise', avatar: 'float', cue: 'glow' } };
  const input = { audience: 'email', recipient: 'guide-guest@example.test', clientId: randomUUID(), onboarding: guide };
  const { card } = await f.create(owner.auth, input);
  assert.deepEqual(card.onboarding, guide);
  const preview = async (token, auth) => (await f.ok('card-preview', { token }, auth)).card.onboarding;
  for (const auth of [{}, stranger.auth]) assert.equal(await preview(card.token, auth), undefined);
  assert.deepEqual(await preview(card.token, guest.auth), guide);
  assert.deepEqual((await f.received(guest)).invitations[0].agent.onboarding, guide);
  await f.restart();
  const reordered = { motion: { cue: 'glow', avatar: 'float', entrance: 'rise' }, starters: guide.starters, welcome: ' Bring a messy outline. ' };
  assert.equal((await f.create(owner.auth, { ...input, onboarding: reordered })).card.id, card.id);
  await assert.rejects(f.create(owner.auth, { ...input, onboarding: { welcome: 'Changed' } }), /card_request_changed/);
  const { card: publicCard } = await f.create(owner.auth, { onboarding: guide });
  assert.deepEqual(await preview(publicCard.token, {}), guide);
  const opened = await f.open(publicCard);
  assert.equal(opened.messages.length, 0);
  assert.equal((await f.ok('card-work', {}, owner.auth)).jobs.length, 0);
  const { card: legacyCard } = await f.create(owner.auth);
  assert.equal(await preview(legacyCard.token, {}), undefined);
  for (const onboarding of [null, { welcome: 'x'.repeat(201) }, { starters: ['one', 'two', 'three', 'four'] },
    { starters: ['x'.repeat(161)] }, { starters: ['same', ' same '] }, { motion: { avatar: 'spin' } },
    { motion: { duration: 400 } }, { instructions: 'hidden' }]) {
    await assert.rejects(f.create(owner.auth, { onboarding }), /invalid_input/);
  }
});

test('a signed-in Web owner decides the exact Agent access request and only the publisher executes it', async t => {
  const f = await fixture(t);
  const source = await f.login('access-owner@example.test');
  const recipient = await f.login('access-reader@example.test', true);
  const outsider = await f.login('access-other@example.test', true);
  f.advance(60_001);
  const browser = await f.login('access-owner@example.test', true);
  f.advance(60_001);
  const secondSource = await f.login('access-owner@example.test');
  const { card } = await f.create(source.auth, {
    audience: 'email', recipient: 'access-reader@example.test', requireApproval: true, shareDuration: '1d',
  });
  const { card: publicCard } = await f.create(secondSource.auth);
  const guest = await f.open(publicCard, { nickname: 'Separate visitor' });
  const publicRequest = await f.ok('card-send', {
    token: publicCard.token, conversationId: guest.conversation.id, clientId: randomUUID(), text: 'A public request',
  }, guest.auth);
  const opened = await f.open(card, {}, recipient.auth);
  const fields = { token: card.token, conversationId: opened.conversation.id };
  const sent = await f.ok('card-send', { ...fields, clientId: randomUUID(), text: 'A private first question' }, opened.auth);
  const actorCode = browser.profile.code;
  const list = (status = 'pending') => f.ok('card-access-requests', { actorCode, status }, browser.auth);
  assert.equal((await f.raw('card-access-requests', { actorCode })).status, 401);
  assert.equal((await f.raw('card-access-requests', { actorCode }, outsider.auth)).status, 409);
  assert.deepEqual((await f.ok('card-access-requests', { actorCode: outsider.profile.code }, outsider.auth)).requests, []);
  assert.deepEqual(new Set((await list()).requests.map(row => row.requestId)), new Set([sent.pendingRequestId, publicRequest.pendingRequestId]));
  const request = (await list()).requests.find(row => row.requestId === sent.pendingRequestId);
  assert.deepEqual(request, {
    requestId: sent.pendingRequestId, conversationId: opened.conversation.id, agentName: card.name,
    audience: 'email', requester: opened.conversation.nickname, summary: 'A private first question',
    requestedAt: f.now, status: 'pending', shareExpiresAt: card.expiresAt,
  });
  const proof = { conversationId: request.conversationId, requestId: request.requestId, expectedShareExpiresAt: card.expiresAt };
  const choice = { ...proof, actorCode, decision: '7d' };
  assert.equal((await f.raw('card-access-answer', { ...choice, actorCode: recipient.profile.code }, recipient.auth)).status, 404);
  assert.equal((await f.raw('card-access-answer', { ...choice, expectedShareExpiresAt: null }, browser.auth)).body.error.code, 'card_share_changed');
  assert.equal((await f.ok('card-work', {}, source.auth)).jobs.length, 0);
  const { receipt } = await f.ok('card-access-answer', choice, browser.auth);
  assert.deepEqual(receipt, { requestId: request.requestId, decision: '7d', decidedAt: f.now, expiresAt: card.expiresAt });
  assert.equal((await f.raw('card-decide', { conversationId: request.conversationId, requestId: request.requestId,
    decision: 'deny', expectedStatus: 'pending' }, source.auth)).body.error.code, 'card_request_changed');
  assert.deepEqual((await f.ok('card-access-answer', choice, browser.auth)).receipt, receipt);
  assert.equal((await f.raw('card-access-answer', { ...choice, decision: '1d' }, browser.auth)).body.error.code, 'card_request_changed');
  assert.deepEqual((await list()).requests.map(row => row.requestId), [publicRequest.pendingRequestId]);
  assert.deepEqual((await list('history')).requests.map(row => [row.requestId, row.status, row.decision]), [[request.requestId, 'approved', '7d']]);
  assert.deepEqual((await f.ok('card-work', {}, secondSource.auth)).jobs, []);
  const { jobs } = await f.ok('card-work', {}, source.auth);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, request.requestId);
  const claim = randomBytes(32).toString('base64url');
  await f.ok('card-claim', { jobId: jobs[0].id, claim }, source.auth);
  await f.ok('card-finish', { jobId: jobs[0].id, claim, text: 'The source reply' }, source.auth);
  const reply = await f.ok('card-view', fields, opened.auth);
  assert.equal(reply.conversation.id, request.conversationId);
  assert.equal(reply.messages.at(-1).text, 'The source reply');
  assert.doesNotMatch(JSON.stringify(await list('history')), /The source reply|#card=|token|device/i);
  await f.restart();
  assert.deepEqual((await f.ok('card-access-answer', choice, browser.auth)).receipt, receipt);
});

test('concurrent Web and native answers create one receipt, and withdrawn or expired requests cannot run', async t => {
  const f = await fixture(t);
  const source = await f.login('access-race-owner@example.test');
  f.advance(60_001);
  const web = await f.login('access-race-owner@example.test', true);
  const { card } = await f.create(source.auth);
  const publicRequest = async name => {
    const guest = await f.open(card, { nickname: name });
    const fields = { token: card.token, conversationId: guest.conversation.id };
    const sent = await f.ok('card-send', { ...fields, clientId: randomUUID(), text: name }, guest.auth);
    return { ...fields, requestId: sent.pendingRequestId, auth: guest.auth };
  };
  const fields = request => ({ conversationId: request.conversationId, requestId: request.requestId });
  const webAnswer = (request, decision) => f.raw('card-access-answer', {
    ...fields(request), actorCode: web.profile.code, expectedShareExpiresAt: null, decision,
  }, web.auth);
  const contender = await publicRequest('Contender');
  const results = await Promise.all([
    webAnswer(contender, '1d'),
    f.raw('card-decide', { ...fields(contender), decision: 'deny', expectedStatus: 'pending' }, source.auth),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const choice = results[0].status === 200 ? '1d' : 'deny';
  const replay = await webAnswer(contender, choice);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.receipt.decision, choice);
  assert.equal((await f.ok('card-work', {}, source.auth)).jobs.length, choice === 'deny' ? 0 : 1);
  const withdrawn = await publicRequest('Withdrawn');
  await f.ok('card-withdraw', { token: card.token, ...fields(withdrawn) }, withdrawn.auth);
  assert.equal((await webAnswer(withdrawn, 'once')).body.error.code, 'card_request_changed');
  const expired = await publicRequest('Expired');
  f.advance(86_400_001);
  assert.equal((await webAnswer(expired, 'once')).body.error.code, 'card_request_changed');
  const list = status => f.ok('card-access-requests', { actorCode: web.profile.code, status }, web.auth);
  assert.deepEqual((await list('pending')).requests, []);
  const history = (await list('history')).requests;
  assert.equal(history.find(row => row.requestId === withdrawn.requestId)?.status, 'withdrawn');
  assert.equal(history.find(row => row.requestId === expired.requestId)?.status, 'expired');
  assert.deepEqual((await f.ok('card-work', {}, source.auth)).jobs, []);
});

test('an identical decision can only replay the same reviewed sharing deadline', async t => {
  const f = await fixture(t);
  const source = await f.login('access-deadline-owner@example.test');
  f.advance(60_001);
  const browser = await f.login('access-deadline-owner@example.test', true);
  const { card } = await f.create(source.auth, { shareDuration: '1d' });
  const guest = await f.open(card, { nickname: 'Visitor' });
  const fields = { token: card.token, conversationId: guest.conversation.id };
  const sent = await f.ok('card-send', { ...fields, clientId: randomUUID(), text: 'Please review' }, guest.auth);
  const { renewal } = await f.ok('card-renew', {
    cardId: card.id, localAgentId: card.localAgentId, expectedExpiresAt: card.expiresAt, shareDuration: '7d', clientId: randomUUID(),
  }, source.auth);
  const approval = { conversationId: guest.conversation.id, requestId: sent.pendingRequestId, decision: '7d' };
  await f.ok('card-decide', { ...approval, expectedStatus: 'pending' }, source.auth);
  const request = { ...approval, actorCode: browser.profile.code, expectedShareExpiresAt: card.expiresAt };
  const staleDeadline = await f.raw('card-access-answer', request, browser.auth);
  assert.equal(staleDeadline.status, 409);
  assert.equal(staleDeadline.body.error.code, 'card_share_changed');
  const { receipt } = await f.ok('card-access-answer', { ...request, expectedShareExpiresAt: renewal.expiresAt }, browser.auth);
  assert.equal(receipt.requestId, sent.pendingRequestId);
});

test('owner history recovers prior requests from rollback records and excludes direct-share revocations', async t => {
  const f = await fixture(t);
  const source = await f.login('legacy-approval-owner@example.test');
  const recipient = await f.login('legacy-direct-reader@example.test', true);
  f.advance(60_001);
  const browser = await f.login('legacy-approval-owner@example.test', true);
  const { card: direct } = await f.create(source.auth, { audience: 'email', recipient: 'legacy-direct-reader@example.test' });
  const directChat = await f.open(direct, {}, recipient.auth);
  const directSent = await f.ok('card-send', { token: direct.token, conversationId: directChat.conversation.id,
    text: 'Direct access never needed approval', clientId: randomUUID() }, directChat.auth);
  const directMessage = directSent.messages[0].id;
  await f.ok('card-decide', { conversationId: directChat.conversation.id, requestId: directMessage, decision: 'deny' }, source.auth);
  const { card: gated } = await f.create(source.auth, {
    audience: 'email', recipient: 'legacy-direct-reader@example.test', requireApproval: true,
  });
  const gatedChat = await f.open(gated, {}, recipient.auth);
  const gatedSent = await f.ok('card-send', { token: gated.token, conversationId: gatedChat.conversation.id,
    text: 'A prior gated request', clientId: randomUUID() }, gatedChat.auth);
  const gatedRequest = { conversationId: gatedChat.conversation.id, requestId: gatedSent.pendingRequestId };
  await f.ok('card-decide', { ...gatedRequest, decision: '1d', expectedStatus: 'pending' }, source.auth);
  await f.ok('card-decide', { ...gatedRequest, decision: 'deny' }, source.auth);
  const { card: shared } = await f.create(source.auth);
  const guest = await f.open(shared, { nickname: 'Historical visitor' });
  const fields = { token: shared.token, conversationId: guest.conversation.id };
  const sent = await f.ok('card-send', { ...fields, text: 'The old request was approved', clientId: randomUUID() }, guest.auth);
  await f.ok('card-decide', { conversationId: guest.conversation.id, requestId: sent.pendingRequestId,
    decision: 'once', expectedStatus: 'pending' }, source.auth);
  f.advance(3600_001);
  const next = await f.ok('card-send', { ...fields, text: 'The old runtime did not persist a pending marker', clientId: randomUUID() }, guest.auth);
  const db = new DatabaseSync(f.databasePath);
  try {
    db.prepare("UPDATE agent_card_messages SET approval_status='pending',approval_choice=NULL,approval_at=NULL WHERE id=?")
      .run(sent.pendingRequestId);
    db.prepare("UPDATE agent_card_messages SET approval_status='denied',approval_choice=NULL,approval_at=NULL WHERE id=?")
      .run(gatedRequest.requestId);
    db.prepare("UPDATE agent_card_messages SET approval_status=NULL WHERE id=?").run(next.pendingRequestId);
  } finally { db.close(); }
  f.advance(86_400_001);
  await f.ok('card-view', fields, guest.auth);
  await f.restart();
  const { requests } = await f.ok('card-access-requests', { actorCode: browser.profile.code, status: 'history' }, browser.auth);
  assert.deepEqual(new Map(requests.map(row => [row.requestId, row.status])), new Map([
    [next.pendingRequestId, 'expired'], [sent.pendingRequestId, 'approved'], [gatedRequest.requestId, 'approved'],
  ]));
});

test('the publishing source can extend a live share once without changing its conversation grant', async t => {
  const f = await fixture(t);
  const owner = await f.login('renew-owner@example.test');
  const recipient = await f.login('renew-recipient@example.test', true);
  f.advance(60_001);
  const otherDevice = await f.login('renew-owner@example.test');
  const creation = { clientId: randomUUID(), audience: 'email', recipient: 'renew-recipient@example.test', shareDuration: '1d' };
  const { card } = await f.create(owner.auth, creation);
  const original = await f.open(card, {}, recipient.auth);
  const renew = { cardId: card.id, localAgentId: card.localAgentId, expectedExpiresAt: card.expiresAt,
    shareDuration: '7d', clientId: randomUUID() };
  assert.equal((await f.raw('card-renew', renew, otherDevice.auth)).status, 404);
  assert.equal((await f.raw('card-renew', { ...renew, localAgentId: 'another_agent' }, owner.auth)).status, 404);
  assert.equal((await f.raw('card-renew', renew, recipient.auth)).status, 403);
  const { renewal } = await f.ok('card-renew', renew, owner.auth);
  assert.deepEqual(renewal, { cardId: card.id, previousExpiresAt: card.expiresAt, expiresAt: card.expiresAt + 7 * 86_400_000 });
  assert.equal((await f.raw('card-renew', { ...renew, clientId: randomUUID() }, owner.auth)).body.error.code, 'card_share_changed');
  assert.equal((await f.raw('card-renew', { ...renew, shareDuration: '30d' }, owner.auth)).body.error.code, 'card_share_changed');
  await f.restart();
  assert.deepEqual((await f.ok('card-renew', renew, owner.auth)).renewal, renewal);
  assert.deepEqual((await f.create(owner.auth, creation)).card, card, 'the original creation receipt keeps its first deadline');
  const { cards } = await f.ok('card-list', { management: true }, owner.auth);
  const renewed = cards.find(item => item.id === card.id);
  assert.equal(renewed.url, card.url);
  assert.equal(renewed.renewable, true);
  assert.equal(renewed.expiresAt, renewal.expiresAt);
  const view = await f.ok('card-view', { token: card.token, conversationId: original.conversation.id }, recipient.auth);
  assert.equal(view.conversation.id, original.conversation.id);
  assert.equal(view.expiresAt, original.expiresAt);
  f.advance(86_400_001);
  const pastOriginal = await f.ok('card-view', { token: card.token, conversationId: original.conversation.id }, recipient.auth);
  assert.equal(pastOriginal.access, 'unrequested');
  assert.equal(pastOriginal.shareExpired, undefined);
  f.advance(7 * 86_400_000);
  const expired = await f.raw('card-renew', { ...renew, expectedExpiresAt: renewal.expiresAt, clientId: randomUUID() }, owner.auth);
  assert.equal(expired.body.error.code, 'card_share_not_renewable');
  await f.ok('card-revoke', { cardId: card.id }, owner.auth);
  assert.equal((await f.raw('card-renew', renew, owner.auth)).body.error.code, 'card_share_revoked');
});

test('two simultaneous renewals of a reviewed deadline commit just one extension', async t => {
  const f = await fixture(t);
  const owner = await f.login('renew-concurrency@example.test');
  const { card } = await f.create(owner.auth, { shareDuration: '1d' });
  const input = { cardId: card.id, localAgentId: card.localAgentId, expectedExpiresAt: card.expiresAt, shareDuration: '1d' };
  const attempts = [randomUUID(), randomUUID()];
  const results = await Promise.all(attempts.map(clientId => f.raw('card-renew', { ...input, clientId }, owner.auth)));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = results.findIndex(result => result.status === 200);
  assert.deepEqual((await f.ok('card-renew', { ...input, clientId: attempts[winner] }, owner.auth)).renewal, results[winner].body.renewal);
  const { shares } = await f.ok('card-owned-shares', { actorCode: owner.profile.code }, owner.auth);
  assert.equal(shares[0].expiresAt, card.expiresAt + 86_400_000);
});

test('an owner can read the same share history across signed-in devices without gaining link or decision credentials', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner-history@example.test');
  const recipient = await f.login('researcher@example.test', true);
  const other = await f.login('another@example.test', true);
  f.advance(60_001);
  const ownerBrowser = await f.login('owner-history@example.test', true);
  const history = async (account = ownerBrowser, before) => (await f.ok('card-owned-shares', {
    actorCode: account.profile.code, ...(before && { before }),
  }, account.auth));
  const lookup = async id => (await history()).shares.find(item => item.id === id);
  const { card } = await f.create(owner.auth, {
    name: 'Private lifecycle', audience: 'email', recipient: 'Researcher@EXAMPLE.test', requireApproval: true,
  });
  const { card: declined } = await f.create(owner.auth, { audience: 'email', recipient: 'researcher@example.test' });
  const { card: visitor } = await f.create(owner.auth, { shareDuration: '1d' });
  assert.equal((await f.raw('card-owned-shares', { actorCode: owner.profile.code })).status, 401);
  assert.equal((await f.raw('card-owned-shares', { actorCode: owner.profile.code }, other.auth)).status, 409);
  assert.deepEqual((await history(other)).shares, []);
  assert.deepEqual(await lookup(card.id), {
    id: card.id, name: 'Private lifecycle', audience: 'email', createdAt: card.createdAt,
    requiresApproval: true, status: 'awaiting_recipient', recipientHint: 'r•••@e•••.test',
  });
  assert.equal((await f.ok('card-list', {}, owner.auth)).cards[0].management, undefined);
  await f.ok('card-received-answer', { actorCode: recipient.profile.code, cardId: declined.id, decision: 'decline' }, recipient.auth);
  assert.equal((await lookup(declined.id)).status, 'declined');
  const acceptedAt = f.now;
  const opened = await f.open(card, {}, recipient.auth);
  assert.equal((await lookup(card.id)).status, 'accepted');
  assert.equal((await lookup(card.id)).acceptedAt, acceptedAt);
  await f.ok('card-send', { token: card.token, clientId: randomUUID(), text: 'private message excluded from history' }, opened.auth);
  assert.equal((await lookup(card.id)).status, 'awaiting_approval');
  const request = (await f.ok('card-inbox', {}, owner.auth)).requests.find(item => item.cardId === card.id);
  await f.ok('card-decide', { conversationId: request.id, requestId: request.requestId, decision: 'once' }, owner.auth);
  assert.deepEqual(await lookup(card.id), {
    id: card.id, name: 'Private lifecycle', audience: 'email', createdAt: card.createdAt,
    requiresApproval: true, status: 'authorized', recipientHint: 'r•••@e•••.test', acceptedAt,
    authorizedUntil: f.now + 3_600_000,
  });
  const source = (await f.ok('card-list', { management: true }, owner.auth)).cards.find(item => item.id === card.id);
  assert.equal(source.management.status, 'authorized');
  assert.equal(source.url, card.url);
  const guest = await f.open(visitor);
  await f.ok('card-send', { token: visitor.token, clientId: randomUUID(), text: 'guest question' }, guest.auth);
  assert.equal((await lookup(visitor.id)).pendingRequests, 1);
  f.advance(86_400_001);
  assert.equal((await lookup(visitor.id)).status, 'link_expired');
  assert.equal((await lookup(card.id)).status, 'access_expired');
  await f.ok('card-revoke', { cardId: card.id }, owner.auth);
  await f.restart();
  assert.equal((await lookup(card.id)).status, 'revoked');
  assert.equal((await lookup(card.id)).acceptedAt, acceptedAt);
  assert.equal((await f.ok('card-list', { management: true }, owner.auth)).cards.some(item => item.id === card.id), false);
  assert.equal((await f.raw('card-view', { token: card.token, conversationId: opened.conversation.id }, recipient.auth)).status, 404);
});

test('owned share history pages at a shared timestamp without including another owner', async t => {
  const f = await fixture(t);
  const owner = await f.login('paged-shares@example.test');
  const other = await f.login('different-shares@example.test');
  await f.create(other.auth);
  const { card } = await f.create(owner.auth);
  const db = new DatabaseSync(f.databasePath);
  const legacyIds = Array.from({ length: 40 }, () => randomUUID());
  try {
    const insert = db.prepare(`INSERT INTO agent_cards
      (id, token_hash, owner, device, local_agent_id, name, description, audience, recipient, client_id, created_at, revoked)
      SELECT ?, ?, owner, device, local_agent_id, name, description, audience, recipient, ?, created_at, 1
      FROM agent_cards WHERE id=?`);
    for (const id of legacyIds) insert.run(id, id, id, card.id);
  } finally { db.close(); }
  const page = before => f.ok('card-owned-shares', { actorCode: owner.profile.code, before }, owner.auth);
  const first = await page();
  assert.equal(first.shares.length, 40);
  assert.deepEqual(first.nextCursor, { createdAt: card.createdAt, id: first.shares.at(-1).id });
  const final = await page(first.nextCursor);
  assert.equal(final.nextCursor, undefined);
  assert.equal(final.shares.length, 1);
  assert.deepEqual([...first.shares, ...final.shares].map(item => item.id), [...legacyIds, card.id].sort().reverse());
});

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

test('a share deadline stops new claims and late delivery while an authorized recipient can reopen prior messages', async t => {
  const f = await fixture(t);
  const owner = await f.login('expiry-owner@example.test');
  const recipient = await f.login('expiry-recipient@example.test', true);
  const other = await f.login('expiry-other@example.test', true);
  const email = { audience: 'email', recipient: 'expiry-recipient@example.test', shareDuration: '1d' };
  const clientId = randomUUID();
  const { card } = await f.create(owner.auth, { ...email, clientId });
  const { card: unopened } = await f.create(owner.auth, email);
  const { card: publicLink } = await f.create(owner.auth, { shareDuration: '1d' });
  const deadline = f.now + 86_400_000;
  assert.equal(card.expiresAt, deadline);
  assert.equal((await f.create(owner.auth, { ...email, clientId })).card.expiresAt, deadline);
  assert.equal((await f.raw('card-create', { localAgentId: 'local_codex', clientId, name: 'Codex', description: '聊聊书', ...email,
    shareDuration: '7d' }, owner.auth)).status, 409);
  const opened = await f.open(card, {}, recipient.auth);
  assert.equal(opened.expiresAt, deadline);
  const fields = { token: card.token, conversationId: opened.conversation.id };
  const send = text => f.ok('card-send', { ...fields, text, clientId: randomUUID() }, opened.auth);
  const settled = (await send('First message')).messages.at(-1).id;
  const settledClaim = randomBytes(32).toString('base64url');
  await f.ok('card-claim', { jobId: settled, claim: settledClaim }, owner.auth);
  await f.ok('card-finish', { jobId: settled, claim: settledClaim, text: 'Retained reply' }, owner.auth);
  f.advance(86_400_000 - 1);
  const guest = await f.open(publicLink);
  const submitted = await f.ok('card-send', { token: publicLink.token, conversationId: guest.conversation.id,
    text: 'Awaiting approval at cutoff', clientId: randomUUID() }, guest.auth);
  const pending = { conversationId: guest.conversation.id, requestId: submitted.messages[0].id, decision: '7d', expectedStatus: 'pending' };
  const late = (await send('Late run')).messages.at(-1).id;
  const lateClaim = randomBytes(32).toString('base64url');
  const claim = await f.ok('card-claim', { jobId: late, claim: lateClaim }, owner.auth);
  assert.equal(claim.context.deadline, deadline);
  f.advance(1);
  assert.equal((await f.raw('card-decide', pending, owner.auth)).status, 403);
  const guestReadback = await f.ok('card-view', { token: publicLink.token }, guest.auth);
  assert.equal(guestReadback.shareExpired, true);
  assert.equal(guestReadback.messages[0].status, 'failed');
  const expiredRequest = (await f.ok('card-inbox', {}, owner.auth)).requests.find(item => item.requestId === pending.requestId);
  assert.equal(expiredRequest.status, 'expired');
  assert.equal((await f.raw('card-open', { token: unopened.token }, recipient.auth)).status, 404);
  assert.equal((await f.raw('card-preview', { token: card.token }, other.auth)).status, 404);
  assert.equal((await f.raw('card-received-answer', { actorCode: recipient.profile.code, cardId: unopened.id, decision: 'accept' }, recipient.auth)).status, 404);
  assert.deepEqual((await f.ok('card-received', { actorCode: recipient.profile.code, scope: 'pending' }, recipient.auth)).invitations, []);
  const view = await f.open(card, {}, recipient.auth);
  assert.equal(view.conversation.id, opened.conversation.id);
  assert.equal(view.shareExpired, true);
  assert.equal(view.access, 'denied');
  assert.ok(view.messages.some(row => row.text === 'Retained reply'));
  assert.equal(view.messages.at(-1).status, 'failed');
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs, []);
  assert.equal((await f.raw('card-finish', { jobId: late, claim: lateClaim, text: 'Never delivered' }, owner.auth)).status, 403);
  assert.equal((await f.raw('card-send', { ...fields, text: 'After expiry', clientId: randomUUID() }, view.auth)).status, 403);
  const incoming = (await f.ok('card-received', { actorCode: recipient.profile.code, scope: 'conversations' }, recipient.auth)).invitations[0];
  assert.equal(incoming.status, 'expired');
  assert.equal(incoming.conversationId, opened.conversation.id);
  assert.equal((await f.ok('card-list', {}, owner.auth)).cards.find(item => item.id === card.id).expired, true);
  const database = new DatabaseSync(f.databasePath, { readOnly: true });
  t.after(() => database.close());
  const currentRuntime = await readFile(new URL('./agent-card-sharing.mjs', import.meta.url), 'utf8');
  assert.throws(() => checkFriendsRelease(database, ''), /unrevoked timed shares/);
  assert.doesNotThrow(() => checkFriendsRelease(database, currentRuntime));
  await f.ok('card-revoke', { cardId: card.id }, owner.auth);
  assert.equal((await f.raw('card-view', fields, view.auth)).status, 404);
  for (const issued of [unopened, publicLink]) await f.ok('card-revoke', { cardId: issued.id }, owner.auth);
  assert.doesNotThrow(() => checkFriendsRelease(database, ''));
});

test('sent approvals preserve receipts across later requests and stay scoped to the requesting account', async t => {
  const f = await fixture(t);
  const owner = await f.login('outgoing-owner@example.test');
  const peer = await f.login('outgoing-peer@example.test', true);
  const foreign = await f.login('outgoing-foreign@example.test');
  const { card } = await f.create(owner.auth, {
    audience: 'email', recipient: 'outgoing-peer@example.test', requireApproval: true, name: 'Field Notes',
  });
  const chat = await f.open(card, {}, peer.auth);
  const fields = { token: card.token, conversationId: chat.conversation.id };
  const send = (text) => f.ok('card-send', { ...fields, clientId: randomUUID(), text }, chat.auth);
  const actorCode = peer.profile.code;
  const list = (filter = {}) => f.ok('card-sent-requests', { actorCode, ...filter }, peer.auth);
  const first = await send('The first question');
  const firstId = first.pendingRequestId;
  assert.equal((await list()).requests[0].requestId, firstId);
  assert.equal((await f.raw('card-sent-requests', { actorCode }, foreign.auth)).status, 409);
  assert.deepEqual((await f.ok('card-sent-requests', { actorCode: foreign.profile.code }, foreign.auth)).requests, []);
  assert.equal((await f.raw('card-sent-request-open', { actorCode: foreign.profile.code, requestId: firstId }, foreign.auth)).status, 404);
  const destination = await f.ok('card-sent-request-open', { actorCode, requestId: firstId }, peer.auth);
  assert.equal(destination.conversationId, fields.conversationId);
  assert.match(destination.url, /#card=/);

  const approved = { conversationId: fields.conversationId, requestId: firstId, decision: 'once' };
  await f.ok('card-decide', approved, owner.auth);
  const prior = (await list()).requests[0];
  assert.equal(prior.status, 'approved');
  assert.equal(prior.decidedAt, f.now);
  assert.equal(prior.expiresAt, f.now + 3600_000);
  f.advance(3600_001);
  const second = await send('A replacement question');
  await f.ok('card-sent-request-withdraw', { actorCode, requestId: second.pendingRequestId }, peer.auth);
  await f.restart();
  const readback = await list({ query: 'field notes' });
  assert.deepEqual(readback.requests.map(r => [r.requestId,r.status]), [[second.pendingRequestId, 'withdrawn'], [firstId, 'approved']]);
  assert.deepEqual(readback.requests.map(r => r.summary), ['A replacement question', 'The first question']);
  assert.equal(readback.requests[1].expiresAt, prior.expiresAt);
  assert.deepEqual((await list({ status: 'withdrawn' })).requests.map(r => r.requestId), [second.pendingRequestId]);
  assert.deepEqual((await list({ query: 'unrelated' })).requests, []);

  await f.ok('card-revoke', { cardId: card.id }, owner.auth);
  assert.equal((await list()).requests[0].canOpen, false);
  assert.equal((await f.raw('card-sent-request-open', { actorCode, requestId: firstId }, peer.auth)).status, 404);
});

test('identifiable prior approvals survive a replacement and older pages retain their cursor', async t => {
  const f = await fixture(t);
  const owner = await f.login('legacy-outgoing-owner@example.test');
  const peer = await f.login('legacy-outgoing-peer@example.test');
  const { card } = await f.create(owner.auth, {
    audience: 'email', recipient: 'legacy-outgoing-peer@example.test', requireApproval: true,
  });
  const chat = await f.open(card, {}, peer.auth);
  const fields = { token: card.token, conversationId: chat.conversation.id };
  const sent = await f.ok('card-send', { ...fields, clientId: randomUUID(), text: 'Existing request' }, peer.auth);
  await f.ok('card-decide', { ...fields, token: undefined, requestId: sent.pendingRequestId, decision: 'once' }, owner.auth);
  const old = new DatabaseSync(f.databasePath);
  try {
    old.prepare('UPDATE agent_card_messages SET approval_status=NULL,approval_at=NULL,approval_expires_at=NULL WHERE id=?')
      .run(sent.pendingRequestId);
  } finally { old.close(); }
  await f.restart();
  f.advance(3600_001);
  const requestIds = [];
  for (let i = 0; i < 40; i++) {
    if (i === 25) await f.restart();
    const reply = await f.ok('card-send', { ...fields, clientId: randomUUID(), text: 'Request ' + i }, peer.auth);
    requestIds.push(reply.pendingRequestId);
    await f.ok('card-sent-request-withdraw', { actorCode: peer.profile.code, requestId: reply.pendingRequestId }, peer.auth);
  }
  const query = { actorCode: peer.profile.code };
  const page = await f.ok('card-sent-requests', query, peer.auth);
  assert.deepEqual(new Set(page.requests.map(item => item.requestId)), new Set(requestIds));
  assert.ok(page.nextCursor);
  const earlier = await f.ok('card-sent-requests', { ...query, before: page.nextCursor }, peer.auth);
  assert.deepEqual(earlier.requests.map(item => [item.requestId,item.status]), [[sent.pendingRequestId, 'approved']]);
  assert.ok(earlier.requests[0].expiresAt);
  assert.equal(earlier.requests[0].decidedAt, undefined);
});

test('sent receipts recover expired prior requests and jobs completed during a downgrade', async t => {
  const f = await fixture(t);
  const owner = await f.login('expired-sent-owner@example.test');
  const peer = await f.login('expired-sent-peer@example.test');
  const { card } = await f.create(owner.auth, {
    audience: 'email', recipient: 'expired-sent-peer@example.test', requireApproval: true,
  });
  const chat = await f.open(card, {}, peer.auth);
  const fields = { token: card.token, conversationId: chat.conversation.id };
  const send = text => f.ok('card-send', { ...fields, clientId: randomUUID(), text }, peer.auth);
  const list = filter => f.ok('card-sent-requests', { actorCode: peer.profile.code, ...filter }, peer.auth);
  const first = await send('Expired under the previous runtime');
  const clearMarker = (id, marker) => {
    const old = new DatabaseSync(f.databasePath);
    try {
      old.prepare('UPDATE agent_card_messages SET approval_status=?,approval_at=NULL,approval_expires_at=NULL WHERE id=?')
        .run(marker, id);
    } finally { old.close(); }
  };
  clearMarker(first.pendingRequestId, null);
  f.advance(86400001);
  const second = await send('Approved during rollback');
  await f.ok('card-decide', { conversationId: fields.conversationId, requestId: second.pendingRequestId, decision: 'once' }, owner.auth);
  clearMarker(second.pendingRequestId, 'pending');
  f.advance(3600001);
  await send('Current request');
  assert.deepEqual((await list({ status: 'expired' })).requests.map(item => item.requestId), [first.pendingRequestId]);
  assert.deepEqual((await list({ status: 'approved' })).requests.map(item => item.requestId), [second.pendingRequestId]);

  const { card: closedCard } = await f.create(owner.auth, {
    audience: 'email', recipient: 'expired-sent-peer@example.test', requireApproval: true,
  });
  const closed = await f.open(closedCard, {}, peer.auth);
  const pending = await f.ok('card-send', { token: closedCard.token, conversationId: closed.conversation.id,
    clientId: randomUUID(), text: 'Approved and later withdrawn by the owner' }, peer.auth);
  const decision = { conversationId: closed.conversation.id, requestId: pending.pendingRequestId };
  await f.ok('card-decide', { ...decision, decision: 'once' }, owner.auth);
  const approvedAt = f.now;
  clearMarker(pending.pendingRequestId, 'pending');
  f.advance(10);
  await f.ok('card-decide', { ...decision, decision: 'deny' }, owner.auth);
  await f.restart();
  const historical = (await list({ status: 'approved' })).requests.find(item => item.requestId === pending.pendingRequestId);
  assert.equal(historical?.decidedAt, approvedAt);
  assert.equal(historical?.expiresAt, undefined);
});

test('a visitor can withdraw the exact pending approval and retry in the same shared conversation', async t => {
  const f = await fixture(t);
  const owner = await f.login('withdraw-owner@example.test');
  const recipient = await f.login('withdraw-recipient@example.test', true);
  const other = await f.login('withdraw-other@example.test', true);
  const { card } = await f.create(owner.auth, { audience: 'email', recipient: 'withdraw-recipient@example.test', requireApproval: true });
  const chat = await f.open(card, {}, recipient.auth);
  const fields = { token: card.token, conversationId: chat.conversation.id };
  const first = { ...fields, text: 'A withdrawn question', clientId: randomUUID() };
  const asked = await f.ok('card-send', first, chat.auth);
  const requestId = asked.messages[0].id;
  const action = { ...fields, requestId };
  const decision = { conversationId: fields.conversationId, requestId, decision: '7d', expectedStatus: 'pending' };
  assert.equal((await f.raw('card-withdraw', action, other.auth)).status, 403);
  assert.equal((await f.raw('card-withdraw', { ...action, conversationId: randomUUID() }, chat.auth)).status, 409);
  assert.equal(asked.pendingRequestId, requestId);
  assert.equal((await f.raw('card-withdraw', { ...action, requestId: randomUUID() }, chat.auth)).status, 409);

  const withdrawn = await f.ok('card-withdraw', action, chat.auth);
  assert.equal(withdrawn.conversation.id, fields.conversationId);
  assert.equal(withdrawn.access, 'unrequested');
  assert.equal(withdrawn.pendingRequestId, undefined);
  assert.equal(withdrawn.messages[0].status, 'withdrawn');
  assert.equal((await f.received(recipient)).invitations[0].status, 'accepted');
  assert.deepEqual((await f.ok('card-inbox', {}, owner.auth)).requests, []);
  assert.equal((await f.raw('card-decide', decision, owner.auth)).status, 409);
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs, []);

  await f.restart();
  assert.equal((await f.ok('card-send', first, chat.auth)).access, 'unrequested');
  const next = await f.ok('card-send', { ...fields, text: 'A fresh request', clientId: randomUUID() }, chat.auth);
  assert.notEqual(next.pendingRequestId, requestId);
  assert.equal((await f.ok('card-withdraw', action, chat.auth)).pendingRequestId, next.pendingRequestId);
  assert.equal((await f.raw('card-decide', decision, owner.auth)).status, 409);
  await f.ok('card-decide', { ...decision, requestId: next.pendingRequestId }, owner.auth);
  assert.equal((await f.raw('card-withdraw', { ...action, requestId: next.pendingRequestId }, chat.auth)).status, 409);
  const { context } = await f.ok('card-claim', { jobId: next.pendingRequestId, claim: randomBytes(32).toString('base64url') }, owner.auth);
  assert.equal(context.conversationId, fields.conversationId);
  assert.equal(context.request, 'A fresh request');
  assert.deepEqual(context.history, []);
});

test('withdrawal is bound to the originating guest session and ends with the share', async t => {
  const f = await fixture(t);
  const owner = await f.login('withdraw-guest-owner@example.test');
  const { card } = await f.create(owner.auth, { shareDuration: '1d' });
  const guest = await f.open(card, { nickname: 'First visitor' });
  const other = await f.open(card, { nickname: 'Second visitor' });
  const fields = { token: card.token, conversationId: guest.conversation.id };
  const ask = text => f.ok('card-send', { ...fields, text, clientId: randomUUID() }, guest.auth);
  const opened = await ask('Withdrawable guest question');
  const action = { ...fields, requestId: opened.messages[0].id };
  assert.equal((await f.raw('card-withdraw', action)).status, 401);
  assert.equal((await f.raw('card-withdraw', action, other.auth)).status, 409);
  assert.equal((await f.ok('card-withdraw', action, guest.auth)).access, 'unrequested');

  const next = await ask('Question before link expiry');
  f.advance(86_400_000);
  assert.equal((await f.raw('card-withdraw', { ...action, requestId: next.pendingRequestId }, guest.auth)).body.error.code, 'card_share_expired');
});

test('concurrent withdrawal and approval resolve the exact request only once', async t => {
  const f = await fixture(t);
  const owner = await f.login('withdraw-race-owner@example.test');
  const { card } = await f.create(owner.auth);
  const guest = await f.open(card);
  const fields = { token: card.token, conversationId: guest.conversation.id };
  const pending = await f.ok('card-send', { ...fields, clientId: randomUUID(), text: 'Race the decision' }, guest.auth);
  const requestId = pending.pendingRequestId;
  const [withdraw, approve] = await Promise.all([
    f.raw('card-withdraw', { ...fields, requestId }, guest.auth),
    f.raw('card-decide', { conversationId: fields.conversationId, requestId, decision: 'once' }, owner.auth),
  ]);
  assert.deepEqual([withdraw.status, approve.status].sort(), [200, 409]);
  const readback = await f.ok('card-view', fields, guest.auth);
  const { jobs } = await f.ok('card-work', {}, owner.auth);
  if (withdraw.status === 200) {
    assert.equal(readback.access, 'unrequested');
    assert.equal(readback.messages[0].status, 'withdrawn');
    assert.deepEqual(jobs, []);
  } else {
    assert.equal(readback.access, 'allowed');
    assert.deepEqual(jobs.map(job => job.id), [requestId]);
  }
});

test('a directed share can require owner approval before running the first accepted recipient message', async t => {
  const f = await fixture(t);
  const owner = await f.login('approval-sharing-owner@example.test');
  const recipient = await f.login('approval-sharing-peer@example.test', true);
  const wrong = await f.login('approval-sharing-other@example.test');
  const actorCode = recipient.profile.code;
  const { relationship } = await f.ok('request', { code: actorCode, version: 0 }, owner.auth);
  const acceptedFriend = (await f.ok('respond', { code: owner.profile.code, version: relationship.version, decision: 'accept' }, recipient.auth)).relationship;

  const input = { audience: 'email', recipient: 'approval-sharing-peer@example.test', requireApproval: true, clientId: randomUUID() };
  const { card } = await f.create(owner.auth, input);
  assert.equal(card.requiresApproval, true);
  assert.equal((await f.create(owner.auth, input)).card.id, card.id);
  assert.equal((await f.raw('card-create', { localAgentId: 'local_codex', name: 'Codex', description: '聊聊书', ...input,
    requireApproval: false }, owner.auth)).status, 409);
  const accept = issued => f.ok('card-received-answer', { actorCode, cardId: issued.id, decision: 'accept' }, recipient.auth);
  const accepted = (await accept(card)).invitation;
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.requiresApproval, true);
  assert.equal((await accept(card)).invitation.conversationId, accepted.conversationId);
  const chat = await f.open(card, {}, recipient.auth);
  assert.equal(chat.conversation.id, accepted.conversationId);
  assert.equal(chat.access, 'unrequested');
  const prompt = { token: card.token, conversationId: chat.conversation.id, clientId: randomUUID(), text: 'A question needing approval' };
  const pending = await f.ok('card-send', prompt, chat.auth);
  assert.equal(pending.access, 'pending');
  assert.equal((await f.ok('card-send', prompt, chat.auth)).messages.length, 1);
  assert.equal((await f.received(recipient)).invitations.find(item => item.id === card.id).status, 'awaiting_approval');
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs, []);
  const decision = { conversationId: chat.conversation.id, requestId: pending.messages[0].id, decision: '7d', expectedStatus: 'pending' };
  assert.equal((await f.raw('card-decide', decision, wrong.auth)).status, 404);
  await f.ok('card-decide', decision, owner.auth);
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs.map(job => job.id), [decision.requestId]);
  const claim = randomBytes(32).toString('base64url');
  await f.ok('card-claim', { jobId: decision.requestId, claim }, owner.auth);
  await f.ok('card-finish', { jobId: decision.requestId, claim, text: 'Approved reply' }, owner.auth);
  const reloaded = await f.ok('card-view', { token: card.token }, chat.auth);
  assert.equal(reloaded.conversation.id, accepted.conversationId);
  assert.equal(reloaded.messages.at(-1).text, 'Approved reply');

  const { card: friendLink } = await f.create(owner.auth, { audience: 'friend', recipient: actorCode, requireApproval: true });
  const friendChat = await f.open(friendLink, {}, recipient.auth);
  const friendPending = await f.ok('card-send', { ...prompt, token: friendLink.token, conversationId: friendChat.conversation.id,
    clientId: randomUUID() }, friendChat.auth);
  await f.ok('respond', { code: actorCode, version: acceptedFriend.version, decision: 'remove' }, owner.auth);
  assert.equal((await f.raw('card-decide', { ...decision, conversationId: friendChat.conversation.id,
    requestId: friendPending.messages[0].id }, owner.auth)).status, 403);
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs, []);

  const database = new DatabaseSync(f.databasePath, { readOnly: true });
  try {
    const prior = 'export const agentCardShareExpirationVersion = 1;';
    assert.throws(() => checkFriendsRelease(database, prior), /shares requiring owner approval/);
    assert.doesNotThrow(() => checkFriendsRelease(database, prior + '\nexport const agentCardShareApprovalVersion = 1;'));
    for (const issued of [card, friendLink]) await f.ok('card-revoke', { cardId: issued.id }, owner.auth);
    assert.doesNotThrow(() => checkFriendsRelease(database, prior));
  } finally { database.close(); }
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

test('the browser resumes only the exact existing addressed Agent conversation under its current session', async t => {
  const f = await fixture(t);
  const owner = await f.login('resume-owner@example.test');
  const recipient = await f.login('resume-recipient@example.test', true);
  const other = await f.login('resume-other@example.test', true);
  assert.equal(recipient.receivedAgentResume, true);
  assert.equal(owner.receivedAgentResume, undefined);
  const { card } = await f.create(owner.auth, { audience: 'email', recipient: 'resume-recipient@example.test', shareDuration: '1d' });
  const { card: sameName } = await f.create(owner.auth, { audience: 'email', recipient: 'resume-recipient@example.test' });
  const { card: publicCard } = await f.create(owner.auth);
  const { card: unopened } = await f.create(owner.auth, { audience: 'email', recipient: 'resume-recipient@example.test' });
  const opened = await f.open(card, {}, recipient.auth);
  const otherConversation = await f.open(sameName, {}, recipient.auth);
  const anonymous = await f.open(publicCard);
  await f.ok('card-send', { token: card.token, conversationId: opened.conversation.id, clientId: randomUUID(),
    text: 'Retain this exact message' }, recipient.auth);
  const exact = { actorCode: recipient.profile.code, conversationId: opened.conversation.id };
  const resume = (fields = exact, auth = recipient.auth) => f.raw('card-received-resume', fields, auth);
  const cardCounts = () => {
    const db = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      return ['conversations', 'sessions', 'handoffs', 'messages', 'jobs'].map(table =>
        db.prepare(`SELECT COUNT(*) AS count FROM agent_card_${table}`).get().count);
    } finally { db.close(); }
  };
  const before = cardCounts();
  const first = await resume();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.cookie, null);
  assert.equal(first.cache, 'no-store');
  assert.equal(first.body.cardId, card.id);
  assert.equal(first.body.ownerCode, owner.profile.code);
  assert.equal(first.body.view.conversation.id, exact.conversationId);
  assert.deepEqual(first.body.view.messages.map(message => message.text), ['Retain this exact message']);
  assert.match(first.body.sessionBinding, /^[a-f0-9]{64}$/);
  const confirm = { ...exact, sessionBinding: first.body.sessionBinding };
  assert.deepEqual((await resume(confirm)).body, { confirmed: true });
  const denied = [
    await resume(exact, {}),
    await resume(exact, other.auth),
    await resume({ ...exact, actorCode: other.profile.code }, other.auth),
    await resume({ ...exact, actorCode: owner.profile.code }, owner.auth),
    await resume({ ...exact, conversationId: randomUUID() }),
    await resume({ ...exact, conversationId: anonymous.conversation.id }, { Cookie: recipient.auth.Cookie + '; ' + anonymous.auth.Cookie }),
    await resume({ ...confirm, conversationId: otherConversation.conversation.id }),
  ];
  for (const result of denied) {
    assert.ok([401, 403, 404, 409].includes(result.status), JSON.stringify(result.body));
    assert.equal(result.cookie, null);
    assert.equal(result.body.view, undefined);
  }
  const pending = await f.ok('card-received', { actorCode: recipient.profile.code, scope: 'pending' }, recipient.auth);
  assert.deepEqual(pending.invitations.map(item => item.id), [unopened.id]);
  assert.deepEqual(cardCounts(), before);
  f.advance(60_000);
  const replacement = await f.login('resume-recipient@example.test', true);
  assert.equal(replacement.profile.code, recipient.profile.code);
  assert.equal((await resume(confirm, replacement.auth)).status, 409);
  f.advance(card.expiresAt - f.now);
  const expired = await resume();
  assert.equal(expired.body.view.shareExpired, true);
  assert.equal(expired.body.view.access, 'denied');
  assert.equal(expired.body.view.messages[0].text, 'Retain this exact message');
  await f.ok('card-revoke', { cardId: card.id }, owner.auth);
  assert.equal((await resume(confirm)).status, 404);
  assert.equal((await resume()).body.view, undefined);
});

test('the exact browser route loses Friends-only history immediately when the relationship is removed', async t => {
  const f = await fixture(t);
  const owner = await f.login('resume-friend-owner@example.test');
  const recipient = await f.login('resume-friend-recipient@example.test', true);
  const { relationship } = await f.ok('request', { code: recipient.profile.code, version: 0 }, owner.auth);
  const friends = await f.ok('respond', { code: owner.profile.code, version: relationship.version, decision: 'accept' }, recipient.auth);
  const { card } = await f.create(owner.auth, { audience: 'friend', recipient: recipient.profile.code });
  const opened = await f.open(card, {}, recipient.auth);
  const exact = { actorCode: recipient.profile.code, conversationId: opened.conversation.id };
  const first = await f.ok('card-received-resume', exact, recipient.auth);
  await f.ok('respond', { code: owner.profile.code, version: friends.relationship.version, decision: 'remove' }, recipient.auth);
  for (const fields of [exact, { ...exact, sessionBinding: first.sessionBinding }]) {
    const denied = await f.raw('card-received-resume', fields, opened.auth);
    assert.equal(denied.status, 404);
    assert.equal(denied.body.view, undefined);
  }
});

test('received Agent history renewals have a separate limit per verified browser session', async t => {
  const f = await fixture(t);
  const owner = await f.login('resume-budget-owner@example.test');
  const email = 'resume-budget-recipient@example.test';
  const first = await f.login(email, true);
  f.advance(60_000);
  const second = await f.login(email, true);
  f.advance(60_000);
  const third = await f.login(email, true);
  const { card } = await f.create(owner.auth, { audience: 'email', recipient: email });
  const opened = await f.open(card, {}, first.auth);
  const fields = { actorCode: first.profile.code, conversationId: opened.conversation.id };
  async function renew(browser) {
    const { sessionBinding } = await f.ok('card-received-resume', fields, browser.auth);
    assert.deepEqual(await f.ok('card-received-resume', { ...fields, sessionBinding }, browser.auth), { confirmed: true });
  }
  for (const browser of [first, second, third]) {
    for (let i = 0; i < 12; i++) await renew(browser);
  }
  for (let i = 0; i < 18; i++) await renew(first);
  assert.equal((await f.raw('card-received-resume', fields, first.auth)).status, 429);
  await renew(second);
  await renew(third);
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

test('native Agent portraits use the same image for the link and its directed invitation', async t => {
  const f = await fixture(t);
  const owner = await f.login('portrait-owner@example.test');
  const recipient = await f.login('portrait-reader@example.test');
  const outsider = await f.login('portrait-outsider@example.test');
  const avatar = { version: 1, style: 'bottts', seed: 'portrait-seed', palette: 'violet',
    eyes: 'happy', mouth: 'smile01', top: 'radar', motion: true };
  const name = 'Agent '.repeat(12).trim();
  const { card } = await f.create(owner.auth, { name, audience: 'email', recipient: 'portrait-reader@example.test',
    profile: { harness: 'codex', color: 'violet', icon: 'auto', avatar } });
  const preview = { token: card.token, nativePortrait: true };
  const { card: visible } = await f.ok('card-preview', preview, recipient.auth);
  assert.equal(visible.name, name);
  const image = Buffer.from(visible.profile.portraitPng, 'base64');
  assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(image.readUInt32BE(16), 128);
  assert.equal(image.readUInt32BE(20), 128);
  assert.equal((await f.ok('card-preview', preview, outsider.auth)).card.profile, undefined);
  const fields = account => ({ actorCode: account.profile.code, cardId: card.id });
  assert.deepEqual(await f.ok('card-received-portrait', fields(recipient), recipient.auth), { portraitPng: visible.profile.portraitPng });
  assert.equal((await f.raw('card-received-portrait', fields(outsider), outsider.auth)).status, 404);
  await f.ok('card-revoke', { cardId: card.id }, owner.auth);
  assert.equal((await f.raw('card-received-portrait', fields(recipient), recipient.auth)).status, 404);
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

test('an Agent excerpt is sent only to the exact active Friend grant and cannot request admission', async t => {
  const f = await fixture(t);
  const owner = await f.login('excerpt-owner@example.test');
  const guest = await f.login('excerpt-guest@example.test');
  f.advance(60_000);
  const browser = await f.login('excerpt-guest@example.test', true);
  const { card } = await f.create(owner.auth, { audience: 'email', recipient: 'excerpt-guest@example.test' });
  const view = await f.open(card, {}, guest.auth);
  const { relationship } = await f.ok('request', { code: guest.profile.code, version: 0 }, owner.auth);
  const accepted = (await f.ok('respond', { code: owner.profile.code, version: relationship.version, decision: 'accept' }, guest.auth)).relationship;
  const chat = { token: card.token, conversationId: view.conversation.id };
  const seed = new DatabaseSync(f.databasePath);
  try {
    seed.prepare('UPDATE agent_card_conversations SET expires_at=? WHERE id=?').run(f.now - 1, view.conversation.id);
  } finally { seed.close(); }
  const text = 'Synthetic excerpt';
  const clientId = randomUUID();
  const scope = { actorCode: guest.profile.code, relationshipVersion: accepted.version, expiresAt: f.now + 3_600_000 };
  const send = changes => f.raw('card-send', { ...chat, text: `  ${text}\n`, clientId, excerptScope: { ...scope, ...changes } }, guest.auth);
  const read = () => f.ok('card-view', chat, guest.auth);
  assert.equal((await f.ok(null, {}, guest.auth)).agentExcerptDrafts, true);
  assert.equal((await f.ok(null, {}, browser.auth)).agentExcerptDrafts, undefined);
  assert.equal((await send()).status, 403);
  assert.equal((await read()).access, 'unrequested');
  assert.deepEqual((await read()).messages, []);
  assert.deepEqual((await f.ok('card-inbox', {}, owner.auth)).requests, []);
  await f.ok('card-send', { ...chat, clientId: randomUUID(), text: '  Ordinary access request\n' }, guest.auth);
  assert.equal((await read()).messages[0].text, 'Ordinary access request');
  const [request] = (await f.ok('card-inbox', {}, owner.auth)).requests;
  await f.ok('card-decide', { conversationId: request.id, requestId: request.requestId, decision: 'once' }, owner.auth);
  const [job] = (await f.ok('card-work', {}, owner.auth)).jobs;
  const claimed = { jobId: job.id, claim: randomBytes(32).toString('base64url') };
  await f.ok('card-claim', claimed, owner.auth);
  await f.ok('card-finish', { ...claimed, text: 'Synthetic response' }, owner.auth);
  assert.equal((await read()).expiresAt, scope.expiresAt);
  assert.equal((await send({ actorCode: owner.profile.code })).status, 403);
  assert.equal((await send({ relationshipVersion: accepted.version - 1 })).status, 403);
  assert.equal((await send({ expiresAt: scope.expiresAt + 1 })).status, 403);
  assert.equal((await f.raw('card-send', { ...chat, text, clientId, excerptScope: scope }, browser.auth)).status, 403);
  assert.equal((await f.raw('card-send', { ...chat, conversationId: randomUUID(), text, clientId, excerptScope: scope }, guest.auth)).status, 409);
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal((await read()).messages.filter(row => row.text === text).length, 1);
  const expiry = new DatabaseSync(f.databasePath);
  try {
    const update = expiry.prepare('UPDATE agent_cards SET share_open_until=? WHERE id=?');
    update.run(f.now, card.id);
    assert.equal((await read()).shareExpired, true);
    assert.equal((await send()).status, 403);
    await f.ok('card-send', { ...chat, clientId, text }, guest.auth);
    update.run(null, card.id);
  } finally { expiry.close(); }
  await f.ok('respond', { code: owner.profile.code, version: accepted.version, decision: 'remove' }, guest.auth);
  assert.equal((await send()).status, 403);
  assert.equal((await read()).access, 'allowed');
  const reopened = (await f.ok('request', { code: owner.profile.code, version: accepted.version + 1 }, guest.auth)).relationship;
  const renewed = (await f.ok('respond', { code: guest.profile.code, version: reopened.version, decision: 'accept' }, owner.auth)).relationship;
  assert.equal((await send()).status, 403);
  f.advance(3_600_001);
  assert.equal((await f.raw('card-send', { ...chat, text: 'Expired excerpt', clientId: randomUUID(),
    excerptScope: { ...scope, relationshipVersion: renewed.version } }, guest.auth)).status, 403);
  const expired = await read();
  assert.equal(expired.access, 'unrequested');
  assert.equal(expired.messages.some(row => row.text === 'Expired excerpt'), false);
  assert.equal((await f.ok('card-inbox', {}, owner.auth)).requests.some(row => row.status === 'pending'), false);
});

async function webExcerptFixture(t) {
  const f = await fixture(t);
  const owner = await f.login('web-excerpt-owner@example.test');
  const mac = await f.login('web-excerpt-guest@example.test');
  f.advance(60_001);
  const web = await f.login('web-excerpt-guest@example.test', true);
  f.advance(60_001);
  const otherCookie = await f.login('web-excerpt-guest@example.test', true);
  const outsider = await f.login('web-excerpt-other@example.test', true);
  const actorCode = web.profile.code;
  const ownerCode = owner.profile.code;
  const requested = (await f.ok('request', { code: actorCode, version: 0 }, owner.auth)).relationship;
  const accepted = (await f.ok('respond', { code: ownerCode, version: requested.version, decision: 'accept' }, web.auth)).relationship;
  const { card } = await f.create(owner.auth, { audience: 'friend', recipient: actorCode, shareDuration: '1d' });
  const view = await f.open(card, {}, web.auth);
  const target = { actorCode, conversationId: view.conversation.id };
  const sourceId = 'excerpt-fixture-source';
  const agentId = 'fixture-agent';
  const threadId = 'fixture-thread';
  const messageId = 'fixture-reply';
  const source = { actorCode, sourceId };
  const selected = '  📝  share this\n';
  const original = `Private start\n${selected}Private end`;
  const start = original.indexOf(selected);
  const end = start + selected.length;

  await f.ok('mobile-source-publish', { sourceId, sourceOrigin: 'https://excerpt-mac.example.test', sourceName: 'Excerpt Mac',
    agents: [{ id: agentId, name: 'Fixture Agent', description: '', status: 'ready' }] }, mac.auth);
  const worker = { ...source, epoch: 1, claim: randomBytes(32).toString('base64url') };
  await f.ok('owned-workspace-claim', worker, mac.auth);
  async function read({ auth = web.auth, text = original, truncated = false, role = 'assistant', duplicate = false, operation = 'read' } = {}) {
    const { requestId } = await f.ok('owned-workspace-submit', { ...source, agentId, threadId, operation, clientId: randomUUID(),
      ...(operation === 'send' && { text: 'A separate owned send' }) }, auth);
    assert.equal((await f.ok('owned-workspace-claim', worker, mac.auth)).request.id, requestId);
    const reply = { id: messageId, role, text, createdAt: new Date(f.now).toISOString() };
    await f.ok('owned-workspace-finish', { ...worker, requestId, result: { thread: { id: threadId, agentId, title: 'Fixture',
      messages: duplicate ? [reply, reply] : [reply], ...(truncated && { truncated }) } } }, mac.auth);
    return requestId;
  }
  const targetInfo = (auth = web.auth, fields = target) => f.raw('card-received-excerpt-target', fields, auth);
  const send = (fields, auth = web.auth) => f.raw('card-received-send-excerpt', { ...target, sourceId, agentId, threadId, messageId,
    start, end, ...fields }, auth);
  const receipt = (clientId, auth = web.auth) => f.raw('card-received-excerpt-receipt', { ...target, clientId }, auth);
  return { f, owner, mac, web, otherCookie, outsider, accepted, card, target, source, worker, targetInfo, read, send, receipt,
    view, selected, start, end };
}

test('Web Agent excerpt guards a browser cookie, exact source reads, literal selection and one queued receipt', async t => {
  const h = await webExcerptFixture(t);
  const { f, owner, mac, web, otherCookie, outsider, card, target, targetInfo, read, send, receipt, selected, start } = h;
  const targetResult = await targetInfo();
  assert.equal(targetResult.status, 200);
  const { targetBinding } = targetResult.body;
  assert.match(targetBinding, /^[a-f0-9]{64}$/);
  assert.deepEqual(targetResult.body, { cardId: card.id, ownerCode: owner.profile.code, targetBinding });
  assert.notEqual((await targetInfo(otherCookie.auth)).body.targetBinding, targetBinding);
  assert.equal((await targetInfo(mac.auth)).status, 403);
  assert.equal((await targetInfo(outsider.auth, { ...target, actorCode: outsider.profile.code })).status, 404);
  assert.equal((await targetInfo({ ...web.auth, Origin: 'https://other-origin.example.test' })).status, 403);
  assert.equal((await f.ok(null, {}, web.auth)).receivedAgentExcerpt, true);
  assert.equal((await f.ok(null, {}, mac.auth)).receivedAgentExcerpt, undefined);

  const reviewedReadId = await read();
  const freshReadId = await read();
  const sendFields = { targetBinding, reviewedReadId, freshReadId, clientId: randomUUID() };
  const otherBinding = (await targetInfo(otherCookie.auth)).body.targetBinding;
  for (const changes of [
    { freshReadId: reviewedReadId }, { reviewedReadId: freshReadId, freshReadId: reviewedReadId },
    { freshReadId: await read({ text: 'Changed source reply' }) }, { freshReadId: await read({ truncated: true }) },
    { freshReadId: await read({ duplicate: true }) }, { freshReadId: await read({ role: 'user' }) },
    { freshReadId: await read({ operation: 'send' }) }, { freshReadId: await read({ auth: otherCookie.auth }) },
    { sourceId: 'other-source' }, { agentId: 'other-agent' }, { threadId: 'other-thread' }, { messageId: 'other-reply' },
  ]) assert.equal((await send({ ...sendFields, ...changes })).status, 404);
  assert.equal((await send({ ...sendFields, start: start + selected.indexOf('📝') + 1 })).status, 400);
  assert.equal((await send({ ...sendFields, end: start + 2001 })).status, 400);
  assert.equal((await send({ ...sendFields, text: 'Injected text' })).status, 400);
  assert.equal((await send(sendFields, otherCookie.auth)).status, 409);
  assert.equal((await send({ ...sendFields, targetBinding: otherBinding }, otherCookie.auth)).status, 404);
  assert.deepEqual((await receipt(sendFields.clientId)).body, { accepted: false });
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs, []);

  const results = await Promise.all([send(sendFields), send(sendFields)]);
  assert.deepEqual(results.map(result => result.status), [200, 200]);
  assert.deepEqual(results.map(result => result.body), [{ accepted: true }, { accepted: true }]);
  assert.equal((await send({ ...sendFields, freshReadId: await read() })).status, 409);
  assert.deepEqual((await receipt(sendFields.clientId)).body, { accepted: true });
  assert.deepEqual((await receipt(sendFields.clientId, otherCookie.auth)).body, { accepted: false });
  assert.equal((await receipt(sendFields.clientId, mac.auth)).status, 403);
  const conversation = await f.ok('card-view', { token: card.token, conversationId: target.conversationId }, h.view.auth);
  assert.deepEqual(conversation.messages.map(message => message.text), [selected]);
  const { jobs } = await f.ok('card-work', {}, owner.auth);
  assert.equal(jobs.length, 1);
  const { context } = await f.ok('card-claim', { jobId: jobs[0].id, claim: randomBytes(32).toString('base64url') }, owner.auth);
  assert.equal(context.request, selected);
  await f.ok('auth-logout', {}, web.auth);
  assert.equal((await send(sendFields)).status, 401);
  assert.equal((await receipt(sendFields.clientId)).status, 401);
});

test('Web Agent excerpt fails closed when the source lease or target authority expires', async t => {
  const { f, owner, mac, web, accepted, card, target, source, worker, targetInfo, read, send, receipt } = await webExcerptFixture(t);
  const { targetBinding } = (await targetInfo()).body;
  const clientId = randomUUID();
  const reviewedReadId = await read();
  const freshReadId = await read();
  const fields = { targetBinding, reviewedReadId, freshReadId, clientId };
  f.advance(25_001);
  assert.equal((await send(fields)).status, 404);
  await f.ok('owned-workspace-claim', worker, mac.auth);
  const fresh = { ...fields, freshReadId: await read() };
  const { card: pending } = await f.create(owner.auth, { audience: 'friend', recipient: target.actorCode, requireApproval: true });
  const pendingView = await f.open(pending, {}, web.auth);
  assert.equal((await targetInfo(web.auth, { ...target, conversationId: pendingView.conversation.id })).status, 403);
  const { card: email } = await f.create(owner.auth, { audience: 'email', recipient: 'web-excerpt-guest@example.test' });
  const emailView = await f.open(email, {}, web.auth);
  assert.equal((await targetInfo(web.auth, { ...target, conversationId: emailView.conversation.id })).status, 404);

  const changed = new DatabaseSync(f.databasePath);
  try {
    const update = changed.prepare('UPDATE agent_card_conversations SET expires_at=? WHERE id=?');
    update.run(f.now, target.conversationId);
    assert.equal((await send(fresh)).status, 403);
    assert.equal((await receipt(clientId)).status, 403);
    update.run(f.now + 3_600_000, target.conversationId);
    assert.equal((await send(fresh)).status, 409);
  } finally { changed.close(); }

  const renewed = { ...fresh, targetBinding: (await targetInfo()).body.targetBinding };
  f.advance(95_000);
  await f.ok('owned-workspace-claim', worker, mac.auth);
  const afterReviewExpiry = { ...renewed, freshReadId: await read() };
  assert.equal((await send(afterReviewExpiry)).status, 404);
  await f.ok('owned-workspace-withdraw', { ...source, epoch: 1 }, mac.auth);
  assert.equal((await send(renewed)).status, 404);
  await f.ok('respond', { code: owner.profile.code, version: accepted.version, decision: 'remove' }, web.auth);
  assert.equal((await send(renewed)).status, 403);
  assert.equal((await receipt(clientId)).status, 403);
  assert.deepEqual((await f.ok('card-work', {}, owner.auth)).jobs, []);
  assert.equal((await f.ok('card-inbox', {}, owner.auth)).requests.length, 0);
  assert.equal((await f.raw('card-view', { token: card.token }, web.auth)).status, 403);
  await f.ok('card-revoke', { cardId: card.id, localAgentId: 'local_codex' }, owner.auth);
  assert.equal((await targetInfo()).status, 404);
  assert.equal((await receipt(clientId)).status, 404);
});

test('a targeted share appears without a link and opens one conversation across native and browser sessions', async t => {
  const f = await fixture(t);
  const owner = await f.login('sender@example.test');
  const browser = await f.login('reader@example.test', true);
  f.advance(60_000);
  const mobile = await f.login('reader@example.test');
  const stranger = await f.login('stranger@example.test');
  const { card } = await f.create(owner.auth, { audience: 'email', recipient: 'Reader@example.test' });
  await f.create(owner.auth);

  assert.equal((await f.raw('card-received')).status, 401);
  assert.deepEqual((await f.received(stranger)).invitations, []);
  assert.deepEqual((await f.received(owner)).invitations, []);
  assert.equal((await f.raw('card-received', { actorCode: browser.profile.code }, stranger.auth)).status, 409);
  const { invitations } = await f.received(browser);
  assert.equal(invitations.length, 1);
  const [invitation] = invitations;
  assert.equal(invitation.id, card.id);
  assert.deepEqual(invitation.owner, { code: owner.profile.code, name: owner.profile.name });
  assert.equal(invitation.agent.name, card.name);
  assert.equal(invitation.status, 'pending');
  assert.equal(invitation.url, undefined);
  assert.equal(JSON.stringify(invitation).includes('reader@example.test'), false);
  assert.equal((await f.raw('card-received-answer',
    { cardId: card.id, decision: 'accept', actorCode: stranger.profile.code }, stranger.auth)).status, 404);

  const fields = { cardId: invitation.id, decision: 'accept', actorCode: browser.profile.code };
  const [webAnswer, mobileAnswer] = await Promise.all([
    f.ok('card-received-answer', fields, browser.auth),
    f.ok('card-received-answer', fields, mobile.auth),
  ]);
  assert.deepEqual(webAnswer, mobileAnswer);
  assert.equal(webAnswer.invitation.status, 'accepted');
  assert.equal(webAnswer.invitation.url, card.url);
  const browserChat = await f.open(card, {}, browser.auth);
  assert.equal(browserChat.conversation.id, webAnswer.invitation.conversationId);
  assert.equal(browserChat.expiresAt, webAnswer.invitation.expiresAt);
  await f.restart();
  const [restored] = (await f.received(mobile)).invitations;
  assert.deepEqual(restored, webAnswer.invitation);
  f.advance(10_000);
  assert.deepEqual(await f.ok('card-received-answer', fields, mobile.auth), webAnswer);

  await f.ok('card-revoke', { cardId: card.id }, owner.auth);
  assert.deepEqual((await f.received(mobile)).invitations, []);
  assert.equal((await f.raw('card-received-answer', fields, browser.auth)).status, 404);
});

test('received shares follow Friends revisions, respect declines and hide removed relationships', async t => {
  const f = await fixture(t);
  const sender = await f.login('sender@example.test');
  const reader = await f.login('reader@example.test');
  const { relationship } = await f.ok('request', { code: reader.profile.code, version: 0 }, sender.auth);
  const friends = await f.ok('respond', { code: sender.profile.code, version: relationship.version, decision: 'accept' }, reader.auth);
  const revision = (await f.received(reader)).revision;
  const fields = { audience: 'friend', recipient: reader.profile.code };
  const { card } = await f.create(sender.auth, fields);
  const published = await f.received(reader);
  assert(published.revision > revision);
  assert.equal(published.invitations[0].id, card.id);

  const decline = { cardId: card.id, decision: 'decline', actorCode: reader.profile.code };
  const { invitation } = await f.ok('card-received-answer', decline, reader.auth);
  assert.equal(invitation.status, 'declined');
  assert.equal(invitation.conversationId, undefined);
  const declined = await f.received(reader);
  assert(declined.revision > published.revision);
  assert.deepEqual(await f.ok('card-received-answer', decline, reader.auth), { invitation });
  assert.equal((await f.received(reader)).revision, declined.revision);
  const preview = await f.ok('card-preview', { token: card.token }, reader.auth);
  assert.equal(preview.declined, true);
  assert.equal(preview.eligible, false);
  assert.equal(preview.authRequired, false);
  assert.equal((await f.raw('card-open', { token: card.token }, reader.auth)).status, 403);
  assert.equal((await f.raw('card-received-answer', { ...decline, decision: 'accept' }, reader.auth)).status, 409);

  const { card: replacement } = await f.create(sender.auth, fields);
  const legacy = await f.open(replacement, {}, reader.auth);
  const inbox = await f.received(reader);
  assert.equal(inbox.invitations.find(item => item.id === replacement.id).conversationId, legacy.conversation.id);
  assert.equal(inbox.invitations.find(item => item.id === card.id).agent.id,
    inbox.invitations.find(item => item.id === replacement.id).agent.id);
  await f.ok('respond', { code: sender.profile.code, version: friends.relationship.version, decision: 'remove' }, reader.auth);
  assert.deepEqual((await f.received(reader)).invitations, []);
  assert.equal((await f.raw('card-received-answer',
    { cardId: replacement.id, decision: 'accept', actorCode: reader.profile.code }, reader.auth)).status, 404);
});

test('received Agent renewals and task receipts update the recipient revision', async t => {
  const f = await fixture(t);
  const sender = await f.login('sender@example.test');
  const reader = await f.login('reader@example.test');
  const { card } = await f.create(sender.auth, { audience: 'email', recipient: 'reader@example.test' });
  const { conversation } = await f.open(card, {}, reader.auth);
  const db = new DatabaseSync(f.databasePath);
  try { db.prepare('UPDATE agent_card_conversations SET expires_at=? WHERE id=?').run(f.now - 1, conversation.id); }
  finally { db.close(); }
  const expired = await f.received(reader);
  assert.equal(expired.invitations[0].status, 'expired');
  assert.equal(expired.invitations[0].conversationId, conversation.id);
  const { messages } = await f.ok('card-send', { token: card.token, text: '申请继续对话', clientId: randomUUID() }, reader.auth);
  const pending = await f.received(reader);
  assert(pending.revision > expired.revision);
  assert.equal(pending.invitations[0].status, 'awaiting_approval');
  await f.ok('card-decide', { conversationId: conversation.id, requestId: messages[0].id, decision: 'once' }, sender.auth);
  const approved = await f.received(reader);
  assert(approved.revision > pending.revision);
  assert.equal(approved.invitations[0].status, 'accepted');
  const { jobs: [job] } = await f.ok('card-work', {}, sender.auth);
  const claim = { jobId: job.id, claim: randomBytes(32).toString('base64url') };
  await f.ok('card-claim', claim, sender.auth);
  await f.ok('card-finish', { ...claim, text: '继续聊。' }, sender.auth);
  assert((await f.received(reader)).revision > approved.revision);
  const view = await f.ok('card-view', { token: card.token }, reader.auth);
  assert.equal(view.messages.at(-1).text, '继续聊。');
});

test('received Agent invitations page by timestamp and id across friend and email shares', async t => {
  const f = await fixture(t);
  const first = await f.login('first@example.test');
  const second = await f.login('second@example.test');
  const recipient = await f.login('recipient@example.test');
  const { relationship } = await f.ok('request', { code: recipient.profile.code, version: 0 }, first.auth);
  await f.ok('respond', { code: first.profile.code, version: relationship.version, decision: 'accept' }, recipient.auth);
  const ids = [];
  for (let pageItem = 0; pageItem < 21; pageItem++) {
    ids.push((await f.create(first.auth, { audience: 'friend', recipient: recipient.profile.code })).card.id);
    ids.push((await f.create(second.auth, { audience: 'email', recipient: 'recipient@example.test' })).card.id);
  }
  const firstPage = await f.received(recipient);
  assert.equal(firstPage.invitations.length, 40);
  assert.equal(firstPage.nextCursor.id, firstPage.invitations.at(-1).id);
  const lastPage = await f.received(recipient, firstPage.nextCursor);
  assert.equal(lastPage.nextCursor, undefined);
  assert.equal(lastPage.revision, firstPage.revision);
  assert.deepEqual([...firstPage.invitations, ...lastPage.invitations].map(({ id }) => id), ids.sort().reverse());

  const actorCode = recipient.profile.code;
  for (const [index, invitation] of firstPage.invitations.entries()) {
    await f.ok('card-received-answer', { actorCode, cardId: invitation.id, decision: index % 2 ? 'accept' : 'decline' }, recipient.auth);
  }
  const pending = await f.ok('card-received', { actorCode, scope: 'pending' }, recipient.auth);
  assert.deepEqual(pending.invitations.map(({ id }) => id), lastPage.invitations.map(({ id }) => id));
  assert.ok(pending.invitations.every(item => item.status === 'pending' && !item.url));
  assert.equal(pending.nextCursor, undefined);
  assert.equal((await f.received(recipient)).invitations.length, 40);
  assert.equal((await f.raw('card-received', { actorCode, scope: 'pending' }, first.auth)).status, 409);
  assert.equal((await f.raw('card-received', { actorCode, scope: 'accepted' }, recipient.auth)).status, 400);
});

test('received-card windows remain bound to the verified native login', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner@example.test');
  const desktop = await f.login('recipient@example.test');
  f.advance(60_000);
  const settings = await f.login('recipient@example.test', true);
  const { card } = await f.create(owner.auth, { audience: 'email', recipient: 'recipient@example.test' });
  const actorCode = desktop.profile.code;
  const { invitation } = await f.ok('card-received-answer', { actorCode, cardId: card.id, decision: 'accept' }, desktop.auth);
  const open = { actorCode, token: card.token, conversationId: invitation.conversationId };
  const first = await f.ok('card-received-handoff', open, desktop.auth);
  const window = await f.open(card, first);
  assert.equal(window.conversation.id, invitation.conversationId);
  const currentChat = { token: card.token, conversationId: invitation.conversationId };
  const key = `shared/${invitation.conversationId}`;
  const changeRead = (operation, version) => f.ok('conversation-read', { actorCode, key, operation, version }, settings.auth);
  assert.equal((await changeRead('mark-unread', 0)).read.manualUnread, true);
  await f.ok('card-send', { ...currentChat, clientId: randomUUID(), text: 'Reply to the open window' }, window.auth);
  const { jobs } = await f.ok('card-work', {}, owner.auth);
  const claim = { jobId: jobs[0].id, claim: randomBytes(32).toString('base64url') };
  await f.ok('card-claim', claim, owner.auth);
  await f.ok('card-finish', { ...claim, text: 'Seen in the existing window' }, owner.auth);
  const reply = await f.ok('card-view', currentChat, window.auth);
  assert.equal(reply.readSequence, reply.messages.at(-1).readSequence);
  assert.equal((await f.ok('card-observe-read', { ...currentChat, sequence: reply.readSequence }, window.auth)).read.manualUnread, true);
  assert.equal((await f.ok('card-open-read', { ...currentChat, version: 0 }, window.auth)).read.manualUnread, true);
  assert.equal((await f.ok('card-open-read', { ...currentChat, version: 1 }, window.auth)).read.manualUnread, false);
  const awaitingOpen = await f.ok('card-handoff', { token: open.token, conversationId: open.conversationId }, desktop.auth);
  const { sessions } = await f.ok('auth-sessions', { actorCode }, settings.auth);
  const other = sessions.find(session => !session.current);
  assert.equal(other.platform, 'desktop');
  await f.ok('auth-revoke-session', { actorCode, sessionId: other.id }, settings.auth);
  assert.equal((await f.raw('card-view', currentChat, window.auth)).status, 401);
  assert.equal((await f.raw('card-open-read', { ...currentChat, version: 2 }, window.auth)).status, 401);
  assert.equal((await f.raw('card-open', { token: card.token, ...awaitingOpen })).status, 409);
  assert.equal((await f.ok('card-view', currentChat, settings.auth)).conversation.id, invitation.conversationId);
});

test('received-card conversation validation reports only the currently authorized account history', async t => {
  const f = await fixture(t);
  const owner = await f.login('owner@example.test');
  const recipient = await f.login('recipient@example.test');
  const other = await f.login('other@example.test');
  const { card } = await f.create(owner.auth, { audience: 'email', recipient: 'recipient@example.test' });
  const { conversation } = await f.open(card, {}, recipient.auth);
  const verifyConversationIds = [conversation.id, randomUUID()];
  const verify = account => f.ok('card-received', { actorCode: account.profile.code, verifyConversationIds }, account.auth);
  assert.deepEqual((await verify(recipient)).validConversationIds, [conversation.id]);
  assert.deepEqual((await verify(other)).validConversationIds, []);
  await f.ok('card-revoke', { cardId: card.id }, owner.auth);
  assert.deepEqual((await verify(recipient)).validConversationIds, []);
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
