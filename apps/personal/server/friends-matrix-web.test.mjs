import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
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
const managedConfig = {
  homeserver: 'https://matrix.agentroom.test',
  serverName: 'matrix.agentroom.test',
  secret: randomBytes(32).toString('base64url'),
};

async function fixture(t, matrixWebOrigin, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'friends-matrix-web-'));
  const codes = new Map();
  let clock = Date.now();
  const service = await openFriendsService({ dataDir, origin: friends, matrixWebOrigin, clock: () => clock,
    sendCode: (email, code) => codes.set(email, code), ...options });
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
  function updateFixture(sql, ...values) {
    const db = new DatabaseSync(join(dataDir, 'friends.sqlite'));
    try { db.prepare(sql).run(...values); }
    finally { db.close(); }
  }
  return {
    call, directory, login, authorize, checkEligibility, advance: ms => { clock += ms; },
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
