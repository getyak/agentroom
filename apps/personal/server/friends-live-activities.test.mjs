import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { digest } from './store.mjs';

const sourceId = 'owned-workspace';
const sourceOrigin = 'https://workspace.example.test';
const tokens = ['a1'.repeat(32), 'b2'.repeat(32), 'c3'.repeat(32)];
const eightHours = 8 * 60 * 60 * 1000;

async function fixture(t, { enabled = true, push = () => 200 } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agentroom-live-activity-'));
  const codes = new Map();
  const deliveries = [];
  const events = new EventEmitter();
  let clock = Math.floor(Date.now() / 1000) * 1000;
  const start = on => openFriendsService({ dataDir, clock: () => clock,
    sendCode: (email, code) => codes.set(email, code),
    ...(on && { liveActivityPush: { environment: 'sandbox', send(payload) {
      deliveries.push(payload);
      events.emit('push');
      return push(payload, deliveries.length);
    } } }),
  });
  let service;
  t.after(async () => {
    await service?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  service = await start(enabled);

  async function call(path, auth = {}, body) {
    const response = await fetch(service.origin + path, {
      method: body ? 'POST' : 'GET', headers: { Origin: service.origin, 'Content-Type': 'application/json', ...auth },
      ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(3000),
    });
    return { status: response.status, headers: response.headers, value: await response.json() };
  }

  async function login(name = 'owner', browser = false) {
    clock += 61_000;
    const email = `${name}@example.test`;
    let auth = browser ? {} : { Authorization: `Bearer ${randomBytes(32).toString('base64url')}` };
    const started = await call('/api/friends', auth, { action: 'auth-start', email });
    assert.equal(started.status, 200);
    const verified = await call('/api/friends', auth, {
      action: 'auth-verify', challengeId: started.value.challengeId, code: codes.get(email), name,
    });
    assert.equal(verified.status, 200);
    auth = browser ? { Cookie: verified.headers.getSetCookie()[0].split(';')[0] }
      : { Authorization: `Bearer ${verified.value.sessionToken}` };
    return {
      auth, code: verified.value.profile.code,
      state: async () => (await call('/api/friends', auth)).value,
      directory: (action, values) => call('/api/friends', auth, { action, ...values }),
      live: (action, values) => call('/api/friends/live-activity', auth, { action, actorCode: verified.value.profile.code, ...values }),
    };
  }

  return { login, call, deliveries, advance: ms => { clock += ms; }, now: () => clock,
    get origin() { return service.origin; },
    async restart(on = enabled, beforeStart) {
      await service.close();
      service = undefined;
      if (beforeStart) {
        const db = new DatabaseSync(join(dataDir, 'friends.sqlite'));
        try { beforeStart(db); }
        finally { db.close(); }
      }
      service = await start(on);
    },
    async pushed(index) {
      const signal = AbortSignal.timeout(3000);
      while (deliveries.length < index) await once(events, 'push', { signal });
      return deliveries[index - 1];
    },
    row(id) {
      const db = new DatabaseSync(join(dataDir, 'friends.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT * FROM friend_live_activities WHERE id=?').get(id); }
      finally { db.close(); }
    },
    tokenReceipt(token) {
      const db = new DatabaseSync(join(dataDir, 'friends.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT * FROM friend_live_activity_token_receipts WHERE token_hash=?').get(digest(token)); }
      finally { db.close(); }
    },
  };
}

async function ok(pending) {
  const response = await pending;
  assert.equal(response.status, 200, JSON.stringify(response.value));
  return response.value;
}

async function registerSource(mac, id = sourceId, origin = sourceOrigin) {
  return ok(mac.directory('mobile-source-publish', { sourceId: id, sourceOrigin: origin, sourceName: 'Paired Mac', agents: [] }));
}

async function phoneProof(phone, origin = sourceOrigin) {
  return (await ok(phone.directory('mobile-proof', { sourceOrigin: origin }))).proof;
}

const tokenRequest = (registrationId, token = tokens[0], version = 1) => ({ registrationId, token, version, environment: 'sandbox' });
const sampleRequest = (registrationId, version, phase, id = sourceId) => ({ sourceId: id, registrationId, version, phase });

async function bind(phone, mac, id = sourceId) {
  const prepared = await ok(phone.live('prepare', { sourceId: id }));
  const { registrationId, bindSecret } = prepared;
  await ok(mac.live('bind', { sourceId: id, registrationId, bindSecret, phoneProof: await phoneProof(phone) }));
  return registrationId;
}

test('the Live Activity route is default off and only advertises to verified native sessions', async t => {
  const f = await fixture(t, { enabled: false });
  const phone = await f.login();
  await registerSource(phone);
  assert.equal((await phone.state()).liveActivityRegistration, undefined);
  assert.equal((await phone.live('prepare', { sourceId })).status, 404);
  await f.restart(true);
  const browser = await f.login('owner', true);
  assert.equal(browser.code, phone.code);
  assert.equal((await browser.state()).liveActivityRegistration, undefined);
  assert.equal((await browser.live('prepare', { sourceId })).status, 401);
  assert.equal((await phone.state()).liveActivityRegistration, true);
  assert.equal((await f.call('/api/friends/live-activity', {}, { action: 'prepare', actorCode: phone.code, sourceId })).status, 401);
  assert.equal(f.deliveries.length, 0);
});

test('bind pins the publishing Mac, exact native handset and origin proof, with bounded reservation', async t => {
  const f = await fixture(t);
  const mac = await f.login(), phone = await f.login(), secondDevice = await f.login(), stranger = await f.login('stranger');
  await registerSource(mac);
  await registerSource(secondDevice, 'second-source', 'https://other.example.test');
  const prepared = await phone.live('prepare', { sourceId });
  assert.equal(prepared.status, 200);
  const { registrationId, bindSecret, expiresAt } = prepared.value;
  assert.deepEqual(Object.keys(prepared.value).sort(), ['bindSecret', 'expiresAt', 'registrationId']);
  assert.match(prepared.headers.get('cache-control'), /no-store/);
  assert.equal(Date.parse(expiresAt), f.now() + 60_000);
  assert.notEqual(f.row(registrationId).bind_hash, bindSecret);
  const binding = { sourceId, registrationId, bindSecret, phoneProof: await phoneProof(phone) };

  assert.equal((await phone.live('token', tokenRequest(registrationId))).status, 404);
  assert.equal((await phone.live('bind', binding)).status, 404);
  assert.equal((await secondDevice.live('bind', binding)).status, 404);
  assert.equal((await secondDevice.live('bind', { ...binding, sourceId: 'second-source' })).status, 404);
  assert.equal((await stranger.live('bind', binding)).status, 404);
  assert.equal((await mac.live('bind', { ...binding, actorCode: stranger.code })).status, 409);
  assert.equal((await mac.live('bind', { ...binding, phoneProof: await phoneProof(secondDevice) })).status, 404);
  assert.equal((await mac.live('bind', { ...binding, phoneProof: await phoneProof(phone, 'https://other.example.test') })).status, 404);
  assert.equal((await mac.live('bind', { ...binding, bindSecret: 'a'.repeat(43) })).status, 404);

  assert.deepEqual(await ok(mac.live('bind', binding)), { ok: true });
  assert.deepEqual(await ok(mac.live('bind', binding)), { ok: true });
  assert.equal((await mac.live('token', tokenRequest(registrationId))).status, 404);
  assert.equal((await secondDevice.live('token', tokenRequest(registrationId))).status, 404);
  assert.equal((await phone.live('token', { ...tokenRequest(registrationId), environment: 'production' })).status, 400);
  assert.equal((await phone.live('prepare', { sourceId })).status, 409);
  const waiting = await ok(secondDevice.live('prepare', { sourceId }));
  const expiredProof = await phoneProof(secondDevice);
  f.advance(60_001);
  assert.equal((await mac.live('bind', { sourceId, registrationId: waiting.registrationId,
    bindSecret: waiting.bindSecret, phoneProof: expiredProof })).status, 404);
  assert.equal(f.deliveries.length, 0);
});

test('the latest phase and token converge, with no private identifiers in delivery payloads', async t => {
  const f = await fixture(t);
  const mac = await f.login(), phone = await f.login(), second = await f.login();
  await registerSource(mac);
  const id = await bind(phone, mac);
  await ok(mac.live('sample', sampleRequest(id, 1, 'queued')));
  await ok(mac.live('sample', sampleRequest(id, 2, 'running')));
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(await ok(phone.live('token', tokenRequest(id))), { ok: true });
  assert.deepEqual(await f.pushed(1), { token: tokens[0], phase: 'running', event: 'update',
    timestamp: f.now() / 1000, staleDate: f.now() / 1000 + 75 });
  await ok(mac.live('sample', sampleRequest(id, 2, 'running')));
  assert.equal((await mac.live('sample', sampleRequest(id, 2, 'queued'))).status, 409);
  assert.equal((await mac.live('sample', { ...sampleRequest(id, 3, 'running'), text: 'private' })).status, 400);
  assert.equal((await second.live('sample', sampleRequest(id, 3, 'failed'))).status, 404);
  assert.equal((await phone.live('sample', sampleRequest(id, 3, 'failed'))).status, 404);

  f.advance(1000);
  await ok(phone.live('token', tokenRequest(id, tokens[1], 2)));
  assert.equal((await f.pushed(2)).token, tokens[1]);
  assert.equal((await phone.live('token', tokenRequest(id, tokens[0], 1))).status, 409);
  assert.equal((await phone.live('token', tokenRequest(id, tokens[0], 3))).status, 409);
  const other = await bind(second, mac);
  assert.equal((await second.live('token', tokenRequest(other, tokens[0]))).status, 409);
  assert.equal((await second.live('token', tokenRequest(other, tokens[1]))).status, 409);

  f.advance(1000);
  await ok(mac.live('sample', sampleRequest(id, 3, 'completed')));
  assert.deepEqual(await f.pushed(3), { token: tokens[1], phase: 'completed', event: 'end', timestamp: f.now() / 1000 });
  assert.deepEqual(await ok(mac.live('sample', sampleRequest(id, 3, 'completed'))), { ok: true });
  assert.equal((await mac.live('sample', sampleRequest(id, 4, 'running'))).status, 409);
  assert.equal(f.row(id).token, null);
  assert.equal(f.deliveries.length, 3);
});

test('a held Live Activity lets a newly due registration deliver while its own next phase waits', async t => {
  const first = Promise.withResolvers();
  t.after(() => first.resolve(429));
  const f = await fixture(t, { push: (_payload, index) => index === 1 ? first.promise : 200 });
  const mac = await f.login(), phone = await f.login(), otherPhone = await f.login();
  await registerSource(mac);
  const id = await bind(phone, mac), otherId = await bind(otherPhone, mac);
  await ok(phone.live('token', tokenRequest(id)));
  await ok(otherPhone.live('token', tokenRequest(otherId, tokens[1])));
  await ok(mac.live('sample', sampleRequest(id, 1, 'running')));
  const held = await f.pushed(1);
  assert.equal(held.token, tokens[0]);

  f.advance(1000);
  await ok(mac.live('sample', sampleRequest(id, 2, 'waiting_for_input')));
  await ok(mac.live('sample', sampleRequest(otherId, 1, 'verifying')));
  assert.deepEqual(await f.pushed(2), { token: tokens[1], phase: 'verifying', event: 'update',
    timestamp: f.now() / 1000, staleDate: f.now() / 1000 + 75 });
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.row(id).last_attempt, held.timestamp * 1000);

  first.resolve(429);
  assert.deepEqual(await f.pushed(3), { token: tokens[0], phase: 'waiting_for_input', event: 'update',
    timestamp: f.now() / 1000, staleDate: f.now() / 1000 + 75 });
  await ok(mac.live('sample', sampleRequest(id, 2, 'waiting_for_input')));
  assert.equal(f.row(id).attempt, 0, 'the old response must not schedule a retry of the newer generation');
  assert.equal(f.deliveries.length, 3);
});

test('Live Activity delivery admits at most three independent in-flight registrations', async t => {
  const deliveryTokens = [...tokens, 'd4'.repeat(32)];
  const held = deliveryTokens.map(() => Promise.withResolvers());
  t.after(() => held.forEach(item => item.resolve(200)));
  const f = await fixture(t, { push: (_payload, index) => held[index - 1].promise });
  const mac = await f.login();
  const phones = [];
  for (let index = 0; index < deliveryTokens.length; index++) phones.push(await f.login());
  await registerSource(mac);
  const ids = [];
  for (const [index, phone] of phones.entries()) {
    const id = await bind(phone, mac);
    ids.push(id);
    await ok(phone.live('token', tokenRequest(id, deliveryTokens[index])));
  }

  for (const id of ids) await ok(mac.live('sample', sampleRequest(id, 1, 'running')));
  assert.equal((await f.pushed(3)).token, deliveryTokens[2]);
  assert.equal(f.deliveries.length, 3);
  assert.equal(f.row(ids[3]).last_attempt, null);
  held[1].resolve(200);
  assert.equal((await f.pushed(4)).token, deliveryTokens[3]);
  assert.deepEqual(f.deliveries.map(({ token }) => token), deliveryTokens);
});

test('new phases preserve waiting order without reusing an in-flight Live Activity slot', async t => {
  const deliveryTokens = [...tokens, 'd4'.repeat(32), 'e5'.repeat(32)];
  const held = tokens.map(() => Promise.withResolvers());
  t.after(() => held.forEach(item => item.resolve(200)));
  const f = await fixture(t, { push: (_payload, index) => held[index - 1]?.promise ?? 200 });
  const mac = await f.login('first-owner'), otherMac = await f.login('second-owner');
  const phones = [];
  for (const [index, token] of deliveryTokens.entries()) {
    const first = index < tokens.length;
    phones.push({ phone: await f.login(first ? 'first-owner' : 'second-owner'), source: first ? mac : otherMac, token });
  }
  await registerSource(mac);
  await registerSource(otherMac);
  const registrations = [];
  for (const { phone, source, token } of phones) {
    const id = await bind(phone, source);
    await ok(phone.live('token', tokenRequest(id, token)));
    registrations.push({ id, token, source });
  }
  const sample = ({ source, id }, version, phase) => ok(source.live('sample', sampleRequest(id, version, phase)));
  for (const registration of registrations.slice(0, 3)) await sample(registration, 1, 'running');
  await f.pushed(3);
  const [earlier, later] = registrations.slice(3);
  f.advance(1000);
  await sample(earlier, 1, 'running');
  const firstDue = f.now();
  f.advance(1000);
  await sample(later, 1, 'running');
  f.advance(1000);
  await sample(earlier, 2, 'waiting_for_input');
  const earlierStaleDate = f.now() / 1000 + 75;
  assert.equal(f.row(earlier.id).due_at, firstDue);
  const renewed = registrations[0];
  f.advance(1000);
  await sample(renewed, 2, 'verifying');
  const renewedDue = f.now();
  f.advance(1000);
  await sample(renewed, 3, 'stopping');
  const coalescedDue = f.row(renewed.id).due_at;
  assert.equal(f.deliveries.length, 3);

  held[0].resolve(200);
  assert.deepEqual(await f.pushed(4), { token: earlier.token, phase: 'waiting_for_input', event: 'update',
    timestamp: f.now() / 1000, staleDate: earlierStaleDate });
  assert.equal((await f.pushed(5)).token, later.token);
  assert.deepEqual(await f.pushed(6), { token: renewed.token, phase: 'stopping', event: 'update',
    timestamp: f.now() / 1000, staleDate: f.now() / 1000 + 75 });
  assert.equal(coalescedDue, renewedDue);
});

test('failed delivery resumes after SQLite restart and withdrawal wins over pending running updates', async t => {
  const f = await fixture(t, { push: (_payload, count) => count === 1 ? 429 : 200 });
  const mac = await f.login(), phone = await f.login();
  await registerSource(mac);
  const id = await bind(phone, mac);
  await ok(phone.live('token', tokenRequest(id, tokens[2])));
  await ok(mac.live('sample', sampleRequest(id, 1, 'running')));
  assert.equal((await f.pushed(1)).phase, 'running');
  assert.equal(f.row(id).attempt, 1);
  f.advance(1000);
  await f.restart();
  const replay = await f.pushed(2);
  assert.equal(replay.phase, 'running');
  assert.equal(replay.timestamp, f.now() / 1000);
  assert.equal((await phone.live('withdraw', { sourceId, registrationId: id })).status, 404);
  f.advance(1000);
  await ok(mac.live('withdraw', { sourceId, registrationId: id }));
  assert.deepEqual(await f.pushed(3), { token: tokens[2], phase: 'unknown', event: 'end', timestamp: f.now() / 1000 });
  assert.equal((await mac.live('sample', sampleRequest(id, 2, 'running'))).status, 409);
  assert.equal(f.row(id).token, null);
});

test('a changed Live Activity phase can replace a scheduled future retry', async t => {
  const f = await fixture(t, { push: (_payload, count) => count < 3 ? 429 : 200 });
  const mac = await f.login(), phone = await f.login();
  await registerSource(mac);
  const id = await bind(phone, mac);
  await ok(phone.live('token', tokenRequest(id)));
  const running = sampleRequest(id, 1, 'running');
  await ok(mac.live('sample', running));
  await f.pushed(1);
  f.advance(1000);
  await ok(mac.live('sample', running));
  await f.pushed(2);
  const retryAt = f.now() + 5000;
  assert.equal(f.row(id).due_at, retryAt);

  f.advance(1000);
  await ok(mac.live('sample', sampleRequest(id, 2, 'verifying')));
  assert.deepEqual(await f.pushed(3), { token: tokens[0], phase: 'verifying', event: 'update',
    timestamp: f.now() / 1000, staleDate: f.now() / 1000 + 75 });
  assert.equal(f.row(id).attempt, 0);
});

test('a response from a closed registry cannot change the registration recovered on restart', async t => {
  const first = Promise.withResolvers();
  t.after(() => first.resolve(410));
  const f = await fixture(t, { push: (_payload, index) => index === 1 ? first.promise : 200 });
  const mac = await f.login(), phone = await f.login();
  await registerSource(mac);
  const id = await bind(phone, mac);
  await ok(phone.live('token', tokenRequest(id)));
  await ok(mac.live('sample', sampleRequest(id, 1, 'running')));
  const held = await f.pushed(1);
  f.advance(1000);
  await ok(mac.live('sample', sampleRequest(id, 2, 'verifying')));
  await f.restart();
  assert.deepEqual(await f.pushed(2), { token: held.token, phase: 'verifying', event: 'update',
    timestamp: held.timestamp + 1, staleDate: f.now() / 1000 + 75 });

  first.resolve(410);
  await ok(mac.live('sample', sampleRequest(id, 2, 'verifying')));
  assert.equal(f.row(id).token, held.token);
  assert.equal(f.row(id).due_at, null);
  assert.equal(f.deliveries.length, 2);
});

test('a crashed client without an ActivityKit token is released despite source heartbeats', async t => {
  const f = await fixture(t);
  const mac = await f.login(), phone = await f.login();
  await registerSource(mac);
  const abandoned = await bind(phone, mac);
  await ok(mac.live('sample', sampleRequest(abandoned, 1, 'queued')));
  f.advance(60_000);
  await ok(mac.live('sample', sampleRequest(abandoned, 2, 'running')));
  f.advance(60_000);
  assert.equal((await phone.live('token', tokenRequest(abandoned))).status, 404);
  assert.equal((await mac.live('sample', sampleRequest(abandoned, 3, 'running'))).status, 404);
  const recovered = await bind(phone, mac);
  assert.notEqual(recovered, abandoned);
  await ok(phone.live('token', tokenRequest(recovered)));
  await ok(mac.live('sample', sampleRequest(recovered, 1, 'running')));
  assert.equal((await f.pushed(1)).token, tokens[0]);
});

test('stopping a registration keeps retired token digests across accounts and disabled restarts until expiry', async t => {
  const inFlight = Promise.withResolvers();
  const f = await fixture(t, { push: () => inFlight.promise });
  const mac = await f.login(), phone = await f.login();
  const otherMac = await f.login('other'), otherPhone = await f.login('other');
  await registerSource(mac);
  await registerSource(otherMac);
  const id = await bind(phone, mac);
  const issued = f.now();
  await ok(phone.live('token', tokenRequest(id)));
  await ok(phone.live('token', tokenRequest(id, tokens[1], 2)));
  await ok(mac.live('sample', sampleRequest(id, 1, 'running')));
  assert.equal((await f.pushed(1)).token, tokens[1]);
  await ok(phone.live('stop', { registrationId: id }));
  inFlight.resolve(429);
  await Promise.resolve();
  assert.equal(f.row(id), undefined);
  await f.restart(false);
  await f.restart();
  const next = await bind(otherPhone, otherMac);
  for (const token of tokens.slice(0, 2)) {
    assert.equal((await otherPhone.live('token', tokenRequest(next, token))).status, 409);
    assert.deepEqual({ ...f.tokenReceipt(token) }, {
      token_hash: digest(token), registration_id: id, expires_at: issued + eightHours,
    });
  }
  await ok(otherPhone.live('token', tokenRequest(next, tokens[2])));
  f.advance(eightHours + 1);
  await bind(phone, mac);
  assert.equal(f.tokenReceipt(tokens[0]), undefined);
  assert.equal(f.tokenReceipt(tokens[1]), undefined);
  assert.equal(f.deliveries.length, 1);
});

test('migrating legacy token receipts preserves the active token and rejects replay after stop', async t => {
  const f = await fixture(t);
  const mac = await f.login(), phone = await f.login();
  await registerSource(mac);
  const id = await bind(phone, mac);
  await ok(phone.live('token', tokenRequest(id)));
  await f.restart(true, db => {
    db.exec(`
      DROP TABLE friend_live_activity_token_receipts;
      CREATE TABLE friend_live_activity_token_receipts (
        token_hash TEXT PRIMARY KEY,
        registration_id TEXT NOT NULL REFERENCES friend_live_activities(id) ON DELETE CASCADE
      );
      CREATE INDEX friend_live_activity_token_owner ON friend_live_activity_token_receipts(registration_id);
    `);
    db.prepare('INSERT INTO friend_live_activity_token_receipts VALUES (?,?)').run(digest(tokens[0]), id);
  });
  await ok(phone.live('token', tokenRequest(id)));
  await ok(phone.live('stop', { registrationId: id }));
  assert.equal(f.tokenReceipt(tokens[0])?.expires_at, f.now() + eightHours);
  const next = await bind(phone, mac);
  assert.equal((await phone.live('token', tokenRequest(next))).status, 409);
  assert.equal(f.deliveries.length, 0);
});

test('in-flight replies cannot resurrect stopped registrations or affect a rotated token', async t => {
  const first = Promise.withResolvers();
  const f = await fixture(t, { push: (_payload, count) => count === 1 ? first.promise : 200 });
  const mac = await f.login(), phone = await f.login();
  await registerSource(mac);
  const id = await bind(phone, mac);
  await ok(phone.live('token', tokenRequest(id)));
  await ok(mac.live('sample', sampleRequest(id, 1, 'running')));
  assert.equal((await f.pushed(1)).token, tokens[0]);
  f.advance(1000);
  await ok(phone.live('token', tokenRequest(id, tokens[1], 2)));
  await ok(mac.live('sample', sampleRequest(id, 2, 'waiting_for_input')));
  first.resolve(410);
  assert.deepEqual(await f.pushed(2), { token: tokens[1], phase: 'waiting_for_input', event: 'update',
    timestamp: f.now() / 1000, staleDate: f.now() / 1000 + 75 });
  assert.deepEqual(await ok(mac.live('stop', { registrationId: id })), { ok: true });
  assert.equal(f.row(id).token, tokens[1]);
  assert.deepEqual(await ok(phone.live('stop', { registrationId: id })), { ok: true });
  assert.deepEqual(await ok(phone.live('stop', { registrationId: id })), { ok: true });
  assert.equal(f.row(id), undefined);
  assert.equal((await mac.live('sample', sampleRequest(id, 3, 'running'))).status, 404);
});

test('expired leases, revoked login sessions and removed sources stop delivery', async t => {
  const f = await fixture(t);
  const mac = await f.login(), phone = await f.login();
  await registerSource(mac);
  let id = await bind(phone, mac);
  await ok(phone.live('token', tokenRequest(id)));
  await ok(mac.live('sample', sampleRequest(id, 1, 'running')));
  await f.pushed(1);
  f.advance(75_001);
  assert.equal((await mac.live('sample', sampleRequest(id, 2, 'running'))).status, 404);
  id = await bind(phone, mac);
  assert.equal((await phone.live('token', tokenRequest(id))).status, 409);
  await ok(phone.live('token', tokenRequest(id, tokens[1])));
  await ok(phone.directory('mobile-source-remove', { sourceId }));
  assert.equal(f.row(id), undefined);
  assert.equal((await mac.live('sample', sampleRequest(id, 1, 'running'))).status, 404);
  const replay = await mac.directory('mobile-source-publish', { sourceId, sourceOrigin, sourceName: 'Old Mac', agents: [] });
  assert.equal(replay.status, 403);
  assert.equal(replay.value.error.code, 'mobile_source_retired');
  const replacement = 'reconnected-workspace';
  await registerSource(mac, replacement);
  id = await bind(phone, mac, replacement);
  assert.equal((await phone.live('token', tokenRequest(id, tokens[1]))).status, 409);
  await ok(phone.live('token', tokenRequest(id, tokens[2])));
  await ok(mac.directory('auth-logout', { actorCode: mac.code }));
  assert.equal(f.row(id), undefined);
  assert.equal((await mac.live('sample', sampleRequest(id, 1, 'running', replacement))).status, 401);
  assert.equal(f.tokenReceipt(tokens[2])?.registration_id, id);
  assert.equal(f.deliveries.length, 1);
});

test('a registry request waiting for its body is reauthorized after phone logout', async t => {
  const f = await fixture(t);
  const mac = await f.login(), phone = await f.login();
  await registerSource(mac);
  const body = JSON.stringify({ action: 'prepare', actorCode: phone.code, sourceId });
  let pending;
  const result = new Promise((resolve, reject) => {
    pending = request(f.origin + '/api/friends/live-activity', { method: 'POST',
      headers: { ...phone.auth, 'Content-Type': 'application/json' } }, response => {
      response.resume(); resolve(response.statusCode);
    });
    pending.once('error', reject);
  });
  void result.catch(() => {});
  try {
    pending.write(body.slice(0, 20));
    await ok(phone.directory('auth-logout', { actorCode: phone.code }));
    pending.end(body.slice(20));
    assert.equal(await result, 401);
  } finally { pending.destroy(); }
  assert.equal(f.deliveries.length, 0);
});
