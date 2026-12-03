import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readFriendsLoginDevice } from './friends-login-device.mjs';
import { openFriendsService } from './friends-service.mjs';
import { accountSessionDevice, confirmsSessionRevocation, readAccountSessions, selectSessionRevocation } from '../src/web-account-sessions.ts';

test('Web device receipt only confirms a complete bound readback for the exact selected session', () => {
  const row = (number, current = false, platform = 'browser') => ({
    id: number.toString(16).padStart(64, '0'), current, platform, expiresAt: '2027-01-01T00:00:00Z',
  });
  const current = row(1, true);
  const target = row(2, false, 'desktop');
  const replacement = row(3, true);
  assert.equal(accountSessionDevice(target).name, '未知的 AgentRoom 设备');
  assert.equal(accountSessionDevice({ ...target, device: { kind: 'mac', name: '工作室 Mac mini' } }).name, '工作室 Mac mini');
  assert.equal(accountSessionDevice({ ...target, device: { kind: 'iphone' } }).name, 'iPhone');
  assert.equal(accountSessionDevice({ ...target, device: { kind: 'browser', name: 'invalid' } }).name, '未知的 AgentRoom 设备');
  const sessions = readAccountSessions({ sessions: [current, target] });
  const attempt = selectSessionRevocation(sessions, target.id, true);
  assert.ok(attempt);
  assert.equal(attempt.target, target);
  assert.equal(selectSessionRevocation(sessions, current.id, true), undefined);
  assert.equal(readAccountSessions({ sessions: [replacement, target] }, current.id), undefined);
  assert.equal(readAccountSessions({ sessions: [current, target, target] }), undefined);
  assert.equal(readAccountSessions({ sessions: [] }, current.id), undefined);
  assert.equal(confirmsSessionRevocation(sessions, attempt, true), false);
  assert.equal(confirmsSessionRevocation([replacement], attempt, true), false);
  assert.equal(confirmsSessionRevocation([current], attempt, false), true);
  const full = [current, ...Array.from({ length: 99 }, (_, index) => row(index + 4))];
  assert.equal(confirmsSessionRevocation(full, attempt, false), false);
  assert.equal(confirmsSessionRevocation(full, attempt, true), true);
  const legacy = selectSessionRevocation(sessions, target.id, false);
  assert.ok(legacy);
  assert.equal(confirmsSessionRevocation([current], legacy, false), false);
  assert.equal(confirmsSessionRevocation([current], legacy, true), true);
});

test('Safari device labels avoid treating iPad desktop browsing as a Mac', () => {
  const safari = platform => readFriendsLoginDevice({
    'user-agent': `Mozilla/5.0 (${platform}) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15`,
  }, true);
  assert.deepEqual(safari('Macintosh; Intel Mac OS X 10_15_7'), { kind: 'browser', name: 'Safari' });
  assert.deepEqual(safari('iPad; CPU OS 26_0 like Mac OS X'), { kind: 'browser', name: 'Safari · iPadOS' });
});

test('sign-in device details and remote sign-out stay bound to the exact account and session', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'web-device-revocation-'));
  let now = Date.now();
  let pin;
  const service = await openFriendsService({ dataDir, clock: () => now, sendCode: async (_email, code) => { pin = code; } });
  t.after(async () => { await service.close(); await rm(dataDir, { recursive: true, force: true }); });
  async function request(auth = {}, action, fields = {}) {
    const response = await fetch(service.origin + '/api/friends', {
      method: action ? 'POST' : 'GET', headers: { Origin: service.origin, 'Content-Type': 'application/json', ...auth },
      ...(action && { body: JSON.stringify({ action, ...fields }) }),
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
  }
  async function login(email, web = true, deviceHeaders = {}) {
    now += 60_001;
    const proof = web ? {} : { Authorization: `Bearer ${randomBytes(32).toString('base64url')}` };
    const start = await request(proof, 'auth-start', { email });
    assert.equal(start.status, 200);
    const result = await request({ ...proof, ...deviceHeaders }, 'auth-verify', { challengeId: start.body.challengeId, code: pin });
    assert.equal(result.status, 200);
    return { actorCode: result.body.profile.code, auth: web ? { Cookie: result.cookie.split(';')[0] }
      : { Authorization: `Bearer ${result.body.sessionToken}` } };
  }
  const browserHeaders = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36' };
  const first = await login('sessions-owner@example.test', true, browserHeaders);
  const replacement = await login('sessions-owner@example.test');
  const native = await login('sessions-owner@example.test', false);
  const phone = await login('sessions-owner@example.test', false, { 'X-AgentRoom-Client-Device': 'iphone' });
  const outsider = await login('sessions-outsider@example.test', true, {
    ...browserHeaders, 'X-AgentRoom-Client-Device': 'mac:Fake',
  });
  assert.equal(replacement.actorCode, first.actorCode);
  assert.equal((await request(first.auth)).body.boundSessionRevocation, true);
  assert.equal((await request(native.auth)).body.boundSessionRevocation, undefined);
  assert.equal((await request()).body.boundSessionRevocation, undefined);

  const list = (account, fields) => request(account.auth, 'auth-sessions', { actorCode: account.actorCode, ...fields });
  const revoke = (account, sessionId, fields) => request(account.auth, 'auth-revoke-session', { actorCode: account.actorCode, sessionId, ...fields });
  const current = async account => {
    const result = await list(account);
    assert.equal(result.status, 200);
    return result.body.sessions.find(row => row.current).id;
  };
  const firstId = await current(first);
  const replacementId = await current(replacement);
  const nativeId = await current(native);
  const phoneId = await current(phone);
  let rows = (await list(first)).body.sessions;
  const byId = id => rows.find(row => row.id === id);
  assert.deepEqual(byId(firstId).device, { kind: 'browser', name: 'Chrome · macOS' });
  assert.equal(byId(nativeId).device, undefined);
  assert.deepEqual(byId(phoneId).device, { kind: 'iphone' });
  const desktop = { 'X-AgentRoom-Client-Device': 'mac:' + encodeURIComponent('工作室 Mac mini') };
  assert.equal((await request({ ...native.auth, ...desktop })).status, 200);
  // An anonymous request cannot register; an invalid update leaves the existing label intact.
  await request(desktop);
  await request({ ...native.auth, 'X-AgentRoom-Client-Device': 'mac:bad%0Aname' });
  rows = (await list(first)).body.sessions;
  assert.deepEqual(byId(nativeId).device, { kind: 'mac', name: '工作室 Mac mini' });
  assert.deepEqual(byId(phoneId).device, { kind: 'iphone' });
  assert.deepEqual((await list(outsider)).body.sessions.map(row => row.device), [{ kind: 'browser', name: 'Chrome · macOS' }]);
  const outsiderId = await current(outsider);
  const expected = { expectedCurrentSessionId: firstId };
  assert.notEqual(firstId, replacementId);

  for (const result of [await list(replacement, expected), await revoke(replacement, nativeId, expected),
    await revoke(replacement, 'invalid-target', expected),
    await list(native, { expectedCurrentSessionId: nativeId }), await list(first, { expectedCurrentSessionId: null }),
    await revoke(outsider, nativeId, { actorCode: first.actorCode, expectedCurrentSessionId: outsiderId })]) {
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, 'friend_login_changed');
    assert.equal(result.body.sessions, undefined);
  }
  assert.equal((await revoke(outsider, nativeId, { expectedCurrentSessionId: outsiderId })).status, 404);
  assert.equal((await revoke(first, firstId, expected)).status, 404);
  assert.equal((await list(first, expected)).body.sessions.length, 4);

  const remaining = [firstId, phoneId, nativeId];
  const revoked = await revoke(first, replacementId, expected);
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.body.sessions.map(row => row.id), remaining);
  assert.equal((await list(replacement)).status, 401);
  const missing = await revoke(first, replacementId, expected);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'friend_session_unavailable');
  assert.deepEqual((await list(first, expected)).body.sessions.map(row => row.id), remaining);

  assert.equal((await revoke(native, firstId)).status, 200);
  assert.equal((await list(first, expected)).status, 401);
  assert.equal(await current(native), nativeId);
  assert.equal((await revoke(native, phoneId)).status, 200);
  await request({ ...phone.auth, 'X-AgentRoom-Client-Device': 'iphone' });
  assert.equal((await list(phone)).status, 401);
  assert.equal((await list(native)).body.sessions.length, 1);
});
