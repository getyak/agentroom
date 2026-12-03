import assert from 'node:assert/strict';
import test from 'node:test';
import { messageRow } from '../src/rooms.ts';
import { replyExcerpt } from '../src/replies.ts';

const sender = '@peer:matrix.example';
const file = {
  v: 'v2', url: 'mxc://matrix.example/private_locator', iv: 'AAAAAAAAAAAAAAAAAAAAAA',
  key: { alg: 'A256CTR', kty: 'oct', key_ops: ['decrypt'], k: 'A'.repeat(43) },
  hashes: { sha256: 'A'.repeat(43) },
};

function event(content, { id = '$attachment', from = sender, wireType = 'm.room.encrypted', encrypted = true,
  hidden = false, redacted = false, state = false, replacement, status = null, relation } = {}) {
  return {
    getId: () => id, getSender: () => from, getTs: () => 42, status,
    getWireType: () => wireType, getWireContent: () => ({ algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'ciphertext' }),
    getType: () => 'm.room.message', getOriginalContent: () => content, getClearContent: () => encrypted ? content : undefined,
    isDecryptionFailure: () => !encrypted, isState: () => state, isRedacted: () => redacted,
    messageVisibility: () => ({ visible: !hidden }), replacingEvent: () => replacement,
    getRelation: () => relation,
  };
}

test('unsupported encrypted attachments retain only the acknowledged event row and expose no quote target', () => {
  for (const msgtype of ['m.video', 'm.audio', 'm.file']) {
    const row = messageRow(event({ msgtype, file, filename: 'PRIVATE.zip', body: 'PRIVATE caption' }));
    assert.deepEqual(row, { id: '$attachment', from: sender, time: 42, unsupportedAttachment: true });
    assert.equal(replyExcerpt(row), '');
  }
  const textFile = messageRow(event({ msgtype: 'm.file', file, filename: 'notes.md', body: 'notes.md',
    info: { size: 8, mimetype: 'text/markdown' } }));
  assert.equal(textFile.fileName, 'notes.md');
  assert.equal(textFile.unsupportedAttachment, undefined);
});

test('outer plaintext, clear file URLs, failed decryptions and non-original rows never become unsupported placeholders', () => {
  const video = { msgtype: 'm.video', file, body: 'PRIVATE' };
  for (const options of [{ wireType: 'm.room.message' }, { redacted: true }, { hidden: true }, { state: true },
    { replacement: {} }, { status: 'sending' }, { id: '~local' }, { from: 'not-an-mxid' }]) {
    assert.equal(messageRow(event(video, options)), null);
  }
  for (const unsafe of [{ msgtype: 'm.video', url: file.url }, { ...video, url: file.url },
    { ...video, file: { v: 'v1' } }, { ...video, file: { v: 'v2' } },
    { ...video, file: { ...file, key: undefined } }, { ...video, file: { ...file, hashes: undefined } },
    { ...video, file: { ...file, url: 'https://matrix.example/not-an-mxc' } },
    { ...video, 'm.relates_to': { rel_type: 'm.replace' } }]) {
    assert.equal(messageRow(event(unsafe)), null);
  }
  assert.deepEqual(messageRow(event(video, { encrypted: false })), { id: '$attachment', from: sender, time: 42 });
});
