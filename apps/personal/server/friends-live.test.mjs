import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { createPersonalServer } from './index.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'friends-live-'));
  const server = await openFriendsService({ dataDir: dir });
  t.after(async () => { await server.close(); await rm(dir, { recursive: true, force: true }); });
  return async name => {
    const headers = { Authorization: `Bearer ${randomBytes(32).toString('base64url')}`, 'Content-Type': 'application/json' };
    const call = async (action, body = {}) => {
      const response = await fetch(server.origin + '/api/friends', {
        ...(action && { method: 'POST', body: JSON.stringify({ action, ...body }) }), headers, signal: AbortSignal.timeout(13000),
      });
      return { status: response.status, value: await response.json() };
    };
    const registration = await call('register', { name, clientId: randomUUID() });
    assert.equal(registration.status, 200);
    return { code: registration.value.profile.code, call };
  };
}

test('a local workspace without Friends starts with an empty visitor inbox', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'friends-local-inbox-'));
  const server = await createPersonalServer({ dataDir, port: 0, friendsOrigin: '' });
  t.after(async () => { await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  await server.listen();
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/friends`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'card-inbox' }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { requests: [] });
});

test('stale profile-screen actions cannot share, add a friend or sign out under a different desktop account', async t => {
  const root = await mkdtemp(join(tmpdir(), 'friends-profile-actions-'));
  const outbox = new Map();
  const friends = await openFriendsService({ dataDir: join(root, 'friends'), sendCode: async (email, code) => { outbox.set(email, code); } });
  const app = await createPersonalServer({ dataDir: join(root, 'workspace'), friendsOrigin: friends.origin, port: 0 });
  t.after(async () => { await app.close(); await friends.close(); await rm(root, { recursive: true, force: true }); });
  await app.listen();
  const endpoint = `http://127.0.0.1:${app.address().port}/api/friends`;
  const call = async input => {
    const response = await fetch(endpoint, input && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    return { status: response.status, body: await response.json() };
  };
  const login = async email => {
    const started = await call({ action: 'auth-start', email });
    assert.equal(started.status, 200);
    const result = await call({ action: 'auth-verify', challengeId: started.body.challengeId, code: outbox.get(email) });
    assert.equal(result.status, 200);
    return result.body.profile.code;
  };
  const previous = await login('earlier-profile@example.test');
  assert.equal((await call({ action: 'auth-logout', expectedProfileCode: previous })).status, 200);
  const current = await login('current-profile@example.test');
  for (const action of [
    { action: 'invite', clientId: randomUUID() },
    { action: 'request', code: previous, version: 0 },
    { action: 'auth-logout' },
  ]) {
    const result = await call({ ...action, expectedProfileCode: previous });
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, 'friend_login_changed');
  }
  const fresh = (await call()).body;
  assert.equal(fresh.profile.code, current);
  assert.equal(fresh.invitation, null);
  assert.deepEqual(fresh.relationships, []);
  assert.equal((await call({ action: 'invite', clientId: randomUUID(), expectedProfileCode: current })).status, 200);
});

async function makeFriends(first, second) {
  const { value: { relationship } } = await first.call('request', { code: second.code, version: 0 });
  assert.equal((await second.call('respond', { code: first.code, version: relationship.version, decision: 'accept' })).status, 200);
}

test('the server wakes only relevant revision subscribers on an accepted message', async t => {
  const client = await fixture(t);
  const [alice, bob, outside] = await Promise.all(['Alice', 'Bob', 'Outside'].map(client));
  await makeFriends(alice, bob);
  const current = (await bob.call()).value.revision;
  assert.ok(Number.isInteger(current));
  const waiting = bob.call('watch', { revision: current });
  const sent = await alice.call('send', { code: bob.code, text: '立即送到', clientId: randomUUID() });
  assert.equal(sent.status, 200);
  const result = await waiting;
  assert.equal(result.status, 200);
  assert.ok(result.value.revision > current);
  assert.equal((await outside.call()).value.revision, 0);
  assert.deepEqual((await bob.call('messages', { code: alice.code })).value.messages, [sent.value.message]);
});

test('Friends direct replies retain their reference and bind it to the send receipt', async t => {
  const client = await fixture(t);
  const [alice, bob, other] = await Promise.all(['Alice', 'Bob', 'Other'].map(client));
  await makeFriends(alice, bob);
  await makeFriends(bob, other);
  const source = async text => (await alice.call('send', { code: bob.code, text, clientId: randomUUID() })).value.message;
  const first = await source('First message');
  const second = await source('Second message');
  const input = { code: alice.code, text: 'Reply body', clientId: randomUUID(), replyTo: first.id, actorCode: bob.code };
  const sent = await bob.call('send', input);
  assert.equal(sent.status, 200);
  assert.equal(sent.value.message.replyTo, first.id);
  assert.deepEqual(await bob.call('send', input), sent);
  assert.equal((await bob.call('send', { ...input, replyTo: second.id })).status, 409);
  assert.equal((await bob.call('send', { ...input, clientId: randomUUID(), replyTo: null })).status, 400);
  assert.equal((await alice.call('send', { ...input, code: bob.code, clientId: randomUUID() })).status, 409);
  assert.equal((await bob.call('send', { ...input, code: other.code, clientId: randomUUID() })).status, 403);
  const timeline = (await alice.call('messages', { code: bob.code })).value.messages;
  assert.equal(timeline.at(-1).replyTo, first.id);
  assert.equal(timeline[0].replyTo, undefined);
  assert.equal((await bob.call()).value.messageReplies, true);
});

test('Friends group reply references follow each member’s history visibility', async t => {
  const client = await fixture(t);
  const [host, early, late] = await Promise.all(['Host', 'Early', 'Late'].map(client));
  await makeFriends(host, early);
  await makeFriends(host, late);
  const { value: { room: { id: groupId } } } = await host.call('group-create', {
    title: 'Reply visibility', people: [early.code, late.code], clientId: randomUUID(),
  });
  assert.equal((await early.call('group-answer', { groupId, decision: 'join' })).status, 200);
  const targetAgentId = randomUUID(), claim = randomBytes(32).toString('base64url');
  assert.equal((await host.call('group-agent-add', { groupId, agentId: targetAgentId, name: 'Host Agent' })).status, 200);
  const first = await host.call('group-send', { groupId, text: 'Earlier message', clientId: randomUUID(), targetAgentId });
  assert.equal(first.status, 200);
  const { id: jobId } = (await host.call('group-work')).value.jobs[0];
  assert.equal((await host.call('group-claim', { jobId, claim })).status, 200);
  assert.equal((await late.call('group-answer', { groupId, decision: 'join' })).status, 200);
  const completed = await host.call('group-finish', { jobId, claim, text: 'Hidden Agent result', failed: false });
  assert.equal(completed.status, 200);
  const input = { groupId, text: 'Visible reply', clientId: randomUUID(), replyTo: first.value.message.id, actorCode: host.code };
  const sent = await host.call('group-send', input);
  assert.equal(sent.status, 200);
  assert.equal(sent.value.message.replyTo, first.value.message.id);
  assert.deepEqual(await host.call('group-send', input), sent);
  assert.equal((await early.call('group-send', { ...input, clientId: randomUUID() })).status, 409);
  assert.equal((await early.call('group-view', { groupId })).value.messages.at(-1).replyTo, input.replyTo);
  const followUp = { groupId, text: 'Public follow-up', clientId: randomUUID(), replyTo: completed.value.replyId, actorCode: host.code };
  const second = await host.call('group-send', followUp);
  assert.equal(second.status, 200);
  assert.equal(second.value.message.replyTo, followUp.replyTo);
  const lateTimeline = (await late.call('group-view', { groupId })).value.messages;
  assert.deepEqual(lateTimeline.map(({ id, text, replyTo }) => ({ id, text, replyTo })),
    [{ id: sent.value.message.id, text: input.text, replyTo: undefined },
      { id: second.value.message.id, text: followUp.text, replyTo: undefined }]);
  assert.equal((await late.call('group-send', { ...input, clientId: randomUUID(), actorCode: late.code })).status, 403);
  assert.equal((await late.call('group-send', { ...followUp, clientId: randomUUID(), actorCode: late.code })).status, 403);
});

test('friends join a shared room and only the authorizing desktop can complete each Agent request', async t => {
  const client = await fixture(t);
  const [alice, bob, outside] = await Promise.all(['Mac mini', 'MacBook', 'Outside'].map(client));
  await makeFriends(alice, bob);
  const create = { title: '两台 Mac', people: [bob.code], clientId: randomUUID() };
  const created = await alice.call('group-create', create);
  assert.equal(created.status, 200);
  const { room } = created.value;
  const groupId = room.id;
  assert.deepEqual(await alice.call('group-create', create), created);
  assert.equal((await outside.call('group-view', { groupId })).status, 403);
  assert.equal((await bob.call('group-view', { groupId })).status, 403);
  assert.equal((await bob.call()).value.rooms[0].membership, 'invited');

  await alice.call('group-send', { groupId, text: '가입 전', clientId: randomUUID() });
  assert.equal((await bob.call('group-answer', { groupId, decision: 'join' })).status, 200);
  assert.deepEqual((await bob.call('group-view', { groupId })).value.messages, []);

  const agentA = randomUUID(), agentB = randomUUID();
  assert.equal((await alice.call('group-agent-add', { groupId, agentId: agentA, name: 'Mini Codex' })).status, 200);
  assert.equal((await bob.call('group-agent-add', { groupId, agentId: agentB, name: 'Book Codex' })).status, 200);
  assert.equal((await bob.call('group-agent-remove', { groupId, agentId: agentA })).status, 403);
  assert.equal((await alice.call('group-view', { groupId })).value.agents.length, 2);

  const payload = { groupId, text: '请回答 mini 问候', targetAgentId: agentB, clientId: randomUUID() };
  const sent = await alice.call('group-send', payload);
  assert.equal(sent.status, 200);
  assert.deepEqual(await alice.call('group-send', payload), sent);
  assert.equal((await alice.call('group-work')).value.jobs.length, 0);
  const jobs = (await bob.call('group-work')).value.jobs;
  assert.equal(jobs.length, 1);
  const jobId = jobs[0].id;
  const claim = randomBytes(32).toString('base64url');
  assert.equal((await alice.call('group-claim', { jobId, claim })).status, 403);
  const claimed = await bob.call('group-claim', { jobId, claim });
  assert.equal(claimed.status, 200);
  assert.ok(claimed.value.context.messages.some(message => message.text === payload.text));
  assert.ok(!claimed.value.context.messages.some(message => message.text === '가입 전'));
  assert.equal((await bob.call('group-claim', { jobId, claim: randomBytes(32).toString('base64url') })).status, 409);
  const completion = { jobId, claim, text: 'https://example.test/agent-result', failed: false, receiptVersion: 1 };
  const received = await bob.call('group-finish', completion);
  assert.equal(received.status, 200);
  assert.deepEqual(await bob.call('group-finish', completion), received);
  assert.deepEqual(received.value.receipt, {
    version: 1, state: 'committed', clientId: jobId, messageId: received.value.replyId,
  });
  assert.equal((await bob.call('group-finish', { ...completion, text: 'Different response' })).status, 409);
  const messages = (await alice.call('group-view', { groupId })).value.messages;
  assert.equal(messages.at(-1).agentId, agentB);
  assert.equal(messages.at(-1).from, bob.code);
  assert.equal(messages.at(-1).text, completion.text);
  assert.deepEqual(messages.at(-1).content, { version: 1, parts: [{ type: 'link', url: completion.text }] });
  assert.equal(messages.at(-1).receipt, undefined);
  assert.equal(messages.find(message => message.id === sent.value.message.id).jobState, 'finished');

  const sentBack = await bob.call('group-send', { groupId, targetAgentId: agentA, text: '回复 MacBook', clientId: randomUUID() });
  assert.equal(sentBack.status, 200);
  const backId = (await alice.call('group-work')).value.jobs[0].id;
  assert.equal((await alice.call('group-claim', { jobId: backId, claim })).status, 200);
  assert.equal((await alice.call('group-agent-remove', { groupId, agentId: agentA })).status, 200);
  assert.equal((await alice.call('group-finish', { jobId: backId, claim, text: '已经撤销', failed: false })).status, 409);
});

test('Agent context and delayed replies never reveal hidden history to a new member', async t => {
  const client = await fixture(t);
  const [host, late, newest] = await Promise.all(['Host', 'Late', 'Newest'].map(client));
  await makeFriends(host, late);
  await makeFriends(host, newest);
  const { value: { room } } = await host.call('group-create', { title: 'Private history', people: [late.code, newest.code], clientId: randomUUID() });
  const groupId = room.id, targetAgentId = randomUUID(), claim = randomBytes(32).toString('base64url');
  await host.call('group-agent-add', { groupId, agentId: targetAgentId, name: 'Host Codex' });
  await host.call('group-send', { groupId, text: 'Earlier context', clientId: randomUUID(), targetAgentId });
  const oldJob = (await host.call('group-work')).value.jobs[0];
  assert.equal((await host.call('group-claim', { jobId: oldJob.id, claim })).status, 200);
  assert.equal((await late.call('group-answer', { groupId, decision: 'join' })).status, 200);
  assert.equal((await host.call('group-finish', { jobId: oldJob.id, claim, text: 'Quotes earlier context', failed: false })).status, 200);
  assert.deepEqual((await late.call('group-view', { groupId })).value.messages, []);
  await late.call('group-send', { groupId, text: 'Visible request', clientId: randomUUID(), targetAgentId });
  const freshJob = (await host.call('group-work')).value.jobs[0];
  const fresh = await host.call('group-claim', { jobId: freshJob.id, claim });
  assert.deepEqual(fresh.value.context.messages.map(message => message.text), ['Visible request']);
  assert.equal((await newest.call('group-answer', { groupId, decision: 'join' })).status, 200);
  assert.equal((await host.call('group-finish', { jobId: freshJob.id, claim, text: 'Answers visible request', failed: false })).status, 200);
  assert.deepEqual((await newest.call('group-view', { groupId })).value.messages, []);
  assert.equal((await late.call('group-view', { groupId })).value.messages.at(-1)?.text, 'Answers visible request');
});

test('verified Friends use source Pi and A2A, and approved MCP resumes once after the source restarts', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'friends-source-workspaces-'));
  const outbox = new Map(), applications = [];
  const friends = await openFriendsService({ dataDir: join(root, 'friends'), sendCode: async (email, code) => { outbox.set(email, code); } });
  const toolCalls = [];
  const mcp = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const rpc = JSON.parse(body);
    if (rpc.method === 'notifications/initialized') return response.writeHead(202).end();
    let result;
    if (rpc.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
    else if (rpc.method === 'tools/list') result = { tools: [{
      name: request.url === '/private' ? 'write_private' : 'write_shared',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
    }] };
    else if (rpc.method === 'tools/call') {
      toolCalls.push(rpc.params);
      result = { content: [{ type: 'text', text: 'APPROVED_MCP_RECEIPT' }] };
    } else return response.writeHead(400).end();
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  await new Promise(resolve => mcp.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await Promise.all(applications.map(app => app.close()));
    await friends.close();
    await new Promise(resolve => mcp.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const sourceChanges = new EventEmitter();
  const invocations = [], providerCalls = [];
  let transientClaimFailures = 0;
  const start = async (name, options = {}) => {
    const open = async () => {
      const app = await createPersonalServer({ dataDir: join(root, name), port: 0, friendsOrigin: friends.origin,
        codexCommand: '/missing', discoverLocalAgents: async () => ({ agents: [] }), nodePollMs: 0, ...options });
      applications.push(app);
      await app.listen();
      return app;
    };
    let app = await open();
    const call = async (path, body) => {
      const response = await fetch(`http://127.0.0.1:${app.address().port}/api${path}`, {
        ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(12_000),
      });
      return { status: response.status, value: await response.json() };
    };
    const api = async (path, body) => {
      const { status, value } = await call(path, body);
      assert.ok(status < 300, JSON.stringify(value));
      return value;
    };
    const act = (action, body = {}) => api('/friends', { action, ...body });
    const email = `${name}@example.test`, { challengeId } = await act('auth-start', { email });
    const { profile, auth } = await act('auth-verify', { challengeId, code: outbox.get(email), name });
    assert.equal(auth.signedIn, true);
    return { get app() { return app; }, call, api, act, code: profile.code,
      async reopen() { await app.close(); app = await open(); } };
  };
  const [source, peer] = await Promise.all([
    start('source', {
      discoverLocalAgents: async () => ({ agents: [{ id: 'pi', name: 'Pi', installed: true, auth: { status: 'configured' }, execution: { supported: true } }] }),
      onChange: () => sourceChanges.emit('change'),
      friendsFetch: async (url, options) => {
        if (toolCalls.length && !transientClaimFailures && options.body && JSON.parse(options.body).action === 'group-claim') {
          transientClaimFailures++;
          return Response.json({ error: { code: 'friends_unreachable' } }, { status: 503 });
        }
        return fetch(url, options);
      },
      executeLocalAgent: async ({ id, prompt, toolSession }) => {
        const call = async (name, args) => {
          const response = await fetch(toolSession.endpoint, {
            method: 'POST', headers: { Authorization: `Bearer ${toolSession.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, arguments: args, callId: name }),
          });
          const result = await response.json();
          assert.equal(response.status, 200, JSON.stringify(result));
          return result.result;
        };
        const observed = { id, prompt, toolNames: toolSession.toolNames };
        invocations.push(observed);
        observed.contacts = await call('list_contacts', {});
        observed.tools = (await call('mcp_search', { query: 'write' })).tools;
        assert.deepEqual(observed.tools.map(tool => tool.name), ['write_shared']);
        const notes = { name: 'Source notes.md', text: '# Notes from the source workspace' };
        const attachment = await call('group_reply_file', notes);
        assert.equal(attachment.staged, true);
        assert.deepEqual(await call('group_reply_file', notes), attachment);
        const tool = observed.tools[0];
        observed.approval = await call('mcp_request', { connectionId: tool.connectionId, catalogFingerprint: tool.catalogFingerprint,
          toolName: tool.name, arguments: { value: 'synthetic approved value' } });
        return { markdown: 'Pi source reply' };
      },
    }),
    start('peer', { executeLocalAgent: async () => { throw new Error('Recipient must not execute the source agent'); } }),
  ]);
  const { relationship } = await source.act('request', { code: peer.code, version: 0 });
  await peer.act('respond', { code: source.code, version: relationship.version, decision: 'accept' });
  const { room: { id: groupId } } = await source.act('group-create', { title: 'Shared work', people: [peer.code], clientId: randomUUID() });
  await peer.act('group-answer', { groupId, decision: 'join' });
  await source.api('/contacts');
  const pi = await source.api('/contacts', { kind: 'agent', name: 'Source Pi', handle: 'source_pi', instructions: 'source persona', binding: { type: 'local', localAgentId: 'pi' }, clientId: randomUUID() });
  const privateContact = await source.api('/contacts', { kind: 'agent', name: 'PRIVATE_AGENT_SENTINEL', handle: 'private_agent', binding: { type: 'local', localAgentId: 'pi' }, clientId: randomUUID() });
  source.app.store.put('memory', { id: 'private-memory', text: 'PRIVATE_MEMORY_SENTINEL' });
  const privateChat = await source.api('/chats', { kind: 'direct', memberIds: [pi.id], clientId: randomUUID() });
  for (const [path, name, threadOnly] of [['/shared', 'write_shared', false], ['/private', 'write_private', true]]) {
    const connection = await source.api('/connections', { name, type: 'mcp', url: `http://127.0.0.1:${mcp.address().port}${path}` });
    await source.api(`/mcp/access/${connection.id}`, { version: 0, enabled: true, contactIds: threadOnly ? [] : [pi.id],
      ...(threadOnly && { threadContactIds: { [privateChat.id]: [pi.id] } }), threadIds: [privateChat.id], toolNames: [name], clientId: randomUUID() });
  }
  const remote = await source.api('/connections', { name: 'Source A2A', type: 'a2a', url: 'https://example.test/source-agent' });
  await source.api('/contacts');
  const share = contactId => source.api('/friends/group-codex', { action: 'add', groupId, contactId, recipients: [peer.code] });
  const localShare = await share(pi.id);
  const remoteShare = await share(`connection_${remote.id}`);
  assert.equal(localShare.access, 'source');
  assert.equal(remoteShare.access, 'source');
  const view = await peer.act('group-view', { groupId });
  assert.deepEqual(view.agents.map(agent => agent.id).sort(), [localShare.agentId, remoteShare.agentId].sort());
  const send = (agentId, text) => peer.act('group-send', { groupId, targetAgentId: agentId, text, clientId: randomUUID() });
  await send(localShare.agentId, 'Use my source Pi');
  const approval = await new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timeout); sourceChanges.off('change', check); };
    const check = () => {
      const threads = source.app.store.list('thread').filter(thread => thread.friendAgentGrant);
      const decision = threads.flatMap(thread => thread.decisions).find(item => item.state === 'pending');
      if (decision) { cleanup(); resolve(decision); }
      else if (threads.some(thread => thread.runs.some(run => ['blocked', 'failed'].includes(run.status)))) {
        cleanup();
        reject(new Error(JSON.stringify(threads.flatMap(thread => thread.runs.map(({ status, error }) => ({ status, error }))))));
      }
    };
    const timeout = setTimeout(() => { cleanup(); reject(new Error('No pending approval in the source workspace')); }, 12_000);
    sourceChanges.on('change', check);
    check();
  });
  assert.deepEqual(toolCalls, []);
  assert.equal(invocations[0].approval.executed, false);
  assert.ok((await source.api('/approvals')).approvals.some(item => item.id === approval.id));
  assert.deepEqual((await peer.api('/approvals')).approvals, []);
  const thread = source.app.store.list('thread').find(item => item.friendAgentGrant);
  assert.equal(thread.runs[0].status, 'completed');
  await source.reopen();
  const recovered = source.app.store.require('thread', thread.id);
  const deadline = Date.now() + 5000;
  while (!source.app.worker.options.friendsAgentCanDispatch(recovered)) {
    assert.ok(Date.now() < deadline, 'Source share did not recover');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const callRPC = source.app.worker.callRPC.bind(source.app.worker);
  source.app.worker.callRPC = async (connection, method, params, ...options) => {
    if (connection.id !== remote.id) return callRPC(connection, method, params, ...options);
    providerCalls.push({ connection: connection.id, method, text: params.message?.parts[0].text });
    return { kind: 'message', role: 'agent', messageId: 'synthetic-provider-result', parts: [{ kind: 'text', text: 'A2A source reply' }] };
  };
  await send(remoteShare.agentId, 'Use my source A2A');
  const command = { choice: 'approve', version: approval.version, clientId: randomUUID() };
  await source.api(`/decisions/${approval.id}`, command);
  const wait = async () => {
    for (;;) {
      const { revision } = await peer.api('/friends');
      const { messages } = await peer.act('group-view', { groupId });
      if (messages.filter(message => message.agentId).length === 2) return messages;
      if (messages.some(message => message.jobState === 'failed')) {
        const states = source.app.store.list('thread').flatMap(thread => thread.friendAgentGrant ? thread.runs : [])
          .map(({ status, error }) => ({ status, error }));
        assert.fail(JSON.stringify({ messages, states, invocations: invocations.length, providerCalls: providerCalls.length }));
      }
      await peer.api('/friends/watch', { revision });
    }
  };
  const messages = await wait();
  const piReply = messages.find(message => message.agentId === localShare.agentId);
  assert.match(piReply.text, /Pi source reply/);
  assert.match(piReply.text, /APPROVED_MCP_RECEIPT/);
  const files = piReply.content.parts.filter(part => part.type === 'file');
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'Source notes.md');
  const original = await peer.act('media-read', { actorCode: peer.code, groupId, messageId: piReply.id, id: files[0].id });
  assert.equal(Buffer.from(original.base64, 'base64').toString(), '# Notes from the source workspace');
  assert.equal(transientClaimFailures, 1);
  assert.equal(messages.find(message => message.agentId === remoteShare.agentId).text, 'A2A source reply');
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].id, 'pi');
  assert.ok(invocations[0].toolNames.includes('mcp_request'));
  assert.ok(invocations[0].prompt.includes('source persona'));
  assert.ok(!JSON.stringify(invocations[0]).includes(privateContact.id));
  assert.doesNotMatch(JSON.stringify(invocations[0]), /PRIVATE_AGENT_SENTINEL|PRIVATE_MEMORY_SENTINEL/);
  assert.equal(providerCalls.length, 1);
  assert.equal(providerCalls[0].connection, remote.id);
  assert.equal(providerCalls[0].method, 'message/send');
  assert.equal(JSON.parse(providerCalls[0].text).request, 'Use my source A2A');
  assert.doesNotMatch(providerCalls[0].text, /PRIVATE_AGENT_SENTINEL|PRIVATE_MEMORY_SENTINEL/);
  await source.api(`/decisions/${approval.id}`, command);
  assert.deepEqual(toolCalls, [{ name: 'write_shared', arguments: { value: 'synthetic approved value' } }]);
  assert.equal(peer.app.store.list('thread').length, 0);
  await source.api('/friends/group-codex', { action: 'remove', groupId, agentId: localShare.agentId });
  assert.equal((await peer.call('/friends', { action: 'group-send', groupId,
    targetAgentId: localShare.agentId, text: 'Revocation test', clientId: randomUUID() })).status, 409);
});

test('the local Friends endpoint pins email discovery and subsequent requests to the selected account', async t => {
  const root = await mkdtemp(join(tmpdir(), 'friends-local-email-'));
  const outbox = new Map();
  const accountChanges = [];
  let clock = Date.now();
  const friends = await openFriendsService({
    dataDir: join(root, 'service'), clock: () => clock, sendCode: async (email, code) => { outbox.set(email, code); },
  });
  const app = await createPersonalServer({ dataDir: join(root, 'desktop'), port: 0, friendsOrigin: friends.origin,
    discoverLocalAgents: async () => ({ agents: [] }), nodePollMs: 0,
    onChange: event => { if (event.friendsAccountChanged) accountChanges.push(event); } });
  t.after(async () => {
    await app.close();
    await friends.close();
    await rm(root, { recursive: true, force: true });
  });
  await app.listen();

  const call = async (action, fields = {}) => {
    const response = await fetch(`http://127.0.0.1:${app.address().port}/api/friends`, action && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...fields }),
    });
    return { status: response.status, value: await response.json() };
  };
  const enter = async (email, name) => {
    const { value: { challengeId } } = await call('auth-start', { email });
    const { status, value } = await call('auth-verify', { challengeId, code: outbox.get(email), name });
    assert.equal(status, 200);
    return value.profile;
  };
  const targetEmail = 'local-email-target@example.test';
  const target = await enter(targetEmail, 'Target');
  assert.deepEqual(await call('set-email-discovery', { expectedProfileCode: target.code, actorCode: target.code, enabled: true }),
    { status: 200, value: { emailDiscovery: true } });
  await call('auth-logout');
  const viewer = await enter('local-email-viewer@example.test', 'Viewer');

  const stale = { expectedProfileCode: target.code, actorCode: target.code };
  const current = { expectedProfileCode: viewer.code, actorCode: viewer.code };
  assert.equal((await call('set-email-discovery', { ...stale, enabled: true })).status, 409);
  assert.equal((await call()).value.emailDiscovery, false);
  assert.equal((await call('lookup-email', { ...stale, email: targetEmail })).status, 409);
  assert.deepEqual(await call('lookup-email', { ...current, email: targetEmail }),
    { status: 200, value: { person: target, relationship: null } });
  const request = { code: target.code, version: 0 };
  assert.equal((await call('request', { ...stale, ...request })).status, 409);
  assert.equal((await call('request', { ...current, ...request })).value.relationship.state, 'pending');
  const clientId = randomUUID();
  assert.equal((await call('invite', { ...stale, clientId })).status, 409);
  assert.equal((await call('invite', { ...current, clientId })).status, 200);

  accountChanges.length = 0;
  clock += 31 * 86_400_000;
  const expired = await call('set-email-discovery', { ...current, enabled: true });
  assert.equal(expired.status, 409);
  assert.equal(expired.value.error.code, 'friend_login_changed');
  assert.deepEqual(accountChanges, [{ agentCardInbox: true, friendsAccountChanged: true }]);
  assert.equal((await call()).value.auth.signedIn, false);
  assert.equal(accountChanges.length, 1);
});
