import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalStore } from './store.mjs';
import { MCPAccess } from './mcp-access.mjs';
import { Decisions } from './decisions.mjs';
import { connectionBinding } from './decisions.mjs';

const catalog = [{ name: 'read_trip', description: 'Read trip notes', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }, { name: 'write_trip', inputSchema: { type: 'object' } }];
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agentroom-mcp-access-'));
  const store = new PersonalStore(dir);
  store.put('contact', { id: 'planner', kind: 'agent', name: '规划师', binding: { type: 'local', localAgentId: 'codex' } });
  store.put('contact', { id: 'writer', kind: 'agent', name: '编辑', binding: { type: 'local', localAgentId: 'claude' } });
  store.put('connection', { id: 'trip', name: 'Trip tools', type: 'mcp', url: 'https://tools.example/mcp', protocolVersion: '2025-11-25', initializedAt: 'test' });
  const members = [{ contactId: 'self', membershipId: 'self-1' }, { contactId: 'planner', membershipId: 'planner-1' }, { contactId: 'writer', membershipId: 'writer-1' }];
  const run = { id: 'parent', mode: 'codex', status: 'running', localAgentId: 'codex', contactId: 'planner', contactSnapshot: { id: 'planner', name: '规划师' },
    messageId: 'message', participantSnapshot: members.map(m => ({ id: m.contactId })), participantMemberships: members,
    conversationSnapshot: { kind: 'group', version: 1 }, memoryIds: [], visibleAfterMessageId: null, artifactReads: [] };
  store.put('thread', { id: 'chat', kind: 'group', title: '旅行群', memberIds: members.map(m => m.contactId), members, messages: [{ id: 'message', role: 'user', text: '查看旅程', attachments: [], recipientIds: members.map(m => m.contactId) }], runs: [run], decisions: [], events: [], artifacts: [], memoryIds: [] });
  let discoveries = 0;
  const access = new MCPAccess(store, { discover: async connection => { discoveries++; return { tools: structuredClone(catalog), binding: connectionBinding(connection) }; }, validateAction: (args, tools) => {
    if (!tools.some(tool => tool.name === args.toolName) || (args.verification && !tools.some(tool => tool.name === args.verification.toolName))) throw new Error('unknown tool');
    return { toolName: args.toolName, arguments: args.arguments, ...(args.verification ? { verification: args.verification } : {}) };
  } });
  t.after(async () => { await access.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const enable = (overrides = {}) => access.save('trip', { version: store.get('mcp_access', 'trip')?.version || 0, enabled: true, contactIds: ['planner'], threadIds: ['chat'], toolNames: ['read_trip'], ...overrides });
  const context = { threadId: 'chat', runId: 'parent' };
  const search = () => access.search(context, { query: 'trip' });
  const request = async (callId = 'one', more = {}) => {
    const result = await access.search(context, { query: 'trip', connectionId: 'trip' }), tool = result.tools[0];
    return access.request(context, { connectionId: 'trip', toolName: 'read_trip', arguments: { id: 'synthetic' }, catalogFingerprint: tool.catalogFingerprint, ...more }, callId);
  };
  return { store, access, enable, context, search, request, discoveries: () => discoveries };
}

test('MCP discovery is disabled by default and filters both agent/chat/tool scopes', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.search()).tools, []); assert.equal(f.discoveries(), 0);
  f.enable();
  const result = await f.search();
  assert.deepEqual(result.tools.map(tool => tool.name), ['read_trip']);
  assert.ok(!JSON.stringify(result).includes('https://'));
  f.store.updateThread('chat', thread => { thread.runs.push({ ...thread.runs[0], id: 'other', contactId: 'writer', localAgentId: 'claude' }); });
  assert.deepEqual((await f.access.search({ threadId: 'chat', runId: 'other' }, {})).tools, []);
  assert.throws(() => f.enable({ version: 0 }), error => error.code === 'version_conflict');
});

test('a federation-only tool policy requires explicit Agent and tool names and stays separate from private chats', async t => {
  const f = await fixture(t);
  const actor = 'planner';
  f.enable();
  assert.equal(f.access.federatedPolicy('trip', actor), null);
  assert.throws(() => f.enable({ federatedContactIds: [actor], toolNames: [] }), { code: 'invalid_mcp_access' });
  assert.throws(() => f.enable({ federatedContactIds: ['nonexistent'] }), { code: 'invalid_mcp_access' });
  const saved = f.enable({ contactIds: [], threadIds: [], federatedContactIds: [actor], toolNames: ['read_trip'] });
  assert.equal(f.access.allowed('trip', 'chat', actor), null);
  assert.equal(f.access.federatedPolicy('trip', 'writer'), null);
  assert.deepEqual(f.access.federatedPolicy('trip', actor).toolNames, ['read_trip']);
  assert.deepEqual(f.access.read().connections[0].access.federatedContactIds, [actor]);
  f.access.saveAgent('trip', actor, { version: saved.version, action: 'revoke' });
  assert.equal(f.access.federatedPolicy('trip', actor), null);
});

test('public group runs cannot discover or request private MCP tools', async t => {
  const f = await fixture(t); f.enable();
  f.store.updateThread('chat', thread => { thread.runs[0].sharedGroup = { id: 'public' }; });
  await assert.rejects(() => f.search(), e => e.code === 'mcp_access_changed');
  assert.equal(f.discoveries(), 0);
  f.store.updateThread('chat', thread => { delete thread.runs[0].sharedGroup; });
  f.store.put('play_room', { id: 'public', threadId: 'chat', state: 'published' });
  await assert.rejects(() => f.search(), e => e.code === 'mcp_access_changed');
});

test('MCP child retains revocable chat-source dependencies through owner approval', async t => {
  const f = await fixture(t); f.enable();
  f.store.updateThread('chat', thread => { thread.runs[0].chatToolReads = [{ roomId: 'source', members: [{ contactId: 'planner' }] }]; });
  const child = await f.request();
  assert.deepEqual(f.store.require('thread', 'chat').runs.find(run => run.id === child.runId).chatToolReads, f.store.require('thread', 'chat').runs[0].chatToolReads);
  f.access.options.canPublish = (threadId, runId) => !f.store.require('thread', threadId).runs.find(run => run.id === runId).chatToolReads?.length;
  assert.throws(() => f.access.assertRequest(f.store.require('thread', 'chat'), f.store.require('thread', 'chat').runs.find(run => run.id === child.runId)), e => e.code === 'mcp_access_changed');
});

test('per-chat agent overrides change only that chat and cannot authorize an unrelated agent', async t => {
  const f = await fixture(t); f.enable();
  f.store.put('thread', { ...f.store.require('thread', 'chat'), id: 'other-chat' });
  f.enable({ threadIds: ['chat', 'other-chat'], threadContactIds: { chat: ['writer'] } });
  assert.equal(f.access.allowed('trip', 'chat', 'planner'), null);
  assert.ok(f.access.allowed('trip', 'chat', 'writer'));
  assert.ok(f.access.allowed('trip', 'other-chat', 'planner'));
  assert.equal(f.access.allowed('trip', 'other-chat', 'writer'), null);
  assert.throws(() => f.enable({ threadContactIds: { chat: ['missing'] } }), error => error.code === 'invalid_mcp_access');
});

test('quick chat attachment preserves other scopes, catalog fingerprints, and pending approvals', async t => {
  const f = await fixture(t);
  f.store.put('thread', { ...f.store.require('thread', 'chat'), id: 'new-chat' });
  f.store.put('thread', { ...f.store.require('thread', 'chat'), id: 'other-chat' });
  f.store.put('thread', { ...f.store.require('thread', 'chat'), id: 'shared-chat', sharedAgent: {} });
  const initial = f.enable({
    threadIds: ['chat', 'other-chat'], threadContactIds: { 'other-chat': ['writer'] }, federatedContactIds: ['planner'],
  });
  const child = await f.request('before-attachment');
  const previousCatalog = await f.search();
  const federatedVersion = f.access.federatedPolicy('trip', 'planner').scopeVersion;
  const sharedVersion = f.access.allowed('trip', 'shared-chat', 'planner').scopeVersion;
  const otherVersion = f.access.allowed('trip', 'other-chat', 'writer').scopeVersion;

  const input = { version: initial.version, contactIds: ['writer'], clientId: 'attach-writer', quickBinding: f.access.read().connections[0].quickBinding };
  const saved = f.access.attachThread('trip', 'new-chat', input);
  assert.equal(saved.version, initial.version + 1);
  assert.deepEqual(saved.contactIds, initial.contactIds);
  assert.deepEqual(saved.federatedContactIds, initial.federatedContactIds);
  assert.deepEqual(saved.toolNames, initial.toolNames);
  assert.deepEqual(saved.threadIds, ['chat', 'other-chat', 'new-chat']);
  assert.deepEqual(saved.threadContactIds, { 'other-chat': ['writer'], 'new-chat': ['writer'] });
  assert.equal(f.access.federatedPolicy('trip', 'planner').scopeVersion, federatedVersion);
  assert.equal(f.access.allowed('trip', 'shared-chat', 'planner').scopeVersion, sharedVersion);
  assert.equal(f.access.allowed('trip', 'shared-chat', 'writer'), null);
  assert.equal(f.access.allowed('trip', 'other-chat', 'writer').scopeVersion, otherVersion);
  assert.equal(f.access.allowed('trip', 'chat', 'writer'), null);
  assert.equal(f.access.allowed('trip', 'new-chat', 'planner'), null);
  assert.deepEqual(f.access.allowed('trip', 'new-chat', 'writer').toolNames, ['read_trip']);
  assert.deepEqual(f.access.read().connections[0].access, saved);

  const thread = f.store.require('thread', 'chat');
  assert.equal(f.access.assertRequest(thread, thread.runs.find(run => run.id === child.runId)), true);
  assert.deepEqual(await f.search(), previousCatalog);
  assert.deepEqual(f.access.attachThread('trip', 'new-chat', input), saved);
  assert.throws(() => f.access.attachThread('trip', 'new-chat', { ...input, contactIds: ['planner'] }), { code: 'idempotency_conflict' });
  assert.throws(() => f.access.attachThread('trip', 'new-chat', { ...input, clientId: 'stale-attach' }), { code: 'version_conflict' });
  assert.throws(() => f.access.attachThread('trip', 'chat', { ...input, version: saved.version, clientId: 'already-active' }), { code: 'mcp_chat_already_enabled' });
});

test('quick chat attachment enables fresh connections without restoring other disabled permissions', async t => {
  const f = await fixture(t);
  const { quickBinding } = f.access.read().connections[0];
  f.store.put('thread', { ...f.store.require('thread', 'chat'), id: 'other-chat' });
  for (const policy of [
    { threadIds: ['other-chat'], federatedContactIds: [] },
    { threadIds: [], federatedContactIds: ['planner'] },
  ]) {
    const disabled = f.enable({ enabled: false, ...policy });
    assert.throws(() => f.access.attachThread('trip', 'chat', { version: disabled.version, contactIds: ['planner'], quickBinding }), { code: 'mcp_chat_enable_has_other_scopes' });
    assert.equal(f.access.allowed('trip', 'other-chat', 'planner'), null);
    assert.equal(f.access.federatedPolicy('trip', 'planner'), null);
  }
  f.store.delete('mcp_access', 'trip');
  const saved = f.access.attachThread('trip', 'chat', { version: 0, contactIds: ['writer'], quickBinding });
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.contactIds, []);
  assert.deepEqual(saved.threadIds, ['chat']);
  assert.deepEqual(saved.threadContactIds, { chat: ['writer'] });
  assert.equal(f.access.allowed('trip', 'other-chat', 'writer'), null);
});

test('quick chat attachment rejects a replaced MCP connection despite an unchanged policy version', async t => {
  const f = await fixture(t);
  const original = f.store.require('connection', 'trip');
  const reviewed = f.access.read().connections.find(item => item.id === 'trip');
  const input = { version: 0, contactIds: ['writer'], quickBinding: reviewed.quickBinding };
  for (const replacement of [
    { ...original, url: 'http://localhost/replacement' },
    { ...original, credentialVersion: (original.credentialVersion || 0) + 1 },
  ]) {
    f.store.put('connection', replacement);
    assert.throws(() => f.access.attachThread('trip', 'chat', input), { code: 'mcp_connection_changed' });
    assert.equal(f.store.get('mcp_access', 'trip'), null);
  }
  f.store.put('connection', original);
  assert.equal(f.access.attachThread('trip', 'chat', input).enabled, true);
});

test('quick chat attachment requires selected local Agent members in a supported private chat', async t => {
  const f = await fixture(t);
  const input = { version: 0, contactIds: ['writer'], quickBinding: f.access.read().connections[0].quickBinding };
  f.store.updateThread('chat', thread => { thread.memberIds = thread.memberIds.filter(id => id !== 'writer'); });
  assert.throws(() => f.access.attachThread('trip', 'chat', input), { code: 'invalid_mcp_access' });
  assert.throws(() => f.access.attachThread('trip', 'chat', { ...input, contactIds: [] }), { code: 'invalid_mcp_access' });
  f.store.put('thread', { ...f.store.require('thread', 'chat'), id: 'shared-chat', sharedAgent: {} });
  assert.throws(() => f.access.attachThread('trip', 'shared-chat', { ...input, contactIds: ['planner'] }), { code: 'invalid_mcp_access' });
  f.store.put('play_room', { id: 'public', threadId: 'chat', state: 'published' });
  assert.equal(f.access.read().threads.find(thread => thread.id === 'chat').quickAttach, false);
  assert.throws(() => f.access.attachThread('trip', 'chat', { ...input, contactIds: ['planner'] }), { code: 'invalid_mcp_access' });
});

test('per-Agent edits change only its assignment and can revoke the final allowed Agent', async t => {
  const f = await fixture(t);
  f.store.put('thread', { ...f.store.require('thread', 'chat'), id: 'other-chat' });
  const initial = f.enable({
    contactIds: ['planner', 'writer'], threadIds: ['chat', 'other-chat'], threadContactIds: { chat: ['planner', 'writer'] },
  });
  const input = { version: initial.version, action: 'default-deny', clientId: 'deny-planner-default' };
  const next = f.access.saveAgent('trip', 'planner', input);
  assert.deepEqual(next.contactIds, ['writer']);
  assert.deepEqual(next.threadContactIds, initial.threadContactIds);
  assert.ok(f.access.allowed('trip', 'chat', 'planner'));
  assert.equal(f.access.allowed('trip', 'other-chat', 'planner'), null);
  assert.deepEqual(f.access.saveAgent('trip', 'planner', input), next);
  assert.throws(() => f.access.saveAgent('trip', 'planner', { ...input, clientId: 'stale-planner' }), { code: 'version_conflict' });
  assert.throws(() => f.access.saveAgent('trip', 'outside', { version: next.version, action: 'default-allow' }), { code: 'invalid_mcp_access' });
  const revoked = f.access.saveAgent('trip', 'planner', { version: next.version, action: 'revoke' });
  assert.deepEqual(revoked.threadContactIds, { chat: ['writer'] });
  assert.equal(f.access.allowed('trip', 'chat', 'planner'), null);
  assert.ok(f.access.allowed('trip', 'chat', 'writer'));
  const empty = f.access.saveAgent('trip', 'writer', { version: revoked.version, action: 'revoke' });
  assert.equal(empty.enabled, true);
  assert.deepEqual(empty.threadIds, initial.threadIds);
  assert.deepEqual(empty.toolNames, initial.toolNames);
  assert.deepEqual(empty.threadContactIds, { chat: [] });
  assert.deepEqual(empty.contactIds, []);
  assert.equal(f.access.allowed('trip', 'chat', 'writer'), null);
});

test('one Agent’s permission change preserves another Agent’s catalog and pending approval', async t => {
  const f = await fixture(t);
  const initial = f.enable({ contactIds: ['planner', 'writer'] });
  f.store.updateThread('chat', thread => { thread.runs.push({ ...thread.runs[0], id: 'writer-parent', contactId: 'writer',
    contactSnapshot: { id: 'writer', name: '编辑' }, localAgentId: 'claude' }); });
  const writer = { threadId: 'chat', runId: 'writer-parent' };
  const plannerRequest = await f.request('planner');
  const tool = (await f.access.search(writer)).tools[0];
  const writerInput = { connectionId: 'trip', toolName: tool.name, arguments: { id: 'edit' }, catalogFingerprint: tool.catalogFingerprint };
  const writerRequest = await f.access.request(writer, writerInput, 'writer-first');
  const revoked = f.access.saveAgent('trip', 'planner', { version: initial.version, action: 'revoke' });
  const thread = f.store.require('thread', 'chat');
  assert.throws(() => f.access.assertRequest(thread, thread.runs.find(run => run.id === plannerRequest.runId)), { code: 'mcp_access_changed' });
  assert.equal(f.access.assertRequest(thread, thread.runs.find(run => run.id === writerRequest.runId)), true);
  assert.equal((await f.access.request(writer, writerInput, 'writer-second')).state, 'approval_required');
  f.access.saveAgent('trip', 'planner', { version: revoked.version, action: 'default-allow' });
  assert.throws(() => f.access.assertRequest(thread, thread.runs.find(run => run.id === plannerRequest.runId)), { code: 'mcp_access_changed' });
  f.enable({ contactIds: ['writer'] });
  assert.throws(() => f.access.assertRequest(thread, thread.runs.find(run => run.id === writerRequest.runId)), { code: 'mcp_access_changed' });
});

test('connection access can always be disabled after configured members leave or change executors', async t => {
  const f = await fixture(t); f.enable({ threadContactIds: { chat: ['planner'] } });
  f.store.updateThread('chat', thread => { thread.memberIds = thread.memberIds.filter(id => id !== 'planner'); thread.members = thread.members.filter(member => member.contactId !== 'planner'); });
  f.store.put('contact', { ...f.store.require('contact', 'planner'), binding: { type: 'connection', connectionId: 'other' } });
  const policy = f.store.require('mcp_access', 'trip');
  const disabled = f.access.save('trip', { version: policy.version, enabled: false, contactIds: policy.contactIds, threadIds: policy.threadIds, threadContactIds: policy.threadContactIds, toolNames: policy.toolNames });
  assert.equal(disabled.enabled, false);
  assert.equal(f.access.allowed('trip', 'chat', 'planner'), null);
});

test('a discovered request creates an attributed approval run only once and preserves accepted audience', async t => {
  const f = await fixture(t); f.enable();
  const receipt = await f.request();
  assert.equal(receipt.state, 'approval_required'); assert.equal(receipt.executed, false);
  const thread = f.store.require('thread', 'chat'), child = thread.runs.find(run => run.id === receipt.runId);
  assert.equal(thread.messages.length, 1); assert.equal(child.contactId, 'planner');
  assert.deepEqual(child.participantMemberships, thread.runs[0].participantMemberships);
  assert.equal(child.mode, 'connection'); assert.equal(child.messageId, 'message');
  assert.equal(f.store.list('decision_attempt').length, 0);
  assert.deepEqual(await f.request(), receipt); assert.equal(f.store.require('thread', 'chat').runs.length, 2);
  await assert.rejects(f.request('one', { arguments: { id: 'changed' } }), error => error.code === 'idempotency_conflict');
  f.store.updateThread('chat', item => { item.runs[0].status = 'completed'; });
  assert.doesNotThrow(() => f.access.assertRequest(f.store.require('thread', 'chat'), child));
});

test('model supplied fingerprints and tool names cannot manufacture discovery authority', async t => {
  const f = await fixture(t); f.enable();
  await assert.rejects(f.access.request(f.context, { connectionId: 'trip', toolName: 'read_trip', arguments: {}, catalogFingerprint: 'invented' }, 'bad'), error => error.code === 'catalog_changed');
  await assert.rejects(f.request('bad2', { toolName: 'write_trip' }), error => ['tool_unavailable', 'catalog_changed'].includes(error.code));
  await assert.rejects(f.request('bad3', { verification: { toolName: 'write_trip', arguments: {} } }), error => error.code === 'tool_unavailable');
});

test('scope, credential, local binding and membership replacement invalidate accepted child requests', async t => {
  for (const mutate of [
    f => f.enable({ enabled: false }),
    f => f.store.put('connection', { ...f.store.require('connection', 'trip'), credentialVersion: 2 }),
    f => f.store.put('contact', { ...f.store.require('contact', 'planner'), binding: { type: 'local', localAgentId: 'pi' } }),
    f => f.store.updateThread('chat', thread => { thread.members[1].membershipId = 'rejoined'; }),
  ]) {
    const f = await fixture(t); f.enable(); const receipt = await f.request(); mutate(f);
    const thread = f.store.require('thread', 'chat');
    assert.throws(() => f.access.assertRequest(thread, thread.runs.find(run => run.id === receipt.runId)), error => error.status === 409 || error.status === 403);
  }
});

test('Decisions accepts scoped local-agent requests and checks revocation again inside dispatch claim', async t => {
  const f = await fixture(t); f.enable(); const receipt = await f.request();
  const decisions = new Decisions(f.store, { assertMCPRequest: (thread, run) => f.access.assertRequest(thread, run) });
  const decision = decisions.request('chat', receipt.runId, { operationType: 'mcp', schemaFingerprint: 'schema', payload: { toolName: 'read_trip', arguments: { id: 'synthetic' } }, title: '读取行程', summary: '合成审批', preview: '{}' });
  decisions.respond(decision.id, { clientId: 'approve-once', version: decision.version, choice: 'approve' }, { type: 'owner' });
  f.enable({ enabled: false });
  assert.throws(() => decisions.executor.claim('chat', receipt.runId, 'schema'), error => error.code === 'mcp_access_changed');
  assert.equal(f.store.list('decision_attempt').length, 0);
});

test('revocation during another discovery prevents both later network reads and stale catalog disclosure', async t => {
  for (const revokeEarlier of [false, true]) {
    const f = await fixture(t); f.enable();
    f.store.put('connection', { ...f.store.require('connection', 'trip'), id: 'second', name: 'Second trip' });
    f.access.save('second', { version: 0, enabled: true, contactIds: ['planner'], threadIds: ['chat'], toolNames: [] });
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; }), reads = [];
    // list() returns newest first: second, then trip.
    f.access.options.discover = async connection => {
      reads.push(connection.id);
      if (connection.id === (revokeEarlier ? 'trip' : 'second')) { entered(); await new Promise(resolve => { release = resolve; }); }
      return { tools: catalog, binding: connectionBinding(connection) };
    };
    const search = f.search();
    await started;
    if (revokeEarlier) f.access.save('second', { version: 1, enabled: false, contactIds: ['planner'], threadIds: ['chat'], toolNames: [] });
    else f.enable({ enabled: false });
    release();
    if (revokeEarlier) await assert.rejects(search, error => error.code === 'mcp_access_changed');
    else { await search; assert.deepEqual(reads, ['second']); }
  }
});

test('a catalog obtained before session rotation cannot be relabeled with the replacement credentials', async t => {
  const f = await fixture(t); f.enable(); let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.access.options.discover = async connection => { entered(); await new Promise(resolve => { release = resolve; }); return { tools: catalog, binding: connectionBinding(connection) }; };
  const search = f.search(); await started;
  f.store.put('connection', { ...f.store.require('connection', 'trip'), credentialVersion: 2 }); release();
  const result = await search;
  assert.equal(result.tools.length, 0);
  assert.equal(result.unavailable[0].code, 'catalog_identity_changed');
  assert.equal(f.store.list('mcp_catalog').length, 0);
});

test('connection discovery can page beyond twenty services and completed parent catalogs can be released', async t => {
  const f = await fixture(t); f.enable();
  for (let i = 0; i < 20; i++) {
    const id = `additional-${String(i).padStart(2, '0')}`;
    f.store.put('connection', { ...f.store.require('connection', 'trip'), id, name: 'Another service' });
    f.access.save(id, { version: 0, enabled: true, contactIds: ['planner'], threadIds: ['chat'], toolNames: [] });
  }
  const first = await f.access.search(f.context, { query: 'Trip tools' });
  assert.ok(first.nextConnectionCursor); assert.equal(first.truncated, true);
  const second = await f.access.search(f.context, { query: 'Trip tools', connectionCursor: first.nextConnectionCursor });
  assert.equal(second.tools[0].connectionId, 'trip');
  const receipt = await f.request();
  f.access.release('parent'); assert.equal(f.store.list('mcp_catalog').length, 0);
  const thread = f.store.require('thread', 'chat');
  assert.ok(f.access.assertRequest(thread, thread.runs.find(run => run.id === receipt.runId)));
});

test('explicit parent cancellation cancels only unclaimed children', async t => {
  const f = await fixture(t); f.enable();
  const first = await f.request('first'), second = await f.request('second');
  f.store.put('decision_attempt', { id: second.runId, state: 'claimed' });
  f.access.cancelChildren('chat', 'parent');
  const thread = f.store.require('thread', 'chat');
  assert.equal(thread.runs.find(run => run.id === first.runId).status, 'cancelled');
  assert.equal(thread.runs.find(run => run.id === second.runId).status, 'queued');
});
