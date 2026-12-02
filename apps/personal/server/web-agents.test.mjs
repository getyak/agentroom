import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openFriendsService } from './friends-service.mjs';

test('the public workspace entry uses the Friends session and dispatches only granted agents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentroom-web-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'web.html'), 'AgentRoom Web');
  await writeFile(join(root, 'friends.html'), 'Friends');
  const requests = [];
  let clock = Date.now();
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ ...envelope, auth: req.headers.authorization });
    const result = { kind: 'message', messageId: 'reply-1', role: 'agent',
      parts: [{ kind: 'text', text: 'Verified reply' }] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: envelope.id, result }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  let pin;
  const service = await openFriendsService({
    dataDir: join(root, 'data'),
    staticDir: root,
    clock: () => clock,
    sendCode: async (_email, code) => { pin = code; },
    webAgents: [{ id: 'test-remote', name: 'Remote', url: 'http://127.0.0.1:' + upstream.address().port,
      token: 'test-upstream-token', emails: ['allowed@example.test'] }],
  });
  t.after(() => service.close());
  assert.equal(await (await fetch(service.origin)).text(), 'AgentRoom Web');
  assert.equal(await (await fetch(service.origin + '/app')).text(), 'AgentRoom Web');
  assert.equal(await (await fetch(service.origin + '/friends')).text(), 'Friends');
  const post = async (path, payload, cookie, origin = service.origin) => {
    const res = await fetch(service.origin + path, { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
      body: JSON.stringify(payload) });
    return { status: res.status, body: await res.json(), cookies: res.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
  };
  const signIn = async email => {
    const start = await post('/api/friends', { action: 'auth-start', email });
    const auth = await post('/api/friends', { action: 'auth-verify', challengeId: start.body.challengeId, code: pin }, start.cookies);
    assert.equal(auth.status, 200);
    return { cookie: auth.cookies, actorCode: auth.body.profile.code };
  };
  const agentPost = ({ cookie, actorCode } = {}, fields, origin) =>
    post('/api/web-agents', { ...fields, ...(actorCode && { actorCode }) }, cookie, origin);
  assert.equal((await agentPost(undefined, { action: 'list' })).status, 401);
  const stranger = await signIn('stranger@example.test');
  const owner = await signIn('allowed@example.test');
  assert.deepEqual((await agentPost(stranger, { action: 'list' })).body, { agents: [] });
  assert.equal((await agentPost(stranger, { action: 'chat', agentId: 'test-remote' })).status, 404);
  assert.equal((await agentPost({ ...owner, actorCode: stranger.actorCode }, { action: 'list' })).status, 409);
  assert.equal((await agentPost(owner, { action: 'list' }, 'https://another.example')).status, 403);
  async function signInAgain(previous) {
    clock += 60_001;
    const next = await signIn('allowed@example.test');
    assert.equal(next.actorCode, previous.actorCode);
    return next;
  }
  const secondOwner = await signInAgain(owner);
  const sessions = await post('/api/friends', { action: 'auth-sessions', actorCode: owner.actorCode }, owner.cookie);
  assert.equal(sessions.status, 200);
  assert.equal(sessions.body.sessions.length, 2);
  const otherSession = sessions.body.sessions.find(session => !session.current);
  assert.equal((await post('/api/friends', { action: 'auth-revoke-session', actorCode: stranger.actorCode, sessionId: otherSession.id }, stranger.cookie)).status, 404);
  assert.equal((await post('/api/friends', { action: 'auth-revoke-session', actorCode: owner.actorCode, sessionId: otherSession.id }, owner.cookie)).status, 200);
  assert.equal((await agentPost(secondOwner, { action: 'list' })).status, 401);
  assert.deepEqual((await agentPost(owner, { action: 'list' })).body, { agents: [{ id: 'test-remote', name: 'Remote' }] });
  const data = { action: 'send', agentId: 'test-remote', clientId: randomUUID(), text: 'First question' };
  const sent = await agentPost(owner, data);
  assert.equal(sent.status, 200);
  assert.equal((await agentPost(owner, data)).body.jobId, sent.body.jobId);
  assert.equal((await agentPost(owner, { ...data, text: 'Changed' })).status, 409);
  let reply;
  for (let tries = 0; tries < 30; tries++) {
    const chat = await agentPost(owner, { action: 'chat', agentId: 'test-remote' });
    reply = chat.body.turns.at(-1);
    if (reply.status !== 'queued' && reply.status !== 'running') break;
    await delay(100);
  }
  assert.equal(reply.status, 'completed');
  assert.equal(reply.reply, 'Verified reply');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].auth, 'Bearer test-upstream-token');
  assert.equal(requests[0].params.message.messageId, sent.body.jobId);
  assert.equal((await agentPost(owner, { action: 'chat', agentId: 'test-remote', before: reply.id })).body.turns.length, 0);
});
