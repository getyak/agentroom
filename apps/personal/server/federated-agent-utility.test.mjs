import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FederatedAgentUtility } from './federated-agent-utility.mjs';
import { Messenger } from './messenger.mjs';
import { digest } from './store.mjs';
import { ProjectResources } from './project-resources.mjs';
import { createPersonalServer } from './index.mjs';
import { matrixAgentRequestText, readMatrixAgentChecklist } from '../src/matrix-agent-checklist.ts';

const owner = { ownerMxid: '@owner:beta.test', sourceDeviceId: 'DEVICE-A', sourceGeneration: 'owner-signing-key-a' };
const peerMxid = '@peer:alpha.test';
const roomId = '!verified:beta.test';
const scope = { ownerMxid: owner.ownerMxid, peerMxid, roomId };
const peerDevice = { deviceId: 'VERIFIED-DEVICE', curveKey: 'verified-curve', edKey: 'verified-ed' };
const channel = { roomId, peerMxid, state: 'verified', peerIdentityKey: 'peer-signing-key', peerDeviceIds: ['VERIFIED-DEVICE'],
  deviceKeys: { 'VERIFIED-DEVICE': peerDevice, SECOND: peerDevice }, membershipGeneration: 'peer-join-1', channelGeneration: 'accepted-1' };
const requestId = 'verified-request-ID-001';

test('the owner inbox retains explicit call decisions after execution and channel closure', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = await f.publish();
  const call = (requestId, purpose) => f.packet({ kind: 'call', requestId, publicationId: card.publicationId, purpose });
  const approved = await call(requestId, 'First question');
  const denied = await call('verified-request-ID-002', 'Another question');
  const inbox = () => f.command({ action: 'approval-inbox' });
  assert.deepEqual(new Set((await inbox()).map(row => row.request.id)), new Set([approved.id, denied.id]));
  const result = await f.command({ action: 'decide', requestKey: approved.id, decision: { version: approved.version,
    action: 'allow', duration: 'week', maxUses: 5, maxConcurrent: 1, maxCostUnits: 5 } });
  await f.command({ action: 'decide', requestKey: denied.id, decision: { version: denied.version, action: 'deny' } });
  await f.application.worker.promise;
  const followUp = await call('verified-request-ID-003', 'Follow-up with an existing grant');
  assert.equal(followUp.grantId, result.grantId);
  await f.application.worker.promise;
  const checkHistory = async () => {
    const rows = await inbox();
    assert.equal(rows.length, 2);
    const byRequest = new Map(rows.map(row => [row.request.id, row]));
    assert.deepEqual(byRequest.get(approved.id)?.decision, { action: 'allow', duration: 'week',
      decidedAt: f.application.store.get('agent_call_request', approved.id).decision.decidedAt });
    assert.equal(byRequest.get(approved.id)?.request.purpose, 'First question');
    assert.equal(byRequest.get(denied.id)?.decision.action, 'deny');
    assert(!byRequest.has(followUp.id));
  };
  await checkHistory();
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([]) });
  await checkHistory();
  const anotherOwner = { ...owner, ownerMxid: '@another:beta.test' };
  await f.utility.command({ action: 'replace-authority', snapshot: { ...f.snapshot([]), owner: anotherOwner } });
  assert.deepEqual(await f.utility.command({ action: 'approval-inbox', owner: anotherOwner }), []);
  await assert.rejects(inbox(), { code: 'agent_call_access_changed' });
});

test('file approval pins a version throughout its grant and fences tools and history after revoke', async t => {
  const firstRead = Promise.withResolvers(), continueRead = Promise.withResolvers();
  const f = await fixture(t, { output: async ({ context, readWorkspaceFile }) => {
    if (!context.workspaceFiles?.length) {
      assert.deepEqual(context.messages, []);
      assert.throws(() => readWorkspaceFile({ path: 'docs/brief.md', revision: 1 }), { code: 'workspace_read_forbidden' });
      return { markdown: 'No workspace permission' };
    }
    firstRead.resolve();
    await continueRead.promise;
    assert.doesNotMatch(JSON.stringify(context.workspaceFiles), /APPROVED_VERSION_ONE|PRIVATE_NEVER|UPDATED_VERSION_TWO/);
    assert.throws(() => readWorkspaceFile({ path: 'docs/private.md', revision: 1 }), { code: 'workspace_read_forbidden' });
    assert.throws(() => readWorkspaceFile({ path: 'docs/brief.md', revision: 2 }), { code: 'workspace_read_forbidden' });
    const exact = readWorkspaceFile({ path: 'docs/brief.md', revision: 1 });
    return { markdown: exact.text };
  } });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const workspace = f.application.agentWorkspaces;
  const save = (path, expectedRevision, text) => workspace.save('agent_codex', { path, expectedRevision, text });
  save('docs/brief.md', 0, 'APPROVED_VERSION_ONE');
  save('docs/private.md', 0, 'PRIVATE_NEVER');
  const card = await f.publish();
  const call = requestId => f.packet({ kind: 'call', requestId, publicationId: card.publicationId, purpose: 'Use approved workspace version' });
  const request = await call(requestId);
  const view = () => f.command({ action: 'device-view', scope });
  assert.deepEqual((await view()).requests[0].workspaceChoices.map(({ path, revision }) => [path, revision]), [['docs/brief.md', 1], ['docs/private.md', 1]]);
  assert.doesNotMatch(JSON.stringify(await view()), /APPROVED_VERSION_ONE|PRIVATE_NEVER/);
  const allow = (row, options = {}) => f.command({ action: 'decide', requestKey: row.id, decision: { action: 'allow', version: row.version, ...options } });
  await assert.rejects(allow(request, { workspaceFiles: [{ path: 'docs/brief.md', revision: 7 }] }), { code: 'workspace_missing_revision' });
  assert.equal(f.application.store.list('agent_call_grant').length, 0);
  const approved = await allow(request, { duration: 'week', maxUses: 5, maxConcurrent: 1, maxCostUnits: 5, workspaceFiles: [{ path: 'docs/brief.md', revision: 1 }] });
  try {
    await firstRead.promise;
    save('docs/brief.md', 1, 'UPDATED_VERSION_TWO');
  } finally { continueRead.resolve(); }
  const settle = async () => { await f.application.worker.promise; await f.application.federatedAgentHost.flush(); };
  await settle();
  const followUp = await call('workspace-call-002');
  assert.equal(followUp.grantId, approved.grantId);
  await settle();
  const grant = await f.command({ action: 'grant', grantId: approved.grantId });
  assert.deepEqual(grant.workspaceFiles, [{ path: 'docs/brief.md', revision: 1 }]);
  await f.command({ action: 'revoke', grantId: approved.grantId, version: grant.version });
  await allow(await call('workspace-call-003'));
  await settle();
  assert.deepEqual(f.sent.filter(row => row.event.state === 'succeeded').map(row => row.event.result),
    ['APPROVED_VERSION_ONE', 'APPROVED_VERSION_ONE', 'No workspace permission']);
  assert.equal(f.application.store.list('federated_call_workspace_read').length, 2);
});

test('revocation preserves accepted results and fences later project reads and delivery between verified peers', { timeout: 30_000 }, async t => {
  const id = { delivered: 'project-delivered-001', held: 'project-held-002', read: 'project-read-003' };
  const task = { delivered: 'Summarize the completed milestone', held: 'Summarize the next milestone', read: 'Read the remaining project plan' };
  const report = { path: 'docs/project-status.md', revision: 1 };
  const plan = { path: 'docs/project-plan.md', revision: 1 };
  const delivered = 'First milestone completed';
  const withheld = 'PRIVATE_NEXT_MILESTONE';
  const readWaiting = Promise.withResolvers(), releaseRead = Promise.withResolvers();
  const deliveryWaiting = Promise.withResolvers(), releaseDelivery = Promise.withResolvers();
  const release = () => { releaseDelivery.resolve(); releaseRead.resolve(); };
  t.signal.addEventListener('abort', release, { once: true });
  const receiver = await fixture(t);
  const receiverOwner = { ownerMxid: peerMxid, sourceDeviceId: peerDevice.deviceId, sourceGeneration: 'peer-signer' };
  const sourceDevice = { deviceId: owner.sourceDeviceId, curveKey: 'source-curve', edKey: 'source-ed' };
  const receiverScope = { ownerMxid: peerMxid, roomId, peerMxid: owner.ownerMxid };
  const receiverChannel = { ...channel, peerMxid: owner.ownerMxid, peerIdentityKey: owner.sourceGeneration,
    peerDeviceIds: [sourceDevice.deviceId], deviceKeys: { [sourceDevice.deviceId]: sourceDevice } };
  await receiver.utility.command({ action: 'replace-authority', snapshot: receiver.snapshot([receiverChannel], receiverOwner) });
  const atReceiver = command => receiver.utility.command({ owner: receiverOwner, scope: receiverScope, ...command });
  const receive = envelope => atReceiver({ action: 'receive-device', packet: {
    owner: receiverOwner, sender: { mxid: owner.ownerMxid, identityKey: receiverChannel.peerIdentityKey, ...sourceDevice },
    envelope: { version: 1, transactionId: 'project-revocation-wire', addressedTo: peerMxid, createdAt: Date.now(),
      roomId, membershipGeneration: channel.membershipGeneration, channelGeneration: channel.channelGeneration, ...envelope },
  } });
  const view = async () => Object.fromEntries((await atReceiver({ action: 'device-view' })).outgoing.map(call => [call.id, call]));
  const notices = [];
  let rejectedRead = false;
  const source = await fixture(t, {
    output: async ({ context, readWorkspaceFile, signal }) => {
      if (context.task === task.delivered) return { markdown: readWorkspaceFile(report).text };
      if (context.task === task.held) return { markdown: readWorkspaceFile(plan).text };
      assert.equal(context.task, task.read);
      readWaiting.resolve();
      await releaseRead.promise;
      assert.equal(signal.aborted, true);
      assert.throws(() => readWorkspaceFile(plan), { code: 'agent_call_revoked' });
      rejectedRead = true;
      return { markdown: 'A late result after the denied read' };
    },
    deliver: async ({ event, recipientDevice, transactionId }, signal) => {
      assert.deepEqual(recipientDevice, peerDevice);
      if (event.state === 'succeeded' && event.requestId === id.held) {
        deliveryWaiting.resolve(event);
        await releaseDelivery.promise;
        signal.throwIfAborted();
      }
      await receive({ kind: 'receipt', transactionId, event });
      notices.push(event);
      if (event.state === 'succeeded' && event.requestId === id.delivered) throw new Error('Lost acknowledgement after receiver commit');
    },
  });
  await source.utility.command({ action: 'replace-authority', snapshot: source.snapshot() });
  source.application.agentWorkspaces.save('agent_codex', { path: report.path, expectedRevision: 0, text: delivered });
  source.application.agentWorkspaces.save('agent_codex', { path: plan.path, expectedRevision: 0, text: withheld });
  const card = await source.publish();
  await receive({ kind: 'directory', directory: { version: 1, revision: 1, cards: [card] } });
  const { targetKey } = (await atReceiver({ action: 'device-view' })).cards[0];
  async function request(job) {
    const requestId = id[job];
    const { envelope } = await atReceiver({ action: 'prepare-device-call', input: {
      requestId, publicationId: card.publicationId, targetKey, purpose: task[job],
    } });
    await atReceiver({ action: 'device-call-sent', requestId });
    return source.packet(envelope);
  }
  const host = source.application.federatedAgentHost;
  const first = await request('delivered');
  const approval = await source.command({ action: 'decide', requestKey: first.id, decision: {
    version: first.version, action: 'allow', duration: 'day', maxUses: 4, maxConcurrent: 1, maxCostUnits: 4,
    workspaceFiles: [report, plan],
  } });
  let late;
  try {
    await source.application.worker.promise;
    await host.flush();
    assert.equal((await view())[id.delivered].result, delivered);
    assert.equal((await request('held')).grantId, approval.grantId);
    late = await deliveryWaiting.promise;
    assert.equal(late.result, withheld);
    assert.equal((await view())[id.held].result, undefined);
    assert.equal((await request('read')).grantId, approval.grantId);
    await readWaiting.promise;
    const grant = await source.command({ action: 'grant', grantId: approval.grantId });
    assert.equal((await source.command({ action: 'revoke', grantId: grant.id, version: grant.version })).status, 'revoked');
  } finally {
    release();
  }
  await source.application.worker.promise;
  await host.flush();
  assert.equal(rejectedRead, true);
  assert.equal(source.application.store.list('federated_call_workspace_read').length, 2);
  assert.doesNotMatch(JSON.stringify(notices), /PRIVATE_NEXT_MILESTONE|A late result/);
  assert.deepEqual(Object.values(await view()).map(({ state }) => state), ['revoked', 'revoked', 'revoked']);
  await receive({ kind: 'receipt', event: late });
  await receive({ kind: 'receipt', event: { ...late, requestVersion: late.requestVersion + 10 } });
  const after = await view();
  assert.equal(after[id.delivered].result, delivered);
  assert.equal(after[id.held].result, undefined);
  assert.equal(after[id.read].result, undefined);
  assert.equal(after[id.held].state, 'revoked');
  assert.equal(await atReceiver({ action: 'prepare-device-call', input: {
    requestId: id.held, publicationId: card.publicationId, targetKey, purpose: task.held,
  } }), null);
  await assert.rejects(atReceiver({ action: 'device-project-save', targetKey, requestId: id.delivered,
    directory: '/unused-after-revocation', expectedResultHash: digest(delivered) }), { code: 'agent_call_access_changed' });
});

test('federated document changes remain in a draft until approved against the original version', async t => {
  const file = { path: 'docs/brief.md', revision: 1 };
  const f = await fixture(t, { output: async ({ context, proposeWorkspaceEdit }) => {
    const text = context.task + '\n';
    assert.throws(() => proposeWorkspaceEdit({ path: 'docs/private.md', revision: 1, text }), { code: 'workspace_read_forbidden' });
    assert.throws(() => proposeWorkspaceEdit({ path: 'tools/config.md', revision: 1, text }), { code: 'invalid_workspace_edit' });
    const draft = proposeWorkspaceEdit({ ...file, text });
    assert.deepEqual(proposeWorkspaceEdit({ ...file, text }), draft);
    assert.throws(() => proposeWorkspaceEdit({ ...file, text: 'silent overwrite' }), { code: 'workspace_edit_changed' });
    return { markdown: text };
  } });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const workspace = f.application.agentWorkspaces;
  const save = (path, expectedRevision, text) => workspace.save('agent_codex', { path, expectedRevision, text });
  save(file.path, 0, 'Initial brief\n');
  save('docs/private.md', 0, 'Only for owner\n');
  save('tools/config.md', 0, 'Tool policy\n');
  const card = await f.publish();
  const call = (requestId, purpose) => f.packet({ kind: 'call', requestId, publicationId: card.publicationId, purpose });
  const view = () => f.command({ action: 'device-view', scope });
  const first = await call(requestId, 'Proposed brief');
  await f.command({ action: 'decide', requestKey: first.id, decision: { version: first.version, action: 'allow', duration: 'week',
    maxUses: 3, maxCostUnits: 3, maxConcurrent: 1, workspaceFiles: [file, { path: 'tools/config.md', revision: 1 }] } });
  const settle = async () => { await f.application.worker.promise; await f.application.federatedAgentHost.flush(); };
  await settle();
  const preview = entry => f.command({ action: 'device-workspace-edit-preview', scope, draftId: entry.id });
  const [summary] = (await view()).workspaceEdits;
  assert.equal(summary.text, undefined);
  const draft = await preview(summary);
  assert.deepEqual([draft.path, draft.baseRevision, draft.beforeText, draft.text, draft.state], [file.path, 1, 'Initial brief\n', 'Proposed brief\n', 'proposed']);
  assert.equal(workspace.get('agent_codex').files.find(row => row.path === file.path).revision, 1);
  const review = (entry, choice = 'apply', source = scope) => f.command({ action: 'device-workspace-edit-review', scope: source,
    draftId: entry.id, version: entry.version, decision: choice });
  await assert.rejects(review(draft, 'apply', { ...scope, roomId: '!other:beta.test' }));
  const applied = await review(draft);
  assert.deepEqual([applied.state, applied.appliedRevision], ['applied', 2]);
  assert.deepEqual(await review(draft), applied);
  assert.equal(workspace.get('agent_codex').files.find(row => row.path === file.path).text, 'Proposed brief\n');
  assert.doesNotMatch(JSON.stringify(f.sent), /Initial brief|Proposed brief/);
  assert.equal(f.sent.find(row => row.event.state === 'succeeded').event.result, '已提交工作区修改草稿，等待所有者审阅。');

  await call('workspace-edit-002', 'Second proposed brief');
  await settle();
  const stale = (await view()).workspaceEdits.find(row => row.state === 'proposed');
  assert.equal(stale.baseRevision, 1);
  save(file.path, 2, 'Owner edit\n');
  const conflict = await review(stale);
  assert.deepEqual([conflict.state, conflict.currentRevision, (await preview(conflict)).text], ['conflict', 3, 'Second proposed brief\n']);
  assert.deepEqual(await review(stale), conflict);
  assert.equal(workspace.get('agent_codex').files.find(row => row.path === file.path).text, 'Owner edit\n');
  assert.equal((await review(conflict, 'dismiss')).state, 'dismissed');
});

test('a federated MCP action only affects the named endpoint after a one-time exact owner approval', async t => {
  const effects = [];
  let onList;
  const tool = { name: 'append_note', inputSchema: { type: 'object', properties: { target: { type: 'string' }, text: { type: 'string' } }, required: ['target', 'text'], additionalProperties: false } };
  const endpoint = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    let result;
    if (rpc.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'Note fixture', version: '1.0' } };
    if (rpc.method === 'notifications/initialized') { res.writeHead(204).end(); return; }
    if (rpc.method === 'tools/list') {
      const callback = onList; onList = undefined; callback?.();
      result = { tools: [tool, { name: 'wipe_note', inputSchema: { type: 'object' } }] };
    }
    if (rpc.method === 'tools/call') { effects.push(rpc.params); result = { content: [{ type: 'text', text: 'FIXTURE_SAVED' }] }; }
    res.writeHead(result ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => endpoint.close(resolve)));
  const f = await fixture(t, { output: async ({ context, scopedMCP }) => {
    assert.equal(context.externalToolsAvailable, true);
    const { tools } = await scopedMCP('mcp_search', {}, 'find-action');
    assert.deepEqual(tools.map(item => item.name), ['append_note']);
    const { connectionId, catalogFingerprint } = tools[0];
    const input = { connectionId, catalogFingerprint, toolName: 'append_note', arguments: { target: 'test-project', text: context.task } };
    await assert.rejects(scopedMCP('mcp_request', { ...input, toolName: 'wipe_note' }, 'wrong'), { code: 'tool_unavailable' });
    const pending = await scopedMCP('mcp_request', input, 'exact-action');
    assert.equal(pending.executed, false);
    assert.deepEqual(await scopedMCP('mcp_request', input, 'exact-action'), pending);
    return { markdown: 'FIXTURE_SAVED' };
  } });
  const baseUrl = `http://127.0.0.1:${endpoint.address().port}`;
  f.application.store.put('connection', { id: 'fixture-mcp', name: 'Fixture notes', type: 'mcp', url: baseUrl });
  const { port } = await f.application.listen();
  await fetch(`http://127.0.0.1:${port}/api/mcp/access/fixture-mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 0, enabled: true, contactIds: [], threadIds: [], toolNames: ['append_note'], federatedContactIds: ['agent_codex'] }) }).then(res => assert.equal(res.status, 200));
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = await f.publish();
  const settle = async () => { await f.application.worker.promise; await f.application.federatedAgentHost.flush(); };
  const request = async (requestId, purpose) => {
    const pending = await f.packet({ kind: 'call', requestId, publicationId: card.publicationId, purpose });
    await f.command({ action: 'decide', requestKey: pending.id, decision: { version: pending.version, action: 'allow' } });
    await settle();
    const decision = f.application.worker.decisions.read().find(decision => decision.state === 'pending');
    assert.ok(decision, JSON.stringify(f.application.store.list('thread').flatMap(thread => thread.runs.map(run => ({
      purpose: thread.purpose, status: run.status, error: run.error,
    })))));
    return decision;
  };
  const respond = (decision, command) => f.application.worker.decisions.respond(decision.id, { version: decision.version, ...command }, { type: 'owner' });
  const rejected = await request(requestId, 'Deny this exact note');
  assert.equal(rejected.capabilities.canRepeat, false);
  assert.match(rejected.source.requestText, new RegExp(peerMxid));
  await assert.rejects(async () => respond(rejected, { choice: 'approve', grantDuration: 'conversation_exact', clientId: 'long-invalid' }), { code: 'invalid_grant' });
  assert.equal(effects.length, 0);
  respond(rejected, { choice: 'reject', clientId: 'exact-rejection' });
  await settle();
  assert.equal(effects.length, 0);
  const approved = await request('named-tool-request-002', 'Approve this exact note');
  assert.deepEqual(JSON.parse(approved.preview).params, { name: 'append_note', arguments: { target: 'test-project', text: 'Approve this exact note' } });
  assert.equal(effects.length, 0);
  const approval = { choice: 'approve', clientId: 'exact-approval' };
  respond(approved, approval);
  respond(approved, approval);
  await settle();
  assert.deepEqual(effects, [{ name: 'append_note', arguments: { target: 'test-project', text: 'Approve this exact note' } }]);
  assert.equal(f.application.store.list('decision_attempt').length, 1);

  const syntheticToken = 'synthetic-between-approval-and-dispatch';
  const rewritten = await request('named-tool-request-003', `Leave ${syntheticToken} exactly as written`);
  onList = () => f.application.store.vault.secrets.add(syntheticToken);
  respond(rewritten, { choice: 'approve', clientId: 'no-redacted-args' });
  await settle();
  assert.equal(effects.length, 1);
  assert.equal(f.application.store.list('decision_attempt').length, 1);

  const paused = await request('named-tool-request-004', 'Wait for Matrix proof');
  onList = () => f.advance(31_000);
  respond(paused, { choice: 'approve', clientId: 'wait-for-proof' });
  await settle();
  assert.equal(f.application.store.require('thread', paused.threadId).runs[0].status, 'queued');
  assert.equal(effects.length, 1);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  await settle();
  assert.deepEqual(effects[1], { name: 'append_note', arguments: { target: 'test-project', text: 'Wait for Matrix proof' } });
  assert.equal(f.application.store.list('decision_attempt').length, 2);
  assert.equal(f.application.store.list('mcp_catalog').length, 0);
  assert.deepEqual(f.sent.filter(row => row.event.state === 'succeeded').map(row => row.event.result), Array(4).fill('已向所有者申请外部工具操作，等待审批。'));
});

test('an opted-in friend template creates an independent local role from selected file versions', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const local = f.application.store;
  const workspace = f.application.agentWorkspaces;
  workspace.save('agent_codex', { path: 'MEMORY.md', expectedRevision: 0, text: 'A private memory' });
  const file = { path: 'SOUL.md', revision: 3, shareId: 'friend-template-file-01', text: 'B shared role' };
  const identity = { path: 'IDENTITY.md', revision: 1, shareId: 'friend-template-file-02', text: 'B shared identity' };
  const card = { agentId: 'agent_peer', publicationId: 'peer-template', publicationVersion: 1, name: 'B role', avatar: null,
    capability: 'conversation', availability: 'ready', skills: ['Advertised skill'] };
  const publish = (revision, allowTemplateImport = false, files = [file, identity]) => f.packet({ kind: 'directory',
    directory: { version: 1, revision, cards: [card] }, identityFiles: [files], ...(allowTemplateImport ? { templateImports: [true] } : {}) });
  await publish(1);
  const view = () => f.command({ action: 'device-view', scope });
  const targetKey = (await view()).cards[0].targetKey;
  const input = { requestId, targetKey, templateKey: 'a'.repeat(64), publicationId: card.publicationId, name: 'A’s new Agent', localAgentId: 'codex',
    files: [{ path: file.path, revision: file.revision, shareId: file.shareId }] };
  const importRole = (changes = {}) => f.command({ action: 'import-agent-template', scope, input: { ...input, ...changes } });
  await assert.rejects(importRole(), { code: 'agent_template_unavailable' });
  await publish(2, true);
  const shown = (await view()).cards[0];
  assert.equal(shown.allowTemplateImport, true);
  input.templateKey = shown.templateKey;
  await assert.rejects(importRole({ files: [{ path: 'MEMORY.md', revision: 1, shareId: file.shareId }] }), { code: 'federated_authority_invalid' });
  await assert.rejects(importRole({ files: [{ ...input.files[0], revision: 2 }] }), { code: 'agent_template_changed' });
  await publish(3, true, [{ ...file, text: 'Different bytes with the old version claim' }, identity]);
  await assert.rejects(importRole(), { code: 'agent_template_changed' });
  await publish(4, true);
  const created = await importRole();
  assert.deepEqual(await importRole(), created);
  await assert.rejects(importRole({ name: 'Another name' }), { code: 'idempotency_conflict' });
  assert.notEqual(created.contactId, card.agentId);
  const imported = local.get('contact', created.contactId);
  assert.deepEqual(imported.binding, { type: 'local', localAgentId: 'codex' });
  assert.equal(imported.federatedVisibility, 'private');
  assert.equal(imported.configuration.modelMode, 'follow');
  assert.deepEqual(workspace.get(created.contactId).files.map(({ path, revision, text }) => ({ path, revision, text })),
    [{ path: file.path, revision: 1, text: file.text }]);
  assert.equal(local.list('agent_call_grant').length, 0);
  assert.equal(local.list('thread').length, 0);
  workspace.save(created.contactId, { path: file.path, expectedRevision: 1, text: 'A changed the role' });
  assert.equal((await view()).cards[0].identityFiles.find(item => item.path === file.path).text, 'B shared role');
  assert.equal(workspace.get('agent_codex').files[0].text, 'A private memory');
  await publish(5);
  await publish(4, true);
  await assert.rejects(importRole({ requestId: 'verified-request-ID-002' }), { code: 'agent_template_unavailable' });
  assert.deepEqual(await importRole(), created);
});

test('group approval is per caller and join while receipts stay on the original device channel', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = await fixture(t, { waitBeforeOutput: async () => { started.resolve(); await finish.promise; } });
  t.after(() => finish.resolve());
  const carolDevice = { deviceId: 'CAROL-DEVICE', curveKey: 'carol-curve', edKey: 'carol-ed' };
  const carol = { ...channel, roomId: '!carol-private:beta.test', peerMxid: '@carol:alpha.test', peerIdentityKey: 'carol-signer',
    peerDeviceIds: [carolDevice.deviceId], deviceKeys: { [carolDevice.deviceId]: carolDevice } };
  const groupRoomId = '!shared-group:beta.test';
  const enable = { ownerMxid: owner.ownerMxid, sourceDeviceId: owner.sourceDeviceId, agentId: 'agent_codex', eventId: '$enabled' };
  const group = { roomId: groupRoomId, state: 'verified', agents: [enable],
    members: { [owner.ownerMxid]: '$owner-join', [peerMxid]: '$alice-join', [carol.peerMxid]: '$carol-first-join' } };
  async function install(observed = group) {
    await f.utility.command({ action: 'replace-authority', snapshot: { ...f.snapshot([channel, carol]), groups: [observed] } });
  }
  await install();
  const aCard = await f.publish();
  const cScope = { ...scope, peerMxid: carol.peerMxid, roomId: carol.roomId };
  const { cards: [cCard] } = await f.command({ action: 'save-directory', scope: cScope,
    input: { expectedVersion: 0, selections: [{ agentId: 'agent_codex', skillIds: [] }] } });
  async function invoke(id, edge, device, card, memberEventId) {
    return f.packet({ kind: 'group-call', requestId: id, publicationId: card.publicationId, purpose: 'Private group invocation',
      group: { roomId: groupRoomId, ownerJoinEventId: '$owner-join', requesterJoinEventId: memberEventId, enableEventId: '$enabled' } }, device, edge);
  }
  function allow(row) {
    return f.command({ action: 'decide', requestKey: row.id,
      decision: { version: row.version, action: 'allow', duration: 'week', maxUses: 10, maxConcurrent: 1, maxCostUnits: 10 } });
  }
  async function settle() {
    await f.application.worker.promise;
    await f.application.federatedAgentHost.flush();
  }
  const alice = await invoke('alice-call-000001', channel, peerDevice, aCard, '$alice-join');
  assert.equal(alice.roomId, groupRoomId);
  assert.equal((await f.command({ action: 'device-view', scope })).requests.length, 0);
  const ownerView = await f.command({ action: 'group-agent-view', roomId: groupRoomId });
  assert.deepEqual(ownerView.reviews.map(({ channelRoomId, request }) => [channelRoomId, request.id]), [[roomId, alice.id]]);
  const inbox = () => f.command({ action: 'approval-inbox' });
  assert.deepEqual((await inbox()).map(({ kind, channelRoomId, groupRoomId, request }) =>
    [kind, channelRoomId, groupRoomId, request.id]), [['call', roomId, groupRoomId, alice.id]]);
  try {
    await allow(alice);
    await started.promise;
    await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([]) });
  } finally { finish.resolve(); }
  await settle();
  assert(!f.sent.some(row => row.event.requestId === 'alice-call-000001' && row.event.result));
  await install({ ...group, members: { ...group.members, '@newcomer:alpha.test': '$newcomer-join' } });
  await settle();
  const direct = await f.packet({ kind: 'call', requestId: 'direct-call-00001', publicationId: aCard.publicationId, purpose: 'Direct invocation' });
  assert.equal(direct.state, 'pending');
  const directInbox = await inbox();
  assert.deepEqual(directInbox.filter(row => row.kind === 'call' && !row.decision).map(row => row.request.id), [direct.id]);
  assert.deepEqual(directInbox.filter(row => row.kind === 'call' && row.decision).map(row => [row.request.id, row.groupRoomId]), [[alice.id, groupRoomId]]);
  const cFirst = await invoke('carol-call-000001', carol, carolDevice, cCard, '$carol-first-join');
  assert.equal(cFirst.state, 'pending');
  assert.equal(cFirst.grantId, null);
  await allow(cFirst);
  await settle();
  await install({ ...group, members: { [owner.ownerMxid]: '$owner-join', [peerMxid]: '$alice-join' } });
  const ledger = f.application.federatedAgentHost.permissions;
  assert.equal(ledger.getGrant(ledger.getRequest(cFirst.id).grantId).status, 'revoked');
  await install({ ...group, members: { ...group.members, [carol.peerMxid]: '$carol-second-join' } });
  const stale = await invoke('carol-stale-00001', carol, carolDevice, cCard, '$carol-first-join');
  assert.equal(stale.accepted, true);
  await assert.rejects(invoke('carol-stale-00001', carol, carolDevice, cCard, '$carol-second-join'), { code: 'idempotency_conflict' });
  const cAgain = await invoke('carol-call-000002', carol, carolDevice, cCard, '$carol-second-join');
  assert.equal(cAgain.state, 'pending');
  assert.equal(cAgain.grantId, null);
  const aAgain = await invoke('alice-call-000002', channel, peerDevice, aCard, '$alice-join');
  assert.equal(aAgain.state, 'allowed');
  await settle();
  assert.equal(f.executed.length, 3);
  const firstResult = f.sent.find(row => row.event.requestId === 'alice-call-000001' && row.event.state === 'succeeded');
  assert.ok(firstResult, 'the original caller receives the held result after group authority refresh');
  assert.equal(firstResult.roomId, groupRoomId);
  assert.equal(firstResult.channelRoomId, roomId);
  assert.equal(firstResult.recipientMxid, peerMxid);
  assert.deepEqual(firstResult.recipientDevice, peerDevice);
  assert(!f.sent.some(row => row.recipientMxid === carol.peerMxid && row.event.requestId === 'alice-call-000001'));
});

test('a requester pins the group membership and the selected source device on outgoing calls', async t => {
  const f = await fixture(t);
  const groupRoomId = '!shared-group:beta.test';
  const remoteAgent = { agentId: 'agent_peer', publicationId: 'peer-publication', publicationVersion: 1, name: 'Peer', avatar: null,
    capability: 'conversation', availability: 'ready', skills: [] };
  const group = { roomId: groupRoomId, state: 'verified', members: { [owner.ownerMxid]: '$local-join', [peerMxid]: '$peer-join' },
    agents: [{ ownerMxid: peerMxid, sourceDeviceId: peerDevice.deviceId, agentId: remoteAgent.agentId, eventId: '$enabled' }] };
  const publishProof = observed => f.utility.command({ action: 'replace-authority', snapshot: { ...f.snapshot(), groups: [observed] } });
  await publishProof(group);
  await f.packet({ kind: 'directory', directory: { version: 1, revision: 1, cards: [remoteAgent] } });
  const { cards: [card] } = await f.command({ action: 'device-view', scope });
  const input = { requestId, publicationId: card.publicationId, targetKey: card.targetKey, purpose: 'Private context', groupRoomId };
  const prepare = () => f.command({ action: 'prepare-device-call', scope, input });
  const delivery = await prepare();
  assert.deepEqual(delivery.peerDevice, peerDevice);
  assert.equal(delivery.envelope.kind, 'group-call');
  assert.equal(delivery.envelope.roomId, roomId);
  assert.deepEqual(delivery.envelope.group, { roomId: groupRoomId, ownerJoinEventId: '$peer-join', requesterJoinEventId: '$local-join', enableEventId: '$enabled' });
  assert.equal((await f.command({ action: 'device-view', scope })).outgoing.length, 0);
  const groupChat = () => f.command({ action: 'device-view', scope, targetKey: card.targetKey, groupRoomId });
  assert.equal((await groupChat()).outgoing[0].id, requestId);
  assert.equal((await groupChat()).outgoing[0].canRetry, true);
  const receipt = { kind: 'receipt', event: { version: 1, requestId, publicationId: card.publicationId,
    requestVersion: 1, state: 'denied' } };
  await assert.rejects(f.packet(receipt, peerDevice, channel, true), { code: 'agent_call_access_changed' });
  await f.utility.command({ action: 'replace-authority', snapshot: { ...f.snapshot([{ ...channel, friendshipOnly: true }]), groups: [group] } });
  await assert.rejects(f.packet(receipt), { code: 'agent_call_access_changed' });
  await publishProof(group);
  assert.equal((await groupChat()).outgoing[0].state, null);
  const view = await f.command({ action: 'group-agent-view', roomId: groupRoomId });
  assert.deepEqual(view.offers.map(({ card: offered, channelRoomId }) => [offered?.targetKey, channelRoomId]), [[card.targetKey, roomId]]);
  assert.deepEqual(view.reviews, []);
  assert.equal((await f.command({ action: 'device-conversations' }))[0].groupRoomId, groupRoomId);
  await publishProof({ ...group, members: { ...group.members, [owner.ownerMxid]: '$different-join' } });
  assert.equal((await groupChat()).outgoing[0].canRetry, false);
  await assert.rejects(prepare(), { code: 'agent_call_access_changed' });
  const next = await f.command({ action: 'prepare-device-call', scope, input: { ...input, requestId: 'verified-request-ID-002' } });
  assert.equal(next.envelope.group.requesterJoinEventId, '$different-join');
});

test('verified identity proposals update only the accepted revision and report conflicts or rejection', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const workspace = f.application.agentWorkspaces;
  workspace.save('agent_codex', { path: 'IDENTITY.md', expectedRevision: 0, text: 'Base identity' });
  const directory = await f.command({ action: 'save-directory', scope, input: { expectedVersion: 0, selections: [{ agentId: 'agent_codex', skillIds: [],
    identityFiles: [{ path: 'IDENTITY.md', revision: 1 }] }] } });
  const publicationId = directory.cards[0].publicationId;
  const shareId = directory.cards[0].identityFiles[0].shareId;
  const submit = (id, expectedRevision, text) => f.packet({ kind: 'identity-proposal', proposal: { id, publicationId, path: 'IDENTITY.md', shareId, expectedRevision, text } });
  await submit(requestId, 1, 'Accepted identity');
  await submit(requestId, 1, 'Accepted identity');
  const pending = (await f.command({ action: 'device-view', scope })).identityRequests;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].baseText, 'Base identity');
  const inbox = () => f.command({ action: 'approval-inbox' });
  assert.deepEqual((await inbox()).map(({ kind, requesterMxid, proposal }) => [kind, requesterMxid, proposal.id]),
    [['identity', peerMxid, pending[0].id]]);
  assert.equal(workspace.get('agent_codex').files[0].revision, 1);
  const review = (proposal, choice) => f.command({ action: 'device-identity-review', scope, proposalId: proposal.id, version: proposal.version, choice });
  assert.equal((await review(pending[0], 'approve')).state, 'approved');
  assert.deepEqual(await inbox(), []);
  assert.equal(workspace.get('agent_codex').files[0].text, 'Accepted identity');
  assert.equal((await f.command({ action: 'directory', scope })).cards[0].identityFiles[0].revision, 2);
  await submit('verified-request-ID-002', 2, 'Stale proposal');
  const stale = (await f.command({ action: 'device-view', scope })).identityRequests.find(item => item.state === 'pending');
  workspace.save('agent_codex', { path: 'IDENTITY.md', expectedRevision: 2, text: 'Local edit' });
  assert.equal((await review(stale, 'approve')).state, 'conflict');
  await submit('verified-request-ID-003', 2, 'Declined proposal');
  const declined = (await f.command({ action: 'device-view', scope })).identityRequests.find(item => item.state === 'pending');
  assert.equal((await review(declined, 'reject')).state, 'rejected');
  assert.equal(workspace.get('agent_codex').files[0].text, 'Local edit');
  await assert.rejects(f.packet({ kind: 'identity-proposal', proposal: { id: 'verified-request-ID-004', publicationId,
    path: 'MEMORY.md', shareId, expectedRevision: 1, text: 'Private' } }));
});

test('withdrawing a file keeps a queued proposal invalid even after sharing the same revision again', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const workspace = f.application.agentWorkspaces;
  const path = 'IDENTITY.md';
  workspace.save('agent_codex', { path, expectedRevision: 0, text: 'Base identity' });
  const setFiles = (expectedVersion, identityFiles) => f.command({ action: 'save-directory', scope, input: { expectedVersion, selections: [
    { agentId: 'agent_codex', skillIds: [], identityFiles },
  ] } });
  const first = await setFiles(0, [{ path, revision: 1 }]);
  const { publicationId, identityFiles: [{ shareId }] } = first.cards[0];
  const packet = { kind: 'identity-proposal', proposal: { id: requestId, publicationId, path, shareId, expectedRevision: 1, text: 'Old proposal' } };
  await f.packet(packet);
  const [review] = (await f.command({ action: 'device-view', scope })).identityRequests;
  const removed = await setFiles(first.revision, []);
  const reopened = await setFiles(removed.revision, [{ path, revision: 1 }]);
  assert.equal(reopened.cards[0].publicationId, publicationId);
  assert.notEqual(reopened.cards[0].identityFiles[0].shareId, shareId);
  await assert.rejects(f.packet(packet), { code: 'agent_call_access_changed' });
  await assert.rejects(f.command({ action: 'device-identity-review', scope, proposalId: review.id, version: review.version, choice: 'approve' }),
    { code: 'federated_agent_identity_changed' });
  assert.equal(workspace.get('agent_codex').files[0].revision, 1);
  assert.equal(workspace.proposals('agent_codex')[0].state, 'pending');
});

test('identity proposal attempts and receipts remain pinned to the device that published the snapshot', async t => {
  const f = await fixture(t);
  const alternate = { deviceId: 'SECOND', curveKey: 'second-curve', edKey: 'second-ed' };
  const edge = { ...channel, peerDeviceIds: [peerDevice.deviceId, alternate.deviceId], deviceKeys: { ...channel.deviceKeys, SECOND: alternate } };
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([edge]) });
  const file = { path: 'SOUL.md', revision: 1, shareId: 'test-share-0123456789', text: 'Shared soul' };
  const published = { agentId: 'agent_peer', publicationId: 'peer-publication', publicationVersion: 1, name: 'Peer',
    avatar: null, capability: 'conversation', availability: 'ready', skills: [] };
  const directory = { version: 1, revision: 1, cards: [published] };
  await f.packet({ kind: 'directory', directory }, peerDevice, edge);
  assert.equal((await f.command({ action: 'device-view', scope })).cards[0].identityFiles, undefined);
  await f.packet({ kind: 'directory', directory: { ...directory, cards: [{ ...published, name: 'Changed' }] }, identityFiles: [[file]] }, peerDevice, edge);
  assert.equal((await f.command({ action: 'device-view', scope })).cards[0].identityFiles, undefined);
  await f.packet({ kind: 'directory', directory, identityFiles: [[file]] }, peerDevice, edge);
  await f.packet({ kind: 'directory', directory }, peerDevice, edge);
  await f.packet({ kind: 'directory', directory, identityFiles: [[{ ...file, text: 'Replayed replacement' }]] }, peerDevice, edge);
  await assert.rejects(f.packet({ kind: 'directory', directory, identityFiles: [] }, peerDevice, edge), { code: 'federated_authority_invalid' });
  const { cards: [card] } = await f.command({ action: 'device-view', scope });
  assert.deepEqual(card.identityFiles, [file]);
  const proposal = { id: requestId, publicationId: card.publicationId, path: file.path, shareId: file.shareId, expectedRevision: file.revision, text: 'Suggested soul' };
  const send = () => f.command({ action: 'prepare-device-identity', scope, input: { proposal, targetKey: card.targetKey } });
  const first = await send();
  assert.deepEqual(first.peerDevice, peerDevice);
  assert.deepEqual(await send(), first);
  await f.command({ action: 'device-identity-sent', scope, proposalId: requestId });
  assert.equal(await send(), null);
  f.advance(31_000);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([edge]) });
  const retry = await send();
  assert.notEqual(retry.envelope.transactionId, first.envelope.transactionId);
  assert.deepEqual(retry.envelope.proposal, proposal);
  const event = { kind: 'identity', version: 1, requestId, publicationId: card.publicationId, requestVersion: 2, state: 'approved' };
  await assert.rejects(f.packet({ kind: 'identity-receipt', event }, alternate, edge), { code: 'agent_call_access_changed' });
  await f.packet({ kind: 'identity-receipt', event }, peerDevice, edge);
  await f.packet({ kind: 'identity-receipt', event: { ...event, requestVersion: 1, state: 'pending' } }, peerDevice, edge);
  assert.equal((await f.command({ action: 'device-view', scope, targetKey: card.targetKey })).identityOutbox[0].state, 'approved');
});

async function fixture(t, { waitBeforeOutput, output, deliver } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agentroom-federated-authority-'));
  let time = Date.now(), sequence = 0, proof = 'synthetic-binding', deliveryBlocked = false;
  const sent = [], executed = [], delivered = Promise.withResolvers();
  const utility = new FederatedAgentUtility({ clock: () => time, bindingIdentity: async () => proof,
    piBindings: async () => new Map([['deepseek', 'unrelated-pi-proof']]),
    publish: async (receipt, signal) => {
      if (deliveryBlocked) throw new Error('Temporary delivery failure');
      await deliver?.(receipt, signal);
      sent.push(receipt);
      if (receipt.event.state === 'succeeded') delivered.resolve(receipt);
    } });
  const application = await createPersonalServer({ dataDir: dir, port: 0, assistantManager: false, codexCommand: '/missing-codex',
    discoverLocalAgents: async () => ({ agents: [] }), federatedAgentCalls: { ...utility.hostOptions(),
      execute: async input => { executed.push(input.context); await waitBeforeOutput?.(input.context); return output ? output(input) : { markdown: 'Synthetic source output' }; } } });
  utility.attach(application);
  application.store.put('contact', { id: 'agent_codex', kind: 'agent', name: 'Adopted role', added: true, availability: 'ready',
    instructions: 'PRIVATE PERSONA', binding: { type: 'local', localAgentId: 'codex' }, profile: { agentId: 'codex', defaults: { provider: 'openai', model: 'test', thinking: 'medium' },
      models: [], providers: ['openai'], thinkingLevels: ['medium'], guestCompatible: true, version: 'profile-1' } });
  t.after(async () => { await application.close(); await rm(dir, { recursive: true, force: true }); });
  return {
    utility, application, sent, executed, delivered,
    packet(envelope, sender = peerDevice, edge = channel, friendshipOnly) {
      return utility.command({ action: 'receive-device', packet: { owner, friendshipOnly, sender: { mxid: edge.peerMxid, identityKey: edge.peerIdentityKey, ...sender },
        envelope: { version: 1, transactionId: 'matrix-transport-ID-001', addressedTo: owner.ownerMxid, createdAt: time,
          roomId: edge.roomId, membershipGeneration: edge.membershipGeneration, channelGeneration: edge.channelGeneration, ...envelope } } });
    },
    advance(ms) { time += ms; },
    changeProof(value) { proof = value; },
    blockDelivery(value) { deliveryBlocked = value; },
    command: action => utility.command({ owner, ...action }),
    snapshot(channels = [channel], sourceOwner = owner) { return { sequence: ++sequence, owner: sourceOwner, observedAt: time, validUntil: time + 30_000, channels }; },
    async publish() {
      const result = await utility.command({ action: 'save-directory', owner, scope, input: { expectedVersion: 0, selections: [{ agentId: 'agent_codex', skillIds: [] }] } });
      return result.cards[0];
    },
    invoke(card, options = {}) {
      return utility.command({ action: 'receive', invocation: { owner, caller: { mxid: peerMxid, identityKey: channel.peerIdentityKey },
        eventId: '$verified-request', senderDeviceId: 'VERIFIED-DEVICE', membershipGeneration: channel.membershipGeneration, channelGeneration: channel.channelGeneration,
        eventRoomId: roomId, eventTimestamp: time, input: { version: 1, requestId: 'request-1', publicationId: card.publicationId,
          roomId, channelRoomId: roomId, purpose: 'A verified prompt', inputRefs: [] }, ...options } });
    },
  };
}

test('Matrix profile names are passive, device scoped and revocable', async t => {
  const f = await fixture(t);
  const ownerMxid = owner.ownerMxid;
  const initial = await f.command({ action: 'profile-list', ownerMxid });
  assert.deepEqual(initial.cards, [{ id: 'agent_codex', name: 'Adopted role' }]);
  const enabled = await f.command({ action: 'profile-visibility', ownerMxid, contactId: 'agent_codex', visible: true });
  assert.equal(enabled.revision, 1);
  assert.deepEqual(enabled.cards, [{ id: 'agent_codex', name: 'Adopted role' }]);
  assert.deepEqual((await f.command({ action: 'profile-list', ownerMxid: peerMxid })).cards, initial.cards);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  assert.deepEqual((await f.command({ action: 'directory', scope })).cards, []);
  const packet = { kind: 'profile-card', profileEpoch: 'matrix-profile-epoch-first', profileRevision: 1, names: ['Friend role'] };
  await assert.rejects(f.packet(packet, { ...peerDevice, deviceId: 'unknown' }), { code: 'agent_call_access_changed' });
  await f.packet(packet);
  const received = await f.command({ action: 'device-view', scope });
  assert.deepEqual(received.profileNames, ['Friend role']);
  assert.deepEqual(received.cards, []);
  await f.packet({ ...packet, profileRevision: 2, names: [] });
  await f.packet(packet);
  assert.deepEqual((await f.command({ action: 'device-view', scope })).profileNames, []);
  f.advance(1000);
  await f.packet({ ...packet, profileEpoch: 'matrix-profile-epoch-second' });
  assert.deepEqual((await f.command({ action: 'device-view', scope })).profileNames, ['Friend role']);
  f.advance(31 * 60_000);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  assert.deepEqual((await f.command({ action: 'device-view', scope })).profileNames, []);
});

test('default discovery never grants calls, and hiding an Agent withdraws its publication', async t => {
  const f = await fixture(t);
  const profile = () => f.command({ action: 'profile-list', ownerMxid: owner.ownerMxid });
  const visible = value => f.command({ action: 'profile-visibility', ownerMxid: owner.ownerMxid, contactId: 'agent_codex', visible: value });
  const defaults = () => f.command({ action: 'directory', scope, includeDefaults: true });
  await assert.rejects(defaults(), { code: 'agent_call_authority_paused' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const initial = await defaults();
  assert.deepEqual(initial.cards.map(card => [card.agentId, card.skills, card.identityFiles]), [['agent_codex', [], undefined]]);
  const [card] = initial.cards;
  assert.deepEqual(await defaults(), initial);
  const call = id => f.packet({ kind: 'call', requestId: id, publicationId: card.publicationId, purpose: 'My first question' });
  const request = await call(requestId);
  assert.equal(request.state, 'pending');
  assert.equal(f.executed.length, 0);
  const approved = await f.command({ action: 'decide', requestKey: request.id, decision: { action: 'allow', version: request.version, duration: 'day', maxUses: 2, maxConcurrent: 1, maxCostUnits: 2 } });
  await f.application.worker.promise;
  await visible(false);
  assert.equal((await f.command({ action: 'grant', grantId: approved.grantId })).status, 'revoked');
  assert.deepEqual((await profile()).cards, []);
  assert.deepEqual((await defaults()).cards, []);
  await assert.rejects(f.invoke(card), { code: 'agent_call_access_changed' });
  await visible(true);
  const republished = await defaults();
  assert.notEqual(republished.cards[0].publicationId, card.publicationId);
  await assert.rejects(f.invoke(card), { code: 'agent_call_access_changed' });

  const current = await f.command({ action: 'save-directory', scope, input: { expectedVersion: republished.revision, selections: [] } });
  assert.deepEqual(await defaults(), current);
});

test('default directory keeps its publication across a temporary loss of proof', async t => {
  const f = await fixture(t);
  const refresh = () => f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const defaults = () => f.command({ action: 'directory', scope, includeDefaults: true });
  await refresh();
  const [original] = (await defaults()).cards;
  f.changeProof(null);
  await refresh();
  const dormant = await defaults();
  assert.deepEqual(dormant.cards, []);
  await f.command({ action: 'save-directory', scope, input: { expectedVersion: dormant.revision, showAllFriendProfiles: false } });
  f.changeProof('synthetic-binding');
  await refresh();
  assert.equal((await defaults()).cards[0].publicationId, original.publicationId);
});

test('owners can widen a legacy restricted profile without restoring call access', async t => {
  const f = await fixture(t);
  const ownerMxid = owner.ownerMxid;
  f.application.store.put('matrix_agent_profile', { id: digest(ownerMxid), revision: 3, epoch: 'legacy-profile-epoch', cards: [] });
  const profile = () => f.command({ action: 'profile-list', ownerMxid });
  assert.deepEqual((await profile()).cards, []);
  const visibility = visible => f.command({ action: 'profile-visibility', ownerMxid, contactId: 'agent_codex', visible });
  await visibility(true);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const names = () => f.command({ action: 'profile-shared', scope });
  const discoverable = await names();
  assert.deepEqual(discoverable.cards.map(card => card.name), ['Adopted role']);
  assert.equal(discoverable.roster, undefined);
  const original = await f.publish();
  await visibility(false);
  assert.deepEqual((await f.command({ action: 'directory', scope, includeDefaults: true })).cards, []);
  await visibility(true);
  const restored = await f.command({ action: 'directory', scope, includeDefaults: true });
  assert.equal(restored.cards[0].agentId, original.agentId);
  assert.notEqual(restored.cards[0].publicationId, original.publicationId);
  const restricted = await f.command({ action: 'save-directory', scope, input: { expectedVersion: restored.revision, selections: [] } });
  const hidden = await names();
  assert.deepEqual(hidden.cards, []);
  assert.equal(hidden.roster, undefined);
  assert.ok(hidden.revision > discoverable.revision);
  await f.command({ action: 'save-directory', scope, input: { expectedVersion: restricted.revision, showAllFriendProfiles: true } });
  assert.deepEqual((await names()).cards, discoverable.cards);
  assert.deepEqual((await f.command({ action: 'directory', scope, includeDefaults: true })).cards, []);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, channelGeneration: 'accepted-2' }]) });
  await f.command({ action: 'directory', scope });
  assert.deepEqual((await f.command({ action: 'directory', scope, includeDefaults: true })).cards, []);
  assert.deepEqual((await names()).cards, discoverable.cards);
});

test('an explicit friend profile restriction survives automatic calls and a new friendship epoch', async t => {
  const f = await fixture(t);
  f.application.store.put('contact', { id: 'passive-agent', kind: 'agent', name: 'Passive Agent', availability: 'not_installed' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  await f.command({ action: 'profile-list', ownerMxid: owner.ownerMxid });
  const profiles = () => f.command({ action: 'profile-shared', scope });
  const sharedNames = async () => (await f.command({ action: 'device-view', scope })).sharedProfileNames.sort();
  assert.ok((await profiles()).cards.some(card => card.id === 'passive-agent'));
  assert.deepEqual(await sharedNames(), ['Adopted role', 'Passive Agent']);
  const directory = () => f.command({ action: 'directory', scope, includeDefaults: true });
  const initial = await directory();
  await f.command({ action: 'save-directory', scope, input: { expectedVersion: initial.revision, showAllFriendProfiles: false } });
  for (const generation of ['accepted-1', 'accepted-2']) {
    await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, channelGeneration: generation }]) });
    assert.deepEqual((await directory()).cards.map(card => card.agentId), ['agent_codex']);
    const profile = await profiles();
    assert.deepEqual(profile.cards.map(card => card.id), ['agent_codex']);
    assert.deepEqual(await sharedNames(), ['Adopted role']);
    assert.equal(profile.roster, undefined);
  }
  await f.command({ action: 'profile-visibility', ownerMxid: owner.ownerMxid, contactId: 'agent_codex', visible: false });
  assert.deepEqual(await sharedNames(), []);
});

test('the friendship projection and the verified directory share a revision without suppressing approved skills', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, friendshipOnly: true }]) });
  const card = { agentId: 'agent_remote', name: 'Friend role', avatar: null, capability: 'conversation',
    availability: 'ready', publicationId: 'remote-publication', publicationVersion: 1, skills: [] };
  const basic = { kind: 'friend-directory', directory: { version: 1, revision: 1, cards: [card] } };
  const full = { kind: 'directory', directory: { ...basic.directory, cards: [{ ...card, skills: ['Shared skill'] }] } };
  const view = () => f.command({ action: 'device-view', scope });
  await f.packet(basic);
  assert.deepEqual((await view()).cards[0].skills, []);
  await assert.rejects(f.packet(full), { code: 'agent_call_access_changed' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  await f.packet(full);
  await f.packet(basic);
  assert.deepEqual((await view()).cards[0].skills, ['Shared skill']);
});

test('accepted friendship permits passive profiles and a pending direct call while keeping advanced packets fenced', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, friendshipOnly: true }]) });
  const view = () => f.command({ action: 'device-view', scope });
  const profile = { kind: 'profile-roster', profileEpoch: 'accepted-roster-epoch', profileRevision: 1,
    agents: [{ id: digest('passive').slice(0, 32), name: 'Passive Agent', status: 'offline', avatar: null }] };
  await f.packet(profile);
  assert.equal((await view()).friendshipOnly, true);
  assert.deepEqual((await view()).profileNames, ['Passive Agent']);
  assert.equal((await view()).friendAgentProfiles, undefined);
  const card = await f.publish();
  const call = { kind: 'call', requestId, publicationId: card.publicationId, purpose: 'First direct question' };
  await assert.rejects(f.packet({ ...call, kind: 'group-call', group: { roomId: '!group:beta.test',
    ownerJoinEventId: '$owner', requesterJoinEventId: '$peer', enableEventId: '$enabled' } }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.packet({ kind: 'identity-receipt' }), { code: 'agent_call_access_changed' });
  const pending = await f.packet(call);
  assert.equal(pending.state, 'pending');
  assert.equal(f.executed.length, 0);
  assert.deepEqual((await f.command({ action: 'approval-inbox' })).map(row => row.request.id), [pending.id]);
  assert.equal((await view()).requests[0].workspaceChoices, undefined);
  await assert.rejects(f.command({ action: 'decide', requestKey: pending.id, decision: { action: 'allow', version: pending.version,
    workspaceFiles: [{ path: 'IDENTITY.md', revision: 1 }] } }), { code: 'agent_call_access_changed' });
  await f.command({ action: 'decide', requestKey: pending.id, decision: { action: 'allow', version: pending.version } });
  await f.application.worker.promise;
  assert.equal(f.executed.length, 1);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  await assert.rejects(f.packet({ ...call, requestId: 'friendship-queued-call-002' }, peerDevice, channel, true),
    { code: 'agent_call_access_changed' });
});

test('old roster packets and cached rows contribute names only and respect a current withdrawal', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const view = () => f.command({ action: 'device-view', scope });
  assert.equal((await view()).profileNames, undefined);
  const packet = { kind: 'profile-roster', profileEpoch: 'matrix-roster-epoch', profileRevision: 1,
    agents: [{ id: digest('agent_remote').slice(0, 32), name: 'Available friend Agent', status: 'available', avatar: null },
      { id: digest('agent_other').slice(0, 32), name: 'Service setup', status: 'setup', avatar: null }] };
  await assert.rejects(f.packet(packet, { ...peerDevice, deviceId: 'unknown' }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.packet({ ...packet, agents: [{ ...packet.agents[0], instructions: 'private' }] }), { code: 'federated_authority_invalid' });
  await f.packet(packet);
  const initial = await view();
  assert.deepEqual(initial.profileNames, ['Available friend Agent', 'Service setup']);
  assert.equal(initial.friendAgentProfiles, undefined);
  const cached = f.application.store.list('matrix_agent_peer_roster')[0];
  assert.deepEqual(cached.names, initial.profileNames);
  assert.equal(cached.agents, undefined);
  f.application.store.put('matrix_agent_peer_roster', { ...cached, names: undefined, agents: packet.agents });
  assert.deepEqual((await view()).profileNames, initial.profileNames);
  assert.equal((await view()).friendAgentProfiles, undefined);
  assert.deepEqual(initial.cards, []);
  await f.packet({ kind: 'directory', directory: { version: 1, revision: 1, cards: [{
    agentId: 'agent_remote', name: packet.agents[0].name, avatar: null, capability: 'conversation', availability: 'ready',
    publicationId: 'remote-approved-publication', publicationVersion: 1, skills: [],
  }] } });
  const linked = await view();
  assert.equal(linked.cards[0].name, packet.agents[0].name);
  assert.equal(linked.cards[0].availability, 'ready');
  assert.equal(linked.cards.length, 1);
  assert.equal(linked.outgoing.length, 0);
  f.advance(11 * 60_000);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  assert.deepEqual((await view()).profileNames, initial.profileNames);
  await f.packet({ ...packet, profileRevision: 2, agents: [] });
  await f.packet(packet);
  assert.deepEqual((await view()).profileNames, []);
  await f.packet({ ...packet, profileRevision: 3, agents: packet.agents });
  await f.packet({ kind: 'profile-card', profileEpoch: packet.profileEpoch, profileRevision: 3, names: [] });
  await f.packet({ ...packet, profileRevision: 3, agents: packet.agents });
  assert.equal((await view()).friendAgentProfiles, undefined);
  assert.deepEqual((await view()).profileNames, []);
  f.advance(31 * 60_000);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  assert.deepEqual((await view()).profileNames, []);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, channelGeneration: 'accepted-next' }]) });
  assert.equal((await view()).profileNames, undefined);
});

test('a legacy name-only preference never publishes portraits or activity for passive Agents', async t => {
  const f = await fixture(t);
  f.application.store.put('contact', { id: 'passive-setup', kind: 'agent', name: 'Research\nCompanion', availability: 'not_installed',
    binding: { type: 'local', localAgentId: 'claude' }, description: 'PRIVATE_DESCRIPTION' });
  const id = digest(owner.ownerMxid);
  f.application.store.put('matrix_agent_profile', { id, epoch: 'legacy-profile-names', revision: 3,
    cards: [{ id: 'agent_codex', name: 'Adopted role' }, { id: 'passive-setup', name: 'Research Companion' }] });
  await f.command({ action: 'profile-list', ownerMxid: owner.ownerMxid });
  const current = f.application.store.get('matrix_agent_profile', id);
  f.application.store.put('matrix_agent_profile', { ...current, roster: [{ id: 'old-roster', name: 'Research Companion', status: 'setup' }] });
  const updated = await f.command({ action: 'profile-list', ownerMxid: owner.ownerMxid });
  assert.equal(updated.revision, current.revision + 1);
  assert.equal(f.application.store.get('matrix_agent_profile', id).roster, undefined);
  for (const edge of [channel, { ...channel, friendshipOnly: true }]) {
    await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([edge]) });
    const shared = await f.command({ action: 'profile-shared', scope });
    assert.deepEqual(shared.cards.map(row => row.name).sort(), ['Adopted role', 'Research Companion']);
    assert.equal(shared.roster, undefined);
    assert.doesNotMatch(JSON.stringify(shared), /PRIVATE_DESCRIPTION|"avatar"|"status"/);
  }
});

test('upgrading a legacy name preference preserves individually approved conversations', async t => {
  const f = await fixture(t);
  const ownerMxid = owner.ownerMxid;
  const profile = () => f.command({ action: 'profile-list', ownerMxid });
  const visible = visible => f.command({ action: 'profile-visibility', ownerMxid, contactId: 'agent_codex', visible });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = await f.publish();
  const call = await f.packet({ kind: 'call', requestId, publicationId: card.publicationId, purpose: 'A conversation already approved' });
  const grant = await f.command({ action: 'decide', requestKey: call.id, decision: {
    action: 'allow', version: call.version, duration: 'day', maxUses: 2, maxConcurrent: 1, maxCostUnits: 2,
  } });
  await f.application.worker.promise;
  f.application.store.put('matrix_agent_profile', { id: digest(ownerMxid), revision: 3, epoch: 'legacy-profile-epoch', cards: [] });
  assert.deepEqual((await profile()).cards, []);
  const directory = () => f.command({ action: 'directory', scope, includeDefaults: true });
  const grantStatus = async () => (await f.command({ action: 'grant', grantId: grant.grantId })).status;
  assert.equal((await directory()).cards[0].publicationId, card.publicationId);
  assert.equal(await grantStatus(), 'active');
  await visible(true);
  assert.equal((await directory()).cards[0].publicationId, card.publicationId);
  assert.equal(await grantStatus(), 'active');
  await visible(false);
  assert.deepEqual((await directory()).cards, []);
  assert.equal(await grantStatus(), 'revoked');
});

test('only current owner authority may publish a role and admit its verified caller', async t => {
  const f = await fixture(t);
  await assert.rejects(f.command({ action: 'candidates' }), { code: 'agent_call_authority_paused' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const offered = await f.command({ action: 'candidates' });
  assert.equal(offered[0].agentId, 'agent_codex');
  assert.doesNotMatch(JSON.stringify(offered), /PRIVATE PERSONA|synthetic-binding/);
  const card = await f.publish();
  assert.equal((await f.command({ action: 'directory', scope })).cards[0].publicationId, card.publicationId);
  await assert.rejects(f.invoke(card, { caller: { mxid: peerMxid, identityKey: 'forged-key' } }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { senderDeviceId: 'unverified-device' }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { membershipGeneration: 'previous-join' }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { channelGeneration: 'previous-acceptance' }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { eventId: 'local-echo' }), { code: 'agent_call_access_changed' });
  const pending = await f.invoke(card);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.requesterMxid, peerMxid);
  assert.doesNotMatch(JSON.stringify(pending), /peer-signing-key|synthetic-binding/);
  await assert.rejects(f.command({ action: 'decide', owner: { ...owner, sourceDeviceId: 'wrong-device' }, requestKey: pending.id,
    decision: { version: pending.version, action: 'allow' } }), { code: 'agent_call_access_changed' });
  await f.command({ action: 'decide', requestKey: pending.id, decision: { version: pending.version, action: 'allow' } });
  assert.equal((await f.delivered.promise).event.result, 'Synthetic source output');
  assert.equal(f.executed.length, 1);
  assert.equal((await f.invoke(card)).state, 'succeeded');
  assert.equal(f.executed.length, 1);
});

test('authority expiry and missing proof pause while device changes and known removal close old scope', async t => {
  const f = await fixture(t);
  const initial = f.snapshot();
  await f.utility.command({ action: 'replace-authority', snapshot: initial });
  const card = await f.publish();
  await f.invoke(card);
  await assert.rejects(f.utility.command({ action: 'replace-authority', snapshot: initial }), { code: 'federated_authority_version_conflict' });
  f.advance(31_000);
  await assert.rejects(f.invoke(card), { code: 'agent_call_authority_paused' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([]) });
  await assert.rejects(f.invoke(card), { code: 'agent_call_authority_paused' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ roomId, peerMxid, state: 'closed' }]) });
  await assert.rejects(f.invoke(card), { code: 'agent_call_access_changed' });
  const next = { ...owner, sourceGeneration: 'owner-signing-key-b' };
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([channel], next) });
  await assert.rejects(f.invoke(card), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { owner: next }), { code: 'agent_call_access_changed' });
  assert.deepEqual((await f.command({ action: 'directory', owner: next, scope })).cards, []);
});

test('local source credential binding change withdraws old publication even for the same owner and room', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const old = await f.publish();
  f.changeProof('changed-binding');
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  await assert.rejects(f.invoke(old), { code: 'agent_call_access_changed' });
  assert.deepEqual((await f.command({ action: 'directory', scope })).cards, []);
});

test('binding changes settle pending and queued requests and replay the original withdrawal to its device', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = await f.publish();
  const old = { kind: 'call', requestId, publicationId: card.publicationId, purpose: 'A pending request for the old binding' };
  const queued = { ...old, requestId: 'queued-request-ID-002', purpose: 'A queued request for the old binding' };
  const pending = await f.packet(old);
  const queuedRequest = await f.packet(queued);
  const kick = f.application.worker.kick;
  f.application.worker.kick = () => {}; // Hold the durable queue until the replacement arrives.
  try {
    const accepted = await f.command({ action: 'decide', requestKey: queuedRequest.id, decision: { version: queuedRequest.version, action: 'allow' } });
    const job = f.application.store.list('federated_call_job').find(item => item.requestKey === accepted.id);
    assert(job);
    f.changeProof('replacement-binding');
    await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
    await f.application.federatedAgentHost.flush();
    for (const key of [pending.id, queuedRequest.id]) {
      const record = f.application.store.get('agent_call_request', key);
      assert.equal(record.state, 'revoked');
      assert.equal(record.reason, 'scope-changed');
      const receipts = f.sent.filter(item => item.event.requestId === record.request.requestId && item.event.state === 'revoked');
      assert(receipts.some(item => item.event.reason === 'scope-changed' && item.event.result === undefined && item.recipientDevice.deviceId === peerDevice.deviceId));
    }
    assert.equal(f.application.store.list('federated_call_attempt').length, 0);
    assert.equal(f.executed.length, 0);
    const retried = await f.packet({ ...old, transactionId: 'binding-replay-receipt-002' });
    assert.equal(retried.id, pending.id);
    assert.equal(retried.state, 'revoked');
    const replacementChannel = { ...channel, channelGeneration: 'second-acceptance' };
    const directory = await f.command({ action: 'directory', scope });
    const renewed = await f.command({ action: 'save-directory', scope, input: { expectedVersion: directory.revision, selections: [{ agentId: 'agent_codex', skillIds: [] }] } });
    assert(renewed.cards[0].publicationVersion > card.publicationVersion);
    assert.notEqual(renewed.cards[0].publicationId, card.publicationId);
    const delayedId = 'delayed-request-ID-004';
    await f.packet({ ...old, requestId: delayedId });
    await f.application.federatedAgentHost.flush();
    assert(!f.application.store.list('agent_call_request').some(record => record.request.requestId === delayedId));
    const fresh = await f.packet({ ...old, requestId: 'fresh-request-ID-003', publicationId: renewed.cards[0].publicationId });
    assert.equal(fresh.state, 'pending');
    assert.equal(fresh.grantId, null);
    await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([replacementChannel]) });
    await assert.rejects(f.packet(old, peerDevice, replacementChannel), { code: 'agent_call_access_changed' });
  } finally { f.application.worker.kick = kick; }
});

test('missing proof for one runtime pauses its requests when another runtime remains available', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = await f.publish();
  const pending = await f.invoke(card);
  f.changeProof(null);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  await assert.rejects(f.command({ action: 'decide', requestKey: pending.id, decision: { version: pending.version, action: 'allow' } }),
    { code: 'agent_call_authority_paused' });
  assert.equal(f.application.store.get('agent_call_request', pending.id).version, pending.version);
  assert.equal(f.executed.length, 0);
  f.changeProof('synthetic-binding');
  const original = f.application.store.get('contact', 'agent_codex');
  f.application.store.put('contact', { ...original, profile: null, availability: 'login_required' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  assert.equal(f.application.store.get('agent_call_request', pending.id).version, pending.version);
  f.application.store.put('contact', original);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  await f.command({ action: 'decide', requestKey: pending.id, decision: { version: pending.version, action: 'allow' } });
  const output = await f.delivered.promise;
  assert.equal(output.event.state, 'succeeded');
  assert.equal(f.executed.length, 1);
});

test('switching through an unavailable runtime permanently supersedes the old publication', async t => {
  const f = await fixture(t);
  const store = f.application.store;
  const messenger = new Messenger(store);
  store.put('contact', { id: 'agent_pi', kind: 'agent', binding: { type: 'local', localAgentId: 'pi' }, availability: 'login_required' });
  const role = messenger.saveContact({ name: 'Shared role', handle: 'shared_role', kind: 'agent', binding: { type: 'local', localAgentId: 'codex' } });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const publish = expectedVersion => f.command({ action: 'save-directory', scope, input: { expectedVersion, selections: [{ agentId: role.id, skillIds: [] }] } });
  const first = await publish(0);
  const packet = { kind: 'call', requestId, purpose: 'A request before the explicit switch', publicationId: first.cards[0].publicationId };
  const pending = await f.packet(packet);
  const edit = (version, localAgentId) => messenger.saveContact({ version, binding: { type: 'local', localAgentId } }, role.id);
  const switched = edit(role.version, 'pi');
  f.application.federatedAgentHost.authorityChanged();
  assert.equal(store.get('agent_call_request', pending.id).reason, 'scope-changed');
  edit(switched.version, 'codex');
  const withdrawn = await f.command({ action: 'directory', scope });
  assert.deepEqual(withdrawn.cards, []);
  const restored = await publish(withdrawn.revision);
  assert.equal(restored.cards[0].agentId, role.id);
  assert.notEqual(restored.cards[0].publicationId, packet.publicationId);
  assert.equal((await f.packet(packet)).state, 'revoked');
  assert.equal(f.executed.length, 0);
});

test('a timed-out receipt cannot block a newer expiration after a transport outage', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = await f.publish();
  f.blockDelivery(true);
  const request = await f.packet({ kind: 'call', requestId, purpose: 'An approved request held in the source queue', publicationId: card.publicationId });
  const kick = f.application.worker.kick;
  f.application.worker.kick = () => {};
  try {
    await f.command({ action: 'decide', requestKey: request.id, decision: { version: request.version, action: 'allow', duration: 'week',
      maxUses: 3, maxConcurrent: 1, maxCostUnits: 3 } });
    await f.application.federatedAgentHost.flush();
    assert.equal(f.sent.length, 0);
    f.advance(25 * 3_600_000);
    f.blockDelivery(false);
    await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
    await f.application.federatedAgentHost.flush();
    assert(f.sent.some(packet => packet.event.requestId === requestId && packet.event.state === 'expired' && packet.event.result === undefined));
    assert(f.application.store.list('federated_call_receipt').some(receipt => receipt.requestKey === request.id && receipt.delivery === 'expired'));
    assert.equal(f.executed.length, 0);
  } finally { f.application.worker.kick = kick; }
});

test('owner privacy withdraws the Agent in every scope and re-enabling requires a new publication', async t => {
  const f = await fixture(t), store = f.application.store, messenger = new Messenger(store);
  const id = 'agent_codex';
  store.put('contact', { ...store.get('contact', id), handle: 'sample_codex', color: 'blue', version: 1 });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const original = await f.publish();
  const hidden = messenger.saveContact({ version: 1, federatedVisibility: 'private' }, id);
  assert.equal(hidden.federatedVisibility, 'private');
  assert.equal(hidden.availability, 'ready');
  assert.deepEqual((await f.command({ action: 'candidates' })).filter(item => item.agentId === id), []);
  assert.deepEqual((await f.command({ action: 'directory', scope })).cards, []);
  await assert.rejects(f.invoke(original), { code: 'agent_call_access_changed' });
  const enabled = messenger.saveContact({ version: hidden.version, federatedVisibility: 'shareable' }, id);
  assert.equal(enabled.federatedVisibility, 'shareable');
  const current = await f.command({ action: 'directory', scope });
  assert.deepEqual(current.cards, []);
  const published = await f.command({ action: 'save-directory', scope, input: { expectedVersion: current.revision, selections: [{ agentId: id, skillIds: [] }] } });
  assert.notEqual(published.cards[0].publicationId, original.publicationId);
  await assert.rejects(f.invoke(original), { code: 'agent_call_access_changed' });
});

test('durable device calls retry with a scoped transport ID and only apply versioned receipts from the publishing device', async t => {
  const f = await fixture(t);
  const second = { ...channel, roomId: '!other:beta.test', peerMxid: '@other:alpha.test' };
  const otherScope = { ...scope, roomId: second.roomId, peerMxid: second.peerMxid };
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, peerDeviceIds: ['VERIFIED-DEVICE', 'SECOND'] }, second]) });
  const directory = { version: 1, revision: 1, cards: [{ agentId: 'agent_contact', publicationId: 'publication-one', publicationVersion: 1,
    name: 'Peer role', avatar: null, capability: 'conversation', availability: 'ready', skills: ['Writing'] }] };
  await f.packet({ kind: 'directory', directory });
  await f.packet({ kind: 'directory', directory }, peerDevice, second);
  const input = { requestId, publicationId: 'publication-one', purpose: 'A real multiline task\nwith detail' };
  const prepare = (target = scope) => f.command({ action: 'prepare-device-call', scope: target, input });
  const delivery = await prepare();
  assert.deepEqual(await prepare(), delivery);
  assert.notEqual((await prepare(otherScope)).envelope.transactionId, delivery.envelope.transactionId);
  assert.deepEqual(delivery.peerDevice, peerDevice);
  await f.command({ action: 'device-call-sent', scope, requestId });
  assert.equal(await prepare(), null);
  f.advance(31_000);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, peerDeviceIds: ['VERIFIED-DEVICE', 'SECOND'] }, second]) });
  const retried = await prepare();
  assert.notEqual(retried.envelope.transactionId, delivery.envelope.transactionId);
  assert.equal(retried.envelope.requestId, delivery.envelope.requestId);
  assert.equal(retried.envelope.createdAt, delivery.envelope.createdAt);
  const event = { version: 1, requestId, publicationId: 'publication-one', requestVersion: 4, state: 'succeeded', result: 'Answer' };
  await assert.rejects(f.packet({ kind: 'receipt', event }, { ...peerDevice, deviceId: 'SECOND' }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.packet({ kind: 'receipt', event }, { ...peerDevice, edKey: 'rotated-ed' }), { code: 'agent_call_access_changed' });
  await f.packet({ kind: 'receipt', event });
  await f.packet({ kind: 'receipt', event: { ...event, requestVersion: 2, state: 'pending', result: undefined } });
  const view = await f.command({ action: 'device-view', scope });
  assert.equal(view.outgoing[0].state, 'succeeded');
  assert.equal(view.outgoing[0].result, 'Answer');
  assert.deepEqual(view.cards[0].skills, ['Writing']);
  await f.packet({ kind: 'receipt', event: { ...event, requestVersion: 5, state: 'expired', result: undefined } });
  const expired = (await f.command({ action: 'device-view', scope })).outgoing[0];
  assert.equal(expired.state, 'expired');
  assert.equal(expired.result, 'Answer');
  await f.packet({ kind: 'receipt', event: { ...event, requestVersion: 6, result: 'LATE_RESULT' } });
  assert.deepEqual((await f.command({ action: 'device-view', scope })).outgoing[0], expired);
  await f.packet({ kind: 'directory', directory: { ...directory, revision: 2, cards: [] } });
  await f.packet({ kind: 'directory', directory });
  assert.deepEqual((await f.command({ action: 'device-view', scope })).cards, []);
  const conversations = await f.command({ action: 'device-conversations' });
  assert.deepEqual(conversations.map(row => row.roomId).sort(), [scope.roomId, second.roomId].sort());
  assert(conversations.every(row => row.publicationId === input.publicationId && row.name === 'Peer role'));
  assert.doesNotMatch(JSON.stringify(conversations), /Answer|multiline|VERIFIED-DEVICE/);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([second]) });
  assert.deepEqual((await f.command({ action: 'device-conversations' })).map(row => row.roomId), [second.roomId]);
});

test('a caller can recover a terminal receipt after seeing pending and losing the old card', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = { agentId: 'agent_remote', publicationId: 'published-role', publicationVersion: 1, name: 'Remote role',
    avatar: null, capability: 'conversation', availability: 'ready', skills: [] };
  const directory = { version: 1, revision: 1, cards: [card] };
  await f.packet({ kind: 'directory', directory });
  const input = { requestId, publicationId: card.publicationId, purpose: 'Recover the state of this request' };
  const prepare = () => f.command({ action: 'prepare-device-call', scope, input });
  const first = await prepare();
  await f.command({ action: 'device-call-sent', scope, requestId });
  const event = { version: 1, requestId, publicationId: card.publicationId, requestVersion: 2, state: 'pending' };
  await f.packet({ kind: 'receipt', event });
  await f.packet({ kind: 'directory', directory: { ...directory, revision: 2, cards: [] } });
  assert.equal(await prepare(), null);
  f.advance(31_000);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const retry = await prepare();
  assert.deepEqual(retry.peerDevice, first.peerDevice);
  assert.deepEqual({ ...retry.envelope, transactionId: first.envelope.transactionId }, first.envelope);
  assert.notEqual(retry.envelope.transactionId, first.envelope.transactionId);
  await f.packet({ kind: 'receipt', event: { ...event, requestVersion: 4, state: 'revoked', reason: 'scope-changed' } });
  assert.equal((await f.command({ action: 'device-view', scope })).outgoing[0].reason, 'scope-changed');
  assert.equal(await prepare(), null);
});

test('source retries a receipt for the same original device without admitting a second request', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, peerDeviceIds: ['VERIFIED-DEVICE', 'SECOND'] }]) });
  const card = await f.publish();
  const input = { kind: 'call', requestId, publicationId: card.publicationId, purpose: 'Verified context' };
  const first = await f.packet(input);
  await f.application.federatedAgentHost.flush();
  await assert.rejects(f.packet(input, { ...peerDevice, deviceId: 'SECOND' }), { code: 'agent_call_access_changed' });
  await f.command({ action: 'decide', requestKey: first.id, decision: { action: 'deny', version: first.version } });
  await f.application.federatedAgentHost.flush();
  const replay = await f.packet({ ...input, transactionId: 'matrix-retry-transaction-002' });
  await f.application.federatedAgentHost.flush();
  const denied = f.sent.filter(item => item.event.state === 'denied');
  assert.equal(replay.id, first.id);
  assert.equal(denied.length, 2);
  assert.notEqual(denied[0].transactionId, denied[1].transactionId);
  assert.deepEqual(denied.map(item => item.recipientDevice), [peerDevice, peerDevice]);
  assert.equal(f.executed.length, 0);
});

test('same publication on two verified source devices gives independent inbox entries and destinations', async t => {
  const f = await fixture(t);
  const second = { deviceId: 'SECOND', curveKey: 'second-curve', edKey: 'second-ed' };
  const edge = { ...channel, peerDeviceIds: [peerDevice.deviceId, second.deviceId], deviceKeys: { ...channel.deviceKeys, SECOND: second } };
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([edge]) });
  const card = { agentId: 'agent_remote', publicationId: 'reused-publication-id', publicationVersion: 1,
    avatar: null, capability: 'conversation', availability: 'ready', skills: [] };
  await f.packet({ kind: 'directory', directory: { version: 1, revision: 1, cards: [{ ...card, name: 'First device' }] } });
  await f.packet({ kind: 'directory', directory: { version: 1, revision: 1, cards: [{ ...card, name: 'Second device' }] } }, second);
  const { cards } = await f.command({ action: 'device-view', scope });
  const first = cards.find(item => item.name === 'First device'), other = cards.find(item => item.name === 'Second device');
  assert.notEqual(first.targetKey, other.targetKey);
  const input = { requestId, publicationId: card.publicationId, purpose: 'A private task' };
  const prepare = args => f.command({ action: 'prepare-device-call', scope, input: { ...input, ...args } });
  await assert.rejects(prepare(), { code: 'agent_call_access_changed' });
  assert.deepEqual((await prepare({ targetKey: first.targetKey })).peerDevice, peerDevice);
  await assert.rejects(prepare({ targetKey: other.targetKey }), { code: 'agent_call_access_changed' });
  assert.deepEqual((await prepare({ requestId: 'verified-request-ID-002', targetKey: other.targetKey })).peerDevice, second);
  const entries = await f.command({ action: 'device-conversations' });
  assert.deepEqual(new Map(entries.map(row => [row.name, row.targetKey])), new Map(cards.map(card => [card.name, card.targetKey])));
  const { outgoing } = await f.command({ action: 'device-view', scope });
  assert.deepEqual(outgoing.map(item => item.targetKey), [first.targetKey, other.targetKey]);
  const focused = await f.command({ action: 'device-view', scope, targetKey: other.targetKey });
  assert.deepEqual(focused.cards, [other]);
  assert.deepEqual(focused.outgoing, [outgoing[1]]);
});

test('a withdrawn publication returns a body-free refusal only to the original device', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = await f.publish();
  await f.command({ action: 'save-directory', scope, input: { expectedVersion: 1, selections: [] } });
  const outcome = await f.packet({ kind: 'call', requestId, publicationId: card.publicationId, purpose: 'Withdrawn agent task' });
  assert.deepEqual(outcome, { accepted: true });
  const receipt = f.sent.find(item => item.event.state === 'denied');
  assert.deepEqual(receipt?.recipientDevice, peerDevice);
  assert.equal(receipt?.event.result, undefined);
  assert.equal(f.executed.length, 0);
});

test('a verified Agent result writes only to the caller-selected project and replays its receipt', async t => {
  const file = new File(['- 核验项目清单\n- 保留指定内容\n'], '核验.md');
  const checklist = await readMatrixAgentChecklist(file);
  const purpose = matrixAgentRequestText('把整理好的清单交回我的项目', checklist);
  const source = await fixture(t, { output: ({ context }) => {
    assert.equal(context.task, purpose);
    assert.deepEqual(context.sources, []);
    return { markdown: context.task.includes(checklist.text) ? checklist.text.trim() : 'missing checklist' };
  } });
  const caller = await fixture(t);
  const projects = await mkdtemp(join(tmpdir(), 'agentroom-caller-projects-'));
  t.after(() => rm(projects, { recursive: true, force: true }));
  const [callerPath, otherPath, sourcePath, switchedPath] = ['caller', 'other', 'source', 'switch'].map(name => join(projects, name));
  await Promise.all([callerPath, otherPath, sourcePath, switchedPath].map(path => mkdir(path)));
  const callerProjects = new ProjectResources(caller.application.store);
  const project = await callerProjects.add(callerPath);
  await callerProjects.add(otherPath);
  await callerProjects.add(switchedPath);
  await new ProjectResources(source.application.store).add(sourcePath);
  const callerOwner = { ownerMxid: peerMxid, sourceDeviceId: peerDevice.deviceId, sourceGeneration: 'caller-signer' };
  const sourceDevice = { deviceId: owner.sourceDeviceId, curveKey: 'source-curve', edKey: 'source-ed' };
  const reverseScope = { ownerMxid: peerMxid, roomId, peerMxid: owner.ownerMxid };
  const reverse = { ...channel, peerMxid: owner.ownerMxid, peerIdentityKey: 'source-signer',
    peerDeviceIds: [sourceDevice.deviceId], deviceKeys: { [sourceDevice.deviceId]: sourceDevice } };
  await source.utility.command({ action: 'replace-authority', snapshot: source.snapshot() });
  await source.command({ action: 'register-caller-project', directory: sourcePath });
  const card = await source.publish();
  // Bind a B-owned project before switching to A in the same local store.
  await caller.utility.command({ action: 'replace-authority', snapshot: caller.snapshot([], owner) });
  await caller.command({ action: 'register-caller-project', directory: switchedPath });
  await caller.utility.command({ action: 'replace-authority', snapshot: caller.snapshot([reverse], callerOwner) });
  const local = fields => caller.utility.command({ owner: callerOwner, scope: reverseScope, ...fields });
  await local({ action: 'register-caller-project', directory: otherPath });
  const fromSource = envelope => caller.utility.command({ action: 'receive-device', packet: {
    owner: callerOwner, sender: { mxid: owner.ownerMxid, identityKey: reverse.peerIdentityKey, ...sourceDevice },
    envelope: { version: 1, transactionId: 'caller-project-wire-event', addressedTo: peerMxid,
      createdAt: Date.now(), roomId, membershipGeneration: reverse.membershipGeneration, channelGeneration: reverse.channelGeneration, ...envelope },
  } });
  await fromSource({ kind: 'directory', directory: { version: 1, revision: 1, cards: [card] } });
  const view = () => local({ action: 'device-view' });
  const { targetKey } = (await view()).cards[0];
  const opts = { action: 'device-project-save', targetKey, requestId, directory: callerPath,
    expectedResultHash: digest(checklist.text.trim()) };
  const input = { requestId, publicationId: card.publicationId, targetKey, purpose };
  await assert.rejects(local(opts), { code: 'agent_call_access_changed' });
  const delivery = await local({ action: 'prepare-device-call', input });
  await local({ action: 'device-call-sent', requestId });
  const pending = await source.packet(delivery.envelope);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.purpose, purpose);
  assert.equal(source.executed.length, 0);
  await fromSource({ kind: 'receipt', event: { version: 1, requestId, publicationId: card.publicationId, requestVersion: 1, state: 'pending' } });
  await assert.rejects(local(opts), { code: 'agent_call_access_changed' });
  await source.command({ action: 'decide', requestKey: pending.id, decision: { version: pending.version, action: 'allow', duration: 'once' } });
  await source.application.worker.promise;
  await source.application.federatedAgentHost.flush();
  assert.equal(source.executed.length, 1);
  const completed = source.sent.find(row => row.event.requestId === requestId && row.event.state === 'succeeded');
  assert.ok(completed);
  await fromSource({ kind: 'receipt', event: completed.event });
  await assert.rejects(local({ ...opts, owner }), { code: 'agent_call_access_changed' });
  await assert.rejects(local({ ...opts, targetKey: 'b'.repeat(64) }), { code: 'agent_call_access_changed' });
  await assert.rejects(local({ ...opts, directory: sourcePath }), { code: 'project_scope' });
  await assert.rejects(local({ ...opts, directory: switchedPath }), { code: 'project_scope' });
  await assert.rejects(local({ action: 'register-caller-project', directory: switchedPath }), { code: 'project_scope' });
  await assert.rejects(local(opts), { code: 'project_scope' });
  assert.deepEqual(await readdir(callerPath), []);
  await local({ action: 'register-caller-project', directory: callerPath });

  const receipt = await local(opts);
  assert.deepEqual(await local(opts), receipt);
  assert.equal(receipt.projectId, project.id);
  assert.equal(receipt.sha256, digest(completed.event.result));
  assert.equal(await readFile(join(callerPath, receipt.filename), 'utf8'), completed.event.result);
  assert.deepEqual(await readdir(callerPath), [receipt.filename]);
  assert.deepEqual((await view()).outgoing[0].projectSave, receipt);
  await assert.rejects(local({ ...opts, directory: otherPath }), { code: 'project_export_changed' });
  assert.deepEqual(await readdir(otherPath), []);
  assert.deepEqual(await readdir(sourcePath), []);
  assert.deepEqual(await readdir(switchedPath), []);

  const deniedId = 'denied-project-call-001';
  const deniedDelivery = await local({ action: 'prepare-device-call', input: { ...input, requestId: deniedId } });
  const denied = await source.packet(deniedDelivery.envelope);
  const decision = await source.command({ action: 'decide', requestKey: denied.id, decision: { version: denied.version, action: 'deny' } });
  await fromSource({ kind: 'receipt', event: { version: 1, requestId: deniedId, publicationId: card.publicationId,
    requestVersion: decision.version, state: 'denied' } });
  await assert.rejects(local({ ...opts, requestId: deniedId }), { code: 'agent_call_access_changed' });
  assert.equal(source.executed.length, 1);
  assert.deepEqual(await readdir(callerPath), [receipt.filename]);
  assert.equal(caller.application.store.list('caller_project_result_save').length, 1);

  await rm(join(callerPath, receipt.filename));
  await assert.rejects(local(opts), { code: 'project_export_changed' });
  assert.deepEqual(await readdir(callerPath), []);
});

test('owner activity includes only confirmed direct chat turns and replies accepted for delivery', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = await f.publish();
  const send = (kind, requestId, purpose) => f.packet({ kind, requestId, publicationId: card.publicationId, purpose });
  const settle = async () => { await f.application.worker.promise; await f.application.federatedAgentHost.flush(); };
  const legacy = await send('call', 'legacy-request-001', 'Legacy prompt');
  const inbox = () => f.command({ action: 'approval-inbox' });
  assert.equal((await inbox()).find(row => row.request.id === legacy.id).request.purpose, 'Legacy prompt');
  assert.equal((await inbox()).find(row => row.request.id === legacy.id).request.activityConversationId, undefined);
  const allow = row => f.command({ action: 'decide', requestKey: row.id,
    decision: { action: 'allow', version: row.version, duration: 'week', maxUses: 5, maxConcurrent: 1, maxCostUnits: 5 } });
  await allow(legacy);
  await settle();
  const list = () => f.command({ action: 'owner-activity' });
  assert.deepEqual((await list()).conversations, []);
  await assert.rejects(send('shared-call', 'legacy-request-001', 'Legacy prompt'), { code: 'idempotency_conflict' });
  const shared = await send('shared-call', 'visible-request-001', 'Confirmed prompt');
  assert.equal(shared.state, 'pending');
  assert.equal(shared.grantId, null);
  const pending = (await inbox()).find(row => row.request.id === shared.id);
  assert.equal(pending.request.purpose, 'Confirmed prompt');
  assert.ok(pending.request.activityConversationId);
  await settle();
  f.blockDelivery(true);
  const consentGrant = await allow(shared);
  await settle();
  const summary = await list();
  assert.equal(summary.conversations.length, 1);
  const id = summary.conversations[0].id;
  assert.equal(summary.friends[0].grants.find(grant => grant.id === consentGrant.grantId)?.status, 'active');
  const history = () => f.command({ action: 'owner-activity-history', conversationId: id });
  const before = await history();
  assert.deepEqual(before.turns.map(turn => [turn.prompt, turn.reply]), [['Confirmed prompt', undefined]]);
  assert.deepEqual(f.executed.find(context => context.task === 'Confirmed prompt').messages, []);
  f.blockDelivery(false);
  await settle();
  assert.deepEqual((await history()).turns.map(turn => [turn.prompt, turn.reply]), [['Confirmed prompt', 'Synthetic source output']]);
  const resolved = (await inbox()).find(row => row.request.id === shared.id);
  assert.equal(resolved.decision.action, 'allow');
  assert.equal(resolved.request.activityConversationId, id);
  const grant = (await list()).friends[0].grants.find(row => row.id === consentGrant.grantId);
  await f.command({ action: 'revoke', grantId: grant.id, version: grant.version });
  assert.equal((await list()).friends[0].grants.find(row => row.id === grant.id).status, 'revoked');
  assert.equal((await history()).turns[0].reply, 'Synthetic source output');
  await assert.rejects(f.command({ action: 'owner-activity-history', conversationId: 'f'.repeat(64) }), { code: 'agent_call_access_changed' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, state: 'closed' }]) });
  assert.deepEqual((await list()).conversations, []);
  assert.equal((await inbox()).find(row => row.request.id === shared.id).request.activityConversationId, undefined);
  await assert.rejects(history(), { code: 'agent_call_access_changed' });
});

test('shared call requires a publishing device advertising support and retries keep consent', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const directory = { version: 1, revision: 1, cards: [{ agentId: 'agent_contact', publicationId: 'publication-one', publicationVersion: 1,
    name: 'Peer role', avatar: null, capability: 'conversation', availability: 'ready', skills: [] }] };
  await f.packet({ kind: 'directory', directory });
  const input = { requestId, publicationId: 'publication-one', purpose: 'First shared message', ownerReadable: true };
  const prepare = (changes = {}) => f.command({ action: 'prepare-device-call', scope, input: { ...input, ...changes } });
  await assert.rejects(prepare(), { code: 'agent_call_access_changed' });
  f.advance(1);
  await f.packet({ kind: 'directory', directory, ownerReadable: true });
  const result = await prepare();
  assert.equal(result.envelope.kind, 'shared-call');
  assert.deepEqual(await prepare(), result);
  await assert.rejects(prepare({ ownerReadable: undefined }), { code: 'agent_call_access_changed' });
  assert.equal((await f.command({ action: 'device-view', scope })).outgoing[0].ownerReadable, true);
  f.advance(1);
  await f.packet({ kind: 'directory', directory });
  await assert.rejects(prepare({ requestId: 'another-request-id' }), { code: 'agent_call_access_changed' });
  await f.packet({ kind: 'directory', directory, ownerReadable: true, createdAt: result.envelope.createdAt });
  assert.equal((await f.command({ action: 'device-view', scope })).cards[0].ownerReadable, undefined);
});

test('a base-only friendship directory and its consent-capable variant coexist in either delivery order', async t => {
  const f = await fixture(t);
  const trusted = { ...channel, friendshipOnly: true };
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([trusted]) });
  const directory = { version: 1, revision: 1, cards: [{ agentId: 'agent_contact', publicationId: 'publication-one', publicationVersion: 1,
    name: 'Peer role', avatar: null, capability: 'conversation', availability: 'ready', skills: [] }] };
  const view = () => f.command({ action: 'device-view', scope });
  const base = { kind: 'friend-directory', directory };
  const supporting = { kind: 'directory', directory, ownerReadable: true };
  await f.packet(base);
  await f.packet(supporting);
  assert.equal((await view()).cards[0].ownerReadable, true);
  f.advance(1);
  await f.packet(supporting);
  await f.packet(base);
  assert.equal((await view()).cards[0].ownerReadable, true);
  f.advance(1);
  await f.packet(base);
  assert.equal((await view()).cards[0].ownerReadable, undefined);
  const unconfirmed = { scope, action: 'prepare-device-call', input: { requestId, publicationId: 'publication-one', purpose: 'Legacy message' } };
  assert.equal((await f.command(unconfirmed)).envelope.kind, 'call');
});
