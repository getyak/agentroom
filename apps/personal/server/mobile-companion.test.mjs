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

async function fixture(t, configChanges = {}, { refreshAgents, activityRelay, publishNotice } = {}) {
  const path = await mkdtemp(join(tmpdir(), 'agentroom-companion-'));
  let store = new PersonalStore(path);
  let messenger = new Messenger(store);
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
  const makeCompanion = () => createMobileCompanion({
    config: { port: 0, publicOrigin, ownerCode, pairingCodeHash: digest(pairingCode), sourceName: 'Test Mac',
      agentIds: ['agent_a'], allowApprovals: true, allowSharing: true, ...configChanges },
    store,
    messenger,
    decisions: new Decisions(store, { messenger }),
    sharing,
    refreshAgents,
    activityRelay,
    publishNotice,
    async verifyOwner(token, expected) {
      if (token !== checkedToken || expected !== ownerCode || !ownerActive) throw new APIError(401, 'mobile_owner_required', 'Test account unavailable');
      if (sourceRetired) throw new APIError(403, 'mobile_source_retired', 'Test source retired');
      return { stillCurrent: () => ownerActive };
    },
    appendMessage(thread, body) {
      const attachments = body.attachments?.map(item => ({ ...item, size: Buffer.byteLength(item.text) })) ?? [{ text: 'private attachment' }];
      const message = { id: randomUUID(), contactId: 'self', role: 'user', text: body.text, createdAt: new Date().toISOString(), attachments };
      thread.messages.push(message);
      return store.put('thread', thread);
    },
  });
  let companion = makeCompanion();
  let { port } = await companion.listen();
  t.after(async () => { await companion.close(); store.close(); await rm(path, { recursive: true, force: true }); });
  async function restart() {
    await companion.close();
    store.close();
    store = new PersonalStore(path);
    messenger = new Messenger(store);
    companion = makeCompanion();
    ({ port } = await companion.listen());
  }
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
  return { get store() { return store; }, get companion() { return companion; }, restart,
    visible, hidden, api, pair, pairInput, cardCalls, cardId, cardUrl, requestId,
    invalidateOwner: () => { ownerActive = false; }, invalidatePhone: () => { checkedToken = key(); return checkedToken; },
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

test('a paired iPhone can send bounded UTF-8 text files to its exact owned Agent', async t => {
  const f = await fixture(t);
  const path = `/threads/${f.visible.id}/messages`;
  const input = { text: 'Summarize the attached notes.', clientId: randomUUID(),
    attachments: [{ name: '项目.md', text: '独立附件正文\n \t' }, { name: 'notes.txt', text: '\n  preserve surrounding bytes  \r\n' }] };
  assert.equal((await f.api(path, input)).status, 401);
  await f.pair();
  assert.equal((await f.api('/state')).value.textAttachments, true);
  assert.equal((await f.api(`/threads/${f.hidden.id}/messages`, input)).status, 404);
  const reply = await f.api(path, input);
  assert.equal(reply.status, 200);
  const summaries = input.attachments.map(file => ({ name: file.name, byteSize: Buffer.byteLength(file.text) }));
  assert.deepEqual(reply.value.thread.messages[0].textAttachments, summaries);
  const messageId = reply.value.thread.messages[0].id;
  assert.deepEqual(reply.value.sentMessage, { clientId: input.clientId, messageId, textAttachments: summaries });
  assert.ok(!JSON.stringify(reply).includes('独立附件正文'));
  const exact = f.store.get('thread', f.visible.id).messages[0].attachments;
  assert.deepEqual(exact.map(({ name, text }) => ({ name, text })), input.attachments);
  assert.deepEqual((await f.api(`/threads/${f.visible.id}`)).value.thread.messages[0].textAttachments, summaries);
  assert.deepEqual((await f.api(path, input)).value.thread.messages, reply.value.thread.messages);
  assert.equal((await f.api(path, { ...input, attachments: [{ name: 'notes.txt', text: 'changed' }] })).status, 409);
  assert.equal((await f.api(path, { text: input.text, clientId: input.clientId })).status, 409);
  for (const attachments of [
    [{ name: '../absolute.txt', text: 'contents' }], [{ name: 'notes.txt', text: '\u0000' }],
    [{ name: 'oversize.txt', text: '你'.repeat(2731) }],
    Array.from({ length: 4 }, (_, index) => ({ name: `${index}.txt`, text: 'small' })),
    Array.from({ length: 3 }, (_, index) => ({ name: `${index}.txt`, text: 'a'.repeat(6000) })),
    [{ name: 'custom.txt', text: 'not a media reference', mediaId: 'another-thread' }],
  ]) assert.equal((await f.api(path, { ...input, clientId: randomUUID(), attachments })).status, 400);
  const thread = f.store.get('thread', f.visible.id);
  assert.equal(thread.messages.length, 1);
  const command = { text: input.text, clientId: input.clientId, attachments: input.attachments };
  assert.deepEqual(f.store.replay(`threads:${thread.id}:messages`, input.clientId, command).value, { ownedMessageId: messageId });
  thread.messages.push(...Array.from({ length: 101 }, (_, index) => ({
    id: `later-${index}`, role: 'assistant', text: 'Later message', createdAt: new Date().toISOString(),
  })));
  f.store.put('thread', thread);
  const retry = await f.api(path, input);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.value.sentMessage, reply.value.sentMessage);
  assert.equal(retry.value.thread.messages.length, 100);
  assert.ok(!retry.value.thread.messages.some(message => message.id === messageId));
  assert.equal(f.store.get('thread', f.visible.id).messages.length, 102);
});

const runPath = (thread, run) => '/threads/' + thread.id + '/runs/' + run.id;

test('a paired phone binds one exact owned run and source samples expose only its phase', { timeout: 5000 }, async t => {
  const commands = [], first = Promise.withResolvers(), finished = Promise.withResolvers(), withdrawn = Promise.withResolvers();
  const registrationId = randomUUID(), bindSecret = key();
  const session = { id: 'synthetic-publisher-credential', current: () => true };
  const fixtureRelay = {
    captureSession: () => session,
    async send(input, captured) {
      assert.equal(captured, session);
      commands.push(input);
      if (input.registrationId === registrationId && input.action === 'sample') {
        (input.phase === 'completed' ? finished : first).resolve(input);
      }
      if (input.action === 'withdraw') withdrawn.resolve(input);
      return { ok: true };
    },
  };
  const f = await fixture(t, { allowApprovals: false }, { activityRelay: fixtureRelay });
  const target = ownerRun(f.store, f.visible.id, 'agent_a');
  const other = ownerRun(f.store, f.visible.id, 'agent_a');
  const hidden = ownerRun(f.store, f.hidden.id, 'agent_b');
  const bindPath = (thread, run) => runPath(thread, run) + '/live-activity';
  const binding = { registrationId, bindSecret };
  assert.equal((await f.api(bindPath(f.visible, target), binding, { unpaired: true })).status, 401);
  await f.pair();
  assert.equal((await f.api('/state')).value.liveActivityBinding, true);
  assert.equal((await f.api(bindPath(f.hidden, hidden), binding)).status, 404);
  assert.equal(commands.length, 0);
  assert.deepEqual(await f.api(bindPath(f.visible, target), binding), { status: 200, value: { ok: true } });
  assert.deepEqual(await f.api(bindPath(f.visible, target), binding), { status: 200, value: { ok: true } });
  assert.equal((await f.api(bindPath(f.visible, other), binding)).status, 403);
  const initial = await first.promise;
  assert.equal(initial.phase, 'queued');
  assert.equal(initial.version, 1);
  const [bind] = commands;
  assert.deepEqual(Object.keys(bind).sort(), ['action', 'bindSecret', 'phoneProof', 'registrationId', 'sourceId']);
  assert.equal(bind.registrationId, registrationId);
  assert.equal(bind.bindSecret, bindSecret);

  f.store.updateThread(f.visible.id, thread => {
    thread.runs.find(run => run.id === target.id).status = 'completed';
    thread.runs.find(run => run.id === other.id).status = 'running';
  });
  f.companion.changed();
  assert.deepEqual(await finished.promise, { action: 'sample', sourceId: initial.sourceId, registrationId, version: 2, phase: 'completed' });
  assert.equal((await f.api(bindPath(f.visible, target), { ...binding, registrationId: randomUUID() })).status, 403);

  const second = randomUUID();
  assert.equal((await f.api(bindPath(f.visible, other), { ...binding, registrationId: second })).status, 200);
  assert.equal((await f.api('/device', undefined, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await withdrawn.promise, { action: 'withdraw', sourceId: initial.sourceId, registrationId: second });
  assert.ok(!JSON.stringify(commands).includes('Private prompt'));
  assert.ok(!JSON.stringify(commands).includes(f.visible.id));
  assert.ok(!JSON.stringify(commands).includes(target.id));
});

test('a pending Live Activity binding survives a lost acknowledgment and holds its exact run', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers(), sampled = Promise.withResolvers();
  const session = { id: 'synthetic-live-publisher', current: () => true };
  const binding = { registrationId: randomUUID(), bindSecret: key() };
  let bindAttempts = 0;
  const f = await fixture(t, {}, { activityRelay: {
    captureSession: () => session,
    async send(input) {
      if (input.action === 'bind' && ++bindAttempts === 1) {
        started.resolve();
        await release.promise;
        throw new Error('Lost acknowledgment after the Friends service committed the bind');
      }
      if (input.action === 'sample') sampled.resolve(input);
      return { ok: true };
    },
  } });
  const first = ownerRun(f.store, f.visible.id, 'agent_a');
  const other = ownerRun(f.store, f.visible.id, 'agent_a');
  f.store.updateThread(f.visible.id, thread => { thread.runs.find(run => run.id === other.id).status = 'running'; });
  const bind = (run, input = binding) => f.api(runPath(f.visible, run) + '/live-activity', input);
  await f.pair();
  const firstRequest = bind(first);
  await started.promise;
  let competing;
  try { competing = await bind(other); }
  finally { release.resolve(); }
  assert.equal((await firstRequest).status, 500);
  assert.equal(competing.status, 403);
  assert.equal(bindAttempts, 1);
  assert.equal((await bind(first, { ...binding, bindSecret: key() })).status, 403);
  assert.equal((await bind(other)).status, 403);
  assert.equal((await bind(first)).status, 200);
  assert.equal(bindAttempts, 2);
  assert.equal((await sampled.promise).phase, 'queued');
  assert.ok(!JSON.stringify(f.store.list('mobile_run_live_activity')).includes(binding.bindSecret));
});

test('retirement during an accepted upstream bind prevents a phase sample', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), released = Promise.withResolvers(), withdrawn = Promise.withResolvers();
  const session = { id: 'synthetic-live-publisher', current: () => true };
  const binding = { registrationId: randomUUID(), bindSecret: key() };
  const actions = [];
  const activityRelay = { captureSession: () => session, async send(input) {
    actions.push(input.action);
    if (input.action === 'bind') {
      started.resolve();
      await released.promise;
    }
    if (input.action === 'withdraw') withdrawn.resolve(input.registrationId);
    return { ok: true };
  } };
  const f = await fixture(t, {}, { activityRelay });
  await f.pair();
  const run = ownerRun(f.store, f.visible.id, 'agent_a');
  const request = f.api(runPath(f.visible, run) + '/live-activity', binding);
  await started.promise;
  f.retireSource();
  released.resolve();
  assert.equal((await request).status, 403);
  assert.equal(await withdrawn.promise, binding.registrationId);
  assert.deepEqual(actions, ['bind', 'withdraw']);
  assert.equal(f.store.get('mobile_run_live_activity', binding.registrationId)?.retired, true);
});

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

test('phone state, alerts and writes include owner requests but exclude provider and original-app approvals', { timeout: 8000 }, async t => {
  const notices = [];
  const notified = Promise.withResolvers();
  const f = await fixture(t, {}, { publishNotice: async ({ noticeId }) => {
    notices.push(noticeId);
    if (noticeId === 'dec_a') notified.resolve();
  } });
  const thread = f.store.get('thread', f.visible.id);
  const createdAt = new Date().toISOString();
  thread.runs.push({ id: 'run_a', status: 'needs_input', messageId: 'none', mode: 'connection' });
  thread.decisions.push(
    ...[
      { id: 'dec_original', authority: 'original_app_only', state: 'pending' },
      { id: 'pdec_pending', kind: 'provider_approval', authority: 'provider', state: 'pending' },
      { id: 'pdec_history', kind: 'provider_approval', authority: 'provider', state: 'decided' },
    ].map(fields => ({ ...fields, runId: 'run_a', version: 1, title: 'Source only', createdAt,
      choices: [{ key: 'aware', label: 'Continue' }] })),
    { id: 'dec_no_choices', runId: 'run_a', version: 1, state: 'pending', title: 'Waiting', createdAt, choices: [] },
    { id: 'dec_a', runId: 'run_a', version: 2, state: 'pending', title: 'Confirm', summary: 'Approve this invocation',
      preview: '{"target":"fixture"}', createdAt, choices: [{ key: 'reject', label: 'Decline' }] },
  );
  f.store.put('thread', thread);
  await f.pair();
  const approvals = (await f.api('/state')).value.approvals;
  assert.equal(approvals.find(item => item.id === 'dec_a').preview, '{"target":"fixture"}');
  assert.deepEqual(approvals.map(item => item.id).sort(), ['card_' + f.requestId, 'dec_a']);
  await notified.promise;
  assert.deepEqual(notices.filter(id => !id.startsWith('card_')), ['dec_a']);
  for (const id of ['dec_original', 'pdec_pending', 'pdec_history', 'dec_no_choices']) {
    assert.equal((await f.api('/decisions/' + id, { choice: 'aware', version: 1, clientId: randomUUID() })).status, 403);
  }
  assert.equal((await f.api('/decisions/dec_a', { choice: 'reject', version: 1, clientId: randomUUID() })).status, 409);
  const decision = { choice: 'reject', version: 2, clientId: randomUUID() };
  assert.equal((await f.api('/decisions/dec_a', decision)).status, 200);
  assert.equal((await f.api('/decisions/dec_a', decision)).status, 200);
  assert.equal((await f.api('/state')).value.approvals.find(item => item.id === 'dec_a').state, 'decided');
  assert.deepEqual(f.store.get('thread', f.visible.id).decisions.map(({ id, version }) => [id, version]),
    [['dec_original', 1], ['pdec_pending', 1], ['pdec_history', 1], ['dec_no_choices', 1], ['dec_a', 3]]);
});

test('paired consent rejects same-version drift and replays its exact accepted request after a source restart', async t => {
  const f = await fixture(t);
  const id = 'dec_reviewed';
  const thread = f.store.get('thread', f.visible.id);
  thread.runs.push({ id: 'run_reviewed', status: 'needs_input', messageId: 'none', mode: 'connection' });
  thread.decisions.push({
    id, runId: 'run_reviewed', version: 1, state: 'pending', title: 'Confirm', summary: 'Review this destination',
    preview: '{"target":"original"}', choices: [{ key: 'reject', label: 'Decline' }],
  });
  f.store.put('thread', thread);
  await f.pair();
  const preview = async options => {
    const state = await f.api('/state', undefined, options);
    assert.equal(state.status, 200);
    assert.equal(state.value.approvalConsentDigests, true);
    return state.value.approvals.find(item => item.id === id);
  };
  const route = '/decisions/' + id;
  const clientId = randomUUID();
  const command = consentDigest => ({ choice: 'reject', version: 1, clientId, consentDigest });
  const update = fields => f.store.updateThread(thread.id, stored => Object.assign(stored.decisions[0], fields));
  const assertDenied = async (fields, options) => {
    const denied = await f.api(route, fields, options);
    assert.equal(denied.status, 409);
    assert.equal(denied.value.error.code, 'mobile_approval_consent_changed');
    const stored = f.store.get('thread', thread.id);
    assert.equal(stored.decisions[0].state, 'pending');
    assert.equal(stored.decisions[0].version, 1);
    assert.equal(stored.runs[0].status, 'needs_input');
  };
  let review = await preview();
  assert.match(review.consentDigest, /^[a-f0-9]{64}$/);
  assert.equal((await preview()).consentDigest, review.consentDigest);
  for (const change of [
    { preview: '{"target":"replacement"}' },
    { title: 'Different request title' },
    { summary: 'Another destination' },
    { choices: [{ key: 'reject', label: 'Decline the replacement' }] },
  ]) {
    update(change);
    await assertDenied(command(review.consentDigest));
    const fresh = await preview();
    assert.notEqual(fresh.consentDigest, review.consentDigest);
    review = fresh;
  }
  await assertDenied({ ...command(review.consentDigest), choice: 'approve' });
  assert.equal((await f.api(route, command('invalid'))).status, 400);

  const secondDeviceToken = key();
  const paired = f.store.list('mobile_companion_device')[0];
  f.store.put('mobile_companion_device', { ...paired, id: digest(secondDeviceToken), name: 'Other paired phone' });
  const secondDevice = { headers: { 'X-AgentRoom-Device': secondDeviceToken } };
  assert.notEqual((await preview(secondDevice)).consentDigest, review.consentDigest);
  await assertDenied(command(review.consentDigest), secondDevice);

  // No rejected attempt consumed this clientId. A new review can now record the same choice.
  const exact = command(review.consentDigest);
  await f.restart();
  const renewed = { ownerToken: f.invalidatePhone() };
  assert.equal((await f.api(route, exact)).status, 401);
  assert.equal((await preview(renewed)).consentDigest, review.consentDigest);
  const recorded = await f.api(route, exact, renewed);
  assert.equal(recorded.status, 200);
  assert.equal((await preview(renewed)).consentDigest, undefined);
  await f.restart();
  f.store.vault.blocked = true;
  const later = { ownerToken: f.invalidatePhone() };
  assert.equal((await f.api(route, exact, renewed)).status, 401);
  assert.deepEqual(await f.api(route, exact, later), recorded);
  assert.equal(f.store.get('thread', thread.id).decisions[0].version, 2);
  const changedReplay = await f.api(route, command('0'.repeat(64)), later);
  assert.equal(changedReplay.status, 409);
  assert.equal(changedReplay.value.error.code, 'idempotency_conflict');
  const otherDeviceReplay = await f.api(route, exact, { ...later, ...secondDevice });
  assert.equal(otherDeviceReplay.status, 409);
  assert.equal(otherDeviceReplay.value.error.code, 'idempotency_conflict');
});

test('a paired reviewed decision replaces its uncommitted legacy attempt in the same transaction', async t => {
  const f = await fixture(t);
  const id = 'dec_replaced_legacy';
  const thread = f.store.get('thread', f.visible.id);
  thread.runs.push({ id: 'run_replaced_legacy', status: 'needs_input', messageId: 'none', mode: 'connection' });
  thread.decisions.push({
    id, runId: 'run_replaced_legacy', version: 1, state: 'pending', title: 'Review current request',
    summary: 'Current reviewed scope', choices: [{ key: 'reject', label: 'Decline' }],
  });
  f.store.put('thread', thread);
  await f.pair();
  const state = await f.api('/state');
  assert.equal(state.value.approvalConsentLegacyReplacement, true);
  const { consentDigest } = state.value.approvals.find(item => item.id === id);
  const route = '/decisions/' + id, receiptRoute = 'decisions:' + id;
  const legacy = { choice: 'reject', version: 1, clientId: randomUUID() };
  const replacement = { ...legacy, clientId: randomUUID(), consentDigest,
    replacesLegacyClientId: legacy.clientId, replacesLegacyChoice: legacy.choice };
  for (const invalid of [
    { ...replacement, consentDigest: undefined },
    { ...replacement, replacesLegacyClientId: replacement.clientId },
    { ...replacement, replacesLegacyChoice: undefined },
  ]) assert.equal((await f.api(route, invalid)).status, 400);
  const changed = await f.api(route, { ...replacement, consentDigest: '0'.repeat(64) });
  assert.equal(changed.value.error.code, 'mobile_approval_consent_changed');
  assert.deepEqual(f.store.replay(receiptRoute, legacy.clientId, legacy), { found: false });

  f.store.updateThread(thread.id, current => { current.runs[0].status = 'failed'; });
  const closed = await f.api(route, replacement);
  assert.equal(closed.value.error.code, 'inactive_decision');
  assert.deepEqual(f.store.replay(receiptRoute, legacy.clientId, legacy), { found: false });
  f.store.updateThread(thread.id, current => { current.runs[0].status = 'needs_input'; });

  const accepted = await f.api(route, replacement);
  assert.equal(accepted.status, 200);
  assert.equal(f.store.get('thread', thread.id).decisions[0].version, 2);
  const delayed = await f.api(route, legacy);
  assert.equal(delayed.status, 409);
  assert.equal(delayed.value.error.code, 'idempotency_conflict');
  await f.restart();
  const proof = { ownerToken: f.invalidatePhone() };
  assert.deepEqual(await f.api(route, replacement, proof), accepted);
  assert.equal((await f.api(route, legacy, proof)).value.error.code, 'idempotency_conflict');
});

test('an already accepted legacy decision is not replaced by a subsequent guarded draft', async t => {
  const f = await fixture(t);
  const id = 'dec_original_receipt';
  const thread = f.store.get('thread', f.visible.id);
  thread.runs.push({ id: 'run_original_receipt', status: 'needs_input', messageId: 'none', mode: 'connection' });
  thread.decisions.push({ id, runId: 'run_original_receipt', version: 1, state: 'pending', title: 'Confirm',
    summary: 'Reviewed scope', choices: [{ key: 'reject', label: 'Decline' }] });
  f.store.put('thread', thread);
  await f.pair();
  const state = await f.api('/state');
  const { consentDigest } = state.value.approvals.find(item => item.id === id);
  const route = '/decisions/' + id;
  const legacy = { choice: 'reject', version: 1, clientId: randomUUID() };
  const first = await f.api(route, legacy);
  assert.equal(first.status, 200);
  const replacement = await f.api(route, { ...legacy, clientId: randomUUID(), consentDigest,
    replacesLegacyClientId: legacy.clientId, replacesLegacyChoice: legacy.choice });
  assert.equal(replacement.status, 409);
  assert.equal(replacement.value.error.code, 'version_conflict');
  assert.deepEqual(await f.api(route, legacy), first);
});

test('paired consent with an unavailable vault omits tags and refuses new guarded writes', async t => {
  const f = await fixture(t);
  f.store.vault.blocked = true;
  const id = 'dec_vault_unavailable';
  const thread = f.store.get('thread', f.visible.id);
  thread.runs.push({ id: 'run_waiting', status: 'needs_input', messageId: 'none', mode: 'connection' });
  thread.decisions.push({
    id, runId: 'run_waiting', version: 1, state: 'pending', title: 'Confirm', summary: 'Review this destination',
    choices: [{ key: 'reject', label: 'Decline' }],
  });
  f.store.put('thread', thread);
  await f.pair();
  const state = await f.api('/state');
  assert.equal(state.status, 200);
  assert.equal(state.value.approvalConsentDigests, undefined);
  assert.equal(state.value.approvals.find(item => item.id === id).consentDigest, undefined);
  const command = { choice: 'reject', version: 1, clientId: randomUUID() };
  const route = '/decisions/' + id;
  const guarded = await f.api(route, { ...command, consentDigest: '0'.repeat(64) });
  assert.equal(guarded.status, 409);
  assert.equal(guarded.value.error.code, 'mobile_approval_consent_changed');
  assert.equal(f.store.get('thread', thread.id).decisions[0].state, 'pending');
  assert.equal((await f.api(route, command)).status, 200);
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
  assert.equal(trial.cardAgentName, 'agent_a');
  assert.equal(trial.consentDigest, undefined);
  const unsupported = await f.api('/decisions/' + trial.id, { choice: 'once', version: trial.version, clientId: randomUUID(),
    consentDigest: '0'.repeat(64) });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.value.error.code, 'mobile_approval_consent_unsupported');
  assert.equal(f.cardCalls.length, 2);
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

test('Web approval preview requires the separate owned Web chat opt-in', async t => {
  const path = await mkdtemp(join(tmpdir(), 'agentroom-companion-config-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const file = join(path, 'mobile-companion.json');
  const config = { port: 18754, publicOrigin, ownerCode, pairingCodeHash: digest(key()), sourceName: 'Test Mac', agentIds: ['agent_a'] };
  await writeFile(file, JSON.stringify({ ...config, allowWebApprovalPreview: true }), { mode: 0o600 });
  await assert.rejects(readMobileCompanionConfig(path), { code: 'mobile_config_invalid' });
  await writeFile(file, JSON.stringify({ ...config, allowWebChats: true, allowWebApprovalPreview: true }));
  const settings = await readMobileCompanionConfig(path);
  assert.equal(settings.allowWebApprovalPreview, true);
  assert.notEqual(settings.allowApprovals, true);
  assert.notEqual(settings.allowWebApprovalDecisions, true);
  const webDecisions = { ...settings, allowWebApprovalDecisions: true };
  await writeFile(file, JSON.stringify(webDecisions));
  await assert.rejects(readMobileCompanionConfig(path), { code: 'mobile_config_invalid' });
  await writeFile(file, JSON.stringify({ ...webDecisions, allowApprovals: true, allowWebApprovalPreview: false }));
  await assert.rejects(readMobileCompanionConfig(path), { code: 'mobile_config_invalid' });
  await writeFile(file, JSON.stringify({ ...webDecisions, allowApprovals: true }));
  assert.equal((await readMobileCompanionConfig(path)).allowWebApprovalDecisions, true);
});

test('an authorized workspace conversation exposes the rest of its history by cursor', async t => {
  const f = await fixture(t);
  await f.pair();
  const thread = f.store.get('thread', f.visible.id);
  const anchor = 'z'.repeat(128);
  thread.messages = Array.from({ length: 103 }, (_, index) => ({
    id: index === 3 ? anchor : 'history_' + index, contactId: 'self', role: 'user', text: 'Turn ' + index,
    createdAt: new Date(1_800_000_000_000 + index).toISOString(),
  }));
  f.store.put('thread', thread);
  const path = '/threads/' + f.visible.id;
  const latest = await f.api(path);
  assert.equal(latest.status, 200);
  assert.equal(latest.value.thread.historyCursor, anchor);
  const older = await f.api(path + '/history/' + latest.value.thread.historyCursor);
  assert.equal(older.status, 200);
  assert.deepEqual(older.value.thread.messages.map(message => message.id), ['history_0', 'history_1', 'history_2']);
  assert.equal(older.value.thread.historyCursor, undefined);
  assert.equal((await f.api(path + '/history/unknown')).status, 404);
  assert.equal((await f.api(path + '/history/history_3', undefined, { unpaired: true })).status, 401);
  assert.equal((await f.api('/threads/' + f.hidden.id + '/history/history_3')).status, 404);
});
