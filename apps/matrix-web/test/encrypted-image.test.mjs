import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEncryptedImage, inspectImage, decryptMatrixImage, downloadMatrixImage, matrixImageProof, matrixRoomProof } from '../src/encrypted-image.ts';
import { imageEvent, messageRow, selectedImage } from '../src/rooms.ts';
import { BlobPreview } from '../src/image-preview.ts';

const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO9sAAAAASUVORK5CYII=', 'base64'));
const key = new Uint8Array(32).fill(12), iv = new Uint8Array(16);
iv.set([1, 2, 3, 4, 5, 6, 7, 8]);
const encoding = (value, url = false) => Buffer.from(value).toString(url ? 'base64url' : 'base64').replace(/=+$/, '');
const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-CTR', false, ['encrypt']);
const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter: iv, length: 64 }, cryptoKey, png));
const hash = encoding(await crypto.subtle.digest('SHA-256', encrypted));
const content = { msgtype: 'm.image', body: 'fixture.png', info: { w: 1, h: 1, size: encrypted.length, mimetype: 'image/png' },
  file: { url: 'mxc://somewhere.example:8448/receive_only', v: 'v2', iv: encoding(iv), hashes: { sha256: hash },
    key: { kty: 'oct', alg: 'A256CTR', k: encoding(key, true), key_ops: ['encrypt', 'decrypt'], ext: true } } };
const session = { home: 'https://matrix-owner.example', token: 'synthetic-image-token', mxid: '@owner:matrix-owner.example' };
const roomId = '!room:matrix-peer.example';
const sender = '@peer:matrix-peer.example';
const eventId = '$encrypted-image';
const algorithm = 'm.megolm.v1.aes-sha2';

test('validates canonical Matrix v2 keys, low CTR counter, locator and declared bounds', () => {
  assert.ok(parseEncryptedImage(content));
  for (const mutate of [
    x => { x.file.iv += '='; }, x => { x.file.iv = encoding(new Uint8Array(16).fill(2)); },
    x => { x.file.key.k = encoding(key, true) + '='; }, x => { x.file.key.key_ops = ['encrypt']; },
    x => { x.file.v = 'v1'; }, x => { x.file.hashes.sha256 += '='; }, x => { x.url = x.file.url; },
    x => { x.file.url = 'https://foreign.example/encrypted'; }, x => { x.file.url = 'mxc://host.example:99999/media'; },
    x => { x.file.url = 'mxc://host.example/id%2fmore'; }, x => { x.file.url = 'mxc://a..example/ok'; },
    x => { x.info.size = 8 * 1024 * 1024 + 1; }, x => { x.info.w = 8193; }, x => { x.info.w = x.info.h = 4096; },
    x => { x.info.mimetype = 'image/svg+xml'; },
  ]) {
    const broken = structuredClone(content);
    mutate(broken);
    assert.equal(parseEncryptedImage(broken), undefined);
  }
});

test('checks ciphertext digest and declared extents before returning decrypted picture data', async () => {
  const descriptor = parseEncryptedImage(content);
  const signal = new AbortController().signal;
  const decoded = await decryptMatrixImage(descriptor, encrypted, signal);
  assert.deepEqual(decoded.extent, { type: 'image/png', width: 1, height: 1 });
  assert.deepEqual(decoded.bytes, png);
  const modified = encrypted.slice(); modified[0] ^= 1;
  await assert.rejects(decryptMatrixImage(descriptor, modified, signal));
  const wrongWidth = parseEncryptedImage({ ...content, info: { ...content.info, w: 2 } });
  await assert.rejects(decryptMatrixImage(wrongWidth, encrypted, signal));
  const stopped = AbortSignal.abort();
  await assert.rejects(decryptMatrixImage(descriptor, encrypted, stopped), { name: 'AbortError' });
});

test('accepts the independent encrypted PNG used in the iPhone contract test', async () => {
  const bytes = Uint8Array.from(Buffer.from('ZG7/VTG2oqcBZObOokWBbMmULzIwZ4TT4eiH/9Hlssvi/wsTRkp37OxSRekbpF87Dt9mYpWsbYAkNpVzLJEiQ67bi7lyGgFZOg==', 'base64'));
  const attachment = parseEncryptedImage({ msgtype: 'm.image', info: { size: 73, w: 2, h: 3, mimetype: 'image/png' },
    file: { url: 'mxc://peer.example.test:443/encryptedImage', v: 'v2', iv: 'ABEiM0RVZncAAAAAAAAAAA',
      hashes: { sha256: 'eozbKm5G1hHv78Gfx3iDWbVN5u7xkNMCixlaTew/ST0' }, key: { kty: 'oct', alg: 'A256CTR',
        key_ops: ['encrypt', 'decrypt'], k: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8' } } });
  const decoded = await decryptMatrixImage(attachment, bytes, new AbortController().signal);
  assert.deepEqual(decoded.extent, { type: 'image/png', width: 2, height: 3 });
});

test('rejects oversized actual headers, animation, multiple JPEG frames and trailing data', () => {
  const pngAnimated = Buffer.concat([png.subarray(0, 33), Buffer.from([0, 0, 0, 0, 97, 99, 84, 76, 0, 0, 0, 0]), png.subarray(33)]);
  const pngHuge = png.slice(); new DataView(pngHuge.buffer).setUint32(16, 100_000);
  assert.equal(inspectImage(pngAnimated), undefined);
  assert.equal(inspectImage(pngHuge), undefined);
  assert.equal(inspectImage(Buffer.concat([png, Buffer.from([0])])), undefined);

  const frame = [0xff, 0xc0, 0, 11, 8, 0, 2, 0, 3, 1, 1, 0x11, 0];
  const scan = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x67, 0xff, 0, 0x51];
  const jpeg = (...markers) => Uint8Array.of(0xff, 0xd8, ...frame, ...markers.flat(), ...scan, 0xff, 0xd9);
  assert.deepEqual(inspectImage(jpeg()), { width: 3, height: 2, type: 'image/jpeg' });
  assert.equal(inspectImage(jpeg(frame)), undefined);
  assert.equal(inspectImage(jpeg([0xff, 0xdc, 0, 4, 0, 4])), undefined);
  assert.equal(inspectImage(Uint8Array.of(...jpeg(), 0xff)), undefined);
});

test('downloads via exactly the pinned homeserver with no credentials spill and a streaming byte cap', async () => {
  const descriptor = parseEncryptedImage(content);
  const signal = new AbortController().signal;
  let requests = 0;
  const download = async (url, init) => {
    requests++;
    assert.equal(url.toString(), session.home + '/_matrix/client/v1/media/download/somewhere.example%3A8448/receive_only');
    assert.equal(init.headers.Authorization, 'Bearer ' + session.token);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(init.cache, 'no-store');
    return new Response(encrypted);
  };
  assert.deepEqual(await downloadMatrixImage(session, descriptor, signal, () => {}, download), encrypted);
  assert.equal(requests, 1);
  await assert.rejects(downloadMatrixImage(session, descriptor, signal, () => { throw new Error('revoked'); }, download), /revoked/);
  assert.equal(requests, 1);
  await assert.rejects(downloadMatrixImage(session, descriptor, signal, () => {}, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(encrypted); controller.enqueue(Uint8Array.of(0)); controller.close(); },
  }))));
});

const state = [
  { event_id: '$creation', sender, type: 'm.room.create', state_key: '', content: { room_version: '11' } },
  { event_id: '$encryption', sender, type: 'm.room.encryption', state_key: '', content: { algorithm } },
  { event_id: '$member', sender: session.mxid, type: 'm.room.member', state_key: session.mxid, content: { membership: 'join' } },
];
const wire = { event_id: eventId, room_id: roomId, sender, type: 'm.room.encrypted', content: { algorithm, ciphertext: 'wire-ciphertext' } };
const projected = (event = wire, extra = {}) => ({ status: null, isState: () => false, isRedacted: () => false, getRoomId: () => event.room_id,
  getId: () => event.event_id, getSender: () => event.sender, getWireType: () => event.type, getWireContent: () => event.content,
  getTs: () => 123, getClearContent: () => content, isDecryptionFailure: () => false, getType: () => 'm.room.message',
  getOriginalContent: () => content, replacingEvent: () => null, messageVisibility: () => ({ visible: true }), ...extra });
const room = events => ({ roomId, getMyMembership: () => 'join', getLiveTimeline: () => ({ getEvents: () => events }), currentState: {
  getStateEvents(type, key) {
    const event = state.find(value => value.type === type && value.state_key === key);
    return event && { getId: () => event.event_id, isRedacted: () => false, getOriginalContent: () => event.content, getSender: () => event.sender };
  },
} });

test('projects only original remote Megolm images without exposing attachment metadata', () => {
  assert.deepEqual(messageRow(projected()), { id: eventId, from: sender, time: 123, image: true, original: true });
  assert.ok(selectedImage(room([projected()]), session.mxid, eventId));
  assert.equal(imageEvent(projected({ ...wire, type: 'm.room.message' })), undefined);
  for (const extra of [{ status: 'sent' }, { isRedacted: () => true }, { replacingEvent: () => ({}) },
    { isDecryptionFailure: () => true }, { messageVisibility: () => ({ visible: false }) }]) {
    assert.equal(imageEvent(projected(wire, extra)), undefined);
  }
  assert.equal(selectedImage(room([]), session.mxid, eventId), undefined);
  assert.equal(selectedImage(room([projected({ ...wire, room_id: '!different:matrix-peer.example' })]), session.mxid, eventId), undefined);
});

test('compares authoritative room and event proof to the exact captured local revision', async () => {
  const selected = selectedImage(room([projected()]), session.mxid, eventId);
  const signal = new AbortController().signal;
  const reply = (states, event) => async (url, init) => {
    assert.equal(new URL(url).origin, session.home);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    return Response.json(new URL(url).pathname.endsWith('/state') ? states : event);
  };
  await matrixImageProof(session, selected, signal, () => {}, reply(state, wire));
  await assert.rejects(matrixImageProof(session, selected, signal, () => {}, reply(state, { ...wire, room_id: undefined })));
  await assert.rejects(matrixImageProof(session, selected, signal, () => {}, reply(state, { ...wire, unsigned: { redacted_because: {} } })));
  await assert.rejects(matrixImageProof(session, selected, signal, () => {}, reply(state, { ...wire, content: { ...wire.content, ciphertext: 'different' } })));
  const membershipChanged = state.map(event => event.type === 'm.room.member' ? { ...event, event_id: '$rejoined' } : event);
  await assert.rejects(matrixImageProof(session, selected, signal, () => {}, reply(membershipChanged, wire)));
});

test('outgoing image proof requires the exact power-level event when one was captured', async () => {
  const { generation } = selectedImage(room([projected()]), session.mxid, eventId);
  const signal = new AbortController().signal;
  const proof = (powerLevels, ...power) => matrixRoomProof(session, roomId, { ...generation, powerLevels }, signal, () => {},
    async () => Response.json([...state, ...power]));
  const power = { type: 'm.room.power_levels', state_key: '', event_id: '$current-power', content: { events_default: 0 } };
  await proof(power.event_id, power);
  await proof(null);
  await assert.rejects(proof('$old-power', power));
  await assert.rejects(proof(null, power));
  await assert.rejects(proof(power.event_id));
  await assert.rejects(proof(power.event_id, { ...power, unsigned: { redacted_because: {} } }));
});

test('revocation closes the current preview, prevents late URL creation and revokes displayed URLs', async () => {
  const changes = [], revoked = [];
  let made = 0, current = true, loadingSignal;
  const preview = new BlobPreview(() => changes.push(preview.view?.state), () => 'blob:fixture-' + ++made, url => revoked.push(url));
  const delayed = Promise.withResolvers();
  const stale = preview.open(() => current, signal => { loadingSignal = signal; return delayed.promise; });
  assert.equal(preview.view.state, 'loading');
  current = false;
  preview.revalidate();
  assert.equal(loadingSignal.aborted, true);
  delayed.resolve(new Blob([png]));
  await stale;
  assert.equal(made, 0);
  assert.equal(preview.view, undefined);
  current = true;
  await preview.open(() => current, async () => new Blob([png]));
  assert.equal(preview.view.url, 'blob:fixture-1');
  current = false;
  preview.revalidate();
  assert.deepEqual(revoked, ['blob:fixture-1']);
  assert.deepEqual(changes, ['loading', undefined, 'loading', 'ready', undefined]);
});

test('an open image cannot survive an expired exact proof or be reopened by a late proof', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const revoked = [];
  const preview = new BlobPreview(() => {}, () => 'blob:fixture', url => revoked.push(url));
  const delayed = Promise.withResolvers();
  let proofCalls = 0, proofSignal;
  await preview.open(() => true, async () => new Blob([png]), async signal => {
    proofCalls++;
    if (proofCalls === 1) return () => 20_000 - Date.now();
    proofSignal = signal;
    return delayed.promise;
  });
  assert.equal(preview.view?.state, 'ready');
  t.mock.timers.tick(10_000);
  assert.equal(proofCalls, 2);
  t.mock.timers.tick(10_000);
  assert.equal(proofSignal.aborted, true);
  assert.equal(preview.view, undefined);
  delayed.resolve(() => 20_000);
  await delayed.promise;
  assert.deepEqual(revoked, ['blob:fixture']);
  assert.equal(preview.view, undefined);
});

test('a matching playback error disposes only its blob and stops proof renewal before displaying failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const revoked = [], renewal = Promise.withResolvers();
  let created = 0, calls = 0, renewing;
  const preview = new BlobPreview(() => {}, () => `blob:fixture-${++created}`, url => revoked.push(url));
  await preview.open(() => true, async () => new Blob([png]), async signal => {
    if (++calls === 1) return () => 20_000 - Date.now();
    renewing = signal;
    return renewal.promise;
  });
  t.mock.timers.tick(10_000);
  preview.fail('blob:old');
  assert.equal(preview.view.state, 'ready');
  preview.fail('blob:fixture-1');
  assert.deepEqual(preview.view, { state: 'unavailable' });
  assert.equal(renewing.aborted, true);
  assert.deepEqual(revoked, ['blob:fixture-1']);
  renewal.resolve(() => 20_000);
  await renewal.promise;
  t.mock.timers.tick(80_000);
  assert.equal(calls, 2);
  assert.deepEqual(preview.view, { state: 'unavailable' });
  await preview.open(() => true, async () => new Blob([png]));
  preview.fail('blob:fixture-1');
  assert.equal(preview.view.url, 'blob:fixture-2');
  preview.close();
  assert.deepEqual(revoked, ['blob:fixture-1', 'blob:fixture-2']);
});
