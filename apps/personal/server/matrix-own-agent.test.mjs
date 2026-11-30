import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createPersonalServer } from './index.mjs';
import { FederatedAgentUtility } from './federated-agent-utility.mjs';

const scope = { roomId: '!private:matrix.example', ownerMxid: '@owner:matrix.example', peerMxid: '@peer:matrix.example',
  deviceId: 'OWNER_DEVICE', membership: 'both-join-events-and-accepted-friendship' };
const requestId = 'private-message-request-1';
const prepare = { action: 'matrix-dm-prepare', scope, requestId, agentId: 'role_local', text: 'Can you explain this?', includeHistory: true };
const receipt = { eventId: '$mention', ownerName: 'Lin', peerName: 'Qiao', history: [
  { id: '$context', speaker: 'peer', text: 'Use orchid as the example.' },
  { id: '$earlier-answer', speaker: 'peer', text: 'I can help with that.', agentName: 'Review Agent' },
] };
const dispatch = { action: 'matrix-dm-dispatch', scope, requestId, receipt };
const replies = { action: 'matrix-dm-replies', ownerMxid: scope.ownerMxid, deviceId: scope.deviceId };
const finish = { action: 'matrix-dm-finish', scope, requestId };
const empty = { pending: false, replies: [], prepared: [], failures: [] };

async function fixture(t, execute) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agentroom-matrix-own-agent-'));
  let application, utility;
  async function open() {
    utility = new FederatedAgentUtility({});
    application = await createPersonalServer({ dataDir, port: 0, assistantManager: false, codexCommand: '/missing-codex',
      discoverLocalAgents: async () => ({ agents: [] }), federatedAgentCalls: utility.hostOptions(), executeLocalAgent: execute,
      localAgentDeps: { home: dataDir, env: { PATH: process.env.PATH } } });
    utility.attach(application);
  }
  await open();
  t.after(async () => { await application.close(); await rm(dataDir, { recursive: true, force: true }); });
  const profile = { agentId: 'claude', defaults: { provider: 'anthropic', model: 'model-a', thinking: 'medium' },
    models: [], providers: ['anthropic'], thinkingLevels: ['medium'], version: 'p1' };
  application.store.put('contact', { id: 'agent_claude', kind: 'agent', name: 'Claude Code', added: false, availability: 'ready', profile,
    binding: { type: 'local', localAgentId: 'claude' } });
  application.store.put('contact', { id: 'role_local', kind: 'agent', name: 'Studio Guide', added: true, version: 1,
    availability: 'ready', binding: { type: 'local', localAgentId: 'claude' }, instructions: 'Keep it light and direct.' });
  return { get application() { return application; }, command: command => utility.command(command),
    async restart() { await application.close(); await open(); } };
}

test('preparing is durable, and dispatch runs once only after the same complete scope is acknowledged', async t => {
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  let executions = 0;
  const f = await fixture(t, async () => { executions++; started.resolve(); await done.promise; return { markdown: 'Own reply.' }; });
  await assert.rejects(f.command(dispatch), { code: 'matrix_dm_agent_scope_changed' });
  assert.deepEqual(await f.command(prepare), { humanText: '@Studio Guide Can you explain this?' });
  const humanTextHash = createHash('sha256').update('@Studio Guide Can you explain this?').digest('hex');
  assert.deepEqual(await f.command(replies), { ...empty, prepared: [{ scope, requestId, humanTextHash }] });
  assert.equal(executions, 0);
  assert.equal(f.application.store.list('thread').length, 0);
  await f.restart();
  assert.deepEqual(await f.command(prepare), { humanText: '@Studio Guide Can you explain this?' });
  for (const modified of [{ text: 'Changed' }, { includeHistory: false }, { agentId: 'different' }, { scope: { ...scope, membership: 'new-membership' } }]) {
    await assert.rejects(f.command({ ...prepare, ...modified }), { code: 'idempotency_conflict' });
  }
  await assert.rejects(f.command({ ...dispatch, scope: { ...scope, peerMxid: '@other:matrix.example' } }), { code: 'matrix_dm_agent_scope_changed' });
  await assert.rejects(f.command({ ...dispatch, receipt: undefined }), { code: 'matrix_dm_agent_invalid' });
  await assert.rejects(f.command({ ...dispatch, receipt: { ...receipt, history: [...receipt.history, { ...receipt.history[0], id: receipt.eventId }] } }), { code: 'matrix_dm_agent_invalid' });
  try {
    assert.deepEqual(await Promise.all([f.command(dispatch), f.command(dispatch)]), [{ accepted: true }, { accepted: true }]);
    await started.promise;
    const [job] = f.application.store.list('matrix_dm_agent_job');
    assert.ok(job.sealedReceipt?.ciphertext);
    assert.doesNotMatch(JSON.stringify(job), /Use orchid/);
    assert.deepEqual(await f.command(replies), { ...empty, pending: true });
    assert.deepEqual(await f.command({ ...replies, deviceId: 'OTHER_DEVICE' }), empty);
  } finally { done.resolve(); }
  await f.application.worker.promise;
  assert.equal(f.application.store.list('matrix_dm_agent_job')[0].sealedReceipt, undefined);
  await f.restart();
  const expected = { ...empty, pending: true, replies: [{ scope, requestId, name: 'Studio Guide', runtime: 'claude', text: 'Own reply.' }] };
  assert.deepEqual(await f.command(replies), expected);
  assert.deepEqual(await f.command(replies), expected);
  assert.deepEqual(await f.command({ ...replies, ownerMxid: '@other:matrix.example' }), empty);
  await assert.rejects(f.command({ ...finish, scope: { ...scope, deviceId: 'OTHER_DEVICE' } }), { code: 'matrix_dm_agent_scope_changed' });
  assert.deepEqual(await f.command(finish), { accepted: true });
  assert.deepEqual(await f.command(finish), { accepted: true });
  assert.deepEqual(await f.command(dispatch), { accepted: true });
  assert.deepEqual(await f.command(replies), empty);
  const threads = f.application.store.list('thread');
  assert.equal(threads.length, 1);
  assert.equal(threads[0].runs.length, 1);
  assert.equal(executions, 1);
});

test('a Matrix mention omits prior messages and peer identity unless the sender opts in', async t => {
  const prompts = [];
  const f = await fixture(t, async input => { prompts.push(input.prompt); return { markdown: 'Reply.' }; });
  const { includeHistory: _optIn, ...singleQuestion } = prepare;
  await f.command(singleQuestion);
  await f.command(dispatch);
  await f.application.worker.promise;
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Can you explain this\?/);
  assert.doesNotMatch(prompts[0], /Use orchid|Qiao|Lin/);
});

test('an own local contact snapshots its persona and runs with chat isolation and no private workspace data', async t => {
  const inputs = [];
  const f = await fixture(t, async input => { inputs.push(input); return { markdown: '🙂'.repeat(3200) }; });
  const { store } = f.application;
  store.put('memory', { id: 'memory-private', text: 'SECRET MEMORY' });
  store.put('connection', { id: 'mcp-private', type: 'mcp', name: 'SECRET MCP', url: 'http://127.0.0.1:1/' });
  const privateChat = store.createThread({ text: 'SECRET CHAT', mode: 'local' });
  store.updateThread(privateChat.id, thread => { thread.runs[0].status = 'completed'; });
  for (const [id, binding] of [['remote', { type: 'connection', connectionId: 'mcp-private' }], ['acp', { type: 'local', localAgentId: 'acp_role' }]]) {
    store.put('contact', { id, kind: 'agent', name: 'Unauthorized Agent', added: true, availability: 'ready', binding });
    await assert.rejects(f.command({ ...prepare, agentId: id }), { code: 'matrix_dm_agent_unavailable' });
  }
  await assert.rejects(f.command({ ...prepare, agentId: 'agent_claude' }), { code: 'matrix_dm_agent_unavailable' });
  await assert.rejects(f.command({ ...prepare, text: '中'.repeat(2667) }), { code: 'matrix_dm_agent_invalid' });
  await f.command(prepare);
  store.put('contact', { ...store.get('contact', 'role_local'), name: 'Changed name', instructions: 'SECRET UPDATED PERSONA', version: 2 });
  await f.command(dispatch);
  await f.application.worker.promise;
  assert.equal(inputs.length, 1);
  const [input] = inputs;
  assert.equal(input.id, 'claude');
  assert.equal(input.deviceAccess, 'chat');
  assert.equal(input.toolSession, undefined);
  assert.equal(input.conversationSession, undefined);
  assert.match(input.prompt, /Keep it light and direct.*Can you explain this\?/s);
  const context = JSON.parse(input.prompt.match(/<untrusted_thread_context>\n(.+)\n<\/untrusted_thread_context>/s)[1]);
  assert.equal(context.currentMessageId, receipt.eventId);
  assert.deepEqual(context.messages.map(({ id, role, contactId, text }) => ({ id, role, contactId, text })), [
    { id: '$context', role: 'user', contactId: 'peer', text: 'Use orchid as the example.' },
    { id: '$earlier-answer', role: 'assistant', contactId: 'peer:agent:Review Agent', text: 'I can help with that.' },
    { id: '$mention', role: 'user', contactId: 'self', text: prepare.text },
  ]);
  assert.equal(context.participants.find(person => person.id === 'peer').name, 'Qiao');
  assert.doesNotMatch(input.prompt, /SECRET|@owner|@peer|!private/);
  assert.equal(input.executionSnapshot.model, 'model-a');
  await assert.rejects(readFile(join(input.workspace, 'AGENTS.md')), { code: 'ENOENT' });
  assert.equal(store.list('artifact').length, 0);
  assert.equal(store.list('conversation_input').length, 0);
  const result = await f.command(replies);
  assert.equal(result.replies[0].name, 'Studio Guide');
  assert.equal(Buffer.byteLength(result.replies[0].text), 12000);
  assert.match(result.replies[0].text, /^(?:🙂)+$/u);
  const thread = store.list('thread').find(thread => thread.purpose === 'matrix_dm_agent');
  assert.ok(thread);
  const { port } = await f.application.listen();
  const origin = `http://127.0.0.1:${port}`;
  const bootstrap = await fetch(`${origin}/api/bootstrap`).then(res => res.json());
  assert.ok(!bootstrap.threads.some(row => row.id === thread.id));
  for (const [method, route] of [['GET', ''], ['POST', '/read'], ['POST', '/messages'], ['POST', '/retry'], ['POST', '/cancel'], ['POST', '/reactions']]) {
    const response = await fetch(`${origin}/api/threads/${thread.id}${route}`, { method });
    assert.equal(response.status, 404, route);
  }
});

test('finishing revoked work before dispatch or during execution suppresses any reply and cannot reopen the request', async t => {
  const began = Promise.withResolvers(), complete = Promise.withResolvers();
  const f = await fixture(t, async input => { began.resolve(input); await complete.promise; return { markdown: 'Does not leave the source.' }; });
  const revokedBeforeDispatch = 'revoked-before-dispatch';
  await f.command({ ...prepare, requestId: revokedBeforeDispatch });
  await f.command({ ...finish, requestId: revokedBeforeDispatch });
  await f.command({ ...dispatch, requestId: revokedBeforeDispatch });
  assert.equal(f.application.store.list('thread').length, 0);
  await f.command(prepare);
  await f.command(dispatch);
  try {
    const invocation = await began.promise;
    await f.command(finish);
    assert.equal(invocation.signal.aborted, true);
  } finally { complete.resolve(); }
  await f.application.worker.promise;
  assert.deepEqual(await f.command(replies), empty);
  assert.equal(f.application.store.list('thread')[0].runs[0].status, 'cancelled');
  assert.deepEqual(await f.application.prepareWorkspaceSwitch(), { blockingRuns: 0 });
  await assert.rejects(f.command(prepare), { code: 'workspace_switching' });
  await assert.rejects(f.command(dispatch), { code: 'workspace_switching' });
});

test('a terminal failure is scoped, and an unconfirmed process blocks later runs across a restart', async t => {
  let invocations = 0;
  const f = await fixture(t, async ({ beforeDispatch, onProcess }) => {
    invocations++;
    beforeDispatch();
    onProcess({ pid: process.pid });
    throw Object.assign(new Error('synthetic process uncertainty'), { code: 'stop_unconfirmed' });
  });
  const { store } = f.application;
  store.put('contact', { ...store.get('contact', 'role_local'), name: '@looks-like-a-person:matrix.example' });
  assert.deepEqual(await f.command(prepare), { humanText: '@Claude Code Can you explain this?' });
  await f.command(dispatch);
  await f.application.worker.promise;
  await f.restart();
  assert.deepEqual(await f.command(replies), { ...empty, failures: [{ scope, requestId, name: 'Claude Code' }] });
  await f.command(dispatch);
  await f.application.worker.promise;
  assert.equal(invocations, 1);
  assert.deepEqual(await f.application.prepareWorkspaceSwitch(), { blockingRuns: 1 });
  const restarted = f.application.store;
  assert.throws(() => restarted.assertExecutorReady('claude'), { code: 'local_agent_stop_unconfirmed' });
  const thread = restarted.list('thread')[0];
  assert.equal(thread.runs[0].status, 'unknown');
});

test('restart before a model PID was recorded settles the hidden run without a stop barrier', async t => {
  let invocations = 0;
  const f = await fixture(t, async () => { invocations++; throw new Error('stopped before the CLI process'); });
  await f.command(prepare);
  await f.command(dispatch);
  await f.application.worker.promise;
  const [thread] = f.application.store.list('thread');
  // Simulate the durable state left if the utility was lost before it saved the failure.
  f.application.store.updateThread(thread.id, record => { record.runs[0].status = 'running'; });
  await f.restart();
  assert.deepEqual(await f.command(replies), { ...empty, failures: [{ scope, requestId, name: 'Studio Guide' }] });
  assert.equal(f.application.store.require('thread', thread.id).runs[0].status, 'blocked');
  f.application.store.updateThread(thread.id, record => Object.assign(record.runs[0], { status: 'unknown', stopUnconfirmed: true, requiresReconciliation: true }));
  await f.restart();
  assert.equal(f.application.store.require('thread', thread.id).runs[0].status, 'blocked');
  assert.equal(invocations, 1);
  assert.deepEqual(await f.application.prepareWorkspaceSwitch(), { blockingRuns: 0 });
});

test('a stale ready contact with incompatible Codex authentication cannot prepare a message', async t => {
  const f = await fixture(t);
  f.application.store.put('contact', { id: 'agent_codex', kind: 'agent', name: 'Codex', added: true, availability: 'ready',
    binding: { type: 'local', localAgentId: 'codex' }, profile: { agentId: 'codex', defaults: { provider: 'openai', model: 'model-a', thinking: 'medium' },
      models: [], providers: ['openai'], thinkingLevels: ['medium'], version: 'p1' } });
  await assert.rejects(f.command({ ...prepare, agentId: 'agent_codex' }), { code: 'matrix_dm_agent_unavailable' });
  assert.deepEqual(await f.command(replies), empty);
});
