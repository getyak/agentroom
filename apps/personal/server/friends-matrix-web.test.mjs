import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';

const friends = 'https://friends.agentroom.test';
const encrypted = 'https://encrypted.agentroom.test';
const admission = '/api/friends/matrix-web/authorize';

async function fixture(t, matrixWebOrigin) {
  const dataDir = await mkdtemp(join(tmpdir(), 'friends-matrix-web-'));
  const codes = new Map();
  let clock = Date.now();
  const service = await openFriendsService({ dataDir, origin: friends, matrixWebOrigin, clock: () => clock,
    sendCode: (email, code) => codes.set(email, code) });
  t.after(async () => { await service.close(); await rm(dataDir, { recursive: true, force: true }); });
  const call = (path, options) => fetch(`http://127.0.0.1:${service.port}${path}`, options);
  const directory = (action, input, headers) => call('/api/friends', { method: 'POST', headers: {
    Origin: friends, 'Content-Type': 'application/json', ...headers,
  }, body: JSON.stringify({ action, ...input }) });
  async function login(native = false) {
    clock += 61_000;
    const email = 'matrix-panel-owner@example.test';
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
  return { call, directory, login, authorize };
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
