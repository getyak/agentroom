import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { FriendsClient } from './friends-client.mjs';
import { PersonalStore } from './store.mjs';

const friendsPath = '/api/friends';
const imagePath = '/api/friends/direct-image';
const redJpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAQABAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsATX9//9k=', 'base64');
const blueJpeg = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAHAQEBAAAAAAAAAAAAAAAAAAAFBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAQABAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AI4Av4p//9k=';
const privateMarker = Buffer.from('Private camera owner fixture\0');

function jpegWithExif() {
  // An EXIF APP1 segment with a little-endian TIFF Artist entry.
  const tiff = Buffer.from('49492a000800000001003b010200000000001a00000000000000', 'hex');
  tiff.writeUInt32LE(privateMarker.length, 14);
  const exif = Buffer.concat([Buffer.from('Exif\0\0'), tiff, privateMarker]);
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([redJpeg.subarray(0, 2), header, exif, redJpeg.subarray(2)]);
}

async function fixture(t, { writes, verified = true } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agentroom-friends-direct-images-'));
  const codes = new Map();
  let now = Date.now();
  const start = enabled => openFriendsService({
    dataDir, clock: () => now,
    ...(verified && { sendCode: (email, code) => { codes.set(email, code); } }),
    ...(enabled !== undefined && { directImageWrites: enabled }),
    sendPush: async () => 200,
  });
  let service;
  t.after(async () => {
    await service?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  service = await start(writes);

  async function call(path, auth, body, origin = service.origin) {
    const response = await fetch(service.origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Origin: origin, ...auth, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      redirect: 'error', signal: AbortSignal.timeout(13000),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }

  async function login(name, browser = false) {
    now += 60_001;
    let auth = browser ? {} : { Authorization: `Bearer ${randomBytes(32).toString('base64url')}` };
    const act = async (action, fields) => {
      const result = await call(friendsPath, auth, action && { action, ...fields });
      assert.equal(result.status, 200, action);
      return result.body;
    };
    let profile;
    if (verified) {
      const email = `${name}@example.test`;
      const { challengeId } = await act('auth-start', { email });
      const result = await call(friendsPath, auth, { action: 'auth-verify', challengeId, code: codes.get(email), name });
      assert.equal(result.status, 200, 'verify fixture account');
      profile = result.body.profile;
      if (browser) {
        assert.equal(result.body.sessionToken, undefined);
        auth = { Cookie: result.headers.getSetCookie()[0].split(';')[0] };
      } else {
        assert.match(result.body.sessionToken, /^[A-Za-z0-9_-]{43}$/);
        auth = { Authorization: `Bearer ${result.body.sessionToken}` };
      }
    } else {
      ({ profile } = await act('register', { name, clientId: randomUUID() }));
    }
    return { auth, act, code: profile.code };
  }

  return {
    call, login,
    get origin() { return service.origin; },
    async restart(enabled) {
      await service.close();
      service = undefined;
      service = await start(enabled);
    },
    pushCount() {
      const db = new DatabaseSync(join(dataDir, 'friends.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT COUNT(*) AS count FROM mobile_push_events').get().count; }
      finally { db.close(); }
    },
    setImageUsage(owner, bytes) {
      const db = new DatabaseSync(join(dataDir, 'friends.sqlite'));
      try { db.prepare('INSERT INTO friend_direct_image_usage VALUES (?,?) ON CONFLICT(owner) DO UPDATE SET bytes=excluded.bytes').run(owner, bytes); }
      finally { db.close(); }
    },
  };
}

async function befriend(first, second) {
  const { relationship } = await first.act('request', { code: second.code, version: 0 });
  return (await second.act('respond', { code: first.code, version: relationship.version, decision: 'accept' })).relationship;
}

const sendImage = (actor, peer, fields = {}) => ({
  action: 'send-direct-image', actorCode: actor.code, code: peer.code, clientId: randomUUID(),
  base64: redJpeg.toString('base64'), ...fields,
});

const readImage = (actor, peer, messageId) => ({ action: 'read-direct-image', actorCode: actor.code, code: peer.code, messageId });

function sent(result) {
  assert.ok(result.status >= 200 && result.status < 300, JSON.stringify(result.body));
  const { message } = result.body;
  assert.ok(message.id);
  assert.equal(typeof message.text, 'string');
  assert.ok(message.text.trim(), 'older clients need readable fallback text');
  assert.equal(message.image.contentType, 'image/jpeg');
  assert.equal(message.image.width, 4);
  assert.equal(message.image.height, 4);
  assert.ok(Number.isSafeInteger(message.image.bytes) && message.image.bytes > 0);
  assert.equal(message.base64, undefined);
  assert.equal(message.image.base64, undefined);
  return message;
}

function denied(result, status) {
  if (status !== undefined) assert.equal(result.status, status, JSON.stringify(result.body));
  else assert.ok(result.status >= 400 && result.status < 500, JSON.stringify(result.body));
  assert.equal(result.body.base64, undefined);
  assert.equal(result.body.message, undefined);
}

test('direct images share ordinary history, persist across restart and reuse one message receipt and push', async t => {
  const f = await fixture(t);
  const sender = await f.login('sender');
  const nativePeer = await f.login('receiver');
  const browserPeer = await f.login('receiver', true);
  assert.equal(browserPeer.code, nativePeer.code);
  await befriend(sender, nativePeer);
  assert.notEqual((await sender.act()).directImageWrites, true);
  const plain = { code: nativePeer.code, text: 'Text before the upgrade', clientId: randomUUID() };
  const { message: earlier } = await sender.act('send', plain);
  assert.equal(earlier.image, undefined);
  denied(await f.call(imagePath, sender.auth, sendImage(sender, nativePeer)));

  await f.restart(true);
  assert.equal((await sender.act()).directImageWrites, true);
  assert.equal((await browserPeer.act()).directImageWrites, true);
  assert.notEqual((await f.call(friendsPath, {})).body.directImageWrites, true);
  assert.deepEqual(await sender.act('send', plain), { message: earlier });
  await nativePeer.act('mobile-push-register', { token: 'ab'.repeat(32) });
  const senderBefore = (await sender.act()).revision;
  const peerBefore = (await nativePeer.act()).revision;
  const pushBefore = f.pushCount();
  const upload = sendImage(sender, nativePeer, { caption: 'A picture caption', replyTo: earlier.id, base64: jpegWithExif().toString('base64') });
  const [first, repeat] = await Promise.all([f.call(imagePath, sender.auth, upload), f.call(imagePath, sender.auth, upload)]);
  const accepted = sent(first);
  assert.deepEqual(sent(repeat), accepted);
  assert.equal(accepted.from, sender.code);
  assert.equal(accepted.replyTo, earlier.id);
  assert.match(accepted.text, /A picture caption/);
  denied(await f.call(imagePath, sender.auth, { ...upload, caption: 'Changed caption' }), 409);
  denied(await f.call(imagePath, sender.auth, { ...upload, replyTo: undefined }), 409);
  denied(await f.call(imagePath, sender.auth, { ...upload, base64: blueJpeg }), 409);
  assert.equal((await sender.act()).revision, senderBefore + 1);
  assert.equal((await nativePeer.act()).revision, peerBefore + 1);
  assert.equal(f.pushCount(), pushBefore + 1);

  const history = await browserPeer.act('messages', { code: sender.code });
  assert.deepEqual(history.messages.map(message => message.id), [earlier.id, accepted.id]);
  assert.equal(history.messages[1].text, accepted.text);
  assert.deepEqual(history.messages[1].image, accepted.image);
  assert.equal(history.messages[1].image.base64, undefined);
  assert.equal(history.messages[1].base64, undefined);

  const lookup = readImage(browserPeer, sender, accepted.id);
  const read = await f.call(imagePath, browserPeer.auth, lookup);
  assert.equal(read.status, 200);
  assert.match(read.headers.get('cache-control'), /\bno-store\b/i);
  const bytes = Buffer.from(read.body.base64, 'base64');
  assert.equal(bytes.length, accepted.image.bytes);
  assert.equal(bytes.readUInt16BE(0), 0xffd8);
  assert.equal(bytes.readUInt16BE(bytes.length - 2), 0xffd9);
  assert.equal(bytes.includes(Buffer.from('Exif\0\0')), false);
  assert.equal(bytes.includes(privateMarker), false);

  await f.restart();
  assert.notEqual((await sender.act()).directImageWrites, true);
  assert.deepEqual((await nativePeer.act('messages', { code: sender.code })).messages.map(message => message.id), [earlier.id, accepted.id]);
  const retained = await f.call(imagePath, browserPeer.auth, lookup);
  assert.equal(retained.status, 200);
  assert.equal(retained.body.base64, read.body.base64);
  denied(await f.call(imagePath, sender.auth, sendImage(sender, nativePeer)));
  assert.equal(f.pushCount(), pushBefore + 1);
});

test('older direct messages expose only image metadata authorized by the current Friends relationship', async t => {
  const f = await fixture(t, { writes: true });
  const sender = await f.login('history-image-sender'), receiver = await f.login('history-image-reader', true);
  const relationship = await befriend(sender, receiver);
  const imageMessage = sent(await f.call(imagePath, sender.auth, sendImage(sender, receiver)));
  const { message: anchor } = await sender.act('send', { code: receiver.code, text: 'Later text', clientId: randomUUID() });
  const request = { actorCode: receiver.code, code: sender.code, beforeMessageId: anchor.id };
  assert.deepEqual(await receiver.act('message-history', request), { messages: [imageMessage] });

  await sender.act('follow', { actorCode: sender.code, code: receiver.code, following: true });
  await receiver.act('follow', { actorCode: receiver.code, code: sender.code, following: true });
  await sender.act('respond', { code: receiver.code, version: relationship.version, decision: 'remove' });
  const { image, ...fallback } = imageMessage;
  assert.equal(imageMessage.content.parts.at(-1).type, 'image');
  fallback.content = { version: 1, parts: [{ type: 'text', text: fallback.text }] };
  assert.deepEqual(await receiver.act('message-history', request), { messages: [fallback] });
});

test('direct image bytes follow the exact accepted pair and current account session', async t => {
  const f = await fixture(t, { writes: true });
  const alice = await f.login('alice', true);
  const bob = await f.login('bob');
  const charlie = await f.login('charlie');
  const accepted = await befriend(alice, bob);
  await befriend(bob, charlie);
  const image = sent(await f.call(imagePath, alice.auth, sendImage(alice, bob)));
  assert.equal((await f.call(imagePath, bob.auth, readImage(bob, alice, image.id))).status, 200);
  denied(await f.call(imagePath, bob.auth, readImage(bob, charlie, image.id)));
  denied(await f.call(imagePath, charlie.auth, readImage(charlie, bob, image.id)));
  denied(await f.call(imagePath, charlie.auth, readImage(charlie, alice, image.id)));
  denied(await f.call(imagePath, {}, readImage(bob, alice, image.id)), 401);
  denied(await f.call(imagePath, bob.auth, { ...readImage(bob, alice, image.id), actorCode: alice.code }), 409);
  denied(await f.call(imagePath, alice.auth, sendImage(alice, bob, { actorCode: bob.code })), 409);
  denied(await f.call(imagePath, alice.auth, sendImage(alice, bob), 'https://other.example'), 403);
  denied(await f.call(imagePath, alice.auth, readImage(alice, bob, image.id), 'https://other.example'), 403);

  await alice.act('follow', { actorCode: alice.code, code: bob.code, following: true });
  await bob.act('follow', { actorCode: bob.code, code: alice.code, following: true });
  await alice.act('respond', { code: bob.code, version: accepted.version, decision: 'remove' });
  denied(await f.call(imagePath, alice.auth, readImage(alice, bob, image.id)));
  denied(await f.call(imagePath, bob.auth, readImage(bob, alice, image.id)));
  denied(await f.call(imagePath, bob.auth, sendImage(bob, alice)));
  const beforeLogout = { action: 'auth-logout', actorCode: alice.code };
  assert.equal((await f.call(friendsPath, alice.auth, beforeLogout)).status, 200);
  denied(await f.call(imagePath, alice.auth, readImage(alice, bob, image.id)), 401);
  const { message } = await bob.act('send', { code: alice.code, text: 'Mutual follow still allows text', clientId: randomUUID() });
  assert.equal(message.text, 'Mutual follow still allows text');
  assert.equal(message.image, undefined);
});

test('malformed, inflated, oversized and late unauthenticated image requests leave history and push unchanged', async t => {
  const f = await fixture(t, { writes: true });
  const sender = await f.login('sender');
  const receiver = await f.login('receiver');
  await befriend(sender, receiver);
  await receiver.act('mobile-push-register', { token: 'cd'.repeat(32) });
  const peerBefore = (await receiver.act()).revision;
  const senderBefore = (await sender.act()).revision;
  const inflated = Buffer.from(redJpeg);
  const startOfFrame = inflated.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(startOfFrame > 0);
  inflated.writeUInt16BE(65535, startOfFrame + 5);
  inflated.writeUInt16BE(65535, startOfFrame + 7);
  for (const [base64, status] of [
    ['this is not base64', 400],
    [Buffer.from('text served as an image').toString('base64'), 400],
    [redJpeg.subarray(0, 60).toString('base64'), 400],
    [inflated.toString('base64')],
    [Buffer.alloc(1024 * 1024, 0x31).toString('base64'), 413],
  ]) {
    denied(await f.call(imagePath, sender.auth, sendImage(sender, receiver, { base64 })), status);
  }
  assert.equal((await sender.act()).revision, senderBefore);
  const body = JSON.stringify(sendImage(sender, receiver));
  let pendingRequest;
  const result = new Promise((resolve, reject) => {
    pendingRequest = request(f.origin + imagePath, {
      method: 'POST', headers: { ...sender.auth, 'Content-Type': 'application/json' },
    }, response => { response.resume(); resolve(response.statusCode); });
    pendingRequest.once('error', reject);
  });
  void result.catch(() => {});
  try {
    pendingRequest.write(body.slice(0, 20));
    await sender.act('auth-logout', { actorCode: sender.code });
    pendingRequest.end(body.slice(20));
    assert.equal(await result, 401);
  } finally { pendingRequest.destroy(); }
  assert.deepEqual((await receiver.act('messages', { code: sender.code })).messages, []);
  assert.equal((await receiver.act()).revision, peerBefore);
  assert.equal(f.pushCount(), 0);
});

test('legacy cards retain plain messaging but cannot use verified direct image actions', async t => {
  const f = await fixture(t, { writes: true, verified: false });
  const first = await f.login('old-one');
  const second = await f.login('old-two');
  await befriend(first, second);
  assert.notEqual((await first.act()).directImageWrites, true);
  const { message } = await first.act('send', { code: second.code, text: 'Legacy text', clientId: randomUUID() });
  denied(await f.call(imagePath, first.auth, sendImage(first, second)), 401);
  denied(await f.call(imagePath, second.auth, readImage(second, first, message.id)), 401);
  assert.deepEqual((await second.act('messages', { code: first.code })).messages, [message]);
});

test('one account cannot occupy all request body slots or prevent another pair from reading', async t => {
  const f = await fixture(t, { writes: true });
  const sender = await f.login('sender');
  const receiver = await f.login('receiver');
  const unrelated = await f.login('unrelated');
  await befriend(sender, receiver);
  const { id } = sent(await f.call(imagePath, sender.auth, sendImage(sender, receiver)));
  const held = [];
  const statuses = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const client = request(f.origin + imagePath, {
      method: 'POST', headers: { ...unrelated.auth, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2500),
    }, response => { response.resume(); resolve(response.statusCode); });
    held.push(client);
    client.once('error', reject);
    client.write('{');
  }));
  try {
    assert.equal(await Promise.any(statuses), 429);
    const read = await f.call(imagePath, receiver.auth, readImage(receiver, sender, id));
    assert.equal(read.status, 200);
    assert.ok(read.body.base64);
  } finally { held.forEach(client => client.destroy()); }
});

test('account and service quota rejection leaves the timeline, revisions and push receipts unchanged', async t => {
  const f = await fixture(t, { writes: true });
  const sender = await f.login('sender');
  const receiver = await f.login('receiver');
  await befriend(sender, receiver);
  await receiver.act('mobile-push-register', { token: 'ef'.repeat(32) });
  const first = sendImage(sender, receiver);
  const original = sent(await f.call(imagePath, sender.auth, first));
  const receiverRevision = (await receiver.act()).revision;
  const senderRevision = (await sender.act()).revision;
  const pushCount = f.pushCount();
  const next = sendImage(sender, receiver);
  for (const [owner, ceiling] of [[sender.code, 64 * 1024 * 1024], ['', 1024 * 1024 * 1024]]) {
    f.setImageUsage(owner, ceiling);
    const deniedWrite = await f.call(imagePath, sender.auth, next);
    denied(deniedWrite, 409);
    assert.equal(deniedWrite.body.error.code, 'friend_image_storage_full');
    assert.deepEqual(sent(await f.call(imagePath, sender.auth, first)), original);
    f.setImageUsage(owner, original.image.bytes);
  }
  assert.equal((await receiver.act()).revision, receiverRevision);
  assert.equal((await sender.act()).revision, senderRevision);
  assert.equal(f.pushCount(), pushCount);
  assert.deepEqual((await receiver.act('messages', { code: sender.code })).messages, [original]);
  const retried = sent(await f.call(imagePath, sender.auth, next));
  assert.notEqual(retried.id, original.id);
  assert.equal(f.pushCount(), pushCount + 1);
});

test('the desktop proxy pins the exact local credential before sending and after receiving image bytes', async t => {
  const f = await fixture(t, { writes: true });
  const sender = await f.login('sender');
  const receiver = await f.login('receiver');
  const another = await f.login('another');
  await befriend(sender, receiver);
  const workspace = await mkdtemp(join(tmpdir(), 'agentroom-direct-image-desktop-'));
  const store = new PersonalStore(workspace);
  t.after(async () => { store.close(); await rm(workspace, { recursive: true, force: true }); });
  const upstreamReady = Promise.withResolvers(), release = Promise.withResolvers();
  let delayed = false;
  const proxy = new FriendsClient(store, { origin: f.origin, fetch: async (url, request) => {
    const result = await fetch(url, request);
    assert.equal(new URL(url).pathname, imagePath);
    if (delayed) { upstreamReady.resolve(); await release.promise; }
    return result;
  } });
  proxy.setSession(sender.auth.Authorization.slice(7), sender.code);
  const { message } = await proxy.directImage(sendImage(sender, receiver));
  const read = readImage(sender, receiver, message.id);
  const first = await proxy.directImage(read);
  assert.ok(first.base64);
  assert.deepEqual(first.image, message.image);

  delayed = true;
  const late = proxy.directImage(read);
  const rejected = assert.rejects(late, { status: 409 });
  await upstreamReady.promise;
  proxy.setSession(another.auth.Authorization.slice(7), another.code);
  release.resolve();
  await rejected;
  await assert.rejects(proxy.directImage(read), { status: 409 });
});

test('the desktop proxy binds message history to the exact current local credential', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const first = await f.login('desktop-history'), second = await f.login('desktop-history');
  const peer = await f.login('desktop-history-peer');
  await befriend(first, peer);
  const { message } = await peer.act('send', { code: first.code, text: 'Earlier', clientId: randomUUID() });
  const { message: anchor } = await peer.act('send', { code: first.code, text: 'Later', clientId: randomUUID() });
  const workspace = await mkdtemp(join(tmpdir(), 'agentroom-desktop-history-'));
  const store = new PersonalStore(workspace);
  t.after(async () => { store.close(); await rm(workspace, { recursive: true, force: true }); });
  const received = Promise.withResolvers(), release = Promise.withResolvers();
  let calls = 0;
  const proxy = new FriendsClient(store, { origin: f.origin, fetch: async (url, request) => {
    assert.equal(new URL(url).pathname, friendsPath);
    const response = await fetch(url, request);
    if (++calls === 2) { received.resolve(); await release.promise; }
    return response;
  } });
  proxy.setSession(first.auth.Authorization.slice(7), first.code);
  const request = { action: 'message-history', actorCode: first.code, code: peer.code, beforeMessageId: anchor.id };
  await assert.rejects(proxy.act({ ...request, actorCode: peer.code }), { status: 409, code: 'friend_login_changed' });
  assert.equal(calls, 0);
  assert.deepEqual(await proxy.act(request), { messages: [message] });

  const rejected = assert.rejects(proxy.act(request), { status: 409, code: 'friend_login_changed' });
  await received.promise;
  proxy.setSession(second.auth.Authorization.slice(7), second.code);
  release.resolve();
  await rejected;
  assert.deepEqual(await proxy.act(request), { messages: [message] });
});
