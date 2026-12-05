import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { createPersonalServer } from './index.mjs';

test('the owner can publish one approved memory excerpt to an exact Friends group audience', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-excerpt-'));
  const codes = new Map(), apps = new Set(), observed = [], changes = new EventEmitter();
  const friends = await openFriendsService({ dataDir: join(root, 'friends'), sendCode: async (email, code) => { codes.set(email, code); } });
  t.after(async () => {
    await Promise.all([...apps].map(app => app.close()));
    await friends.close();
    await rm(root, { recursive: true, force: true });
  });
  const excerpt = '  烈日下可以把纸箱放在门廊 📦\n  插销记得复位。\n';
  const privatePlan = 'PRIVATE_FUTURE_ADDRESS';
  let lostResponse = false, groupShares = 0;
  async function start(name, options = {}) {
    let app;
    async function open() {
      app = await createPersonalServer({ dataDir: join(root, name), port: 0, friendsOrigin: friends.origin,
        codexCommand: '/missing', discoverLocalAgents: async () => ({ agents: [] }), nodePollMs: 0, ...options });
      apps.add(app);
      await app.listen();
    }
    await open();
    async function call(path, body) {
      const response = await fetch(`http://127.0.0.1:${app.address().port}/api${path}`, {
        ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
      return { status: response.status, value: await response.json() };
    }
    async function api(path, body) {
      const { status, value } = await call(path, body);
      assert.ok(status < 300, JSON.stringify(value));
      return value;
    }
    const act = (action, fields) => api('/friends', { action, ...fields });
    const email = `${name}@example.test`, { challengeId } = await act('auth-start', { email });
    const { profile, auth } = await act('auth-verify', { challengeId, code: codes.get(email), name });
    assert.equal(auth.signedIn, true);
    return { api, call, act, code: profile.code, get app() { return app; },
      async restart() { await app.close(); apps.delete(app); await open(); } };
  }
  const [owner, peer, newcomer] = await Promise.all([
    start('owner', {
      discoverLocalAgents: async () => ({ agents: [{ id: 'pi', name: 'Pi', installed: true,
        auth: { status: 'configured' }, execution: { supported: true } }] }),
      onChange: () => changes.emit('run'),
      executeLocalAgent: async ({ prompt, toolSession }) => {
        observed.push({ prompt, toolNames: toolSession?.toolNames ?? [] });
        return { markdown: prompt.includes('纸箱放在门廊') ? '我看到了群里分享的纸箱安排。' : '群里没有分享搬家安排。' };
      },
      friendsFetch: async (url, options) => {
        const request = options.body && JSON.parse(options.body);
        if (request?.action !== 'group-share-excerpt') return fetch(url, options);
        groupShares++;
        assert.deepEqual(Object.keys(request).sort(), ['action', 'actorCode', 'audienceVersion', 'clientId', 'groupId', 'text']);
        const response = await fetch(url, options);
        if (response.ok && !lostResponse) {
          lostResponse = true;
          await response.body.cancel();
          throw new Error('Connection lost after Friends stored the message');
        }
        return response;
      },
    }),
    start('peer'),
    start('newcomer'),
  ]);
  for (const person of [peer, newcomer]) {
    const { relationship } = await owner.act('request', { code: person.code, version: 0 });
    await person.act('respond', { code: owner.code, version: relationship.version, decision: 'accept' });
  }
  const group = async (title, people) => (await owner.act('group-create', { title, people, clientId: randomUUID() })).room.id;
  const groupId = await group('Moving weekend', [peer.code, newcomer.code]);
  const otherId = await group('Another room', [peer.code, newcomer.code]);
  for (const id of [groupId, otherId]) await peer.act('group-answer', { groupId: id, decision: 'join' });
  await owner.api('/contacts');
  const agent = await owner.api('/contacts', { kind: 'agent', name: 'Owner Pi', handle: 'owner_pi',
    binding: { type: 'local', localAgentId: 'pi' }, clientId: randomUUID() });
  const endpoint = `/contacts/${agent.id}/workspace`;
  const original = `🔑 ${privatePlan}\n${excerpt}Other private detail`;
  const save = (expectedRevision, text) => owner.api(endpoint, {
    path: 'MEMORY.md', expectedRevision, text, clientId: randomUUID(),
  });
  const { revision } = await save(0, original.replaceAll('\n', '\r\n'));
  const direct = await owner.api('/chats', { kind: 'direct', memberIds: [agent.id], clientId: randomUUID() });
  const { runs: [privateRun] } = await owner.api(`/threads/${direct.id}/messages`, { text: '帮我回顾记下的搬家计划', clientId: randomUUID() });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      changes.off('run', check);
      reject(new Error('The private Agent run did not finish'));
    }, 5000);
    const check = () => {
      const run = owner.app.store.require('thread', direct.id).runs.find(item => item.id === privateRun.id);
      if (!['completed', 'failed', 'blocked', 'cancelled'].includes(run?.status)) return;
      clearTimeout(timeout);
      changes.off('run', check);
      if (run.status === 'completed') resolve();
      else reject(new Error(run.error ?? run.status));
    };
    changes.on('run', check);
    check();
  });
  const privatePrompt = observed.shift().prompt;
  for (const text of [privatePlan, '纸箱放在门廊', 'Other private detail']) assert.ok(privatePrompt.includes(text));
  const read = (person, id = groupId) => person.act('group-view', { groupId: id });
  const { shareAudience: audienceVersion } = await read(owner);
  const { shareAudience: otherAudience } = await read(owner, otherId);
  const share = id => owner.api('/friends/group-codex', { action: 'add', groupId: id, contactId: agent.id, recipients: [peer.code] });
  const a = await share(groupId), b = await share(otherId);
  async function ask(id, agentId) {
    await peer.act('group-send', { groupId: id, targetAgentId: agentId, text: '下个月要搬到哪里？', clientId: randomUUID() });
    while (true) {
      const { revision } = await peer.api('/friends');
      const { messages } = await read(peer, id);
      const question = messages.filter(message => message.targetAgentId === agentId).at(-1);
      assert.notEqual(question?.jobState, 'failed', JSON.stringify(messages));
      const answer = messages.at(-1);
      if (question?.jobState === 'finished' && answer?.agentId === agentId) return answer.text;
      await peer.api('/friends/watch', { revision });
    }
  }
  assert.match(await ask(groupId, a.agentId), /没有分享搬家安排/);
  assert.doesNotMatch(observed[0].prompt, /PRIVATE_FUTURE_ADDRESS|纸箱放在门廊|Other private detail/);
  const startIndex = original.indexOf(excerpt);
  const command = { path: 'MEMORY.md', revision, start: startIndex, end: startIndex + excerpt.length, text: excerpt,
    groupId, audienceVersion, actorCode: owner.code, clientId: randomUUID() };
  const route = `${endpoint}/share-excerpt`;
  const attempt = (fields = {}) => owner.call(route, { ...command, ...fields });
  assert.equal((await attempt({ actorCode: peer.code })).status, 409);
  assert.equal((await attempt({ groupId: otherId, clientId: randomUUID() })).status, 409);
  assert.equal((await attempt({ text: `${excerpt}${privatePlan}` })).status, 400);
  assert.equal((await attempt({ end: startIndex + excerpt.indexOf('📦') + 1 })).status, 400);
  assert.equal((await attempt({ revision: revision + 1 })).value.error.code, 'workspace_revision_conflict');
  assert.equal((await peer.call('/friends', { action: 'group-share-excerpt', ...command })).status, 400);
  await newcomer.act('group-answer', { groupId: otherId, decision: 'join' });
  assert.equal((await attempt({ groupId: otherId, audienceVersion: otherAudience, clientId: randomUUID() })).value.error.code, 'group_share_audience_changed');
  assert.ok(!(await read(newcomer, otherId)).messages.some(message => message.text === excerpt));
  assert.ok(!(await read(peer)).messages.some(message => message.text === excerpt));
  await newcomer.act('group-answer', { groupId: otherId, decision: 'leave' });
  const approved = { audienceVersion: (await read(owner)).shareAudience, clientId: randomUUID() };
  assert.equal((await attempt(approved)).status, 503);
  await save(revision, 'The private file has since changed.');
  await owner.restart();
  const receipt = await attempt(approved);
  assert.equal(receipt.status, 200, JSON.stringify(receipt.value));
  assert.deepEqual(Object.keys(receipt.value).sort(), ['groupId', 'messageId']);
  assert.deepEqual(await attempt(approved), receipt);
  assert.equal((await attempt({ ...approved, groupId: otherId })).status, 409);
  assert.equal(groupShares, 4);
  const messages = (await read(peer)).messages.filter(message => message.id === receipt.value.messageId || message.text === excerpt);
  assert.equal(messages.length, 1);
  const { id, from, text, content, ...metadata } = messages[0];
  assert.deepEqual([id, from, text], [receipt.value.messageId, owner.code, excerpt]);
  assert.deepEqual(content, { version: 1, parts: [{ type: 'text', text: excerpt }] });
  assert.deepEqual(Object.keys(metadata).sort(), ['createdAt', 'name']);
  assert.match(await ask(groupId, a.agentId), /看到了群里分享的纸箱安排/);
  assert.match(await ask(otherId, b.agentId), /没有分享搬家安排/);
  assert.match(observed[1].prompt, /纸箱放在门廊/);
  assert.doesNotMatch(observed[2].prompt, /纸箱放在门廊/);
  for (const { prompt, toolNames } of observed) {
    assert.doesNotMatch(prompt, /PRIVATE_FUTURE_ADDRESS|Other private detail|MEMORY\.md/);
    assert.ok(!toolNames.includes('workspace_read'));
  }
  await newcomer.act('group-answer', { groupId, decision: 'join' });
  const lateView = await read(newcomer);
  assert.ok(!lateView.messages.some(message => message.id === id || message.text.includes('纸箱')));
  assert.ok(!lateView.agents.some(agent => agent.id === a.agentId));
});
