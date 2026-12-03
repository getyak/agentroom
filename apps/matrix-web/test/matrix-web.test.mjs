import assert from 'node:assert/strict';
import test from 'node:test';
import { matrixWebCsp, matrixWebPolicy } from '../policy.mjs';
import { authorizeFriends, logoutMatrix, matrixFetch, matchesBinding, parseSavedSession, storageNamespace } from '../src/transport.ts';
import { eligibleRoom, messageRow } from '../src/rooms.ts';
import { expiredPermit, maximumPermitMs, permitDeadline } from '../src/permit.ts';
import { cryptoCleanupMs, isCurrentCryptoScope, rememberCryptoScope, retireCryptoScope } from '../src/crypto-scope.ts';

const env = { AGENTROOM_MATRIX_WEB_ORIGIN: 'https://matrix-web.example.org', AGENTROOM_MATRIX_WEB_FRIENDS_ORIGIN: 'https://friends.example.org',
  AGENTROOM_MATRIX_WEB_HOMESERVERS: 'https://matrix.example.org,https://matrix.example.net' };
const policy = matrixWebPolicy(env);
const identity = { actorCode: 'AR-ABCD-0123-ABCD', sessionBinding: '0123456789abCDEF_456' };
const session = { ...identity, friendsOrigin: policy.friendsOrigin, home: policy.homes[0], mxid: '@test:example.org',
  device: 'ARWEB_' + 'a'.repeat(32), token: 'synthetic-token', key: Array(32).fill(1) };
const megolm = 'm.megolm.v1.aes-sha2';

test('the production build only permits distinct exact HTTPS origins', () => {
  assert.throws(() => matrixWebPolicy({ ...env, AGENTROOM_MATRIX_WEB_ORIGIN: 'http://127.0.0.1:5210' }));
  assert.throws(() => matrixWebPolicy({ ...env, AGENTROOM_MATRIX_WEB_HOMESERVERS: 'https://matrix.example.org/path' }));
  assert.throws(() => matrixWebPolicy({ ...env, AGENTROOM_MATRIX_WEB_HOMESERVERS: 'https://*.example.org' }));
  assert.throws(() => matrixWebPolicy({ ...env, AGENTROOM_MATRIX_WEB_HOMESERVERS: 'https://matrix.example.org;unsafe' }));
  assert.throws(() => matrixWebPolicy({ ...env, AGENTROOM_MATRIX_WEB_HOMESERVERS: policy.friendsOrigin }));
  assert.throws(() => matrixWebPolicy({ ...env, AGENTROOM_MATRIX_WEB_HOMESERVERS: 'https://a.example,https://b.example,https://c.example' }));
  assert.match(matrixWebCsp(policy), /connect-src 'self' https:\/\/friends\.example\.org https:\/\/matrix\.example\.org https:\/\/matrix\.example\.net;/);
  assert.match(matrixWebCsp(policy), /; img-src blob:;/);
  assert.match(matrixWebCsp(policy), /; media-src blob:;/);
  assert.doesNotMatch(matrixWebCsp(policy), /'unsafe-eval'|connect-src[^;]*\*/);
});

test('only credentialed Friends authorization uses the exact configured endpoint', async () => {
  const signal = new AbortController().signal;
  assert.deepEqual(await authorizeFriends(policy, signal, async (url, options) => {
    assert.equal(url, `${policy.friendsOrigin}/api/friends/matrix-web/authorize`);
    assert.equal(options.credentials, 'include');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), {});
    return Response.json(identity);
  }), identity);
  await assert.rejects(authorizeFriends(policy, signal, async () => new Response(null, { status: 403 })), { definitive: true });
  await assert.rejects(authorizeFriends(policy, signal, async () => new Response(null, { status: 503 })), { definitive: false });
  await assert.rejects(authorizeFriends(policy, signal, async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('synthetic connection loss')); },
  }))), { definitive: false });
  await assert.rejects(authorizeFriends(policy, signal, async () => Response.json({ ...identity, sessionBinding: 'bad' })), { definitive: true });
});

test('Matrix fetch rejects a different host, credentials in a query, and non-Matrix paths', async () => {
  const signal = new AbortController();
  const fetch = matrixFetch(session.home, signal.signal, async (url, options) => {
    assert.equal(new URL(url).origin, session.home);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    return Response.json({});
  });
  await fetch(`${session.home}/_matrix/client/v3/sync`, { credentials: 'include', redirect: 'follow' });
  for (const url of [`${policy.homes[1]}/_matrix/client/v3/sync`, `${session.home}/api/friends`, `${session.home}/_matrix/client/v3/sync?access_token=never`]) {
    await assert.rejects(fetch(url), { definitive: true });
  }
});

test('an expired permit blocks authenticated traffic if the browser has not run its timer', async () => {
  let tick = 5_000;
  let wall = 9_000;
  const remaining = permitDeadline({ tick: () => tick, wall: () => wall });
  const controller = new AbortController();
  let requests = 0;
  const gated = matrixFetch(session.home, controller.signal, async () => { requests++; return Response.json({}); }, () => {
    if (!remaining()) throw expiredPermit();
  });
  await gated(session.home + '/_matrix/client/v3/sync');
  assert.equal(remaining(), maximumPermitMs);
  // Simulates a sleep on a platform that does not advance its monotonic clock while suspended.
  wall += maximumPermitMs;
  assert.equal(remaining(), 0);
  await assert.rejects(gated(session.home + '/_matrix/client/v3/sync'), { definitive: false });
  wall -= maximumPermitMs * 2;
  assert.equal(remaining(), 0);
  const afterClockAdjustment = permitDeadline({ tick: () => tick, wall: () => wall });
  wall -= maximumPermitMs * 2;
  tick += maximumPermitMs;
  assert.equal(afterClockAdjustment(), 0);
  await assert.rejects(gated(session.home + '/_matrix/client/v3/sync'), { definitive: false });
  assert.equal(requests, 1);
});

test('a revoked device can be retired only through its exact pinned logout with an independent signal', async () => {
  const stopped = new AbortController();
  stopped.abort();
  const requests = [];
  const transport = async (url, options) => {
    requests.push(url);
    assert.equal(options.headers.Authorization, 'Bearer ' + session.token);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.signal.aborted, false);
    if (url.endsWith('/account/whoami')) {
      assert.equal(options.method ?? 'GET', 'GET');
      return Response.json({ user_id: session.mxid, device_id: session.device });
    }
    assert.equal(options.method, 'POST');
    assert.equal(options.keepalive, true);
    return new Response(null, { status: 200 });
  };
  await assert.rejects(matrixFetch(session.home, stopped.signal, transport)(session.home + '/_matrix/client/v3/sync'));
  assert.equal(requests.length, 0);
  assert.equal(await logoutMatrix(session, transport), true);
  assert.deepEqual(requests, ['/account/whoami', '/logout'].map(path => session.home + '/_matrix/client/v3' + path));
  const signal = new AbortController().signal;
  await assert.rejects(authorizeFriends(policy, signal, async () => new Response(null, { status: 403 })), { definitive: true, revokeDevice: true });
  await assert.rejects(authorizeFriends(policy, signal, async () => new Response(null, { status: 503 })), { definitive: false, revokeDevice: false });
});

test('a provisional token cannot retire another account or device', async () => {
  for (const response of [
    Response.json({ user_id: session.mxid, device_id: 'EXISTING_DEVICE' }),
    Response.json({ user_id: '@other:example.org', device_id: session.device }),
    Response.json({ user_id: session.mxid }),
    new Response(null, { status: 401 }),
    new Response(null, { status: 503 }),
  ]) {
    const requests = [];
    assert.equal(await logoutMatrix(session, async url => {
      requests.push(url);
      return response;
    }), false);
    assert.deepEqual(requests, [session.home + '/_matrix/client/v3/account/whoami']);
  }
});

test('same-tab state binds credentials to known account, source and device scope', async () => {
  assert.deepEqual(parseSavedSession(JSON.stringify(session), policy), session);
  assert.equal(parseSavedSession(JSON.stringify({ ...session, key: [0] }), policy), null);
  assert.equal(parseSavedSession(JSON.stringify({ ...session, home: 'https://another.example' }), policy), null);
  assert.equal(matchesBinding(session, { ...identity, sessionBinding: 'different_binding' }), false);
  const prefix = await storageNamespace(session);
  assert.match(prefix, /^agentroom-web-v1-[a-f0-9]{64}$/);
  for (const update of [{ friendsOrigin: 'https://other.example' }, { actorCode: 'AR-AAAA-0000-AAAA' },
    { home: policy.homes[1] }, { mxid: '@other:example.org' }, { device: 'ARWEB_' + 'b'.repeat(32) }]) {
    assert.notEqual(await storageNamespace({ ...session, ...update }), prefix);
  }
});

test('a crypto retirement can release its caller before IndexedDB close and delete finish', async t => {
  const prefix = await storageNamespace(session);
  const nextPrefix = await storageNamespace({ ...session, device: 'ARWEB_' + 'b'.repeat(32) });
  const marker = new Map();
  const storage = { getItem: key => marker.get(key) ?? null,
    setItem: (key, value) => marker.set(key, value), removeItem: key => marker.delete(key) };
  const databases = new Set([prefix]);
  const oldClose = Promise.withResolvers();
  const blockedDelete = Promise.withResolvers();
  const deletionStarted = Promise.withResolvers();
  const deletionFinished = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  rememberCryptoScope(storage, prefix);
  assert.equal(isCurrentCryptoScope(storage, prefix), true);
  const retiring = retireCryptoScope(storage, prefix, oldClose.promise, async retiringPrefix => {
    deletionStarted.resolve(retiringPrefix);
    await blockedDelete.promise;
    databases.delete(retiringPrefix);
    deletionFinished.resolve();
  });
  assert.equal(isCurrentCryptoScope(storage, prefix), false);
  t.mock.timers.tick(cryptoCleanupMs);
  await retiring;
  assert.equal(databases.has(prefix), true);
  assert.equal(isCurrentCryptoScope(storage, prefix), false);
  rememberCryptoScope(storage, nextPrefix);
  databases.add(nextPrefix);
  oldClose.resolve();
  assert.equal(await deletionStarted.promise, prefix);
  assert.equal(isCurrentCryptoScope(storage, prefix), false);
  blockedDelete.resolve();
  await deletionFinished.promise;
  assert.equal(isCurrentCryptoScope(storage, nextPrefix), true);
  assert.deepEqual([...databases], [nextPrefix]);
});

test('an already-started crypto deletion can remain blocked after the retirement deadline', async t => {
  const prefix = await storageNamespace(session);
  const marker = new Map();
  const storage = { getItem: key => marker.get(key) ?? null,
    setItem: (key, value) => marker.set(key, value), removeItem: key => marker.delete(key) };
  const blockedDelete = Promise.withResolvers();
  const deletionStarted = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  rememberCryptoScope(storage, prefix);
  const retiring = retireCryptoScope(storage, prefix, Promise.resolve(), retiringPrefix => {
    deletionStarted.resolve(retiringPrefix);
    return blockedDelete.promise;
  });
  assert.equal(await deletionStarted.promise, prefix);
  t.mock.timers.tick(cryptoCleanupMs);
  await retiring;
  assert.equal(isCurrentCryptoScope(storage, prefix), false);
  blockedDelete.reject(new Error('IndexedDB deletion failed after the deadline'));
});

test('only joined standard Megolm rooms and encrypted original text are projected', () => {
  const state = content => ({ getId: () => '$state', isRedacted: () => false, getOriginalContent: () => content });
  const room = (membership, creation, algorithm) => ({ getMyMembership: () => membership, currentState: {
    getStateEvents: type => type === 'm.room.create' ? state(creation) : state({ algorithm }),
  } });
  assert.equal(eligibleRoom(room('join', { room_version: '11' }, megolm)), true);
  assert.equal(eligibleRoom(room('invite', { room_version: '11' }, megolm)), false);
  assert.equal(eligibleRoom(room('join', { room_version: '11', type: 'org.agentroom.contact' }, megolm)), false);
  assert.equal(eligibleRoom(room('join', { room_version: '11' }, 'other')), false);
  const event = (wire, content, overrides = {}) => ({ getId: () => '$message', getSender: () => session.mxid,
    getTs: () => 123, isRedacted: () => false, getWireType: () => wire, getWireContent: () => ({ algorithm: megolm }),
    isDecryptionFailure: () => false, getClearContent: () => content, getOriginalContent: () => content,
    getType: () => 'm.room.message', status: null, isState: () => false, messageVisibility: () => ({ visible: true }),
    replacingEvent: () => null, ...overrides });
  const text = { msgtype: 'm.text', body: 'literal <b>text</b>' };
  assert.deepEqual(messageRow(event('m.room.encrypted', text)), { id: '$message', from: session.mxid, time: 123, text: text.body, original: true });
  assert.equal(messageRow(event('m.room.message', text)), null);
  assert.equal(messageRow(event('m.room.encrypted', { ...text, msgtype: 'm.image' })), null);
  assert.equal(messageRow(event('m.room.encrypted', { ...text, 'm.relates_to': { rel_type: 'm.replace' } })), null);
  assert.equal(messageRow(event('m.room.encrypted', text, { isRedacted: () => true })), null);
  const reply = { ...text, 'm.relates_to': { 'm.in_reply_to': { event_id: '$other' } } };
  assert.equal(messageRow(event('m.room.encrypted', reply, { messageVisibility: () => ({ visible: false }) })), null);
  assert.equal(messageRow(event('m.room.encrypted', reply, { status: 'sent' })).replyTo, undefined);
  assert.equal(messageRow(event('m.room.encrypted', text, {
    getWireContent: () => ({ algorithm: megolm, 'm.relates_to': { rel_type: 'm.replace' } }),
  })), null);
  assert.deepEqual(messageRow(event('m.room.encrypted', null)), { id: '$message', from: session.mxid, time: 123 });
});
