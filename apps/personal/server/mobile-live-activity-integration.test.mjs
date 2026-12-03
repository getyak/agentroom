import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { createPersonalServer } from './index.mjs';
import { digest } from './store.mjs';

const key = () => randomBytes(32).toString('base64url');

async function openPort() {
  const port = createServer().listen(0, '127.0.0.1');
  await once(port, 'listening');
  const number = port.address().port;
  await new Promise((resolve, reject) => port.close(error => error ? reject(error) : resolve()));
  return number;
}

async function post(origin, path, body, headers = {}) {
  const response = await fetch(origin + path, { method: 'POST', signal: AbortSignal.timeout(2500),
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const value = await response.json();
  assert.ok(response.ok, `${path}: ${value.error?.code ?? 'unexpected response'} (${response.status})`);
  return value;
}

test('the paired workspace relays an exact private run through Friends to ActivityKit APNs', { timeout: 10_000 }, async t => {
  const data = await mkdtemp(join(tmpdir(), 'agentroom-activity-handoff-'));
  const deliveries = [], events = new EventEmitter(), codes = new Map();
  let clock = Date.now(), friends, workspace;
  t.after(async () => {
    await workspace?.close();
    await friends?.close();
    await rm(data, { recursive: true, force: true });
  });
  friends = await openFriendsService({ dataDir: join(data, 'friends'), clock: () => clock,
    sendCode: (email, code) => codes.set(email, code), liveActivityPush: { environment: 'sandbox', send(payload) {
      deliveries.push(payload);
      events.emit('delivery');
      return { status: 200 };
    } } });
  const email = 'activity@example.test';
  const initial = { Authorization: `Bearer ${key()}` };
  const directory = (input, authentication = initial) => post(friends.origin, '/api/friends', input,
    { Origin: friends.origin, ...authentication });
  const initialChallenge = await directory({ action: 'auth-start', email });
  const phone = await directory({ action: 'auth-verify', challengeId: initialChallenge.challengeId, code: codes.get(email), name: 'Fixture Owner' });
  const auth = { Authorization: `Bearer ${phone.sessionToken}` };
  const ownerCode = phone.profile.code;
  const activity = (action, input) => post(friends.origin, '/api/friends/live-activity', { actorCode: ownerCode, action, ...input },
    { Origin: friends.origin, ...auth });
  const port = await openPort(), source = `http://127.0.0.1:${port}`, pairingCode = key();
  workspace = await createPersonalServer({ dataDir: join(data, 'workspace'), port: 0, friendsOrigin: friends.origin,
    assistantManager: false, discoverLocalAgents: async () => ({ agents: [] }), mobileCompanion: {
      port, publicOrigin: source, ownerCode, sourceName: 'Fixture Mac', pairingCodeHash: digest(pairingCode), agentIds: ['agent_fixture'],
    } });
  await workspace.listen();
  assert.equal(workspace.mobileCompanion.address().port, port);
  workspace.store.put('contact', { id: 'agent_fixture', kind: 'agent', name: 'Fixture Agent', added: true, availability: 'ready' });
  const desktop = (path, body) => post(`http://127.0.0.1:${workspace.address().port}`, '/api/' + path, body);
  clock += 61_000;
  const challenge = await desktop('friends', { action: 'auth-start', email });
  const mac = await desktop('friends', { action: 'auth-verify', challengeId: challenge.challengeId, code: codes.get(email) });
  assert.equal(mac.profile.code, ownerCode);

  const { proof } = await directory({ action: 'mobile-proof', sourceOrigin: source }, auth);
  const sourceAuth = { Authorization: `Bearer ${proof}` };
  const { sourceId, deviceToken } = await post(source, '/api/mobile/v1/pair', { pairingCode, deviceName: 'Fixture phone' }, sourceAuth);
  let published = false;
  for (let attempt = 0; attempt < 30 && !published; attempt++) {
    const catalog = await directory({ action: 'mobile-source-list' }, auth);
    published = catalog.sources.some(row => row.id === sourceId);
  }
  assert.ok(published, 'source catalog was published by the original device');

  // This fixture drives both saved run phases itself.
  await workspace.worker.close();
  const thread = await desktop('chats', { kind: 'direct', memberIds: ['agent_fixture'], clientId: randomUUID() });
  const stored = workspace.store.get('thread', thread.id);
  const run = workspace.store.appendRun(stored, { contactId: 'agent_fixture', mode: 'codex', text: 'synthetic owner prompt' });
  stored.messages.find(message => message.id === run.messageId).contactId = 'self';
  workspace.store.put('thread', stored);

  const prepared = await activity('prepare', { sourceId });
  const path = `/api/mobile/v1/threads/${thread.id}/runs/${run.id}/live-activity`;
  assert.deepEqual(await post(source, path, { registrationId: prepared.registrationId, bindSecret: prepared.bindSecret },
    { ...sourceAuth, 'X-AgentRoom-Device': deviceToken }), { ok: true });
  const token = 'ab'.repeat(32);
  await activity('token', { registrationId: prepared.registrationId, token, environment: 'sandbox', version: 1 });
  async function delivered(index) {
    const signal = AbortSignal.timeout(3000);
    while (deliveries.length <= index) await once(events, 'delivery', { signal });
    return deliveries[index];
  }
  const update = await delivered(0);
  assert.deepEqual(Object.keys(update).sort(), ['event', 'phase', 'staleDate', 'timestamp', 'token']);
  assert.equal(update.event, 'update');
  assert.equal(update.phase, 'queued');
  assert.equal(update.token, token);

  clock += 1000;
  workspace.store.updateThread(thread.id, current => { current.runs.find(row => row.id === run.id).status = 'completed'; });
  workspace.mobileCompanion.changed();
  const final = await delivered(1);
  assert.deepEqual(Object.keys(final).sort(), ['event', 'phase', 'timestamp', 'token']);
  assert.equal(final.event, 'end');
  assert.equal(final.phase, 'completed');
  assert.equal(final.token, token);
});
