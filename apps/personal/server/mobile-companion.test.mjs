import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { createMobileCompanion, readMobileCompanionConfig, verifyCompanionOwner } from './mobile-companion.mjs';
import { APIError, PersonalStore, digest } from './store.mjs';
import { Messenger } from './messenger.mjs';
import { Decisions } from './decisions.mjs';

const ownerCode = 'AR-0123-4567-89AB';
const publicOrigin = 'https://source.example';
const friendCode = 'AR-3210-7654-BA98';
const key = () => randomBytes(32).toString('base64url');

async function fixture(t, configChanges = {}, { refreshAgents } = {}) {
  const path = await mkdtemp(join(tmpdir(), 'agentroom-companion-'));
  const store = new PersonalStore(path);
  const messenger = new Messenger(store);
  const decisions = new Decisions(store, { messenger });
  const pairingCode = key();
  const ownerToken = key();
  let checkedToken = ownerToken, ownerActive = true, sourceRetired = false;
  for (const id of ['agent_a', 'agent_b']) store.put('contact', {
    id, kind: 'agent', name: id, added: true, availability: 'ready',
    description: 'private role note', instructions: 'private profile instructions',
  });
  const visible = messenger.createChat({ kind: 'direct', memberIds: ['agent_a'] });
  const hidden = messenger.createChat({ kind: 'direct', memberIds: ['agent_b'] });
  const cardId = randomUUID(), requestId = randomUUID(), conversationId = randomUUID();
  const cardUrl = 'https://friends.example/friends#card=' + key();
  const requests = [{ id: conversationId, requestId, localAgentId: 'agent_a', agentName: 'agent_a', nickname: 'Alice', text: 'can we talk', status: 'pending' }];
  const cardCalls = [];
  const sharing = {
    async create(body, authorizeSource) {
      await authorizeSource();
      cardCalls.push(body);
      return { card: { id: cardId, localAgentId: body.localAgentId }, url: cardUrl };
    },
    async list() { return { cards: [{ id: cardId, localAgentId: 'agent_a', url: cardUrl }] }; },
    async revoke(id) { cardCalls.push({ id }); },
    async inbox() { return { requests }; },
    async decide(body) {
      cardCalls.push(body);
      requests[0].status = body.decision === 'deny' ? 'denied' : 'allowed';
    },
  };
  const companion = createMobileCompanion({
    config: { port: 0, publicOrigin, ownerCode, pairingCodeHash: digest(pairingCode), sourceName: 'Test Mac',
      agentIds: ['agent_a'], allowApprovals: true, allowSharing: true, ...configChanges },
    store,
    messenger,
    decisions,
    sharing,
    refreshAgents,
    async verifyOwner(token, expected) {
      if (token !== checkedToken || expected !== ownerCode || !ownerActive) throw new APIError(401, 'mobile_owner_required', 'Test account unavailable');
      if (sourceRetired) throw new APIError(403, 'mobile_source_retired', 'Test source retired');
      return { stillCurrent: () => ownerActive };
    },
    appendMessage(thread, body) {
      const message = { id: randomUUID(), role: 'user', text: body.text, createdAt: new Date().toISOString(), attachments: [{ text: 'private attachment' }] };
      thread.messages.push(message);
      return store.put('thread', thread);
    },
  });
  const { port } = await companion.listen();
  t.after(async () => { await companion.close(); store.close(); await rm(path, { recursive: true, force: true }); });
  let token;
  async function api(route, body, options = {}) {
    const response = await fetch('http://127.0.0.1:' + port + '/api/mobile/v1' + route, {
      method: options.method || (body ? 'POST' : 'GET'),
      headers: {
        Authorization: 'Bearer ' + (options.ownerToken ?? ownerToken),
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && !options.unpaired && { 'X-AgentRoom-Device': token }),
        ...(options.headers ?? {}),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, value: await response.json() };
  }
  const pairInput = { pairingCode, deviceName: 'Fixture phone', clientId: randomUUID() };
  async function pair() {
    const result = await api('/pair', pairInput);
    assert.equal(result.status, 200);
    token = result.value.deviceToken;
    return result;
  }
  return { store, visible, hidden, api, pair, pairInput, cardCalls, cardId, cardUrl, requestId,
    invalidateOwner: () => { ownerActive = false; }, invalidatePhone: () => { checkedToken = key(); },
    retireSource: () => { sourceRetired = true; } };
}

test('a native message delayed by Agent discovery cannot commit after the source is retired', { timeout: 5_000 }, async t => {
  const refreshing = Promise.withResolvers();
  const finishDiscovery = Promise.withResolvers();
  const f = await fixture(t, {}, {
    async refreshAgents() {
      refreshing.resolve();
      await finishDiscovery.promise;
    },
  });
  await f.pair();
  const pending = f.api('/threads/' + f.visible.id + '/messages', { text: 'Queued before retirement', clientId: randomUUID() });
  await refreshing.promise;
  f.retireSource();
  finishDiscovery.resolve();
  const result = await pending;
  assert.equal(result.status, 403);
  assert.equal(result.value.error.code, 'mobile_source_retired');
  assert.deepEqual(f.store.get('thread', f.visible.id).messages, []);
});

function ownerRun(store, threadId, contactId) {
  const thread = store.get('thread', threadId);
  const run = store.appendRun(thread, { contactId, mode: 'codex', text: 'Private prompt' });
  thread.messages.find(message => message.id === run.messageId).contactId = 'self';
  store.put('thread', thread);
  return run;
}

const runPath = (thread, run) => '/threads/' + thread.id + '/runs/' + run.id;

test('run status projects the selected run and its own pending decision', async t => {
  const f = await fixture(t, { agentIds: ['agent_a', 'agent_b'], allowApprovals: false });
  const first = ownerRun(f.store, f.visible.id, 'agent_a');
  const queued = ownerRun(f.store, f.visible.id, 'agent_a');
  const second = ownerRun(f.store, f.hidden.id, 'agent_b');
  const startedAt = '2026-12-03T01:00:00.000Z', finishedAt = '2026-12-03T01:01:00.000Z';
  f.store.updateThread(f.visible.id, thread => {
    Object.assign(thread.runs[0], { status: 'running', startedAt, progress: { phase: 'thinking', text: 'private progress' } });
    thread.decisions.push({ id: 'dec_fixture', runId: first.id, state: 'pending', preview: 'private approval' });
  });
  f.store.updateThread(f.hidden.id, thread => { Object.assign(thread.runs[0], { status: 'running', startedAt }); });
  await f.pair();
  const [a, b, c] = await Promise.all([
    f.api(runPath(f.visible, first)), f.api(runPath(f.hidden, second)), f.api(runPath(f.visible, queued)),
  ]);
  assert.deepEqual(a, { status: 200, value: { runId: first.id, phase: 'waiting_for_input', createdAt: first.createdAt, startedAt } });
  assert.deepEqual(b, { status: 200, value: { runId: second.id, phase: 'running', createdAt: second.createdAt, startedAt } });
  assert.deepEqual(c, { status: 200, value: { runId: queued.id, phase: 'queued', createdAt: queued.createdAt } });
  assert.equal((await f.api(runPath(f.visible, second))).status, 404);
  const detail = await f.api('/threads/' + f.visible.id);
  assert.deepEqual(detail.value.thread.trackedRuns, [
    { ...c.value, messageId: queued.messageId },
    { ...a.value, messageId: first.messageId },
  ]);

  for (const [fields, phase, terminal] of [
    [{ status: 'needs_input' }, 'waiting_for_input', false],
    [{ status: 'verifying' }, 'verifying', false],
    [{ status: 'cancelled', cancelPending: true, finishedAt }, 'stopping', false],
    [{ status: 'blocked', cancelPending: false, stopUnconfirmed: true }, 'unknown', false],
    [{ status: 'queued', stopUnconfirmed: false, requiresReconciliation: true }, 'unknown', false],
    [{ status: 'unknown', requiresReconciliation: false }, 'unknown', false],
    [{ status: 'completed' }, 'completed', true],
    [{ status: 'failed' }, 'failed', true],
    [{ status: 'blocked' }, 'blocked', true],
    [{ status: 'cancelled' }, 'cancelled', true],
  ]) {
    f.store.updateThread(f.visible.id, thread => { Object.assign(thread.runs[0], { ...fields, finishedAt }); });
    assert.deepEqual(await f.api(runPath(f.visible, first)), { status: 200, value: {
      runId: first.id, phase, createdAt: first.createdAt, startedAt, ...(terminal && { finishedAt }),
    } });
  }
  f.store.updateThread(f.visible.id, thread => { thread.runs[0].status = 'unrecognized'; });
  assert.equal((await f.api(runPath(f.visible, first))).status, 404);
});

test('run status requires a paired owner and an eligible Agent and owner message', async t => {
  const f = await fixture(t);
  const visible = ownerRun(f.store, f.visible.id, 'agent_a');
  const hidden = ownerRun(f.store, f.hidden.id, 'agent_b');
  const mismatched = ownerRun(f.store, f.visible.id, 'agent_b');
  const serviceRun = ownerRun(f.store, f.visible.id, 'agent_a');
  const child = ownerRun(f.store, f.visible.id, 'agent_a');
  f.store.put('mcp_request', { id: child.id, parentRunId: visible.id, threadId: f.visible.id });
  f.store.updateThread(f.visible.id, thread => {
    Object.assign(thread.messages.find(message => message.id === serviceRun.messageId), { role: 'system', contactId: null });
  });
  const path = runPath(f.visible, visible);
  assert.equal((await f.api(path)).status, 401);
  await f.pair();
  const valid = await f.api(path);
  assert.equal(valid.status, 200);
  assert.deepEqual((await f.api('/threads/' + f.visible.id)).value.thread.trackedRuns, [
    { ...valid.value, messageId: visible.messageId },
  ]);
  assert.equal((await f.api(path, null, { ownerToken: key() })).status, 401);
  assert.equal((await f.api(path, null, { headers: { Origin: publicOrigin } })).status, 403);
  assert.equal((await f.api(runPath(f.hidden, hidden))).status, 404);
  assert.equal((await f.api(runPath(f.visible, mismatched))).status, 404);
  assert.equal((await f.api(runPath(f.visible, serviceRun))).status, 404);
  assert.equal((await f.api(runPath(f.visible, child))).status, 404);
  f.store.put('contact', { ...f.store.get('contact', 'agent_a'), added: false });
  assert.equal((await f.api(path)).status, 404);
  f.store.put('contact', { ...f.store.get('contact', 'agent_a'), added: true });
  assert.equal((await f.api('/device', null, { method: 'DELETE' })).status, 200);
  assert.equal((await f.api(path)).status, 401);
});

test('run discovery is newest first and capped to the returned message history', async t => {
  const f = await fixture(t);
  const old = ownerRun(f.store, f.visible.id, 'agent_a');
  f.store.updateThread(f.visible.id, thread => {
    for (let index = 0; index < 100; index++) {
      thread.messages.push({ id: randomUUID(), role: 'assistant', text: 'Fixture reply', createdAt: old.createdAt });
    }
  });
  await f.pair();
  const threadPath = '/threads/' + f.visible.id;
  assert.deepEqual((await f.api(threadPath)).value.thread.trackedRuns, []);
  assert.equal((await f.api(runPath(f.visible, old))).status, 200);
  const recent = Array.from({ length: 24 }, () => ownerRun(f.store, f.visible.id, 'agent_a'));
  assert.deepEqual((await f.api(threadPath)).value.thread.trackedRuns.map(run => [run.messageId, run.runId]),
    recent.slice(-20).reverse().map(run => [run.messageId, run.id]));
});

test('enrollment pins an owner and a one-time code and each device request requires the current login', async t => {
  const f = await fixture(t);
  assert.equal((await f.api('/state')).status, 401);
  assert.equal((await f.api('/pair', { ...f.pairInput, pairingCode: key() })).status, 403);
  assert.equal((await f.api('/pair', f.pairInput, { ownerToken: key() })).status, 401);
  const paired = await f.pair();
  assert.match(paired.value.deviceToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(paired.value.sourceName, 'Test Mac');
  assert.deepEqual(await f.api('/pair', f.pairInput), paired);
  assert.equal((await f.api('/pair', { ...f.pairInput, clientId: randomUUID() })).status, 409);
  assert.equal((await f.api('/state', null, { unpaired: true })).status, 401);
  assert.equal((await f.api('/state', null, { headers: { Origin: 'https://untrusted.example' } })).status, 403);
  assert.equal((await f.api('/state')).status, 200);
  f.invalidatePhone();
  assert.equal((await f.api('/state')).status, 401);
});

test('device deletion revokes access and pairing replay cannot restore it', async t => {
  const f = await fixture(t);
  await f.pair();
  assert.equal((await f.api('/device', null, { method: 'DELETE' })).status, 200);
  assert.equal((await f.api('/state')).status, 401);
  assert.equal((await f.api('/pair', f.pairInput)).status, 409);
});

test('thread reads and writes stay inside the selected Agent and append once to the original desktop thread', async t => {
  const f = await fixture(t);
  await f.pair();
  const state = (await f.api('/state')).value;
  assert.deepEqual(state.agents.map(agent => agent.id), ['agent_a']);
  assert.deepEqual(state.threads.map(thread => thread.id), [f.visible.id]);
  assert.equal('instructions' in state.agents[0], false);
  assert.equal((await f.api('/threads/' + f.hidden.id)).status, 404);
  assert.equal((await f.api('/agents/agent_b/open', { clientId: randomUUID() })).status, 404);
  const opened = await f.api('/agents/agent_a/open', { clientId: randomUUID() });
  assert.equal(opened.value.thread.id, f.visible.id);
  assert.equal('trackedRuns' in opened.value.thread, false);
  const path = '/threads/' + f.visible.id + '/messages';
  const message = { text: 'continue on iPhone', clientId: randomUUID() };
  assert.equal((await f.api(path, { ...message, action: 'extra privilege' })).status, 400);
  assert.equal((await f.api(path, message)).status, 200);
  assert.equal((await f.api(path, message)).status, 200);
  assert.equal((await f.api(path, { ...message, text: 'different request' })).status, 409);
  const thread = (await f.api('/threads/' + f.visible.id)).value.thread;
  assert.deepEqual(thread.messages.map(message => message.text), ['continue on iPhone']);
  assert.equal('attachments' in thread.messages[0], false);
  assert.equal(f.store.get('thread', f.visible.id).messages.length, 1);
  f.invalidateOwner();
  assert.equal((await f.api(path, { text: 'blocked', clientId: randomUUID() })).status, 401);
});

test('mobile decisions reject stale versions and original-app-only choices and reuse their source receipt', async t => {
  const f = await fixture(t);
  const thread = f.store.get('thread', f.visible.id);
  const createdAt = new Date().toISOString();
  thread.runs.push({ id: 'run_a', status: 'needs_input', messageId: 'none', mode: 'connection' });
  thread.decisions.push(
    { id: 'dec_a', runId: 'run_a', version: 2, state: 'pending', title: 'Confirm', summary: 'Approve this invocation',
      preview: '{"target":"fixture"}', createdAt, choices: [{ key: 'reject', label: 'Decline' }] },
    { id: 'dec_original', runId: 'run_a', version: 1, kind: 'provider_approval', authority: 'original_app_only',
      state: 'pending', title: 'Source only', summary: 'Answer at source', createdAt, choices: [{ key: 'aware', label: 'Continue' }] },
  );
  f.store.put('thread', thread);
  await f.pair();
  const approvals = (await f.api('/state')).value.approvals;
  assert.equal(approvals.find(item => item.id === 'dec_a').preview, '{"target":"fixture"}');
  assert.deepEqual(approvals.find(item => item.id === 'dec_original').choices, []);
  assert.equal((await f.api('/decisions/dec_original', { choice: 'aware', version: 1, clientId: randomUUID() })).status, 403);
  assert.equal((await f.api('/decisions/dec_a', { choice: 'reject', version: 1, clientId: randomUUID() })).status, 409);
  const decision = { choice: 'reject', version: 2, clientId: randomUUID() };
  assert.equal((await f.api('/decisions/dec_a', decision)).status, 200);
  assert.equal((await f.api('/decisions/dec_a', decision)).status, 200);
  assert.equal(f.store.get('thread', f.visible.id).decisions[0].version, 3);
});

test('card creation and its approval run with the Mac owner and access remains Agent scoped', async t => {
  const f = await fixture(t);
  await f.pair();
  assert.equal((await f.api('/agents/agent_b/share', { clientId: randomUUID() })).status, 404);
  const shared = await f.api('/agents/agent_a/share', { clientId: randomUUID(), recipient: friendCode });
  assert.deepEqual(shared, { status: 200, value: { url: f.cardUrl, cardId: f.cardId } });
  assert.equal(f.cardCalls[0].audience, 'friend');
  assert.equal(f.cardCalls[0].description, '');
  const listed = await f.api('/agents/agent_a/shares');
  assert.deepEqual(listed.value.shares, [{ id: f.cardId, url: f.cardUrl }]);
  assert.equal((await f.api('/agents/agent_b/shares/' + f.cardId + '/revoke', {})).status, 404);
  assert.equal((await f.api('/agents/agent_a/shares/' + f.cardId + '/revoke', {})).status, 200);
  const trial = (await f.api('/state')).value.approvals.find(item => item.id === 'card_' + f.requestId);
  assert.equal(trial.state, 'pending');
  const answer = await f.api('/decisions/' + trial.id, { choice: 'once', version: trial.version, clientId: randomUUID() });
  assert.deepEqual(answer, { status: 200, value: { thread: null } });
  assert.equal(f.cardCalls[2].expectedStatus, 'pending');
});

test('mobile Agent sharing requires a valid explicit audience and matching recipient', async t => {
  const f = await fixture(t);
  const path = '/agents/agent_a/share';
  const attempt = fields => f.api(path, { clientId: randomUUID(), ...fields });
  assert.equal((await attempt({ audience: 'email', recipient: 'reader@example.test' })).status, 401);
  await f.pair();
  for (const fields of [
    { audience: null },
    { audience: 'group', recipient: friendCode },
    { audience: 'friend' },
    { audience: 'friend', recipient: 'reader@example.test' },
    { audience: 'email' },
    { audience: 'email', recipient: friendCode },
    { audience: 'public', recipient: friendCode },
  ]) assert.equal((await attempt(fields)).status, 400);
  assert.deepEqual(f.cardCalls, []);

  const email = await attempt({ audience: 'email', recipient: ' Reader@Example.test ' });
  assert.equal(email.status, 200);
  assert.equal(f.cardCalls[0].audience, 'email');
  assert.equal(f.cardCalls[0].recipient, 'reader@example.test');
  assert.equal((await attempt({ audience: 'friend', recipient: friendCode })).status, 200);
  assert.equal(f.cardCalls[1].recipient, friendCode);
  assert.equal((await attempt({ audience: 'public' })).status, 200);
  assert.equal(f.cardCalls[2].audience, 'public');
  assert.equal(Object.hasOwn(f.cardCalls[2], 'recipient'), false);
});

test('approval and sharing require explicit source permission', async t => {
  const f = await fixture(t, { allowApprovals: false, allowSharing: false });
  await f.pair();
  assert.deepEqual((await f.api('/state')).value.approvals, []);
  assert.equal((await f.api('/decisions/dec_a', { choice: 'reject', version: 1, clientId: randomUUID() })).status, 403);
  assert.equal((await f.api('/agents/agent_a/share', { clientId: randomUUID() })).status, 403);
});

test('owner verification compares two authenticated Friends sessions against the configured profile', async () => {
  let reference = 'source-v1';
  const phoneToken = key();
  const friends = {
    endpoint: 'https://friends.example/api/friends', origin: 'https://friends.example',
    get session() { return { profileCode: ownerCode, credentialRef: reference }; },
    async state() { return { auth: { signedIn: true }, profile: { code: ownerCode } }; },
    async fetch(url, request) {
      assert.equal(url, this.endpoint);
      assert.equal(request.headers.Authorization, 'Bearer ' + phoneToken);
      assert.equal(request.redirect, 'error');
      assert.deepEqual(JSON.parse(request.body), { action: 'mobile-proof-check', sourceOrigin: publicOrigin });
      return Response.json({ profile: { code: ownerCode } });
    },
  };
  const owner = await verifyCompanionOwner(friends, phoneToken, ownerCode, publicOrigin);
  assert.equal(owner.stillCurrent(), true);
  assert.equal(owner.cardScope, undefined);
  reference = 'source-v2';
  assert.equal(owner.stillCurrent(), false);
  friends.fetch = async () => Response.json({ auth: { signedIn: true }, profile: { code: friendCode } });
  await assert.rejects(verifyCompanionOwner(friends, phoneToken, ownerCode, publicOrigin), { code: 'mobile_owner_required' });
});

test('opt-in configuration requires a private regular file and a pre-hashed code', async t => {
  const path = await mkdtemp(join(tmpdir(), 'agentroom-companion-config-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  assert.equal(await readMobileCompanionConfig(path), null);
  const file = join(path, 'mobile-companion.json');
  const body = { port: 18754, publicOrigin, ownerCode, pairingCodeHash: digest(key()), sourceName: 'Test Mac', agentIds: ['agent_a'] };
  await writeFile(file, JSON.stringify(body), { mode: 0o644 });
  await assert.rejects(readMobileCompanionConfig(path), { code: 'mobile_config_invalid' });
});
