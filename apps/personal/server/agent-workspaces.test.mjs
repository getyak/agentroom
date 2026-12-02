import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { createPersonalServer } from './index.mjs';
import { AgentScheduler } from './agent-scheduler.mjs';
import { Messenger } from './messenger.mjs';
import { conversationPrompt, threadContext } from './runtime.mjs';
import { PersonalStore } from './store.mjs';

function fixture(t, { bindingIdentity = async agentId => `fixture-credential:${agentId}` } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentroom-workspace-'));
  let store = new PersonalStore(dir);
  const start = () => {
    const messenger = new Messenger(store, { workspaceOptions: { bindingIdentity } });
    messenger.sync({ agents: [{ id: 'codex', name: 'Codex', installed: true, execution: { supported: true }, auth: { status: 'configured' } }] });
    for (const id of ['agent-a', 'agent-b']) if (!store.get('contact', id)) {
      store.put('contact', { id, kind: 'agent', name: id, handle: id, added: true, version: 1, binding: { type: 'local', localAgentId: 'codex' }, availability: 'ready' });
    }
    return messenger;
  };
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let messenger = start();
  return {
    get store() { return store; },
    get messenger() { return messenger; },
    get workspaces() { return messenger.workspaces; },
    restart() { store.close(); store = new PersonalStore(dir); messenger = start(); },
    send(agentId, { guest = false, workspaceFiles } = {}) {
      const thread = messenger.createChat({ kind: 'direct', memberIds: [agentId] });
      if (guest) thread.purpose = 'device_request';
      return messenger.appendMessage(thread, { text: 'Say hello', ...(workspaceFiles ? { workspaceFiles } : {}) }, input => ({ ...input, attachments: [], memoryIds: [] }));
    },
    context(thread) { return threadContext(store, thread, thread.runs.at(-1)); },
  };
}

function save(f, agentId, path, text, expectedRevision = 0) {
  assert.ok(f.workspaces, 'Messenger must expose the owner workspace service');
  return f.workspaces.save(agentId, { path, text, expectedRevision });
}

test('the owner can edit independent Agent files with durable optimistic revisions', t => {
  const f = fixture(t);
  const first = save(f, 'agent-a', 'SOUL.md', 'Quiet');
  assert.equal(first.revision, 1);
  assert.equal(save(f, 'agent-b', 'SOUL.md', 'Boisterous').revision, 1);
  const second = save(f, 'agent-a', 'SOUL.md', 'Deliberate', 1);
  assert.equal(second.revision, 2);
  assert.throws(() => save(f, 'agent-a', 'SOUL.md', 'Stale', 1), { code: 'workspace_revision_conflict' });
  f.restart();
  assert.deepEqual(f.workspaces.get('agent-a').files.map(f => [f.path, f.revision, f.text]), [['SOUL.md', 2, 'Deliberate']]);
  assert.deepEqual(f.workspaces.get('agent-b').files.map(f => [f.path, f.revision, f.text]), [['SOUL.md', 1, 'Boisterous']]);
});

test('workspace paths cannot escape an Agent namespace or use arbitrary filesystem paths', t => {
  const f = fixture(t);
  assert.ok(f.workspaces, 'Messenger must expose the owner workspace service');
  for (const path of ['../SOUL.md', '/etc/passwd', 'memory/../SOUL.md', 'memory\\night.md', 'memory/%2e%2e/SOUL.md', 'memory//day.md', 'memory/.env', 'other/credentials.md']) {
    assert.throws(() => save(f, 'agent-a', path, 'injected'), { code: 'workspace_invalid_path' });
  }
  assert.throws(() => save(f, '../agent-a', 'SOUL.md', 'other'), { code: 'workspace_agent_unavailable' });
  assert.deepEqual(f.workspaces.get('agent-a').files, []);
});

test('owner blog drafts can be selected by revision as private workspace material', t => {
  const f = fixture(t), approved = save(f, 'agent-a', 'blogs/draft.md', 'A private blog draft');
  const thread = f.send('agent-a', { workspaceFiles: [{ path: approved.path, revision: approved.revision }] });
  assert.deepEqual(f.context(thread).agentWorkspace.onDemand.map(file => file.path), ['blogs/draft.md']);
  assert.equal(f.context(f.send('agent-b')).agentWorkspace, undefined);
});

test('acceptance freezes standing context, caps default memory, and keeps private files out of guest context', t => {
  const f = fixture(t);
  save(f, 'agent-a', 'SOUL.md', 'First role');
  save(f, 'agent-a', 'USER.md', 'Owner name: synthetic');
  save(f, 'agent-a', 'MEMORY.md', Array.from({ length: 220 }, (_, i) => `memory line ${i + 1}`).join('\n'));
  save(f, 'agent-a', 'memory/day.md', 'Read separately');
  save(f, 'agent-a', 'BOOTSTRAP.md', 'First-time setup only');
  save(f, 'agent-a', 'HEARTBEAT.md', 'Scheduled checklist only');
  save(f, 'agent-b', 'SOUL.md', 'Other Agent role');
  const accepted = f.send('agent-a');
  save(f, 'agent-a', 'SOUL.md', 'Updated role', 1);
  f.restart();
  const persisted = f.store.require('thread', accepted.id);
  const context = f.context(persisted).agentWorkspace;
  assert.equal(context.files.find(f => f.path === 'SOUL.md').text, 'First role');
  assert.equal(context.files.find(f => f.path === 'SOUL.md').revision, 1);
  assert.deepEqual(context.files.map(f => f.path), ['SOUL.md', 'USER.md', 'MEMORY.md']);
  assert.equal(context.files.at(-1).text.split('\n').at(-1), 'memory line 200');
  assert.equal(context.files.at(-1).truncated, true);
  assert.equal(JSON.stringify(context).includes('Read separately'), false);
  assert.equal(JSON.stringify(persisted).includes('First role'), false);
  assert.equal(f.context(f.send('agent-a')).agentWorkspace.files[0].text, 'Updated role');
  assert.deepEqual(f.context(f.send('agent-b')).agentWorkspace.files.map(f => f.text), ['Other Agent role']);
  assert.equal(f.context(f.send('agent-a', { guest: true })).agentWorkspace, undefined);
});

test('the local owner workspace API replays an edit and reports stale revisions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agentroom-workspace-api-'));
  const app = await createPersonalServer({ dataDir: dir, port: 0, discoverLocalAgents: async () => ({ agents: [] }) });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  app.store.put('contact', { id: 'agent-api', kind: 'agent', name: 'Agent', handle: 'api', version: 1,
    binding: { type: 'local', localAgentId: 'codex' }, availability: 'ready' });
  await app.listen();
  const workspace = `http://127.0.0.1:${app.address().port}/api/contacts/agent-api/workspace`;
  const send = body => fetch(workspace, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const initial = await fetch(workspace);
  assert.equal(initial.status, 200);
  assert.deepEqual((await initial.json()).files, []);
  const input = { clientId: 'workspace-save-fixture', path: 'IDENTITY.md', text: 'Desk Agent', expectedRevision: 0 };
  const saved = await send(input);
  assert.equal(saved.status, 200);
  assert.deepEqual(await (await send(input)).json(), await saved.json());
  const stale = await send({ ...input, clientId: 'workspace-save-second', text: 'Stale edit' });
  assert.equal(stale.status, 409);
  assert.deepEqual((await (await fetch(workspace)).json()).files.map(file => [file.revision, file.text]), [[1, 'Desk Agent']]);
});

test('a verified friend can propose a specific persona revision, which only owner approval can change', t => {
  const f = fixture(t), w = f.workspaces;
  save(f, 'agent-a', 'SOUL.md', 'Original role');
  const source = { verified: true, senderMxid: '@friend:chat.example', roomId: '!direct:chat.example' };
  assert.equal(typeof w.propose, 'function');
  const input = { proposalId: 'edit-fixture-1', path: 'SOUL.md', expectedRevision: 1, text: 'Suggested role' };
  assert.throws(() => w.propose('agent-a', { ...source, verified: false }, input), { code: 'workspace_proposal_unverified' });
  assert.throws(() => w.propose('agent-a', source, { ...input, path: 'MEMORY.md', expectedRevision: 0 }), { code: 'workspace_proposal_path' });
  const proposal = w.propose('agent-a', source, input);
  assert.equal(proposal.state, 'pending');
  assert.equal(w.propose('agent-a', source, input).id, proposal.id);
  assert.equal(w.get('agent-a').files[0].text, 'Original role');
  assert.throws(() => w.decide('agent-b', proposal.id, { choice: 'approve', version: 1 }), { code: 'workspace_proposal_not_found' });
  w.decide('agent-a', proposal.id, { choice: 'approve', version: 1 });
  assert.equal(w.get('agent-a').files[0].text, 'Suggested role');

  const second = w.propose('agent-a', source, { ...input, proposalId: 'edit-fixture-2', expectedRevision: 2, text: 'Outdated proposal' });
  save(f, 'agent-a', 'SOUL.md', 'Owner edit', 2);
  assert.throws(() => w.decide('agent-a', second.id, { choice: 'approve', version: 1 }), { code: 'workspace_revision_conflict' });
  assert.equal(w.decide('agent-a', second.id, { choice: 'reject', version: 1 }).state, 'rejected');
  assert.equal(w.get('agent-a').files[0].text, 'Owner edit');
});

test('bootstrap queues once across restart and heartbeat queues only enabled, due slots', async t => {
  const f = fixture(t);
  save(f, 'agent-a', 'BOOTSTRAP.md', 'First-time check');
  save(f, 'agent-a', 'HEARTBEAT.md', 'Check the scheduled checklist');
  const before = new Date('2026-11-29T00:00:00Z');
  const at = new Date('2026-11-29T00:15:00Z');
  const validateInput = input => ({ ...input, attachments: [], memoryIds: [] });
  const enqueue = (agentId, trigger) => f.messenger.appendWorkspaceRun(agentId, trigger, validateInput);
  assert.equal(typeof f.workspaces.bootstrap, 'function');
  assert.equal(f.workspaces.lifecycle('agent-a').bootstrap, null);
  assert.equal(f.store.list('thread').length, 0);
  const bootstrap = f.workspaces.bootstrap('agent-a', enqueue, await f.workspaces.lifecycleIdentity('agent-a'));
  let thread = f.store.require('thread', bootstrap.threadId);
  assert.equal(f.context(thread).agentWorkspace.files[0].text, 'First-time check');
  f.store.updateThread(thread.id, item => { item.runs[0].status = 'completed'; });
  f.restart();
  assert.equal(f.workspaces.bootstrap('agent-a', enqueue).runId, bootstrap.runId);
  assert.equal(f.store.require('thread', bootstrap.threadId).runs.length, 1);
  const policy = f.workspaces.configureHeartbeat('agent-a', { version: 0, enabled: true, intervalMinutes: 15 }, before, await f.workspaces.lifecycleIdentity('agent-a'));
  assert.equal(policy.nextRunAt, at.toISOString());
  assert.equal(await f.workspaces.tickHeartbeats(before, enqueue), 0);
  assert.equal(await f.workspaces.tickHeartbeats(at, enqueue), 1);
  assert.equal(await f.workspaces.tickHeartbeats(at, enqueue), 0);
  thread = f.store.require('thread', bootstrap.threadId);
  const heartbeat = thread.runs.at(-1);
  assert.equal(f.context(thread).agentWorkspace.files[0].text, 'Check the scheduled checklist');
  assert.equal(f.workspaces.lifecycleAllowed(thread, heartbeat), true);
  f.workspaces.configureHeartbeat('agent-a', { version: 1, enabled: false, intervalMinutes: 15 }, at);
  assert.equal(f.workspaces.lifecycleAllowed(thread, heartbeat), false);
  assert.equal(await f.workspaces.tickHeartbeats(new Date('2026-11-29T00:45:00Z'), enqueue), 0);
});

test('an owner-approved read is exact to the Agent, run, path and saved revision', t => {
  const f = fixture(t);
  save(f, 'agent-a', 'memory/day.md', 'Agent A, first revision');
  save(f, 'agent-a', 'memory/private.md', 'A unapproved');
  save(f, 'agent-b', 'memory/day.md', 'Agent B, first revision');
  const selection = [{ path: 'memory/day.md', revision: 1 }];
  const accepted = f.send('agent-a', { workspaceFiles: selection });
  save(f, 'agent-a', 'memory/day.md', 'Agent A, current revision', 1);
  const run = accepted.runs.at(-1), context = f.context(accepted).agentWorkspace;
  assert.deepEqual(context.onDemand, [{ path: 'memory/day.md', revision: 1, size: 23 }]);
  assert.equal(JSON.stringify(context).includes('first revision'), false);
  assert.throws(() => f.workspaces.readRunFile(accepted.id, run.id, selection[0]), { code: 'workspace_read_forbidden' });
  f.store.updateThread(accepted.id, thread => { thread.runs.at(-1).status = 'running'; });
  assert.equal(f.workspaces.readRunFile(accepted.id, run.id, selection[0]).text, 'Agent A, first revision');
  assert.throws(() => f.workspaces.readRunFile(accepted.id, run.id, { path: 'memory/day.md', revision: 2 }), { code: 'workspace_read_forbidden' });
  assert.throws(() => f.workspaces.readRunFile(accepted.id, run.id, { path: 'memory/private.md', revision: 1 }), { code: 'workspace_read_forbidden' });
  const other = f.send('agent-b');
  assert.throws(() => f.workspaces.readRunFile(other.id, run.id, selection[0]), { code: 'workspace_read_forbidden' });
  assert.throws(() => f.send('agent-a', { guest: true, workspaceFiles: selection }), { code: 'workspace_read_forbidden' });
});

test('a queued bootstrap loses dispatch authorization if the owner changes its backend binding', async t => {
  const f = fixture(t);
  save(f, 'agent-a', 'BOOTSTRAP.md', 'Use the adopted backend');
  const receipt = f.workspaces.bootstrap('agent-a', (agentId, trigger) => f.messenger.appendWorkspaceRun(agentId, trigger, input => ({ ...input, attachments: [], memoryIds: [] })), await f.workspaces.lifecycleIdentity('agent-a'));
  const thread = f.store.require('thread', receipt.threadId), run = thread.runs.find(item => item.id === receipt.runId);
  assert.equal(f.workspaces.lifecycleAllowed(thread, run), true);
  const contact = f.store.require('contact', 'agent-a');
  f.store.put('contact', { ...contact, binding: { type: 'local', localAgentId: 'pi' } });
  assert.equal(f.workspaces.lifecycleAllowed(thread, run), false);
});

test('a queued heartbeat will not use replaced credentials and the old policy cannot authorize future slots', async t => {
  let credential = 'fixture-original-account';
  const f = fixture(t, { bindingIdentity: async () => credential });
  const before = new Date('2026-11-29T00:00:00Z'), at = new Date('2026-11-29T00:15:00Z');
  save(f, 'agent-a', 'HEARTBEAT.md', 'A private checklist');
  const identity = await f.workspaces.lifecycleIdentity('agent-a');
  f.workspaces.configureHeartbeat('agent-a', { version: 0, enabled: true, intervalMinutes: 15 }, before, identity);
  assert.equal(f.workspaces.lifecycle('agent-a').heartbeat.identity, undefined);
  const enqueue = (agentId, trigger) => f.messenger.appendWorkspaceRun(agentId, trigger, input => ({ ...input, attachments: [], memoryIds: [] }));
  assert.equal(await f.workspaces.tickHeartbeats(at, enqueue), 1);
  const receipt = f.workspaces.lifecycle('agent-a').heartbeat.lastRun;
  f.store.updateThread(receipt.threadId, thread => { thread.runs.find(run => run.id === receipt.runId).status = 'running'; });
  await f.workspaces.assertLifecycleDispatch(receipt.threadId, receipt.runId);
  credential = 'fixture-new-account';
  await assert.rejects(f.workspaces.assertLifecycleDispatch(receipt.threadId, receipt.runId), { code: 'workspace_lifecycle_identity_changed' });
  assert.equal(await f.workspaces.tickHeartbeats(new Date('2026-11-29T00:30:00Z'), enqueue), 0);
  assert.equal(f.workspaces.lifecycle('agent-a').heartbeat.enabled, false);
  assert.equal(f.store.require('thread', receipt.threadId).runs.length, 1);
});

test('a goal is task input only and the Soul revision defines this Agent’s private identity', t => {
  const f = fixture(t);
  const contact = f.store.require('contact', 'agent-a');
  f.store.put('contact', { ...contact, instructions: 'Legacy persona' });
  const scheduler = new AgentScheduler(f.store, f.messenger, {
    validateInput: input => ({ ...input, attachments: [], memoryIds: [] }),
  });
  const { scheduler: schedule } = scheduler.get('agent-a');
  scheduler.save('agent-a', { version: 0, goal: { text: 'Secret goal fixture', status: 'active' }, scheduler: schedule });

  const original = f.send('agent-a');
  assert.equal(f.context(original).agentIdentity.instructions, 'Legacy persona');
  assert.equal(f.context(original).agentIdentity.goal, undefined);
  save(f, 'agent-a', 'SOUL.md', '# Research partner');
  const updated = f.context(f.send('agent-a'));
  assert.equal(updated.agentIdentity.instructions, '');
  assert.equal(updated.agentWorkspace.files.find(file => file.path === 'SOUL.md').text, '# Research partner');
  assert.equal(f.context(original).agentIdentity.instructions, 'Legacy persona');
  assert.equal(f.context(f.send('agent-b')).agentWorkspace, undefined);
  f.store.updateThread(original.id, thread => {
    for (const run of thread.runs) run.status = 'completed';
  });
  const receipt = scheduler.runNow('agent-a', { version: 1 });
  const goal = f.context(f.store.require('thread', receipt.threadId));
  assert.equal(goal.agentIdentity.instructions, '# Research partner');
  assert.equal(goal.goal.text, 'Secret goal fixture');
  assert.equal(goal.agentWorkspace, undefined);

  save(f, 'agent-a', 'SOUL.md', '', 1);
  const cleared = f.context(f.send('agent-a'));
  assert.equal(cleared.agentIdentity.instructions, 'Legacy persona');
  assert.equal(cleared.agentWorkspace, undefined);
  assert.equal(f.context(f.send('agent-a', { guest: true })).agentWorkspace, undefined);
});

test('the built-in guide can save an optional Soul before binding a backend', t => {
  const f = fixture(t);
  const guide = { ...f.store.require('contact', 'agent-a'), id: 'guide', handle: 'roo', systemRole: 'guide',
    instructions: 'Built-in guide role', binding: null };
  f.store.put('contact', guide);
  assert.equal(f.workspaces.readSoul(guide.id), null);
  save(f, guide.id, 'SOUL.md', 'Prefer concise answers');
  assert.throws(() => save(f, guide.id, 'MEMORY.md', 'Not a guide setting'), { code: 'workspace_agent_unavailable' });
  f.store.put('contact', { ...guide, binding: { type: 'local', localAgentId: 'codex' } });
  const thread = f.send(guide.id), context = f.context(thread);
  assert.equal(context.agentIdentity.instructions, 'Built-in guide role');
  assert.equal(context.agentWorkspace.files[0].text, 'Prefer concise answers');
  assert.match(conversationPrompt(f.store, thread, thread.runs.at(-1), false, undefined, context), /reply-style preferences while carrying out the built-in guide responsibilities/);
});

test('the original goal scheduler preserves its existing context without loading workspace files', t => {
  const f = fixture(t);
  save(f, 'agent-a', 'USER.md', 'Private standing owner details');
  const scheduler = new AgentScheduler(f.store, f.messenger, { validateInput: input => ({ ...input, attachments: [], memoryIds: [] }) });
  scheduler.save('agent-a', { version: 0, goal: { text: 'Review the owners goal', status: 'active' },
    scheduler: { mode: 'interval', enabled: false, intervalMinutes: 60, time: '09:00', timeZone: 'Asia/Shanghai', maxRunsPerDay: 4 } });
  const receipt = scheduler.runNow('agent-a', { version: 1 });
  const thread = f.store.require('thread', receipt.threadId), run = thread.runs.find(item => item.id === receipt.runId);
  assert.equal(f.store.get('agent_workspace_snapshot', run.id), null);
  assert.equal(f.context(thread).agentWorkspace, undefined);
});

test('the worker receives approved workspace content only through its run-scoped tool and executes explicit checklist runs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agentroom-workspace-worker-'));
  const changed = new EventEmitter(), prompts = [];
  let clock = new Date('2026-11-29T00:00:00Z');
  const app = await createPersonalServer({ dataDir: dir, port: 0, schedulerTickMs: 0, autoGroupNetwork: false,
    schedulerNow: () => clock, onChange: () => changed.emit('thread'),
    roomieBindingIdentity: async agentId => `fixture-credential:${agentId}`,
    discoverLocalAgents: async () => ({ agents: [{ id: 'codex', name: 'Codex', installed: true, execution: { supported: true }, auth: { status: 'configured' } }] }),
    executeLocalAgent: async ({ prompt, toolSession, deviceAccess }) => {
      prompts.push({ prompt, toolNames: toolSession?.toolNames, deviceAccess });
      if (!toolSession) return { markdown: 'Checklist finished', identity: { id: 'codex' } };
      const headers = { authorization: `Bearer ${toolSession.token}`, 'content-type': 'application/json' };
      const read = (path, revision, callId) => fetch(toolSession.endpoint, { method: 'POST', headers, body: JSON.stringify({ name: 'workspace_read', arguments: { path, revision }, callId }) });
      const approved = await read('memory/day.md', 1, 'approved-read');
      const rejected = await read('memory/other.md', 1, 'rejected-read');
      return { markdown: `${(await approved.json()).result?.text} (${rejected.status})`, identity: { id: 'codex' } };
    },
  });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  await app.listen();
  const endpoint = `http://127.0.0.1:${app.address().port}/api`;
  const post = async (path, body) => {
    const response = await fetch(endpoint + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  const wait = (threadId, runId) => new Promise((resolve, reject) => {
    const finish = () => {
      const thread = app.store.require('thread', threadId), run = thread.runs.find(item => item.id === runId);
      if (!run || !['completed', 'blocked', 'failed', 'cancelled'].includes(run.status)) return;
      clearTimeout(timer); changed.off('thread', finish);
      if (run.status === 'completed') resolve(thread.messages.find(message => message.runId === runId).text);
      else reject(new Error(run.error));
    };
    const timer = setTimeout(() => { changed.off('thread', finish); reject(new Error('Timeout waiting for worker')); }, 5000);
    changed.on('thread', finish); finish();
  });
  await fetch(endpoint + '/contacts');
  const thread = await post('/chats', { kind: 'direct', memberIds: ['agent_codex'], clientId: 'workspace-worker-chat' });
  const workspace = '/contacts/agent_codex/workspace';
  const edit = (path, text) => post(workspace, { clientId: `workspace-edit-${path}`, path, expectedRevision: 0, text });
  await edit('memory/day.md', 'Approved private note');
  await edit('memory/other.md', 'Hidden private note');
  await edit('BOOTSTRAP.md', 'First setup checklist');
  await edit('HEARTBEAT.md', 'Review unattended notes');
  const index = await (await fetch(`${endpoint}${workspace}/index`)).json();
  assert.deepEqual(index.files.map(file => [file.path, file.revision]), [['memory/day.md', 1], ['memory/other.md', 1]]);
  assert.equal(JSON.stringify(index).includes('Hidden private note'), false);
  const run = await post(`/threads/${thread.id}/messages`, { clientId: 'workspace-send', text: 'Read the selected note', workspaceFiles: [{ path: 'memory/day.md', revision: 1 }] });
  assert.equal(await wait(thread.id, run.runs[0].id), 'Approved private note (403)');
  assert.ok(prompts[0].toolNames.includes('workspace_read'));
  assert.match(prompts[0].prompt, /memory\/day\.md/);
  assert.doesNotMatch(prompts[0].prompt, /Approved private note|Hidden private note|First setup checklist/);
  const boot = await post(`${workspace}/bootstrap`, { clientId: 'workspace-trigger' });
  assert.equal(await wait(boot.threadId, boot.runId), 'Checklist finished');
  assert.match(prompts[1].prompt, /First setup checklist/);
  assert.equal(prompts[1].deviceAccess, 'chat');
  assert.equal(prompts[1].toolNames, undefined);
  assert.equal((await post(`${workspace}/bootstrap`, { clientId: 'workspace-trigger-again' })).runId, boot.runId);
  assert.equal(prompts.length, 2);
  await post(`${workspace}/heartbeat`, { clientId: 'workspace-heartbeat-enable', version: 0, enabled: true, intervalMinutes: 15 });
  clock = new Date('2026-11-29T00:15:00Z');
  await app.scheduler.tick();
  const heartbeat = app.store.require('thread', thread.id).runs.at(-1);
  assert.equal(await wait(thread.id, heartbeat.id), 'Checklist finished');
  assert.match(prompts[2].prompt, /Review unattended notes/);
  assert.doesNotMatch(prompts[2].prompt, /First setup checklist/);
  await post(`${workspace}/heartbeat`, { clientId: 'workspace-heartbeat-disable', version: 1, enabled: false, intervalMinutes: 15 });
  clock = new Date('2026-11-29T00:45:00Z');
  await app.scheduler.tick();
  assert.equal(app.store.require('thread', thread.id).runs.length, 3);
});
