import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FriendsClient } from './friends-client.mjs';
import { openFriendsService } from './friends-service.mjs';
import { PersonalStore } from './store.mjs';

const serverName = 'matrix.example.test';
const sessionPath = '/api/friends/matrix-session';

async function fixture(t, configured = true) {
  const root = await mkdtemp(join(tmpdir(), 'agentroom-managed-matrix-'));
  let secret = randomBytes(32).toString('base64url');
  const logins = [];
  let reply = value => value;
  const matrix = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/_matrix/client/v3/login');
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.authorization, undefined);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { type, token, device_id, initial_device_display_name } = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(type, 'org.matrix.login.jwt');
      assert.equal(initial_device_display_name, 'AgentRoom');
      const [header, payload, signature] = token.split('.');
      assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'HS256');
      assert.equal(signature, createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url'));
      const claims = JSON.parse(Buffer.from(payload, 'base64url'));
      assert.equal(claims.iss, 'agentroom-friends');
      assert.deepEqual(claims.aud, ['agentroom-matrix']);
      assert.match(claims.sub, /^ar_[a-f0-9]{64}$/);
      assert.ok(claims.exp > claims.iat && claims.exp - claims.iat <= 60);
      logins.push({ claims, deviceId: device_id });
      const credentials = await reply({
        user_id: `@${claims.sub}:${serverName}`,
        device_id,
        access_token: 'syt_' + randomBytes(32).toString('base64url'),
        home_server: serverName,
        well_known: { 'm.homeserver': { base_url: 'https://elsewhere.example.test' } },
      });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(credentials));
    } catch (error) {
      response.writeHead(500);
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise(resolve => matrix.listen(0, '127.0.0.1', resolve));
  const homeserver = `http://127.0.0.1:${matrix.address().port}`;
  let now = Date.now();
  const outbox = new Map();
  const stores = [];
  let service;
  const start = options => openFriendsService({
    dataDir: join(root, 'service'), clock: () => now,
    sendCode: async (email, code) => { outbox.set(email, code); },
    ...(configured && { managedMatrix: { homeserver, serverName, secret } }),
    ...options,
  });
  t.after(async () => {
    for (const store of stores) store.close();
    await service?.close();
    await new Promise(resolve => matrix.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  service = await start();
  // Secret rotation restarts the fixture on the same port. Keep the next
  // authentication request off connections belonging to the closed server.
  const freshConnection = (url, options) => fetch(url, {
    ...options, headers: { ...options?.headers, Connection: 'close' },
  });
  const makeClient = (fetchRequest = freshConnection) => {
    const store = new PersonalStore(join(root, randomUUID()));
    stores.push(store);
    return new FriendsClient(store, { origin: service.origin, fetch: fetchRequest });
  };
  const raw = (body, headers = {}, path = sessionPath) => fetch(service.origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return {
    makeClient, raw, outbox, homeserver, logins,
    get origin() { return service.origin; },
    advance: ms => { now += ms; },
    handleReply: handler => { reply = handler; },
    async rotateSecret() {
      const { origin, port } = service;
      await service.close();
      secret = randomBytes(32).toString('base64url');
      service = await start({ origin, port });
    },
  };
}

async function login(client, fixture, email, name = 'Test profile') {
  const { challengeId } = await client.act({ action: 'auth-start', email });
  return client.act({ action: 'auth-verify', challengeId, code: fixture.outbox.get(email), name });
}

test('managed sessions reuse one verified profile across devices, logins and JWT signing-key rotation', async t => {
  const f = await fixture(t);
  const first = f.makeClient(), second = f.makeClient();
  assert.equal(first.managedMatrixAccount(), null);
  assert.equal((await first.state()).managedMatrix, true);
  const alice = 'managed-alice@example.test';
  const state = await login(first, f, alice);
  assert.equal(state.managedMatrix, true);
  assert.ok(state.profile.code);
  const deviceId = randomUUID();
  const one = await first.openManagedMatrix(deviceId);
  assert.equal(one.accountKey, first.managedMatrixAccount());
  assert.equal(one.homeserver, f.homeserver);
  assert.equal(one.deviceId, deviceId);
  assert.match(one.userId, /^@ar_[a-f\d]{64}:matrix\.example\.test$/);
  assert.match(one.accessToken, /^syt_[A-Za-z0-9_-]+$/);
  assert.equal(JSON.stringify(await first.state()).includes(one.accessToken), false);
  assert.equal((await first.openManagedMatrix(deviceId)).deviceId, deviceId);

  await f.rotateSecret();
  f.advance(60_001);
  assert.deepEqual((await login(second, f, alice)).profile, state.profile);
  const otherDeviceId = randomUUID();
  const two = await second.openManagedMatrix(otherDeviceId);
  assert.equal(two.accountKey, one.accountKey);
  assert.equal(two.userId, one.userId);
  assert.equal(two.deviceId, otherDeviceId);
  assert.notEqual(two.accessToken, one.accessToken);
  assert.equal(f.logins.length, 3);
  assert.equal(JSON.stringify(f.logins).includes(alice), false);
  assert.equal(JSON.stringify(f.logins).includes(state.profile.code), false);
});

test('managed lookup is offered only for two enrolled native profiles without legacy history', async t => {
  const f = await fixture(t);
  const a = f.makeClient(), b = f.makeClient();
  const { profile } = await login(b, f, 'lookup-b@example.test');
  await login(a, f, 'lookup-a@example.test');
  const lookup = () => a.act({ action: 'lookup', code: profile.code });
  assert.equal((await lookup()).managedMatrixId, undefined);
  const remote = await b.openManagedMatrix(randomUUID());
  assert.equal((await lookup()).managedMatrixId, undefined);
  const local = await a.openManagedMatrix(randomUUID());
  assert.notEqual(local.accountKey, remote.accountKey);
  assert.notEqual(local.userId, remote.userId);
  assert.equal((await lookup()).managedMatrixId, remote.userId);
  const { relationship } = await a.act({ action: 'request', code: profile.code, version: 0 });
  assert.equal(relationship.state, 'pending');
  assert.equal((await lookup()).managedMatrixId, undefined);
  await a.act({ action: 'respond', code: profile.code, version: relationship.version, decision: 'withdraw' });
  assert.equal((await lookup()).managedMatrixId, undefined);
});

test('managed provisioning requires a verified native bearer and accepts only a device ID', async t => {
  const f = await fixture(t);
  const deviceId = randomUUID();
  assert.equal((await f.raw({ deviceId })).status, 401);
  assert.equal((await f.raw({ deviceId }, { Authorization: 'Bearer ' + randomBytes(32).toString('base64url') })).status, 401);
  const email = 'browser@example.test';
  const { challengeId } = await (await f.raw({ action: 'auth-start', email }, { Origin: f.origin }, '/api/friends')).json();
  const verified = await f.raw({ action: 'auth-verify', challengeId, code: f.outbox.get(email) }, { Origin: f.origin }, '/api/friends');
  const cookie = verified.headers.get('set-cookie').split(';')[0];
  assert.equal((await f.raw({ deviceId }, { Cookie: cookie })).status, 401);
  assert.equal((await f.raw({ deviceId }, { Authorization: 'Bearer ' + cookie.split('=')[1] })).status, 401);

  const desktop = f.makeClient();
  await login(desktop, f, 'native@example.test');
  const bearer = desktop.credential();
  assert.equal((await f.raw({ deviceId }, { ...bearer, Origin: f.origin })).status, 403);
  assert.equal((await f.raw({ deviceId: 'invalid id' }, bearer)).status, 400);
  assert.equal((await f.raw({ deviceId, userId: '@admin:matrix.example.test' }, bearer)).status, 400);
  assert.equal((await f.raw({ deviceId, homeserver: 'https://elsewhere.example.test' }, bearer)).status, 400);
  await assert.rejects(async () => desktop.act({ action: 'matrix-session', deviceId }), { status: 400 });
  assert.equal(f.logins.length, 0);

  const success = await f.raw({ deviceId }, bearer);
  assert.equal(success.status, 200);
  assert.equal(success.headers.get('cache-control'), 'no-store');
  assert.equal(success.headers.get('set-cookie'), null);
  assert.deepEqual(Object.keys(await success.json()).sort(), ['accessToken', 'deviceId', 'homeserver', 'userId']);
});

test('an unusable upstream session is redacted and managed retries are rate limited', async t => {
  const f = await fixture(t);
  const desktop = f.makeClient();
  await login(desktop, f, 'upstream@example.test');
  const bearer = desktop.credential();
  const deviceId = randomUUID();
  f.handleReply(value => ({ ...value, device_id: randomUUID(), access_token: 'syt_upstream_private_value' }));
  const rejected = await f.raw({ deviceId }, bearer);
  assert.equal(rejected.status, 502);
  assert.equal(rejected.headers.get('cache-control'), 'no-store');
  assert.equal((await rejected.text()).includes('syt_upstream_private_value'), false);
  f.handleReply(value => value);
  const attempts = await Promise.all(Array.from({ length: 12 }, async () => {
    const response = await f.raw({ deviceId }, bearer);
    await response.body?.cancel();
    return response.status;
  }));
  assert.ok(attempts.includes(429));
  assert.ok(attempts.includes(200));
});

test('remote logout during upstream login withholds the Matrix token and clears the matching native session', async t => {
  const f = await fixture(t);
  const desktop = f.makeClient();
  await login(desktop, f, 'expire@example.test');
  const entered = Promise.withResolvers();
  const continueLogin = Promise.withResolvers();
  f.handleReply(async value => {
    entered.resolve();
    await continueLogin.promise;
    return value;
  });
  const rejected = assert.rejects(desktop.openManagedMatrix(randomUUID()), { status: 401 });
  try {
    await Promise.race([entered.promise, rejected.then(() => assert.fail('provisioning never reached Synapse'))]);
    const logout = await f.raw({ action: 'auth-logout' }, desktop.credential(), '/api/friends');
    assert.equal(logout.status, 200);
    await logout.body?.cancel();
  } finally {
    continueLogin.resolve();
  }
  await rejected;
  assert.equal(desktop.managedMatrixAccount(), null);
});

test('a late Matrix response cannot authorize or erase a different native account', async t => {
  const f = await fixture(t);
  for (const status of [200, 401]) {
    const gotResponse = Promise.withResolvers();
    const deliverResponse = Promise.withResolvers();
    const desktop = f.makeClient(async (url, options) => {
      const response = await fetch(url, options);
      if (url.endsWith(sessionPath)) {
        gotResponse.resolve(response.status);
        await deliverResponse.promise;
      }
      return response;
    });
    await login(desktop, f, `previous-${status}@example.test`);
    const previousKey = desktop.managedMatrixAccount();
    if (status === 401) await (await f.raw({ action: 'auth-logout' }, desktop.credential(), '/api/friends')).body?.cancel();
    const rejected = assert.rejects(desktop.openManagedMatrix(randomUUID()), { status: 409, code: 'friend_login_changed' });
    try {
      assert.equal(await Promise.race([gotResponse.promise, rejected.then(() => assert.fail('no Matrix response'))]), status);
      await desktop.act({ action: 'auth-logout' });
      await login(desktop, f, `next-${status}@example.test`);
      assert.notEqual(desktop.managedMatrixAccount(), previousKey);
    } finally {
      deliverResponse.resolve();
    }
    await rejected;
    assert.ok(desktop.managedMatrixAccount());
    assert.equal((await desktop.state()).auth.signedIn, true);
  }
});

test('Friends rejects stale revocations and clears the session for a current revocation', async t => {
  const f = await fixture(t);
  const gotState = Promise.withResolvers();
  const deliverState = Promise.withResolvers();
  let delayNextState = false;
  const desktop = f.makeClient(async (url, options) => {
    const response = await fetch(url, options);
    if (options.method === 'GET' && delayNextState) {
      delayNextState = false;
      gotState.resolve();
      await deliverState.promise;
    }
    return response;
  });
  await login(desktop, f, 'old@example.test');
  const firstKey = desktop.managedMatrixAccount();
  const logout = await f.raw({ action: 'auth-logout' }, desktop.credential(), '/api/friends');
  await logout.body?.cancel();
  delayNextState = true;
  const stale = assert.rejects(desktop.state(), { code: 'friend_login_changed' });
  try {
    await gotState.promise;
    await login(desktop, f, 'new@example.test');
    assert.notEqual(desktop.managedMatrixAccount(), firstKey);
  } finally {
    deliverState.resolve();
  }
  await stale;
  assert.equal((await desktop.state()).auth.signedIn, true);
  assert.ok(desktop.managedMatrixAccount());
  const newLogout = await f.raw({ action: 'auth-logout' }, desktop.credential(), '/api/friends');
  await newLogout.body?.cancel();
  assert.equal((await desktop.state()).auth.signedIn, false);
  assert.equal(desktop.managedMatrixAccount(), null);
});

test('managed capability is absent when no homeserver is configured', async t => {
  const f = await fixture(t, false);
  const desktop = f.makeClient();
  const state = await login(desktop, f, 'unconfigured@example.test');
  assert.equal(state.managedMatrix, undefined);
  assert.equal((await desktop.state()).managedMatrix, undefined);
  await assert.rejects(desktop.openManagedMatrix(randomUUID()), { status: 503 });
});
