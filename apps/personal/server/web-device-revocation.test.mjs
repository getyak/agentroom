import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { confirmsSessionRevocation, readAccountSessions, selectSessionRevocation } from '../src/web-account-sessions.ts';

test('Web device receipt only confirms a complete bound readback for the exact selected session', () => {
  const row = (number, current = false, platform = 'browser') => ({
    id: number.toString(16).padStart(64, '0'), current, platform, expiresAt: '2027-01-01T00:00:00Z',
  });
  const current = row(1, true);
  const target = row(2, false, 'desktop');
  const replacement = row(3, true);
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

test('bound Web sign-out checks the exact active Cookie on read and write', async t => {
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
  async function login(email, web = true) {
    now += 60_001;
    const proof = web ? {} : { Authorization: `Bearer ${randomBytes(32).toString('base64url')}` };
    const start = await request(proof, 'auth-start', { email });
    assert.equal(start.status, 200);
    const result = await request(proof, 'auth-verify', { challengeId: start.body.challengeId, code: pin });
    assert.equal(result.status, 200);
    return { actorCode: result.body.profile.code, auth: web ? { Cookie: result.cookie.split(';')[0] }
      : { Authorization: `Bearer ${result.body.sessionToken}` } };
  }
  const first = await login('sessions-owner@example.test');
  const replacement = await login('sessions-owner@example.test');
  const native = await login('sessions-owner@example.test', false);
  const outsider = await login('sessions-outsider@example.test');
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
  assert.equal((await list(first, expected)).body.sessions.length, 3);

  const revoked = await revoke(first, replacementId, expected);
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.body.sessions.map(row => row.id), [firstId, nativeId]);
  assert.equal((await list(replacement)).status, 401);
  const missing = await revoke(first, replacementId, expected);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'friend_session_unavailable');
  assert.deepEqual((await list(first, expected)).body.sessions.map(row => row.id), [firstId, nativeId]);

  assert.equal((await revoke(native, firstId)).status, 200);
  assert.equal((await list(first, expected)).status, 401);
  assert.equal(await current(native), nativeId);
});
