import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmedRoomSend, matrixEncryptedSendPath, protectMatrixRoomMessages, withinSendScope } from '../src/outbound.ts';

const home = 'https://matrix.fixture.test';
const room = '!fixture:matrix.fixture.test';
const tx = 'fixture-transaction';
const device = 'fixture-browser';
const path = matrixEncryptedSendPath(room, tx);
const body = {
  algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'syntheticCiphertext', session_id: 'syntheticSession',
  sender_key: 'syntheticSender', device_id: device,
};
const put = payload => ({ method: 'PUT', body: JSON.stringify(payload) });

test('blocks plaintext room events, mislabeled content, and every other send scope', async () => {
  let network = 0, checked = 0;
  let permit = { path, device, signal: new AbortController().signal, authorize: async () => { checked++; } };
  const transport = protectMatrixRoomMessages(async () => { network++; return Response.json({}); }, () => permit);
  await assert.rejects(transport(home + path.replace('m.room.encrypted', 'm.room.message'), put({ body: 'synthetic text' })));
  await assert.rejects(transport(home + path.replace('/v3/', '/r0/'), put(body)));
  await assert.rejects(transport(home + path + '?delay=40', put(body)));
  await assert.rejects(transport(home + path.replace(tx, 'wrong-transaction'), put(body)));
  await assert.rejects(transport(home + path, put({ ...body, body: 'mislabeled text' })));
  await assert.rejects(transport(home + path, put({ ...body, device_id: 'wrong-device' })));
  await assert.rejects(transport(home + path, put({ ...body, session_id: '' })));
  await assert.rejects(transport(home + path, put({ ...body, ciphertext: 'a'.repeat(128 * 1024) })));
  assert.equal(network, 0);
  assert.equal(checked, 0);

  const accepted = await transport(home + path, put(body));
  assert.equal(accepted.ok, true);
  assert.equal(network, 1);
  assert.equal(checked, 1);
  permit = undefined;
  await assert.rejects(transport(home + path, put(body)));
  assert.equal(network, 1);
});

test('withholds authenticated ciphertext until the exact final proof completes', async () => {
  const check = Promise.withResolvers();
  const controller = new AbortController();
  const revoked = { path, device, signal: controller.signal, authorize: () => check.promise };
  let permit = revoked, network = 0;
  const transport = protectMatrixRoomMessages(async () => { network++; return Response.json({}); }, () => permit);
  const result = transport(home + path, put(body));
  assert.equal(network, 0);
  permit = undefined;
  controller.abort();
  check.resolve();
  await assert.rejects(result);
  assert.equal(network, 0);
});

test('ordinary Matrix sync and device traffic retain the existing transport', async () => {
  const paths = [];
  const transport = protectMatrixRoomMessages(async url => {
    paths.push(new URL(url).pathname);
    return Response.json({});
  }, () => undefined);
  const allowed = ['/_matrix/client/v3/sync', '/_matrix/client/v3/sendToDevice/m.key.verification.start/fixture'];
  for (const url of allowed) await transport(home + url);
  assert.deepEqual(paths, allowed);
});


test('an attempted send does not hold the composer while an SDK promise settles late', async () => {
  const work = Promise.withResolvers();
  const controller = new AbortController();
  const result = withinSendScope(work.promise, controller.signal);
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  work.reject(new Error('Late SDK operation'));
  assert.equal(await withinSendScope(Promise.resolve(true), new AbortController().signal), true);
});

test('only an actual Matrix event ID confirms a room send', () => {
  assert.equal(confirmedRoomSend({ event_id: '$valid-fixture' }), true);
  for (const receipt of [{}, undefined, { event_id: 'not-an-event' }, { event_id: '$' }, { event_id: '$broken\n' }]) {
    assert.equal(confirmedRoomSend(receipt), false);
  }
});
