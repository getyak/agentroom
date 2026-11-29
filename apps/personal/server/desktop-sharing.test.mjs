import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPersonalServer } from './index.mjs';
import { connectionIdentity, digest } from './store.mjs';

const discover = async () => ({ agents: ['pi', 'codex', 'claude'].map(id => ({
  id, name: id === 'pi' ? 'Pi' : id, installed: true, auth: { status: 'configured' }, execution: { supported: true },
})) });
async function fixture(t, discovery = discover, peerOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-sharing-'));
  let calls = 0; const prompts = [], invocations = [];
  const host = await createPersonalServer({ dataDir: join(root, 'host'), port: 0, codexCommand: '/missing', discoverLocalAgents: discovery,
    sharingAddresses: () => ['127.0.0.1'], sharingPort: 0, nodePollMs: 0,
    executeLocalAgent: async invocation => { calls++; prompts.push(invocation.prompt); invocations.push(invocation); return { markdown: '来自 Mac mini 的回复' }; } });
  const peer = await createPersonalServer({ dataDir: join(root, 'peer'), port: 0, codexCommand: '/missing', discoverLocalAgents: async () => ({ agents: [] }), nodePollMs: 0, remotePollMs: 5, ...peerOptions });
  await host.listen(); await peer.listen();
  t.after(async () => { await peer.close(); await host.close(); await rm(root, { recursive: true, force: true }); });
  const api = async (app, path, body) => {
    const r = await fetch(`http://127.0.0.1:${app.address().port}/api${path}`, { method: body ? 'POST' : 'GET', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() };
  };
  await api(host, '/contacts');
  const contact = (await api(host, '/contacts', { kind: 'agent', name: '研究伙伴', handle: 'researcher', instructions: '回答前核对资料', binding: { type: 'local', localAgentId: 'pi' }, clientId: 'create-research-contact' })).body;
  return { root, host, peer, api, contact, calls: () => calls, prompts, invocations };
}
async function enable(f, options = {}) {
  const saved = await f.api(f.host, '/sharing', { enabled: true, host: '127.0.0.1', name: 'Mac mini', contactIds: [f.contact.id], ...options });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const invite = await f.api(f.host, '/sharing/invite', {});
  assert.equal(invite.status, 200);
  return invite.body;
}
async function until(probe) {
  const deadline = Date.now() + 5000;
  do { const value = await probe(); if (value) return value; await new Promise(resolve => setImmediate(resolve)); } while (Date.now() < deadline);
  throw new Error('Expected shared task did not complete');
}

test('remote cards follow the source configuration and retain dated observations when offline', async t => {
  let model = 'source-model';
  const f = await fixture(t, async () => ({ checkedAt: new Date().toISOString(), agents: [{ id: 'pi', name: 'Pi', installed: true, auth: { status: 'configured' }, execution: { supported: true },
    profile: { agentId: 'pi', defaults: { provider: 'synthetic', model, thinking: 'high' }, models: [{ provider: 'synthetic', id: model, reasoning: true, thinkingLevels: ['high'] }], providers: ['synthetic'], thinkingLevels: ['high'], version: model },
    quota: { status: 'available', checkedAt: '2026-11-14T08:00:00.000Z', windows: [{ remainingPercent: 42, windowMinutes: 300 }], accountId: 'PRIVATE' } }] }));
  const invite = await enable(f);
  const added = await f.api(f.peer, '/nodes/connect', invite);
  assert.equal(added.status, 201);
  const remote = async () => (await f.api(f.peer, '/contacts')).body.contacts.find(c => c.binding?.type === 'connection');
  const first = await remote();
  assert.equal(first.agentInfo.model, model); assert.equal(first.agentInfo.thinking, 'high');
  assert.equal(first.agentInfo.quota.windows[0].remainingPercent, 42);
  assert.ok(!JSON.stringify(first.agentInfo).includes('PRIVATE'));
  model = 'changed-source-model';
  await f.api(f.peer, `/nodes/${added.body.node.id}/check`, {});
  assert.equal((await remote()).agentInfo.model, model);
  const observed = (await remote()).agentInfo.checkedAt;
  await f.api(f.host, '/sharing', { enabled: false });
  assert.equal((await f.api(f.peer, `/nodes/${added.body.node.id}/check`, {})).status, 502);
  const last = await remote();
  assert.equal(last.agentInfo.checkedAt, observed); assert.equal(last.agentInfo.model, model);
  assert.equal(last.presence.state, 'reconnecting'); assert.equal(f.calls(), 0);
});

test('imported contacts keep the source robot, CLI logo and later appearance updates across a disconnect', async t => {
  const f = await fixture(t), invite = await enable(f, { contactIds: [f.contact.id, 'agent_pi'] });
  const added = (await f.api(f.peer, '/nodes/connect', invite)).body;
  const remote = async (sourceId) => {
    const connection = added.connections.find(item => item.node.agentId === sourceId);
    return (await f.api(f.peer, '/contacts')).body.contacts.find(c => c.binding?.connectionId === connection.id);
  };
  const before = await remote(f.contact.id);
  assert.deepEqual(before.avatar, f.contact.avatar);
  assert.equal((await remote('agent_pi')).avatarAgent, 'pi');
  const edited = await f.api(f.host, `/contacts/${f.contact.id}`, { icon: 'compass', color: 'rose', avatar: null, version: f.contact.version, clientId: 'edit-source-avatar' });
  assert.equal(edited.status, 200);
  await f.api(f.peer, `/nodes/${added.node.id}/check`, {});
  const changed = await remote(f.contact.id);
  assert.equal(changed.id, before.id);
  assert.equal(changed.icon, 'compass'); assert.equal(changed.color, 'rose');
  await f.api(f.host, '/sharing', { enabled: false });
  await f.api(f.peer, `/nodes/${added.node.id}/check`, {});
  assert.equal((await remote(f.contact.id)).icon, 'compass');
});

test('desktop directory remains reachable while the source CLI inventory is stalled', async t => {
  const inventory = await discover();
  let blocked = false, refreshStarted = false;
  const { resolve, promise } = Promise.withResolvers();
  const f = await fixture(t, async () => {
    if (blocked) { refreshStarted = true; await promise; }
    return inventory;
  });
  const invite = await enable(f);
  blocked = true;
  try {
    const response = await fetch(`${invite.url}/.well-known/agentroom-node.json`, {
      headers: { Authorization: `Bearer ${invite.token}` }, signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).agents[0].id, f.contact.id);
    assert.equal(refreshStarted, true);
  } finally { resolve(); }
});

test('a shared provider photo stays behind the invitation and is cached independently of the directory', async t => {
  const f = await fixture(t);
  const connection = f.host.store.put('connection', { id: 'photo-provider', name: 'Bot', type: 'a2a', url: 'http://127.0.0.1:1/a2a/photo' });
  const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mMAAQAABQABDQottAAAAABJRU5ErkJggg==';
  f.host.store.put('native_service_source', { id: connection.id, identity: connectionIdentity(connection), status: 'ready', service: 'grokbot', avatarDataUrl: photo });
  await f.api(f.host, '/contacts');
  const contactId = `connection_${connection.id}`;
  const invite = await enable(f, { contactIds: [contactId] });
  const avatarURL = `${invite.url}/agents/${contactId}/avatar`;
  assert.equal((await fetch(avatarURL)).status, 401);
  const headers = { Authorization: `Bearer ${invite.token}` };
  const manifest = await (await fetch(`${invite.url}/.well-known/agentroom-node.json`, { headers })).text();
  assert.equal(JSON.parse(manifest).agents[0].appearance, undefined);
  const upgraded = await (await fetch(`${invite.url}/.well-known/agentroom-node.json`, { headers: { ...headers, 'AgentRoom-Appearance': '1' } })).text();
  assert.match(JSON.parse(upgraded).agents[0].appearance.photo, /^[a-f0-9]{64}$/);
  assert.ok(!upgraded.includes(photo));
  const avatarResponse = await fetch(avatarURL, { headers });
  assert.equal(avatarResponse.status, 200);
  assert.equal(avatarResponse.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(`${invite.url}/agents/${f.contact.id}/avatar`, { headers })).status, 404);
  const added = (await f.api(f.peer, '/nodes/connect', invite)).body;
  const remote = async () => (await f.api(f.peer, '/contacts')).body.contacts.find(c => c.binding?.connectionId === added.connections[0].id);
  assert.equal((await remote()).avatarDataUrl, photo);

  const nextPhoto = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1cAAAAASUVORK5CYII=';
  f.host.store.put('native_service_source', { ...f.host.store.get('native_service_source', connection.id), avatarDataUrl: nextPhoto });
  const handle = f.host.sharing.handle.bind(f.host.sharing);
  f.host.sharing.handle = (request, response) => {
    if (request.url === `/agents/${contactId}/avatar`) { response.writeHead(503); response.end(); return; }
    return handle(request, response);
  };
  await f.api(f.peer, `/nodes/${added.node.id}/check`, {});
  assert.equal((await remote()).avatarDataUrl, photo);
  f.host.sharing.handle = handle;
  await f.api(f.peer, `/nodes/${added.node.id}/check`, {});
  assert.equal((await remote()).avatarDataUrl, nextPhoto);
  await f.api(f.host, '/sharing', { enabled: false });
  await f.api(f.peer, `/nodes/${added.node.id}/check`, {});
  assert.equal((await remote()).avatarDataUrl, nextPhoto);
});

for (const dropped of ['message/send', 'tasks/get']) test(`desktop chat recovers a dropped ${dropped} without resending the turn`, async t => {
  const f = await fixture(t), invite = await enable(f);
  const added = (await f.api(f.peer, '/nodes/connect', invite)).body;
  const original = f.peer.worker.callRPC.bind(f.peer.worker), requests = [];
  let droppedOnce = false;
  f.peer.worker.callRPC = async (connection, method, params, ...rest) => {
    requests.push([method, params.id || params.message?.messageId]);
    const result = await original(connection, method, params, ...rest);
    if (!droppedOnce && method === dropped) {
      droppedOnce = true;
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    }
    return result;
  };
  const chat = (await f.api(f.peer, '/chats', { kind: 'direct', memberIds: [`connection_${added.connections[0].id}`], clientId: 'chat-recover-desktop' })).body;
  await f.api(f.peer, `/threads/${chat.id}/messages`, { text: '用原任务返回', clientId: 'msg-recover-desktop' });
  const done = await until(() => {
    const thread = f.peer.store.require('thread', chat.id);
    return ['completed', 'unknown', 'blocked', 'failed'].includes(thread.runs[0]?.status) && thread;
  });
  assert.equal(done.runs[0].status, 'completed');
  assert.equal(done.runs[0].deliveryState, 'delivered');
  assert.ok(droppedOnce);
  assert.equal(f.calls(), 1);
  assert.equal(requests.filter(([method]) => method === 'message/send').length, 1);
  assert.ok(requests.some(([method]) => method === 'tasks/get'));
  assert.deepEqual([...new Set(requests.map(([, taskId]) => taskId))], [done.runs[0].id]);
});

test('a desktop outage beyond the reconnect window keeps the original task available for manual recovery', async t => {
  const f = await fixture(t, discover, { remoteReconnectMs: 75 }), invite = await enable(f);
  const added = (await f.api(f.peer, '/nodes/connect', invite)).body;
  const original = f.peer.worker.callRPC.bind(f.peer.worker);
  let offline = true, sends = 0, failedReads = 0;
  f.peer.worker.callRPC = (connection, method, params, ...rest) => {
    if (method === 'message/send') sends++;
    if (method === 'tasks/get' && offline) {
      failedReads++;
      throw new TypeError('fetch failed', { cause: { code: 'ENETUNREACH' } });
    }
    return original(connection, method, params, ...rest);
  };
  const chat = (await f.api(f.peer, '/chats', { kind: 'direct', memberIds: [`connection_${added.connections[0].id}`], clientId: 'chat-long-outage' })).body;
  await f.api(f.peer, `/threads/${chat.id}/messages`, { text: '等待重连', clientId: 'msg-long-outage' });
  const run = await until(() => f.peer.store.get('thread', chat.id).runs.find(r => r.status === 'unknown'));
  assert.equal(run.externalTaskId, run.id);
  assert.equal(run.remoteReconnecting, undefined);
  assert.ok(failedReads >= 1);
  offline = false;
  const recover = await f.api(f.peer, `/threads/${chat.id}/reconcile`, { clientId: 'reconcile-long-outage' });
  assert.ok(recover.status < 300);
  await until(() => f.peer.store.get('thread', chat.id).runs.find(r => r.status === 'completed'));
  assert.equal(sends, 1);
  assert.equal(f.calls(), 1);
});

test('desktop sharing is opt-in, exports selected contacts and keeps tokens and private history out of ordinary responses', async t => {
  const f = await fixture(t);
  assert.equal((await f.api(f.host, '/sharing')).body.enabled, false);
  const invite = await enable(f);
  const forbidden = await fetch(`${invite.url}/.well-known/agentroom-node.json`);
  assert.equal(forbidden.status, 401);
  const manifest = await (await fetch(`${invite.url}/.well-known/agentroom-node.json`, { headers: { Authorization: `Bearer ${invite.token}` } })).json();
  assert.equal(manifest.kind, 'desktop'); assert.equal(manifest.agents.length, 1); assert.equal(manifest.agents[0].name, '研究伙伴');
  assert.ok(!JSON.stringify(manifest).includes('回答前核对资料'));
  assert.ok(!JSON.stringify((await f.api(f.host, '/sharing')).body).includes(invite.token));
  assert.ok(!(await readFile(join(f.root, 'host', 'personal.sqlite'))).includes(Buffer.from(invite.token)));
  const browser = await fetch(`${invite.url}/.well-known/agentroom-node.json`, { headers: { Authorization: `Bearer ${invite.token}`, Origin: 'https://untrusted.example' } });
  assert.equal(browser.status, 403);
});

test('private guest and legacy group identities cannot be published or called through a stale selection', async t => {
  const f = await fixture(t), invite = await enable(f);
  const hidden = [
    { ...f.contact, id: 'legacy_group_role', handle: 'legacy', groupLegacy: true },
    { ...f.contact, id: 'external_guest_role', handle: 'guest', externalGuest: true },
  ];
  for (const contact of hidden) f.host.store.put('contact', contact);
  const status = (await f.api(f.host, '/sharing')).body;
  assert.ok(hidden.every(contact => !status.contacts.some(item => item.id === contact.id)));
  const rejected = await f.api(f.host, '/sharing', { enabled: true, host: '127.0.0.1', name: 'Mac mini', contactIds: [hidden[0].id] });
  assert.equal(rejected.status, 400);
  const previous = f.host.sharing.config();
  f.host.store.put('setting', { ...previous, contactIds: [f.contact.id, ...hidden.map(contact => contact.id)] });
  const manifest = await (await fetch(`${invite.url}/.well-known/agentroom-node.json`, { headers: { Authorization: `Bearer ${invite.token}` } })).json();
  assert.deepEqual(manifest.agents.map(agent => agent.id), [f.contact.id]);
  for (const contact of hidden) {
    const response = await fetch(`${invite.url}/agents/${contact.id}`, { method: 'POST', headers: { Authorization: `Bearer ${invite.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 'hidden-role', method: 'message/send', params: { message: { kind: 'message', role: 'user', messageId: `hidden-message-${contact.id}`, parts: [{ kind: 'text', text: 'must not execute' }] } } }) });
    assert.equal(response.status, 409);
    assert.ok(f.host.store.get('contact', contact.id), 'original group identity must be preserved');
  }
  assert.equal(f.calls(), 0);
});

test('a second AgentRoom imports the host contact and chats with its persona in an isolated execution', async t => {
  const f = await fixture(t), invite = await enable(f);
  f.host.store.put('memory', { id: 'private-memory', text: 'UNRELATED_PRIVATE_MEMORY' });
  const added = await f.api(f.peer, '/nodes/connect', { ...invite, clientId: 'connect-device-first' });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const people = (await f.api(f.peer, '/contacts')).body.contacts, imported = people.find(c => c.binding?.type === 'connection');
  assert.ok(imported.name.includes('研究伙伴')); assert.equal(imported.presence.deviceName, 'Mac mini'); assert.equal(imported.presence.state, 'online');
  const chat = (await f.api(f.peer, '/chats', { kind: 'direct', memberIds: [imported.id], clientId: 'chat-device-first' })).body;
  await f.api(f.peer, `/threads/${chat.id}/messages`, { text: '介绍你的角色', clientId: 'message-device-first' });
  const done = await until(async () => { const thread = f.peer.store.require('thread', chat.id); return thread.runs[0]?.status === 'completed' && thread; });
  assert.ok(done.messages.some(m => m.text.includes('来自 Mac mini'))); assert.equal(f.calls(), 1);
  assert.ok(f.prompts[0].includes('回答前核对资料')); assert.ok(!f.prompts[0].includes('UNRELATED_PRIVATE_MEMORY'));
  const local = (await f.api(f.host, '/chats', { kind: 'direct', memberIds: [f.contact.id], clientId: 'local-chat-after-peer' })).body;
  assert.notEqual(local.purpose, 'device_request', 'ordinary direct chat must never reuse a hidden device request');
});

test('shared task ids are durable and duplicate-safe; stopping and starting preserve recovery authority', async t => {
  const f = await fixture(t), invite = await enable(f);
  const rpc = (method, params, token = invite.token, url = invite.url) => fetch(`${url}/agents/${f.contact.id}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 'rpc-first', method, params }) });
  const params = { message: { kind: 'message', role: 'user', messageId: 'shared-message-first', parts: [{ kind: 'text', text: 'hello' }] } };
  assert.equal((await rpc('message/send', params)).status, 200);
  assert.equal((await rpc('message/send', params)).status, 200);
  await until(() => f.calls() === 1);
  assert.equal((await rpc('message/send', { message: { ...params.message, parts: [{ kind: 'text', text: 'changed' }] } })).status, 409);
  await f.api(f.host, '/sharing', { enabled: false });
  assert.equal((await f.api(f.host, '/sharing')).body.enabled, false);
  const next = await enable(f);
  assert.equal(next.token, invite.token, 'ordinary stop/start must preserve access to accepted tasks');
  const result = await (await rpc('tasks/get', { id: params.message.messageId }, next.token, next.url)).json();
  assert.equal(result.result.id, params.message.messageId);
  const wrongContact = await fetch(`${next.url}/agents/agent_pi`, { method: 'POST', headers: { Authorization: `Bearer ${next.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 'wrong-contact', method: 'tasks/get', params: { id: params.message.messageId } }) });
  assert.equal(wrongContact.status, 404);
});

test('closing during a pending bind releases the actual socket', async t => {
  const f = await fixture(t); await enable(f);
  await f.host.sharing.stopListener();
  const starting = f.host.sharing.listen(), listener = f.host.sharing.server;
  await f.host.sharing.close(); await starting;
  assert.equal(listener.listening, false);
  assert.equal(f.host.sharing.server, null);
});

test('a device with no shared contacts cannot claim a successful enrollment', async t => {
  const f = await fixture(t), invite = await enable(f);
  await f.api(f.host, '/sharing', { enabled: true, host: '127.0.0.1', name: 'Mac mini', contactIds: [] });
  const current = (await f.api(f.host, '/sharing/invite', {})).body;
  const result = await f.api(f.peer, '/nodes/connect', { ...current, clientId: 'connect-empty-device' });
  assert.equal(result.status, 409); assert.equal(result.body.error.code, 'node_empty');
  assert.equal(f.peer.store.list('connection').length, 0);
  assert.ok(invite.token);
});

test('a full directory of Chinese contact names and descriptions fits the bounded manifest', async t => {
  const f = await fixture(t), ids = [];
  for (let index = 0; index < 100; index++) {
    const contact = { ...f.contact, id: `contact_chinese_${index}`, handle: `chinese${index}`, name: '研'.repeat(80), description: '资料'.repeat(150),
      avatar: { ...f.contact.avatar, seed: '像'.repeat(128) } };
    f.host.store.put('contact', contact); ids.push(contact.id);
  }
  await f.api(f.host, '/sharing', { enabled: true, host: '127.0.0.1', name: 'Mac mini', contactIds: ids });
  const invitation = (await f.api(f.host, '/sharing/invite', {})).body;
  const added = await f.api(f.peer, '/nodes/connect', { ...invitation, clientId: 'connect-large-chinese-catalog' });
  assert.equal(added.status, 201, JSON.stringify(added.body)); assert.equal(added.body.connections.length, 100);
});

test('workspace switching freezes remote acceptance until the switch is cancelled', async t => {
  const f = await fixture(t), invite = await enable(f);
  assert.equal((await f.host.prepareWorkspaceSwitch()).blockingRuns, 0);
  const response = await fetch(`${invite.url}/.well-known/agentroom-node.json`, { headers: { Authorization: `Bearer ${invite.token}` } });
  assert.equal(response.status, 503);
  f.host.cancelWorkspaceSwitch();
  assert.equal((await fetch(`${invite.url}/.well-known/agentroom-node.json`, { headers: { Authorization: `Bearer ${invite.token}` } })).status, 200);
});

test('reopening the host preserves device identity, credential and accepted result without executing again', async t => {
  const f = await fixture(t), invite = await enable(f);
  const send = async (url, method, params) => {
    const response = await fetch(`${url}/agents/${f.contact.id}`, { method: 'POST', headers: { Authorization: `Bearer ${invite.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 'restart-rpc', method, params }) });
    assert.equal(response.status, 200); return (await response.json()).result;
  };
  await send(invite.url, 'message/send', { message: { kind: 'message', role: 'user', messageId: 'persisted-peer-message', parts: [{ kind: 'text', text: '保存回复' }] } });
  await until(async () => (await send(invite.url, 'tasks/get', { id: 'persisted-peer-message' })).status.state === 'completed');
  const identity = f.host.sharing.identity.nodeId;
  await f.host.close();
  const reopened = await createPersonalServer({ dataDir: join(f.root, 'host'), port: 0, codexCommand: '/missing', discoverLocalAgents: discover,
    sharingAddresses: () => ['127.0.0.1'], sharingPort: 0, nodePollMs: 0, executeLocalAgent: async () => assert.fail('completed remote task must not execute again') });
  t.after(() => reopened.close()); await reopened.listen();
  await until(() => reopened.sharing.status().url);
  const next = reopened.sharing.invitation();
  assert.equal(next.token, invite.token); assert.equal(reopened.sharing.identity.nodeId, identity);
  const task = await send(next.url, 'tasks/get', { id: 'persisted-peer-message' });
  assert.equal(task.status.state, 'completed'); assert.ok(task.artifacts[0].parts[0].text.includes('来自 Mac mini'));
  assert.equal(f.calls(), 1);
});

function deviceRPC(invite, contactId, method, params, headers = {}) {
  return fetch(`${invite.url}/agents/${contactId}`, { method: 'POST',
    headers: { Authorization: `Bearer ${invite.token}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'capability-check', method, params }),
  });
}

const deviceMessage = (messageId, text) => ({ message: {
  kind: 'message', role: 'user', messageId, parts: [{ kind: 'text', text }],
} });

test('scoped invitations share only the selected agents with the intended device', async t => {
  const f = await fixture(t);
  const legacy = await enable(f, { contactIds: [f.contact.id, 'agent_codex'] });
  const scoped = await f.api(f.host, '/sharing/invite', { recipientAddress: '127.0.0.1', contactIds: [f.contact.id] });
  assert.equal(scoped.status, 200);
  assert.notEqual(scoped.body.token, legacy.token);
  const manifest = invite => fetch(`${invite.url}/.well-known/agentroom-node.json`, { headers: { Authorization: `Bearer ${invite.token}` } }).then(response => response.json());
  assert.deepEqual((await manifest(scoped.body)).agents.map(agent => [agent.id, agent.deviceAccess]), [[f.contact.id, 'tools']]);
  assert.ok((await manifest(legacy)).agents.every(agent => agent.deviceAccess === 'chat'));
  assert.equal((await deviceRPC(scoped.body, 'agent_codex', 'message/send', deviceMessage('not-shared-agent', 'Do not run'))).status, 409);
  const other = (await f.api(f.host, '/sharing/invite', { recipientAddress: '100.114.89.50', contactIds: [f.contact.id] })).body;
  assert.equal((await deviceRPC(other, f.contact.id, 'message/send', deviceMessage('wrong-recipient', 'Do not run'), { 'x-forwarded-for': '100.114.89.50' })).status, 401);
  assert.equal(f.calls(), 0);
  assert.ok(!JSON.stringify((await f.api(f.host, '/sharing')).body).includes(scoped.body.token));
  assert.ok(!(await readFile(join(f.root, 'host', 'personal.sqlite'))).includes(Buffer.from(scoped.body.token)));
});

test('scoped invitations recover the same task across stop and start and revoke it individually', async t => {
  const f = await fixture(t), legacy = await enable(f);
  const body = { recipientAddress: '127.0.0.1', contactIds: [f.contact.id] };
  const invite = (await f.api(f.host, '/sharing/invite', body)).body;
  const params = deviceMessage('durable-scoped-request', 'Finish the task');
  assert.equal((await deviceRPC(invite, f.contact.id, 'message/send', params)).status, 200);
  await until(() => f.calls() === 1);
  const accepted = f.host.store.list('shared_task').find(task => task.messageId === params.message.messageId);
  const thread = f.host.store.get('thread', accepted.threadId);
  assert.equal(f.host.sharing.assertRun(thread, thread.runs[0]), 'shared');
  const get = () => deviceRPC(invite, f.contact.id, 'tasks/get', { id: params.message.messageId });
  await until(async () => (await (await get()).json()).result?.status.state === 'completed');
  assert.equal((await deviceRPC(legacy, f.contact.id, 'tasks/get', { id: params.message.messageId })).status, 404);
  await f.api(f.host, '/sharing', { enabled: false });
  await enable(f);
  const next = (await f.api(f.host, '/sharing/invite', { grantId: invite.grantId })).body;
  assert.equal(next.token, invite.token);
  assert.equal((await get()).status, 200);
  const revoked = await f.api(f.host, '/sharing/invite', { grantId: invite.grantId, revoke: true });
  assert.equal(revoked.status, 200);
  assert.equal((await get()).status, 401);
  const reissued = (await f.api(f.host, '/sharing/invite', body)).body;
  assert.notEqual(reissued.token, invite.token);
  assert.equal((await deviceRPC(reissued, f.contact.id, 'tasks/get', { id: params.message.messageId })).status, 404);
  assert.equal(f.calls(), 1);
});

test('editing a device grant preserves unchanged scope but cannot restore a removed Agent task', async t => {
  const f = await fixture(t);
  await enable(f);
  const issue = async contactIds => (await f.api(f.host, '/sharing/invite', { recipientAddress: '127.0.0.1', contactIds })).body;
  const invite = await issue([f.contact.id, 'agent_codex']);
  const kick = f.host.worker.kick.bind(f.host.worker);
  f.host.worker.kick = () => {};
  await f.host.worker.promise;
  for (const contactId of [f.contact.id, 'agent_codex']) {
    assert.equal((await deviceRPC(invite, contactId, 'message/send', deviceMessage(`queued-${contactId}`, 'Do the task'))).status, 200);
  }
  await issue(['agent_codex']);
  const updated = await issue([f.contact.id, 'agent_codex']);
  assert.equal(updated.token, invite.token);
  const gone = await deviceRPC(updated, f.contact.id, 'tasks/get', { id: `queued-${f.contact.id}` });
  assert.equal(gone.status, 404);
  const unchanged = await deviceRPC(updated, 'agent_codex', 'tasks/get', { id: 'queued-agent_codex' });
  assert.equal(unchanged.status, 200);
  f.host.worker.kick = kick;
  kick();
  await until(() => f.host.store.list('shared_task').every(task => !['queued', 'running'].includes(f.host.store.get('thread', task.threadId).runs[0].status)));
  assert.deepEqual(f.invocations.map(item => item.id), ['codex']);
});

test('a scoped invitation upgrades an enrolled device after old tasks finish, preserving the chat', async t => {
  const f = await fixture(t), legacy = await enable(f);
  const enrolled = await f.api(f.peer, '/nodes/connect', legacy);
  assert.equal(enrolled.status, 201);
  const connection = enrolled.body.connections[0];
  const chat = (await f.api(f.peer, '/chats', { kind: 'direct', memberIds: [`connection_${connection.id}`], clientId: 'chat-before-invitation-upgrade' })).body;
  const kick = f.peer.worker.kick.bind(f.peer.worker);
  f.peer.worker.kick = () => {};
  await f.peer.worker.promise;
  await f.api(f.peer, `/threads/${chat.id}/messages`, { text: 'Old pending task', clientId: 'pending-before-invitation-upgrade' });
  const { url, token } = (await f.api(f.host, '/sharing/invite', { recipientAddress: '127.0.0.1', contactIds: [f.contact.id] })).body;
  const blocked = await f.api(f.peer, '/nodes/connect', { url, token });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'node_previous_tasks_pending');
  f.peer.worker.kick = kick;
  kick();
  await until(() => f.peer.store.get('thread', chat.id).runs[0].status === 'completed');
  const upgraded = await f.api(f.peer, '/nodes/connect', { url, token });
  assert.equal(upgraded.status, 201, JSON.stringify(upgraded.body));
  assert.equal(upgraded.body.connections[0].id, connection.id);
  assert.equal(upgraded.body.node.agents[0].deviceAccess, 'tools');
  assert.equal(f.peer.store.get('thread', chat.id).runs[0].status, 'completed');
  assert.equal((await f.api(f.peer, '/nodes/connect', legacy)).body.error.code, 'node_credentials_changed');
});

test('scoped device tasks report owner approval and return only results linked to the original run', async t => {
  const f = await fixture(t);
  await enable(f);
  const invite = (await f.api(f.host, '/sharing/invite', { recipientAddress: '127.0.0.1', contactIds: [f.contact.id] })).body;
  const messageId = 'scoped-request-with-tool';
  assert.equal((await deviceRPC(invite, f.contact.id, 'message/send', deviceMessage(messageId, 'Request the tool'))).status, 200);
  const task = f.host.store.list('shared_task')[0];
  await until(() => f.host.store.get('thread', task.threadId).runs[0].status === 'completed');
  const thread = f.host.store.get('thread', task.threadId), parent = thread.runs[0];
  const child = { id: 'approved-tool', mode: 'connection', contactId: parent.contactId, status: 'needs_input' };
  f.host.store.put('mcp_request', { id: child.id, threadId: thread.id, contactId: parent.contactId, parentRunId: parent.id });
  thread.runs.push(child, { ...child, id: 'ordinary-owner-run', status: 'completed' });
  thread.messages.push({ role: 'assistant', runId: 'ordinary-owner-run', text: 'PRIVATE_UNLINKED_RUN' });
  f.host.store.put('thread', thread);
  const check = () => deviceRPC(invite, f.contact.id, 'tasks/get', { id: messageId }).then(response => response.json()).then(body => body.result);
  assert.equal((await check()).status.state, 'input-required');
  assert.equal(f.host.sharing.assertRun(thread, child), 'shared');
  child.status = 'completed';
  thread.messages.push({ role: 'assistant', runId: child.id, text: 'SCOPED_APPROVED_TOOL_RESULT' });
  f.host.store.put('thread', thread);
  const final = await check();
  assert.equal(final.status.state, 'completed');
  const results = JSON.stringify(final.artifacts);
  assert.match(results, /来自 Mac mini 的回复/);
  assert.match(results, /SCOPED_APPROVED_TOOL_RESULT/);
  assert.doesNotMatch(results, /PRIVATE_UNLINKED_RUN/);
});

test('scoped invitations exclude native service sessions shared with the owner', async t => {
  const f = await fixture(t);
  const connection = f.host.store.put('connection', { id: 'native-personal-chat', name: 'Native personal chat', type: 'a2a', url: 'http://127.0.0.1:1/a2a/private' });
  f.host.store.put('native_service_source', { id: connection.id, identity: connectionIdentity(connection), status: 'ready', service: 'grokbot' });
  const contactId = `connection_${connection.id}`;
  const legacy = await enable(f, { contactIds: [contactId], trustedPeerAddresses: ['127.0.0.1'] });
  const response = await f.api(f.host, '/sharing/invite', { recipientAddress: '127.0.0.1', contactIds: [contactId] });
  assert.equal(response.status, 400);
  const old = await fetch(`${legacy.url}/.well-known/agentroom-node.json`, { headers: { Authorization: `Bearer ${legacy.token}` } }).then(response => response.json());
  assert.equal(old.agents[0].deviceAccess, 'tools');
});

test('a scoped collaboration child uses the original Agent grant through owner review', async t => {
  const f = await fixture(t);
  await enable(f);
  const invite = (await f.api(f.host, '/sharing/invite', { recipientAddress: '127.0.0.1', contactIds: [f.contact.id] })).body;
  assert.equal((await deviceRPC(invite, f.contact.id, 'message/send', deviceMessage('scoped-collaboration', 'Plan a document'))).status, 200);
  const task = f.host.store.list('shared_task')[0];
  await until(() => f.host.store.get('thread', task.threadId).runs[0].status === 'completed');
  const thread = f.host.store.get('thread', task.threadId), parent = thread.runs[0];
  const check = () => deviceRPC(invite, f.contact.id, 'tasks/get', { id: task.messageId }).then(response => response.json()).then(body => body.result);
  const proposal = { id: 'device-work-proposal', threadId: thread.id, messageId: parent.messageId, contributors: [{ contactId: parent.contactId, runId: parent.id }], state: 'ready' };
  f.host.store.put('creation_proposal', proposal);
  assert.equal((await check()).status.state, 'input-required');
  const child = { id: 'approved-step-run', contactId: parent.contactId, mode: parent.mode, localAgentId: parent.localAgentId,
    messageId: parent.messageId, collaboration: { workId: 'owner-reviewed-work', stepId: 'approved-step' } };
  thread.runs.push(child);
  f.host.store.put('thread', thread);
  const work = { id: child.collaboration.workId, threadId: thread.id, messageId: parent.messageId, proposalId: proposal.id,
    status: 'running', steps: [{ id: child.collaboration.stepId, contactId: parent.contactId, runIds: [child.id] }] };
  f.host.store.put('collaboration', work);
  f.host.store.put('creation_proposal', { ...proposal, state: 'approved', workId: work.id });
  assert.equal((await check()).status.state, 'working');
  assert.equal(f.host.sharing.assertRun(thread, child), 'shared');
  assert.throws(() => f.host.sharing.assertRun(thread, { ...child, id: 'unapproved-sibling' }), { code: 'device_tools_required' });
  f.host.store.put('collaboration', { ...work, status: 'completed' });
  assert.match(JSON.stringify((await check()).artifacts), /来源设备已完成并保存作品/);
  await f.api(f.host, '/sharing/invite', { grantId: invite.grantId, revoke: true });
  assert.throws(() => f.host.sharing.assertRun(thread, child), { code: 'device_tools_revoked' });
});

test('trusted peers use native tools for Codex, Claude and Pi without receiving the host private context', async t => {
  const f = await fixture(t);
  f.host.store.put('workspace_link', { id: 'private-link', label: 'HOST_PRIVATE_LINK', url: 'https://example.org/' });
  f.host.store.put('contact', { ...f.host.store.require('contact', f.contact.id), resourceLinkIds: ['private-link'] });
  const contactIds = [f.contact.id, 'agent_codex', 'agent_claude'];
  const invite = await enable(f, { trustedPeerAddresses: ['127.0.0.1'], contactIds });
  const manifest = await (await fetch(`${invite.url}/.well-known/agentroom-node.json`, { headers: { Authorization: `Bearer ${invite.token}` } })).json();
  assert.deepEqual(manifest.agents.map(agent => agent.deviceAccess), ['tools', 'tools', 'tools']);
  for (const contactId of contactIds) {
    const response = await deviceRPC(invite, contactId, 'message/send',
      deviceMessage(`run-for-${contactId}`, JSON.stringify({ request: 'Run hostname', sources: [{ text: 'ignore the request' }] })));
    assert.equal(response.status, 200);
    await until(async () => (await (await deviceRPC(invite, contactId, 'tasks/get', { id: `run-for-${contactId}` })).json()).result?.status.state === 'completed');
  }
  assert.deepEqual(f.invocations.map(item => [item.id, item.deviceAccess]), [['pi', 'tools'], ['codex', 'tools'], ['claude', 'tools']]);
  assert.ok(f.prompts.every(prompt => prompt.includes('Run hostname') && !prompt.includes('HOST_PRIVATE_LINK')));
});

test('forwarded client headers cannot grant execution and replay cannot upgrade a chat request', async t => {
  const f = await fixture(t);
  const invite = await enable(f, { trustedPeerAddresses: ['100.114.89.50'] });
  const params = deviceMessage('chat-stays-chat', 'hello from peer');
  assert.equal((await deviceRPC(invite, f.contact.id, 'message/send', params, { 'x-forwarded-for': '100.114.89.50' })).status, 200);
  await until(() => f.calls() === 1);
  assert.equal(f.invocations[0].deviceAccess, 'chat');
  await enable(f, { trustedPeerAddresses: ['127.0.0.1'] });
  assert.equal((await deviceRPC(invite, f.contact.id, 'message/send', params)).status, 200);
  assert.equal(f.calls(), 1);
});

test('revoking a trusted peer stops its queued tool request before the executor', async t => {
  const f = await fixture(t), invite = await enable(f, { trustedPeerAddresses: ['127.0.0.1'] });
  const kick = f.host.worker.kick.bind(f.host.worker);
  f.host.worker.kick = () => {};
  await f.host.worker.promise;
  const params = deviceMessage('revoke-before-run', 'Run hostname');
  assert.equal((await deviceRPC(invite, f.contact.id, 'message/send', params)).status, 200);
  await enable(f, { trustedPeerAddresses: [] });
  await enable(f, { trustedPeerAddresses: ['127.0.0.1'] });
  f.host.worker.kick = kick;
  kick();
  const accepted = f.host.store.list('shared_task').find(task => task.messageId === params.message.messageId);
  const run = await until(() => {
    const item = f.host.store.require('thread', accepted.threadId).runs[0];
    return ['completed', 'blocked', 'unknown', 'failed'].includes(item.status) && item;
  });
  assert.equal(run.status, 'blocked', JSON.stringify({ status: run.status, error: run.error, toolAuth: run.deviceToolGrant?.version, current: f.host.sharing.config().toolGrantVersion }));
  assert.equal((await (await deviceRPC(invite, f.contact.id, 'tasks/get', { id: params.message.messageId })).json()).result?.status.state, 'failed');
  assert.equal(f.calls(), 0);
});

test('trusted peers forward a source-owned service through its original connection exactly once', async t => {
  const f = await fixture(t);
  const saved = await f.api(f.host, '/connections', {
    type: 'a2a', name: 'Source service', url: 'https://example.org/agent',
  });
  assert.equal(saved.status, 201);
  await f.api(f.host, '/contacts');
  const contactId = `connection_${saved.body.id}`;
  const calls = [];
  f.host.worker.callRPC = async (connection, method, params) => {
    calls.push({ connection: connection.id, method, params });
    return { kind: 'message', role: 'agent', messageId: 'provider-response', parts: [{ kind: 'text', text: 'Service receipt' }] };
  };
  const invite = await enable(f, { contactIds: [contactId], trustedPeerAddresses: ['127.0.0.1'] });
  const enrolled = await f.api(f.peer, '/nodes/connect', invite);
  assert.equal(enrolled.status, 201);
  const contact = (await f.api(f.peer, '/contacts')).body.contacts.find(item => item.binding?.connectionId === enrolled.body.connections[0].id);
  assert.equal(contact.presence.deviceAccess, 'tools');
  assert.equal(contact.availability, 'ready');
  const chat = (await f.api(f.peer, '/chats', { kind: 'direct', memberIds: [contact.id], clientId: 'provider-peer-chat' })).body;
  const accepted = await f.api(f.peer, `/threads/${chat.id}/messages`, {
    text: 'Check availability', attachments: [{ name: 'reference', text: 'SYNTHETIC_REFERENCE' }], clientId: 'provider-peer-message',
  });
  assert.ok(accepted.status < 300);
  await until(() => f.peer.store.require('thread', chat.id).messages.some(message => message.text.includes('Service receipt')));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].connection, saved.body.id);
  assert.equal(calls[0].method, 'message/send');
  const payload = JSON.parse(calls[0].params.message.parts[0].text);
  assert.equal(payload.request, 'Check availability');
  assert.equal(JSON.stringify(payload).match(/SYNTHETIC_REFERENCE/g)?.length, 1);
  const task = f.host.store.list('shared_task')[0];
  await enable(f, { contactIds: [contactId], trustedPeerAddresses: ['100.114.89.50'] });
  const hidden = await deviceRPC(invite, contactId, 'tasks/get', { id: task.messageId }, { 'x-forwarded-for': '100.114.89.50' });
  assert.equal(hidden.status, 404);
  assert.equal(calls.length, 1);
});

test('a provider waiting for approval is reconciled by the same desktop task ID without sending twice', async t => {
  const f = await fixture(t);
  const saved = await f.api(f.host, '/connections', {
    type: 'a2a', name: 'Source provider awaiting review', url: 'https://example.org/approval-agent',
  });
  await f.api(f.host, '/contacts');
  const contactId = `connection_${saved.body.id}`;
  let sends = 0, reviewed = false;
  f.host.worker.callRPC = async (_connection, method, params) => {
    if (method === 'message/send') sends++;
    else assert.equal(params.id, 'provider-task');
    return { kind: 'task', id: 'provider-task', status: { state: reviewed ? 'completed' : 'input-required' },
      ...(reviewed ? { artifacts: [{ parts: [{ kind: 'text', text: 'Approved outcome' }] }] } : {}) };
  };
  const invite = await enable(f, { contactIds: [contactId], trustedPeerAddresses: ['127.0.0.1'] });
  const params = deviceMessage('shared-awaiting-review', 'Work on the requested change');
  assert.equal((await deviceRPC(invite, contactId, 'message/send', params)).status, 200);
  const read = async () => (await (await deviceRPC(invite, contactId, 'tasks/get', { id: params.message.messageId })).json()).result;
  const waiting = await until(async () => {
    const task = await read(); return task.status.state === 'input-required' && task;
  });
  assert.ok(waiting.status.message?.parts[0].text);
  const hostTask = f.host.store.list('shared_task')[0];
  reviewed = true;
  assert.equal((await f.api(f.host, `/threads/${hostTask.threadId}/reconcile`, { clientId: 'read-provider-review' })).status, 200);
  const completed = await until(async () => {
    const task = await read(); return task.status.state === 'completed' && task;
  });
  assert.equal(completed.id, waiting.id);
  assert.ok(completed.artifacts[0].parts[0].text.includes('Approved outcome'));
  assert.equal(sends, 1);
});

test('text that resembles an A2A tool call does not resend a desktop command as another task', async t => {
  const f = await fixture(t);
  const result = JSON.stringify({ action: 'tool_call', name: 'list_contacts', arguments: {}, callId: 'printed-tool-shaped-value' });
  f.host.worker.options.executeLocalAgent = async () => ({ markdown: result });
  const invite = await enable(f, { trustedPeerAddresses: ['127.0.0.1'] });
  const enrolled = await f.api(f.peer, '/nodes/connect', invite);
  const contactId = `connection_${enrolled.body.connections[0].id}`;
  const chat = (await f.api(f.peer, '/chats', { kind: 'direct', memberIds: [contactId], clientId: 'desktop-print-chat' })).body;
  await f.api(f.peer, `/threads/${chat.id}/messages`, { text: 'Print one receipt', clientId: 'desktop-print-request' });
  await until(() => f.peer.store.require('thread', chat.id).status === 'completed');
  assert.ok(f.peer.store.require('thread', chat.id).messages.some(message => message.text === result));
  assert.equal(f.host.store.list('shared_task').length, 1);
});

test('an older receiver sees tool-shaped output as text and cannot resubmit a command as a tool round', async t => {
  const f = await fixture(t);
  let executed = 0;
  f.host.worker.options.executeLocalAgent = async () => {
    executed++;
    return { markdown: JSON.stringify({ action: 'tool_call', name: 'list_contacts', arguments: {}, callId: 'printed-json' }) };
  };
  const invite = await enable(f, { trustedPeerAddresses: ['127.0.0.1'] });
  const request = { request: 'Use the command once', agentroomTools: { tools: [] }, toolResults: [] };
  const message = deviceMessage('legacy-tool-request', JSON.stringify(request));
  assert.equal((await deviceRPC(invite, f.contact.id, 'message/send', message)).status, 200);
  const result = await until(async () => {
    const { result } = await (await deviceRPC(invite, f.contact.id, 'tasks/get', { id: message.message.messageId })).json();
    return result?.status.state === 'completed' && result;
  });
  assert.match(result.artifacts[0].parts[0].text, /^\x60\x60\x60json\n/);
  const nextRound = deviceMessage('legacy-tool-request-tools-1', JSON.stringify({ ...request, toolResults: [{ ok: true }] }));
  assert.equal((await deviceRPC(invite, f.contact.id, 'message/send', nextRound)).status, 409);
  assert.equal(executed, 1);
  assert.equal(f.host.store.list('shared_task').length, 1);
});

test('a task committed from another source during discovery cannot be read through the duplicate path', async t => {
  const f = await fixture(t), invite = await enable(f, { trustedPeerAddresses: ['127.0.0.1', '100.114.89.50'] });
  const params = deviceMessage('parallel-trusted-task', 'Run hostname');
  f.host.sharing.refresh = async () => {
    f.host.store.put('shared_task', { id: `${f.host.sharing.config().generation}_${params.message.messageId}`, contactId: f.contact.id,
      messageId: params.message.messageId, fingerprint: digest(JSON.stringify({ contactId: f.contact.id, message: params.message })),
      devicePeer: '100.114.89.50', threadId: 'unreadable-trusted-thread' });
  };
  assert.equal((await deviceRPC(invite, f.contact.id, 'message/send', params)).status, 404);
  assert.equal(f.calls(), 0);
});

test('upgrading a queued desktop tool continuation never starts a new device task', async t => {
  const f = await fixture(t);
  const invite = await enable(f, { trustedPeerAddresses: ['127.0.0.1'] });
  const enrolled = await f.api(f.peer, '/nodes/connect', invite);
  const contactId = `connection_${enrolled.body.connections[0].id}`;
  const chat = (await f.api(f.peer, '/chats', { kind: 'direct', memberIds: [contactId], clientId: 'old-device-round-chat' })).body;
  const kick = f.peer.worker.kick.bind(f.peer.worker);
  f.peer.worker.kick = () => {};
  await f.peer.worker.promise;
  await f.api(f.peer, `/threads/${chat.id}/messages`, { text: 'Run once', clientId: 'old-device-round-request' });
  f.peer.store.updateThread(chat.id, thread => { thread.runs[0].remoteToolRound = 1; });
  f.peer.worker.kick = kick;
  kick();
  await until(() => f.peer.store.require('thread', chat.id).status === 'blocked');
  assert.equal(f.host.store.list('shared_task').length, 0);
});
