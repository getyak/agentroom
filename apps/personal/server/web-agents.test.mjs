import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openFriendsService } from './friends-service.mjs';
import { WebAgentService } from './web-agents.mjs';

test('a hosted Agent batch read preserves a result that completed after the list snapshot', async t => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE people (code TEXT PRIMARY KEY);');
  db.prepare('INSERT INTO people VALUES (?), (?)').run('owner', 'other');
  const service = new WebAgentService({ db }, { mac() {} }, [], Date.now);
  t.after(async () => { await service.close(); db.close(); });
  const enqueue = db.prepare(`INSERT INTO web_agent_turns
    (id,owner,agent,binding,client_id,question,status,created,deadline,retry_at)
    VALUES (?,?, 'agent','binding',?,'Question',?,0,0,0)`);
  const finish = db.prepare("UPDATE web_agent_turns SET status='completed',reply='Result' WHERE id=?");
  const earlierJob = randomUUID(), earlierResult = randomUUID(), otherJob = randomUUID();
  enqueue.run(earlierJob, 'owner', randomUUID(), 'queued');
  enqueue.run(earlierResult, 'owner', randomUUID(), 'completed');
  enqueue.run(otherJob, 'other', randomUUID(), 'completed');
  const snapshot = service.latestReadSequence('owner', 'agent');
  assert.ok(snapshot > 0);
  finish.run(earlierJob);
  assert.ok(service.latestReadSequence('owner', 'agent') > snapshot);
  service.acknowledgeReadThrough('owner', 'agent', snapshot);
  assert.equal(service.unread('owner', 'agent'), 1);
  assert.equal(service.unread('other', 'agent'), 1);
  assert.equal(db.prepare("SELECT id FROM web_agent_turns WHERE owner='owner' AND read_at IS NULL").get().id, earlierJob);
});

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
    if (envelope.params?.message?.parts?.[0]?.text.includes('Lost dispatch receipt')) {
      req.socket.destroy();
      return;
    }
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
      token: 'test-upstream-token', emails: ['allowed@example.test', 'also-allowed@example.test'] }],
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

  const agentId = 'test-remote';
  const attachment = { name: 'brief.md', text: 'source from the picker' };
  const withFile = { action: 'send', agentId, clientId: randomUUID(), text: 'Read this', files: [attachment] };
  assert.equal((await agentPost(owner, { ...withFile, files: [{ ...attachment, name: '../brief.md' }] })).status, 400);
  const fileTurn = (await agentPost(owner, withFile)).body.jobId;
  assert.ok(fileTurn);
  assert.equal((await agentPost(owner, { ...withFile, files: [{ ...attachment, text: 'different' }] })).status, 409);
  const completedFile = await waitForTurn(fileTurn, 'completed');
  assert.deepEqual(completedFile.files, [{ name: attachment.name, bytes: Buffer.byteLength(attachment.text) }]);
  assert.match(requests.at(-1).params.message.parts[0].text, /source from the picker/);
  assert.deepEqual((await agentPost(owner, { action: 'export', agentId })).body.turns.at(-1).files, [attachment]);

  const lost = { action: 'send', agentId, clientId: randomUUID(), text: 'Lost dispatch receipt' };
  const id = (await agentPost(owner, lost)).body.jobId;
  const uncertain = await waitForTurn(id, 'unknown');
  assert.equal(uncertain.needsReview, true);
  assert.equal(uncertain.canRecheck, false);
  assert.equal((await agentPost(owner, lost)).body.jobId, id);
  assert.equal((await agentPost(owner, { ...lost, clientId: randomUUID() })).body.error.code, 'web_agent_result_unresolved');
  assert.equal((await agentPost(owner, { action: 'clear-history', agentId })).status, 409);
  assert.equal((await agentPost(owner, { action: 'acknowledge', agentId, jobId: id })).status, 200);
  assert.equal((await agentPost(owner, { action: 'clear-history', agentId })).status, 200);
  assert.equal((await agentPost(owner, { action: 'chat', agentId })).body.turns.length, 0);
  assert.equal((await agentPost(owner, { action: 'export', agentId })).body.turns.length, 0);
  assert.deepEqual((await agentPost(owner, withFile)).body, {jobId: fileTurn, cleared: true});
  assert.equal(requests.length, 3);

  const other = await signIn('also-allowed@example.test');
  assert.deepEqual((await agentPost(owner, { action: 'list' })).body, { agents: [{ id: agentId, name: 'Remote' }] });
  const db = new DatabaseSync(join(root, 'data', 'friends.sqlite'));
  t.after(() => db.close());
  const insert = db.prepare(`INSERT INTO web_agent_turns
    (id,owner,agent,binding,client_id,question,status,reply,created,deadline,retry_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const fixtureTurn = (actor, question, status = 'completed', reply = 'Café reply') => {
    const id = randomUUID();
    insert.run(id, actor.actorCode, agentId, 'fixture', randomUUID(), question, status, reply, clock, clock + 500_000, clock + 500_000);
    return id;
  };
  const firstResult = fixtureTurn(owner, 'Cafe\u0301 earliest', 'completed', 'Different reply');
  for (let index = 0; index < 36; index++) fixtureTurn(owner, `Question ${index}`);
  const queued = fixtureTurn(owner, 'Queued % literal', 'queued', null);
  const privateTurn = fixtureTurn(other, 'Other owner Café');
  const search = { action: 'search', agentId, query: '  CAFÉ  ' };
  const { body: firstPage } = await agentPost(owner, search);
  assert.equal(firstPage.turns.length, 35);
  assert.ok(firstPage.nextBefore);
  assert.ok(firstPage.turns.every(turn => turn.id !== privateTurn && turn.readVersion === undefined));
  const nextSearch = { ...search, before: firstPage.nextBefore, epoch: firstPage.epoch };
  const next = await agentPost(owner, nextSearch);
  assert.deepEqual(next.body.turns.map(turn => turn.text), ['Cafe\u0301 earliest', 'Question 0']);
  assert.equal(next.body.nextBefore, null);
  assert.equal((await agentPost(owner, { ...search, query: '%' })).body.turns[0].id, queued);
  assert.equal((await agentPost(owner, { ...search, query: 'x'.repeat(101) })).status, 400);
  assert.equal((await agentPost(other, { ...nextSearch, epoch: 0 })).status, 404);
  assert.equal((await agentPost(stranger, search)).status, 404);
  assert.equal((await agentPost(owner, { action: 'list' })).body.agents[0].unreadCount, 37);
  assert.equal((await agentPost(other, { action: 'list' })).body.agents[0].unreadCount, 1);
  const read = { action: 'read', agentId, epoch: firstPage.epoch };
  assert.equal((await agentPost(owner, { ...read, receipts: [{ id: privateTurn, version: 0 }, { id: queued, version: 0 }] })).body.unreadCount, 37);
  assert.equal((await agentPost(other, { ...read, epoch: 0, receipts: [{ id: firstResult, version: 0 }] })).body.unreadCount, 1);
  const observed = (await agentPost(owner, { action: 'chat', agentId })).body.turns.find(turn => turn.status === 'completed');
  assert.equal(typeof observed.readVersion, 'number');
  const receipt = { id: observed.id, version: observed.readVersion };
  assert.equal((await agentPost(owner, { ...read, receipts: [receipt] })).body.unreadCount, 36);
  assert.equal((await agentPost(owner, { ...read, receipts: [receipt] })).body.unreadCount, 36);
  db.prepare("UPDATE web_agent_turns SET status='unknown',error='Changed',reviewed_at=1 WHERE id=?").run(observed.id);
  assert.equal((await agentPost(owner, { ...read, receipts: [receipt] })).body.unreadCount, 37);
  const replaced = (await agentPost(owner, { action: 'chat', agentId })).body.turns.find(turn => turn.id === observed.id);
  assert.notEqual(replaced.readVersion, receipt.version);
  assert.equal((await agentPost(owner, { ...read, receipts: [{ id: observed.id, version: replaced.readVersion }] })).body.unreadCount, 36);
  db.prepare("UPDATE web_agent_turns SET status='cancelled' WHERE id=?").run(queued);
  const cleared = await agentPost(owner, { action: 'clear-history', agentId });
  assert.equal(cleared.status, 200);
  assert.equal((await agentPost(owner, nextSearch)).status, 409);
  assert.deepEqual((await agentPost(owner, search)).body.turns, []);
  assert.equal((await agentPost(owner, { ...read, receipts: [receipt] })).body.unreadCount, 0);
  assert.equal((await agentPost(other, search)).body.turns[0].id, privateTurn);

  async function waitForTurn(id, status) {
    for (let tries = 0; tries < 50; tries++) {
      const result = await agentPost(owner, { action: 'chat', agentId });
      const turn = result.body.turns.find(value => value.id === id);
      if (turn?.status === status) return turn;
      await delay(40);
    }
    assert.fail(`Expected turn status ${status}`);
  }
});
