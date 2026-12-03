import assert from 'node:assert/strict';
import test from 'node:test';
import { matrixAudioByteLimit, matrixWaveAudio, parseEncryptedAudio, readMatrixAudio } from '../src/encrypted-audio.ts';

const wave = Buffer.from('524946462800000057415645666d74201000000001000100401f0000803e0000020010006461746104000000ff7f0080', 'hex');
const key = new Uint8Array(32).fill(17);
const counter = new Uint8Array(16);
counter[0] = 4;
const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-CTR', false, ['encrypt']);
const encode = (value, format = 'base64') => Buffer.from(value).toString(format).replace(/=+$/, '');
const home = 'https://matrix-owner.example';
const session = { home, token: 'synthetic-matrix-test-session' };
const signal = new AbortController().signal;

async function encryptedAudio(bytes) {
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 64 }, cryptoKey, bytes));
  const digest = await crypto.subtle.digest('SHA-256', ciphertext);
  const event = { msgtype: 'm.audio', body: 'Private name', info: { size: bytes.length, mimetype: 'audio/wav' },
    file: { url: 'mxc://example.org:8448/synthetic', v: 'v2', iv: encode(counter), hashes: { sha256: encode(digest) },
      key: { kty: 'oct', alg: 'A256CTR', k: encode(key, 'base64url'), key_ops: ['encrypt', 'decrypt'] } } };
  return { ciphertext, event };
}

test('an audio descriptor pins a supported MIME, ciphertext size and encrypted media location', async () => {
  const { event } = await encryptedAudio(wave);
  assert.equal(parseEncryptedAudio(event)?.size, wave.length);
  for (const patch of [{ url: event.file.url }, { info: {} }, { info: { mimetype: 'audio/wav', size: 44 } },
    { info: { mimetype: 'audio/ogg', size: wave.length } }, { info: { mimetype: 'audio/wav', size: matrixAudioByteLimit + 1 } },
    { info: { mimetype: 'text/html', size: wave.length } }, { msgtype: 'm.file' }]) {
    assert.equal(parseEncryptedAudio({ ...event, ...patch }), undefined);
  }
});

test('PCM validation rejects changed container lengths, compressed data and inconsistent audio headers', async () => {
  const blob = matrixWaveAudio(wave);
  assert.equal(blob.type, 'audio/wav');
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), wave);
  const invalid = [wave.subarray(0, 44), Buffer.concat([wave, Buffer.from('junk')])];
  for (const [offset, value] of [[0, 0], [20, 3], [22, 3], [24, 0], [28, 0], [32, 1], [34, 8], [36, 0], [40, 2]]) {
    const changed = Buffer.from(wave);
    changed[offset] = value;
    invalid.push(changed);
  }
  for (const bytes of invalid) assert.throws(() => matrixWaveAudio(bytes), /not supported PCM WAV/);
});

test('audio playback receives verified bytes only through the selected authenticated homeserver', async () => {
  const { ciphertext, event } = await encryptedAudio(wave);
  const descriptor = parseEncryptedAudio(event);
  const blob = await readMatrixAudio(session, descriptor, signal, () => {}, async (url, options) => {
    assert.equal(url, home + '/_matrix/client/v1/media/download/example.org%3A8448/synthetic');
    assert.equal(options.headers.Authorization, 'Bearer ' + session.token);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    return new Response(ciphertext);
  });
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), wave);
  const corrupted = ciphertext.slice();
  corrupted[0] ^= 1;
  await assert.rejects(readMatrixAudio(session, descriptor, signal, () => {}, async () => new Response(corrupted)));
  const nonAudio = await encryptedAudio(Buffer.from('<html>Invalid document declaring itself WAV audio. </html>'));
  await assert.rejects(readMatrixAudio(session, parseEncryptedAudio(nonAudio.event), signal, () => {}, async () =>
    new Response(nonAudio.ciphertext)), /not supported PCM WAV/);
});
