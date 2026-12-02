import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { digest } from './store.mjs';

const friends = 'https://friends.agentroom.test';
const encrypted = 'https://encrypted.agentroom.test';
const admission = '/api/friends/matrix-web/authorize';
const eligibility = '/api/friends/matrix-web/managed-eligibility';
const reservation = '/api/friends/matrix-web/managed-reservation';
const managedConfig = {
  homeserver: 'https://matrix.agentroom.test',
  serverName: 'matrix.agentroom.test',
  secret: randomBytes(32).toString('base64url'),
};

async function fixture(t, matrixWebOrigin, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'friends-matrix-web-'));
  const codes = new Map();
  let clock = Date.now();
  const open = () => openFriendsService({ dataDir, origin: friends, matrixWebOrigin, clock: () => clock,
    sendCode: (email, code) => codes.set(email, code), ...options });
  let service = await open();
  t.after(async () => { await service.close(); await rm(dataDir, { recursive: true, force: true }); });
  const call = (path, options) => fetch(`http://127.0.0.1:${service.port}${path}`, options);
  const directory = (action, input, headers) => call('/api/friends', { method: 'POST', headers: {
    Origin: friends, 'Content-Type': 'application/json', ...headers,
  }, body: JSON.stringify({ action, ...input }) });
  async function login(native = false, email = 'matrix-panel-owner@example.test') {
    clock += 61_000;
    const proof = native ? { Authorization: 'Bearer ' + randomBytes(32).toString('base64url') } : {};
    const start = await directory('auth-start', { email }, proof);
    assert.equal(start.status, 200);
    const { challengeId } = await start.json();
    const verified = await directory('auth-verify', { challengeId, code: codes.get(email), name: 'Fixture owner' }, proof);
    assert.equal(verified.status, 200);
    const { profile, sessionToken } = await verified.json();
    const account = verified.headers.getSetCookie().find(value => value.startsWith('__Host-agentroom_account='));
    if (!native) assert.match(account, /HttpOnly; SameSite=Strict; Secure/);
    return { actorCode: profile.code, sessionToken, cookie: account?.split(';')[0] };
  }
  const authorize = (cookie, options = {}) => call(admission, { method: 'POST', headers: {
    Origin: encrypted, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-site', ...(cookie && { Cookie: cookie }), ...options.headers,
  }, body: options.body ?? '{}' });
  const checkEligibility = (cookie, sessionBinding, headers = {}) => call(eligibility, { headers: {
    Origin: encrypted, 'Sec-Fetch-Site': 'same-site', ...(cookie && { Cookie: cookie }),
    ...(sessionBinding && { 'X-AgentRoom-Matrix-Session': sessionBinding }), ...headers,
  } });
  const managedAction = (cookie, sessionBinding, action, attemptId, options = {}) => call(reservation, { method: 'POST', headers: {
    Origin: encrypted, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-site', ...(cookie && { Cookie: cookie }),
    ...(sessionBinding && { 'X-AgentRoom-Matrix-Session': sessionBinding }), ...options.headers,
  }, body: JSON.stringify(options.body ?? { action, attemptId }) });
  function fixtureDB(operation) {
    const db = new DatabaseSync(join(dataDir, 'friends.sqlite'));
    try { return operation(db); }
    finally { db.close(); }
  }
  const updateFixture = (sql, ...values) => fixtureDB(db => db.prepare(sql).run(...values));
  return {
    call, directory, login, authorize, checkEligibility, managedAction, fixtureDB,
    now: () => clock, advance: ms => { clock += ms; },
    restart: async () => { await service.close(); service = await open(); },
    enroll: actor => updateFixture('INSERT INTO friend_managed_matrix (server_name,code) VALUES (?,?)', managedConfig.serverName, actor),
    clearLoginTime: cookie => updateFixture('UPDATE friend_login_sessions SET created_at=NULL WHERE token_hash=?', digest(cookie.split('=')[1])),
  };
}

test('the separately served Matrix Web origin can verify only its current Friends browser session', async t => {
  const f = await fixture(t, encrypted);
  const first = await f.login();
  const second = await f.login();
  assert.equal(first.actorCode, second.actorCode);
  const preflight = await f.call(admission, { method: 'OPTIONS', headers: {
    Origin: encrypted, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type', 'Sec-Fetch-Site': 'same-site',
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), encrypted);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type');
  assert.equal(preflight.headers.get('vary'), 'Origin');

  const initial = await f.authorize(first.cookie);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('access-control-allow-origin'), encrypted);
  assert.equal(initial.headers.get('cache-control'), 'no-store');
  const accepted = await initial.json();
  assert.deepEqual(Object.keys(accepted).sort(), ['actorCode', 'sessionBinding']);
  assert.equal(accepted.actorCode, first.actorCode);
  assert.match(accepted.sessionBinding, /^[a-f0-9]{64}$/);
  assert.notEqual(accepted.sessionBinding, first.cookie.split('=')[1]);
  assert.deepEqual(await (await f.authorize(first.cookie)).json(), accepted);
  assert.notEqual((await (await f.authorize(second.cookie)).json()).sessionBinding, accepted.sessionBinding);
  const state = await f.call('/api/friends', { headers: { Cookie: first.cookie } });
  assert.equal((await state.json()).matrixWebOrigin, encrypted);

  await f.directory('auth-logout', { actorCode: first.actorCode }, { Cookie: first.cookie });
  const revoked = await f.authorize(first.cookie);
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers.get('access-control-allow-origin'), encrypted);
  assert.equal((await f.authorize(second.cookie)).status, 200);
});

async function admittedBinding(f, owner) {
  const result = await f.authorize(owner.cookie);
  assert.equal(result.status, 200);
  return (await result.json()).sessionBinding;
}

test('an explicit reservation stays bound to one attempt across a lost receipt and service restart', async t => {
  const fetchRequest = globalThis.fetch;
  let upstreamCalls = 0;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (new URL(url).hostname !== '127.0.0.1') {
      upstreamCalls++;
      throw new Error('Managed Web reservation must be local');
    }
    return fetchRequest(url, options);
  });
  const f = await fixture(t, encrypted, { matrixWebManagedEligibility: true, managedMatrix: managedConfig });
  const owner = await f.login();
  const binding = await admittedBinding(f, owner);
  const attemptId = randomUUID();
  assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', attemptId)).status, 403);
  f.enroll(owner.actorCode);
  const lost = await f.managedAction(owner.cookie, binding, 'reserve', attemptId);
  assert.equal(lost.status, 200);
  await lost.body.cancel();
  await f.restart();

  const replies = await Promise.all([
    f.managedAction(owner.cookie, binding, 'reserve', attemptId),
    f.managedAction(owner.cookie, binding, 'reserve', attemptId),
  ]);
  assert.deepEqual(replies.map(reply => reply.status), [200, 200]);
  assert.equal(replies[0].headers.get('Cache-Control'), 'no-store');
  const receipt = await replies[0].json();
  assert.deepEqual(await replies[1].json(), receipt);
  assert.deepEqual(Object.keys(receipt).sort(), ['deviceId', 'expiresAt', 'reservationId']);
  assert.match(receipt.deviceId, /^ARWEB_[a-f0-9]{32}$/);
  assert.match(receipt.reservationId, /^[a-f0-9-]{36}$/);
  assert.notEqual(receipt.reservationId, attemptId);
  assert.equal(receipt.expiresAt, f.now() + 120_000);
  assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', randomUUID())).status, 409);

  const retry = await f.managedAction(owner.cookie, binding, 'reserve', attemptId);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), receipt);
  assert.equal(upstreamCalls, 0);
});

test('reserve and cancel reveal the same denial for a cookie mismatch or another attempt owner', async t => {
  const f = await fixture(t, encrypted, { matrixWebManagedEligibility: true, managedMatrix: managedConfig });
  const first = await f.login();
  const same = await f.login();
  const other = await f.login(false, 'unrelated-managed-owner@example.test');
  assert.equal(first.actorCode, same.actorCode);
  f.enroll(first.actorCode);
  f.enroll(other.actorCode);
  const [original, replacement, foreign] = await Promise.all([first, same, other].map(owner => admittedBinding(f, owner)));
  const attemptId = randomUUID();
  assert.equal((await f.managedAction(first.cookie, original, 'reserve', attemptId)).status, 200);
  const mismatch = await f.managedAction(same.cookie, original, 'reserve', attemptId);
  assert.equal(mismatch.status, 403);
  const expectedDenial = await mismatch.json();
  for (const action of ['reserve', 'cancel']) {
    for (const [cookie, binding] of [[same.cookie, replacement], [other.cookie, foreign]]) {
      const result = await f.managedAction(cookie, binding, action, attemptId);
      assert.equal(result.status, 403);
      assert.deepEqual(await result.json(), expectedDenial);
    }
  }
  assert.equal((await f.managedAction(other.cookie, foreign, 'reserve', randomUUID())).status, 200);
  assert.equal((await f.managedAction(first.cookie, original, 'reserve', attemptId)).status, 200);
  await f.directory('auth-logout', { actorCode: first.actorCode }, { Cookie: first.cookie });
  assert.equal((await f.managedAction(first.cookie, original, 'reserve', attemptId)).status, 401);
});

test('cancel consumes an attempt before or after reserve, and expired attempts cannot be reused', async t => {
  const f = await fixture(t, encrypted, { matrixWebManagedEligibility: true, managedMatrix: managedConfig });
  const owner = await f.login();
  const binding = await admittedBinding(f, owner);
  f.enroll(owner.actorCode);
  const act = (action, attemptId) => f.managedAction(owner.cookie, binding, action, attemptId);
  const earlyCancel = randomUUID();
  const cancelled = await act('cancel', earlyCancel);
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { cancelled: true });
  assert.equal((await act('reserve', earlyCancel)).status, 409);
  const lateCancel = randomUUID();
  assert.equal((await act('reserve', lateCancel)).status, 200);
  assert.deepEqual(await (await act('cancel', lateCancel)).json(), { cancelled: true });
  await f.restart();
  assert.deepEqual(await (await act('cancel', lateCancel)).json(), { cancelled: true });
  assert.equal((await act('reserve', lateCancel)).status, 409);
  const expired = randomUUID();
  assert.equal((await act('reserve', expired)).status, 200);
  f.advance(120_000);
  assert.equal((await act('reserve', expired)).status, 409);
  assert.deepEqual(await (await act('cancel', expired)).json(), { cancelled: true });
  f.advance(150_000);
  const last = await act('reserve', randomUUID());
  assert.equal(last.status, 200);
  assert.equal((await last.json()).expiresAt, f.now() + 30_000);
  f.advance(30_000);
  assert.equal((await act('reserve', randomUUID())).status, 403);
});

test('reservation caps recover after short retention even while the original cookie remains signed in', async t => {
  const f = await fixture(t, encrypted, { matrixWebManagedEligibility: true, managedMatrix: managedConfig });
  let owner = await f.login();
  f.enroll(owner.actorCode);
  const original = owner;
  const originalBinding = await admittedBinding(f, original);
  let originalAttempt;
  const rows = () => f.fixtureDB(db => db.prepare('SELECT count(*) AS count FROM friend_matrix_web_reservations').get().count);
  for (let session = 0; session < 4; session++) {
    const binding = await admittedBinding(f, owner);
    const recorded = randomUUID();
    originalAttempt ??= recorded;
    assert.equal((await f.managedAction(owner.cookie, binding, 'cancel', recorded)).status, 200);
    for (let attempt = 1; attempt < 8; attempt++) {
      assert.equal((await f.managedAction(owner.cookie, binding, 'cancel', randomUUID())).status, 200);
    }
    assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', randomUUID())).status, 429);
    assert.equal((await f.managedAction(owner.cookie, binding, 'cancel', recorded)).status, 200);
    owner = await f.login();
  }
  let binding = await admittedBinding(f, owner);
  assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', randomUUID())).status, 429);
  assert.equal(rows(), 32);

  f.advance(10 * 60 * 1000);
  owner = await f.login(false, 'reservation-cleanup@example.test');
  f.enroll(owner.actorCode);
  binding = await admittedBinding(f, owner);
  assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', randomUUID())).status, 200);
  assert.equal(rows(), 1);
  assert.equal((await f.authorize(original.cookie)).status, 200);
  assert.equal((await f.managedAction(original.cookie, originalBinding, 'reserve', originalAttempt)).status, 403);
});

test('reservation changes roll back together when SQLite rejects the new row', async t => {
  const f = await fixture(t, encrypted, { matrixWebManagedEligibility: true, managedMatrix: managedConfig });
  const owner = await f.login();
  const binding = await admittedBinding(f, owner);
  f.enroll(owner.actorCode);
  const getRows = () => f.fixtureDB(db => db.prepare(
    'SELECT attempt_id, reservation_id, device_id, homeserver, mxid, expires_at FROM friend_matrix_web_reservations ORDER BY attempt_id',
  ).all()).map(row => ({ ...row }));
  const first = randomUUID();
  assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', first)).status, 200);
  const originalRows = getRows();
  assert.equal(originalRows[0].homeserver, managedConfig.homeserver);
  assert.match(originalRows[0].mxid, /^@ar_[a-f0-9]{64}:matrix\.agentroom\.test$/);
  f.advance(120_000);
  f.fixtureDB(db => db.exec(`CREATE TRIGGER reject_reservation BEFORE INSERT ON friend_matrix_web_reservations
    BEGIN SELECT RAISE(ABORT, 'injected reservation failure'); END;`));
  const second = randomUUID();
  assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', second)).status, 500);
  assert.deepEqual(getRows(), originalRows);
  f.fixtureDB(db => db.exec('DROP TRIGGER reject_reservation'));
  assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', second)).status, 200);
  const old = getRows().find(row => row.attempt_id === first);
  assert.deepEqual(old, { attempt_id: first, reservation_id: null, device_id: null, homeserver: null, mxid: null, expires_at: null });
});

test('reservation uses the eligible origin, exact POST preflight and strict attempt body', async t => {
  const off = await fixture(t, encrypted, { managedMatrix: managedConfig });
  const disabled = await off.managedAction(undefined, undefined, 'reserve', randomUUID());
  assert.equal(disabled.status, 404);
  assert.equal(disabled.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(off.fixtureDB(db => db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='friend_matrix_web_reservations'",
  ).get()), undefined);
  const f = await fixture(t, encrypted, { matrixWebManagedEligibility: true, managedMatrix: managedConfig });
  const headers = { Origin: encrypted, 'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'x-agentroom-matrix-session, content-type', 'Sec-Fetch-Site': 'same-site' };
  const preflight = await f.call(reservation, { method: 'OPTIONS', headers });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), encrypted);
  assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'POST');
  assert.equal(preflight.headers.get('Access-Control-Allow-Headers'), 'Content-Type, X-AgentRoom-Matrix-Session');
  assert.equal((await f.call(reservation, { headers })).status, 404);
  const owner = await f.login();
  f.enroll(owner.actorCode);
  const binding = await admittedBinding(f, owner);
  assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', 'not-a-uuid')).status, 400);
  assert.equal((await f.managedAction(owner.cookie, binding, 'enroll', randomUUID())).status, 400);
  assert.equal((await f.managedAction(owner.cookie, binding, 'reserve', randomUUID(), {
    body: { action: 'reserve', attemptId: randomUUID(), expectedMxid: '@untrusted:example.test' },
  })).status, 400);
  const foreign = await f.managedAction(owner.cookie, binding, 'reserve', randomUUID(), {
    headers: { Origin: 'https://other.agentroom.test' },
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('Access-Control-Allow-Origin'), null);
});

test('Matrix Web admission defaults off and neither exposes native credentials nor changes CORS on Friends routes', async t => {
  const f = await fixture(t, encrypted);
  const browser = await f.login();
  assert.equal((await f.authorize(undefined)).status, 401);
  const crossOrigin = await f.authorize(browser.cookie, { headers: { Origin: 'https://other.agentroom.test' } });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers.get('access-control-allow-origin'), null);
  assert.equal((await f.authorize(browser.cookie, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await f.authorize(browser.cookie, { headers: { 'Sec-Fetch-Site': 'none' } })).status, 403);
  assert.equal((await f.authorize(browser.cookie, { body: '{"deviceId":"injected"}' })).status, 400);
  const native = await f.login(true);
  const nativeState = await f.call('/api/friends', { headers: { Authorization: `Bearer ${native.sessionToken}` } });
  assert.equal(Object.hasOwn(await nativeState.json(), 'matrixWebOrigin'), false);
  assert.equal((await f.authorize(browser.cookie, { headers: { Authorization: `Bearer ${native.sessionToken}` } })).status, 403);
  assert.equal((await f.authorize(undefined, { headers: { Authorization: `Bearer ${native.sessionToken}` } })).status, 403);
  const ordinary = await f.call('/api/friends', { method: 'POST', headers: {
    Origin: encrypted, 'Content-Type': 'application/json', Cookie: browser.cookie,
  }, body: JSON.stringify({ action: 'auth-sessions', actorCode: browser.actorCode }) });
  assert.equal(ordinary.status, 403);
  assert.equal(ordinary.headers.get('access-control-allow-origin'), null);
  const managed = await f.call('/api/friends/matrix-session', { method: 'POST', headers: {
    Origin: encrypted, 'Content-Type': 'application/json', Cookie: browser.cookie,
  }, body: '{}' });
  assert.equal(managed.status, 401);
  assert.equal(managed.headers.get('access-control-allow-origin'), null);
  const disabled = await fixture(t);
  assert.equal((await disabled.authorize(undefined)).status, 404);
  const loggedOut = await f.call('/api/friends');
  assert.equal(Object.hasOwn(await loggedOut.json(), 'matrixWebOrigin'), false);
});

test('Matrix Web requires a separate HTTPS browser host before opening its data store', async () => {
  const dataDir = join(tmpdir(), 'unused-friends-matrix-web-config');
  await assert.rejects(openFriendsService({ dataDir, origin: friends, matrixWebOrigin: friends + ':8443' }), /separate HTTPS/);
  await assert.rejects(openFriendsService({ dataDir, origin: 'http://127.0.0.1', matrixWebOrigin: encrypted }), /separate HTTPS/);
});

test('managed Web eligibility is disabled without its own flag or a managed homeserver', async t => {
  const off = await fixture(t, encrypted, { managedMatrix: managedConfig });
  const owner = await off.login();
  off.enroll(owner.actorCode);
  const admitted = await (await off.authorize(owner.cookie)).json();
  const disabled = await off.checkEligibility(owner.cookie, admitted.sessionBinding);
  assert.equal(disabled.status, 404);
  assert.equal(disabled.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(Object.keys(admitted).sort(), ['actorCode', 'sessionBinding']);

  const serviceWithoutManagedMatrix = await fixture(t, encrypted, { matrixWebManagedEligibility: true });
  assert.equal((await serviceWithoutManagedMatrix.checkEligibility()).status, 404);
  const serviceWithoutMatrixWeb = await fixture(t, undefined, { matrixWebManagedEligibility: true, managedMatrix: managedConfig });
  assert.equal((await serviceWithoutMatrixWeb.checkEligibility()).status, 404);
});

test('managed Web eligibility checks only the current enrolled profile and the exact five-minute browser login window', async t => {
  const f = await fixture(t, encrypted, { matrixWebManagedEligibility: true, managedMatrix: managedConfig });
  const owner = await f.login();
  const { sessionBinding } = await (await f.authorize(owner.cookie)).json();
  let result = await f.checkEligibility(owner.cookie, sessionBinding);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { eligible: false, reason: 'managed_account_required' });
  f.enroll(owner.actorCode);
  f.advance(299_999);

  result = await f.checkEligibility(owner.cookie, sessionBinding);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('access-control-allow-origin'), encrypted);
  assert.equal(result.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.headers.has('set-cookie'), false);
  assert.deepEqual(await result.json(), { eligible: true });
  f.advance(1);
  assert.deepEqual(await (await f.checkEligibility(owner.cookie, sessionBinding)).json(),
    { eligible: false, reason: 'recent_sign_in_required' });

  const newSession = await f.login();
  const freshBinding = (await (await f.authorize(newSession.cookie)).json()).sessionBinding;
  assert.deepEqual(await (await f.checkEligibility(newSession.cookie, freshBinding)).json(), { eligible: true });
  f.advance(-1);
  assert.deepEqual(await (await f.checkEligibility(newSession.cookie, freshBinding)).json(),
    { eligible: false, reason: 'recent_sign_in_required' });
  f.advance(1);
  f.clearLoginTime(newSession.cookie);
  assert.deepEqual(await (await f.checkEligibility(newSession.cookie, freshBinding)).json(),
    { eligible: false, reason: 'recent_sign_in_required' });
});

test('managed Web eligibility requires the admitted cookie, exact origin and its dedicated GET preflight', async t => {
  const f = await fixture(t, encrypted, { matrixWebManagedEligibility: true, managedMatrix: managedConfig });
  const owner = await f.login();
  const sameAccount = await f.login();
  const other = await f.login(false, 'other-matrix-panel-owner@example.test');
  const native = await f.login(true);
  const { sessionBinding } = await (await f.authorize(owner.cookie)).json();
  f.enroll(owner.actorCode);

  const preflightHeaders = {
    Origin: encrypted, 'Access-Control-Request-Method': 'GET',
    'Access-Control-Request-Headers': 'x-agentroom-matrix-session', 'Sec-Fetch-Site': 'same-site',
  };
  const preflight = await f.call(eligibility, { method: 'OPTIONS', headers: preflightHeaders });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), encrypted);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'X-AgentRoom-Matrix-Session');
  assert.equal(preflight.headers.get('vary'), 'Origin');
  assert.equal((await f.call(eligibility, { method: 'OPTIONS', headers: {
    ...preflightHeaders, 'Access-Control-Request-Headers': 'x-agentroom-matrix-session, authorization',
  } })).status, 403);
  assert.equal((await f.call(eligibility, { method: 'POST', headers: preflightHeaders })).status, 404);
  assert.equal((await f.call(eligibility + '?actor=other', { headers: preflightHeaders })).status, 404);
  assert.equal((await f.call(eligibility, { headers: {
    Origin: encrypted, Cookie: owner.cookie, 'X-AgentRoom-Matrix-Session': sessionBinding,
  } })).status, 403);

  assert.equal((await f.checkEligibility(undefined, sessionBinding)).status, 401);
  assert.equal((await f.checkEligibility(owner.cookie)).status, 403);
  assert.equal((await f.checkEligibility(sameAccount.cookie, sessionBinding)).status, 403);
  assert.equal((await f.checkEligibility(other.cookie, sessionBinding)).status, 403);
  const unaffiliatedBinding = (await (await f.authorize(other.cookie)).json()).sessionBinding;
  assert.deepEqual(await (await f.checkEligibility(other.cookie, unaffiliatedBinding)).json(),
    { eligible: false, reason: 'managed_account_required' });
  assert.equal((await f.checkEligibility(owner.cookie, sessionBinding, { Authorization: 'Bearer ' + native.sessionToken })).status, 403);
  assert.equal((await f.checkEligibility(owner.cookie, sessionBinding, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const wrongOrigin = await f.checkEligibility(owner.cookie, sessionBinding, { Origin: 'https://other.agentroom.test' });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(wrongOrigin.headers.get('access-control-allow-origin'), null);

  await f.directory('auth-logout', { actorCode: owner.actorCode }, { Cookie: owner.cookie });
  assert.equal((await f.checkEligibility(owner.cookie, sessionBinding)).status, 401);
});
