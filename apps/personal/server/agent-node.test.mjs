import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callStandardA2A } from './a2a-transport.mjs';
import { createAgentNode } from './agent-node.mjs';
import { LocalAgentError } from './local-agents.mjs';

const token = 'synthetic-node-token-32-characters-long';
const payload = (messageId, text = 'hello') => ({ message: { kind: 'message', role: 'user', messageId, parts: [{ kind: 'text', text }] }, configuration: { blocking: false } });
async function fixture(t, extra = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agentroom-node-'));
  let node;
  const start = async options => {
    node = await createAgentNode({ dataDir, token, port: 0, name: 'Synthetic server', agents: ['codex', 'claude'],
      execute: async () => ({ markdown: 'Remote answer', identity: { id: 'codex' } }), ...extra, ...options });
    const address = await node.listen();
    return `http://127.0.0.1:${address.port}`;
  };
  const base = await start();
  t.after(async () => { await node.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { node, base, restart: async options => { await node.close(); return start(options); } };
}
async function call(base, method, params, agent = 'codex') {
  const response = await fetch(`${base}/agents/${agent}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'rpc-test', method, params }) });
  return { status: response.status, ...await response.json() };
}
async function completed(base, taskId, agent) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const result = await call(base, 'tasks/get', { id: taskId }, agent);
    if (result.result?.status.state === 'completed') return result.result;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('node did not finish');
}

test('manifest and tasks require bearer; browsers and unconfigured agents are rejected', async t => {
  const { base } = await fixture(t);
  assert.equal((await fetch(base + '/.well-known/agentroom-node.json')).status, 401);
  const response = await fetch(base + '/.well-known/agentroom-node.json', { headers: { authorization: `Bearer ${token}` } });
  const manifest = await response.json();
  assert.equal(response.status, 200); assert.equal(manifest.protocol, 'agentroom-node/1');
  assert.deepEqual(manifest.agents.map(a => a.id), ['codex', 'claude']);
  assert.ok(manifest.id.startsWith('node_')); assert.ok(!JSON.stringify(manifest).includes(token));
  assert.equal((await fetch(base + '/.well-known/agentroom-node.json', { headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call(base, 'message/send', payload('unknown-agent'), 'pi')).status, 404);
});

test('the standard A2A 0.3 client can submit a text task to Agent Node', async t => {
  const { base } = await fixture(t);
  const connection = { url: `${base}/agents/codex`, name: 'Agent Node',
    a2aTransport: { protocolBinding: 'JSONRPC', protocolVersion: '0.3', tenant: '' } };
  const vault = { authorization: () => ({ Authorization: `Bearer ${token}` }), redact: value => value, redactString: value => value };
  const submitted = await callStandardA2A(connection, 'message/send', { message: payload('standard-a2a-client').message }, undefined, vault);
  assert.equal(submitted.id, 'standard-a2a-client');
  await completed(base, submitted.id);
  const result = await callStandardA2A(connection, 'tasks/get', { id: submitted.id }, undefined, vault);
  assert.equal(result.status.state, 'completed');
  assert.equal(result.artifacts[0].parts[0].text, 'Remote answer');
});

test('standard cancellation of a queued task is durable and cannot signal another agent’s task', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const f = await fixture(t, { execute: async ({ id, signal }) => {
    calls.push(id);
    if (id === 'codex') {
      started.resolve(signal);
      await release.promise;
    }
    return { markdown: 'Original result' };
  } });
  try {
    await call(f.base, 'message/send', payload('queue-active-codex'));
    const active = await started.promise;
    const queued = await call(f.base, 'message/send', payload('queue-pending-claude'), 'claude');
    assert.equal(queued.result.status.state, 'submitted');
    assert.equal((await call(f.base, 'tasks/cancel', { id: 'queue-active-codex' }, 'claude')).status, 404);
    assert.equal((await call(f.base, 'tasks/cancel', { id: queued.result.id })).status, 404);
    const connection = { url: `${f.base}/agents/claude`, name: 'Agent Node',
      a2aTransport: { protocolBinding: 'JSONRPC', protocolVersion: '0.3', tenant: '' } };
    const vault = { authorization: () => ({ Authorization: `Bearer ${token}` }), redact: value => value, redactString: value => value };
    const cancelled = await callStandardA2A(connection, 'tasks/cancel', { id: queued.result.id }, undefined, vault);
    assert.equal(cancelled.status.state, 'canceled');
    assert.equal(active.aborted, false);
    release.resolve();
    await completed(f.base, 'queue-active-codex');
    const base = await f.restart();
    const replay = await call(base, 'message/send', payload(queued.result.id), 'claude');
    assert.equal(replay.result.status.state, 'canceled');
    assert.deepEqual(calls, ['codex']);
  } finally {
    release.resolve();
  }
});

test('only bounded writing progress is visible while the exact task is working', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fixture(t, { execute: async ({ onEvent }) => {
    onEvent?.({ type: 'progress', phase: 'thinking', text: 'Private reasoning' });
    onEvent?.({ type: 'progress', phase: 'writing', text: `Visible ${token} ${'x'.repeat(20_000)}` });
    onEvent?.({ type: 'tool_output', phase: 'writing', text: 'Private tool output' });
    onEvent?.({ type: 'progress', phase: 'thinking', text: 'Private reasoning' });
    started.resolve();
    await release.promise;
    return { markdown: 'Authoritative response' };
  } });
  try {
    const id = 'writing-progress-task';
    await call(f.base, 'message/send', payload(id));
    await started.promise;
    const current = (await call(f.base, 'tasks/get', { id })).result;
    const stored = f.node.store.get('node_task', id);
    assert.equal(current.status.state, 'working');
    assert.equal(current.status.message.role, 'agent');
    assert.match(current.status.message.parts[0].text, /^Visible \[REDACTED\] /);
    assert.ok(current.status.message.parts[0].text.length <= 12_000);
    assert.equal(current.artifacts, undefined);
    assert.doesNotMatch(JSON.stringify(current), /Private|synthetic-node-token/);
    assert.doesNotMatch(JSON.stringify(stored), /Visible|Private/);
    assert.equal((await call(f.base, 'tasks/get', { id }, 'claude')).status, 404);
    release.resolve();
    const terminal = await completed(f.base, id);
    assert.equal(terminal.status.message, undefined);
    assert.equal(terminal.artifacts[0].parts[0].text, 'Authoritative response');
  } finally {
    release.resolve();
  }
});

for (const outcome of ['cancelled', 'stop_unconfirmed', 'runtime_abort_without_receipt', 'completed']) test(`active cancellation waits for the runtime outcome (${outcome})`, async t => {
  const started = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const f = await fixture(t, { execute: async ({ id, signal }) => {
    calls.push(id);
    if (id === 'claude') return { markdown: 'Queued result' };
    const aborted = once(signal, 'abort');
    started.resolve();
    await aborted;
    stopping.resolve();
    await release.promise;
    if (outcome === 'completed') return { markdown: 'Raced result' };
    if (outcome === 'runtime_abort_without_receipt') throw new Error('The runtime disconnected during cancellation');
    throw new LocalAgentError(outcome);
  } });
  try {
    const id = 'running-cancel-task';
    const queued = 'queued-after-cancel';
    await call(f.base, 'message/send', payload(id));
    await started.promise;
    await call(f.base, 'message/send', payload(queued), 'claude');
    const cancel = call(f.base, 'tasks/cancel', { id });
    await Promise.race([stopping.promise, cancel.then(() => assert.fail('cancel returned before observing runtime exit'))]);
    assert.equal((await call(f.base, 'tasks/get', { id })).result.status.state, 'working');
    assert.equal((await call(f.base, 'tasks/get', { id: queued }, 'claude')).result.status.state, 'submitted');
    release.resolve();
    const result = (await cancel).result;
    const state = outcome === 'cancelled' ? 'canceled' : outcome === 'completed' ? 'completed' : 'unknown';
    assert.equal(result.status.state, state);
    assert.equal((await call(f.base, 'tasks/cancel', { id })).result.status.state, state);
    assert.equal(result.metadata.uncertain, state === 'unknown');
    assert.equal(result.artifacts?.[0]?.parts[0]?.text, outcome === 'completed' ? 'Raced result' : undefined);
    if (state === 'unknown') {
      assert.equal(f.node.store.get('node', 'execution_fence').taskId, id);
      const base = await f.restart();
      assert.equal((await call(base, 'tasks/get', { id: queued }, 'claude')).result.status.state, 'submitted');
      assert.deepEqual(calls, ['codex']);
    } else {
      await completed(f.base, queued, 'claude');
      assert.deepEqual(calls, ['codex', 'claude']);
    }
  } finally {
    release.resolve();
  }
});

test('Agent Node accepts nonblocking text output negotiation within its limits', async t => {
  const { base } = await fixture(t);
  const request = payload('output-modes-test');
  assert.equal((await call(base, 'message/send', { ...request,
    configuration: { blocking: false, acceptedOutputModes: ['text/plain'] } })).status, 200);
  for (const configuration of [
    { blocking: false, acceptedOutputModes: 'text/plain' },
    { blocking: false, acceptedOutputModes: ['image/png'] },
    { blocking: false, acceptedOutputModes: Array(21).fill('text/plain') },
    { blocking: false, acceptedOutputModes: ['text/plain', 'x'.repeat(256)] },
    { blocking: true, acceptedOutputModes: [] },
    { blocking: false, acceptedOutputModes: [], historyLength: 0 },
  ]) {
    assert.equal((await call(base, 'message/send', { ...request, configuration })).status, 400);
  }
});

test('same message persists once, changed replay conflicts, and another agent cannot read its result', async t => {
  let executions = 0;
  const { base } = await fixture(t, { execute: async () => { executions++; return { markdown: 'A real stored response' }; } });
  const first = await call(base, 'message/send', payload('stable-message-1'));
  assert.equal(first.result.id, 'stable-message-1');
  const result = await completed(base, first.result.id);
  assert.equal(result.artifacts[0].parts[0].text, 'A real stored response');
  assert.equal((await call(base, 'message/send', payload('stable-message-1'))).result.id, result.id);
  assert.equal((await call(base, 'message/send', payload('stable-message-1', 'different'))).status, 409);
  assert.equal((await call(base, 'tasks/get', { id: result.id }, 'claude')).status, 404);
  assert.equal(executions, 1);
});

test('durable result and node identity survive restart without another execution', async t => {
  const f = await fixture(t);
  const before = await (await fetch(f.base + '/.well-known/agentroom-node.json', { headers: { authorization: `Bearer ${token}` } })).json();
  await call(f.base, 'message/send', payload('durable-message-1')); await completed(f.base, 'durable-message-1');
  const base = await f.restart({ execute: () => { throw new Error('must never rerun'); } });
  const after = await (await fetch(base + '/.well-known/agentroom-node.json', { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(after.id, before.id);
  assert.equal((await call(base, 'tasks/get', { id: 'durable-message-1' })).result.status.state, 'completed');
});

test('interrupted execution becomes uncertain and replay cannot relaunch it', async t => {
  let started;
  const begun = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, { execute: ({ signal }) => new Promise((_resolve, reject) => {
    started(); signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true });
  }) });
  await call(f.base, 'message/send', payload('interrupted-message')); await begun;
  const base = await f.restart({ execute: () => { throw new Error('must not relaunch'); } });
  const replay = await call(base, 'message/send', payload('interrupted-message'));
  assert.equal(replay.result.status.state, 'unknown'); assert.equal(replay.result.metadata.uncertain, true);
});

test('node serializes execution across agents and resumes queued tasks after restart', async t => {
  let started;
  const begun = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, { execute: ({ signal }) => new Promise((_resolve, reject) => {
    started(); signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true });
  }) });
  await call(f.base, 'message/send', payload('first-running')); await begun;
  const second = await call(f.base, 'message/send', payload('second-queued'));
  assert.equal(second.result.status.state, 'submitted');
  const base = await f.restart({ execute: async () => ({ markdown: 'Resumed queued response' }) });
  assert.equal((await completed(base, 'second-queued')).status.state, 'completed');
});

test('node refuses command injection, empty or oversized inputs and public bind addresses', async t => {
  const { base } = await fixture(t);
  assert.equal((await call(base, 'message/send', { ...payload('bad-command'), command: 'sh' })).status, 400);
  assert.equal((await call(base, 'message/send', payload('empty-message', ''))).status, 400);
  assert.equal((await call(base, 'message/send', payload('large-message', 'x'.repeat(2_000_001)))).status, 413);
  await assert.rejects(createAgentNode({ dataDir: '/nonexistent', token, agents: ['codex'], host: '0.0.0.0' }), /loopback/);
});

test('unconfirmed child stop fences the durable queue across node restarts', { timeout: 5000 }, async t => {
  const id = 'uncertain-process';
  const started = Promise.withResolvers();
  const persisted = Promise.withResolvers();
  const f = await fixture(t, { execute: async () => {
    started.resolve();
    throw new LocalAgentError('stop_unconfirmed');
  } });
  const put = f.node.store.put.bind(f.node.store);
  t.mock.method(f.node.store, 'put', (kind, record) => {
    const stored = put(kind, record);
    if (kind === 'node_task' && stored.id === id && stored.state === 'unknown') persisted.resolve();
    return stored;
  });
  const submitted = await call(f.base, 'message/send', payload(id));
  assert.equal(submitted.result.status.state, 'submitted');
  await Promise.all([started.promise, persisted.promise]);
  const unknown = (await call(f.base, 'tasks/get', { id })).result;
  assert.equal(unknown.status.state, 'unknown');
  assert.equal(unknown.metadata.uncertain, true);
  assert.equal(f.node.store.get('node', 'execution_fence')?.taskId, id);
  let restartedExecutions = 0;
  const base = await f.restart({ execute: async () => {
    restartedExecutions++;
    return { markdown: 'Must not start while a prior child might be alive' };
  } });
  await call(base, 'message/send', payload('must-remain-queued'));
  assert.equal((await call(base, 'tasks/get', { id: 'must-remain-queued' })).result.status.state, 'submitted');
  assert.equal((await call(base, 'tasks/get', { id })).result.status.state, 'unknown');
  assert.equal(restartedExecutions, 0);
});

test('shutdown persists an unconfirmed stop before allowing a replacement node', async t => {
  let started;
  const begun = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, { execute: ({ signal }) => new Promise((_resolve, reject) => {
    started(); signal.addEventListener('abort', () => reject(new LocalAgentError('stop_unconfirmed')), { once: true });
  }) });
  await call(f.base, 'message/send', payload('shutdown-uncertain')); await begun;
  await call(f.base, 'message/send', payload('shutdown-queued'));
  const base = await f.restart({ execute: async () => ({ markdown: 'Must stay fenced' }) });
  assert.equal((await call(base, 'tasks/get', { id: 'shutdown-queued' })).result.status.state, 'submitted');
});

test('recovery from an unexpected node death fences potentially surviving detached children', async t => {
  const f = await fixture(t);
  f.node.store.put('node_task', { id: 'crashed-task', agentId: 'codex', state: 'working', message: payload('crashed-task').message });
  f.node.store.put('node_task', { id: 'crash-queued', agentId: 'codex', state: 'submitted', message: payload('crash-queued').message });
  const base = await f.restart();
  assert.equal((await call(base, 'tasks/get', { id: 'crashed-task' })).result.status.state, 'unknown');
  assert.equal((await call(base, 'tasks/get', { id: 'crash-queued' })).result.status.state, 'submitted');
});
