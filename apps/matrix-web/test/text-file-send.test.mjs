import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import test from 'node:test';
import { parseEncryptedTextFile } from '../src/encrypted-text-file.ts';
import { prepareMatrixTextFile } from '../src/text-file-send.ts';

test('prepares literal UTF-8 locally and publishes only a standard encrypted file descriptor', async () => {
  const value = '# 跨端记事\r\n<script>fixture()</script>\n';
  const original = Buffer.from(value, 'utf8');
  const name = '日报.MD';
  const session = { home: 'https://matrix.fixture.test', mxid: '@sender:matrix.fixture.test', token: 'synthetic' };
  const signal = new AbortController().signal;
  const { upload, preview, label } = await prepareMatrixTextFile(new File([original], name), signal);
  assert.equal(preview, value);
  assert.equal(label, name);
  const requests = [];
  const event = await upload.complete(session, signal, async () => {}, async (url, init) => {
    assert.equal(new URL(url).origin, session.home);
    requests.push(init);
    if (init.method === 'POST') return Response.json({ content_uri: 'mxc://matrix.fixture.test/opaqueMedia' });
    return Response.json({});
  });
  assert.deepEqual(requests.map(request => request.method), ['POST', 'PUT']);
  assert.equal(requests[0].body, undefined);
  const ciphertext = Buffer.from(requests[1].body);
  assert.equal(ciphertext.includes(original), false);
  assert.equal(ciphertext.includes(Buffer.from(name)), false);
  assert.equal(event.body, name);
  assert.equal(event.url, undefined);
  assert.deepEqual(event.info, { mimetype: 'text/markdown', size: original.length });
  const received = parseEncryptedTextFile(event);
  assert.ok(received);
  const decipher = createDecipheriv('aes-256-ctr', received.key, received.iv);
  assert.deepEqual(Buffer.concat([decipher.update(ciphertext), decipher.final()]), original);
});

test('rejects binary, unsafe names, zero and over-limit sizes before returning an upload', async () => {
  const signal = new AbortController().signal;
  for (const file of [new File(['text'], 'sample.html'), new File(['text'], 'a\u202eb.txt'),
    new File([], 'empty.md'), new File([new Uint8Array(65_537)], 'large.txt'), new File([Uint8Array.of(0xff)], 'invalid.txt'),
    new File([Uint8Array.of(0x61, 0x00)], 'binary.md')]) {
    await assert.rejects(prepareMatrixTextFile(file, signal));
  }
  const exactly = await prepareMatrixTextFile(new File(['a'.repeat(65_536)], 'limit.txt'), signal);
  assert.equal(exactly.preview.length, 65_536);
});
