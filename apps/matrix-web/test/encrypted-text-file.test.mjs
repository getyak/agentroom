import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEncryptedTextFile, readMatrixTextFile } from '../src/encrypted-text-file.ts';

const key = new Uint8Array(32).fill(37);
const counter = new Uint8Array(16);
counter[0] = 14;
const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-CTR', false, ['encrypt']);
const encode = (input, format = 'base64') => Buffer.from(input).toString(format).replace(/=+$/, '');
const session = { home: 'https://matrix-owner.example', token: 'synthetic-fixture-token' };
const signal = new AbortController().signal;

async function encryptedFile(bytes) {
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 64 }, cryptoKey, bytes));
  const digest = await crypto.subtle.digest('SHA-256', ciphertext);
  const event = {
    msgtype: 'm.file', filename: '联邦示例.md', body: 'A separate unneeded caption',
    info: { size: bytes.length, mimetype: 'text/markdown; charset=utf-8' },
    file: { url: 'mxc://example.org:8448/file', v: 'v2', iv: encode(counter), hashes: { sha256: encode(digest) },
      key: { kty: 'oct', alg: 'A256CTR', k: encode(key, 'base64url'), key_ops: ['encrypt', 'decrypt'] } },
  };
  return { ciphertext, event };
}

test('small v2 files accept text extensions and reject ambiguous or excessive metadata', async () => {
  const { event } = await encryptedFile(new TextEncoder().encode('Fixture'));
  assert.equal(parseEncryptedTextFile(event)?.name, '联邦示例.md');
  assert.equal(parseEncryptedTextFile({ ...event, filename: undefined, body: 'legacy.txt' })?.name, 'legacy.txt');
  for (const patch of [
    { filename: '../../copied.md' }, { filename: 'evil.html' }, { filename: 'fake\u202E.txt' }, { filename: 'a'.repeat(160) + '.md' },
    { info: { size: 65_537 } }, { info: { size: -1 } }, { info: { mimetype: 'text/plain' } },
    { info: { size: 1, mimetype: 'text/html' } }, { url: event.file.url }, { file: { ...event.file, v: 'v1' } },
  ]) assert.equal(parseEncryptedTextFile({ ...event, ...patch }), undefined);
});

test('decrypts literal UTF-8 only after a bounded authenticated download from the selected server', async () => {
  const plain = '# 文本\n<script>fixture()</script>\t🍃';
  const { ciphertext, event } = await encryptedFile(new TextEncoder().encode(plain));
  const descriptor = parseEncryptedTextFile(event);
  const transport = async (url, init) => {
    assert.equal(url, session.home + '/_matrix/client/v1/media/download/example.org%3A8448/file');
    assert.equal(init.headers.Authorization, 'Bearer ' + session.token);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.referrerPolicy, 'no-referrer');
    return new Response(ciphertext);
  };
  assert.deepEqual(await readMatrixTextFile(session, descriptor, signal, () => {}, transport),
    { name: '联邦示例.md', text: plain });
  const corrupt = ciphertext.slice();
  corrupt[0] ^= 1;
  await assert.rejects(readMatrixTextFile(session, descriptor, signal, () => {}, async () => new Response(corrupt)));
  await assert.rejects(readMatrixTextFile(session, descriptor, signal, () => {}, async () => new Response(new Uint8Array(ciphertext.length + 1))));
  for (const nonText of [Uint8Array.of(0xc0, 0x80), Uint8Array.of(0, 65, 66)]) {
    const invalid = await encryptedFile(nonText);
    await assert.rejects(readMatrixTextFile(session, parseEncryptedTextFile(invalid.event), signal, () => {},
      async () => new Response(invalid.ciphertext)));
  }
});
