import assert from 'node:assert/strict';
import { createDecipheriv, createHash } from 'node:crypto';
import test from 'node:test';
import { encryptMatrixImage, MatrixImageUpload } from '../src/image-send.ts';
import { parseEncryptedImage, decryptMatrixImage } from '../src/encrypted-image.ts';

const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEElEQVR4nGMQmLABiBhQKABPBQfhkHwF3wAAAABJRU5ErkJggg==', 'base64'));
const session = { home: 'https://matrix.fixture.test', mxid: '@me:local.fixture.test:8448', token: 'synthetic-token' };
const media = 'mxc://local.fixture.test:8448/fixtureMedia';
const mediaId = 'local.fixture.test%3A8448/fixtureMedia';
const signal = () => new AbortController().signal;
const authorized = async () => {};

test('encodes authenticated standard v2 metadata and ciphertext compatible with an independent AES-CTR recipient', async () => {
  const encoded = await encryptMatrixImage(png, signal());
  const content = { msgtype: 'm.image', body: 'image.png', info: encoded.info, file: { ...encoded.file, url: media } };
  const received = parseEncryptedImage(content);
  assert.ok(received);
  assert.deepEqual(encoded.info, { mimetype: 'image/png', size: png.length, w: 2, h: 3 });
  assert.notDeepEqual(encoded.ciphertext, png);
  const cipher = createDecipheriv('aes-256-ctr', received.key, received.iv);
  assert.deepEqual(Buffer.concat([cipher.update(encoded.ciphertext), cipher.final()]), Buffer.from(png));
  assert.deepEqual(Buffer.from(received.digest), createHash('sha256').update(encoded.ciphertext).digest());
  assert.deepEqual((await decryptMatrixImage(received, encoded.ciphertext, signal())).bytes, png);
  const another = await encryptMatrixImage(png, signal());
  assert.notEqual(another.file.key.k, encoded.file.key.k);
  assert.notEqual(another.file.iv, encoded.file.iv);
  await assert.rejects(encryptMatrixImage(Uint8Array.of(137, 80, 78, 71), signal()));
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(encryptMatrixImage(png, abort.signal));
});

test('one pinned reservation retries identical ciphertext and checks an ambiguous overwrite by digest', async () => {
  const encoded = await encryptMatrixImage(png, signal());
  const upload = new MatrixImageUpload(encoded);
  const calls = [];
  const server = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    assert.equal(new URL(url).origin, session.home);
    assert.equal(new URL(url).search, '');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer synthetic-token');
    if (path.endsWith('/create')) {
      assert.equal(init?.body, undefined);
      return Response.json({ content_uri: media });
    }
    if (path.includes('/upload/')) {
      assert.deepEqual(init.body, encoded.ciphertext);
      assert.equal(new Headers(init.headers).get('content-type'), 'application/octet-stream');
      if (calls.length === 2) throw new TypeError('Synthetic lost upload response');
      return Response.json({ errcode: 'M_CANNOT_OVERWRITE_MEDIA' }, { status: 409 });
    }
    return new Response(encoded.ciphertext);
  };
  await assert.rejects(upload.complete(session, signal(), authorized, server));
  const event = await upload.complete(session, signal(), authorized, server);
  assert.equal(event.file.url, media);
  assert.equal(event.url, undefined);
  assert.deepEqual(await upload.complete(session, signal(), authorized, server), event);
  assert.deepEqual(calls, ['/_matrix/media/v1/create', '/_matrix/media/v3/upload/' + mediaId,
    '/_matrix/media/v3/upload/' + mediaId, '/_matrix/client/v1/media/download/' + mediaId]);
});

test('invalid media authority, different recovered bytes, and revocation never confirm an upload', async () => {
  const encoded = await encryptMatrixImage(png, signal());
  let requests = 0;
  await assert.rejects(new MatrixImageUpload(encoded).complete(session, signal(), authorized, async () => {
    requests++;
    return Response.json({ content_uri: 'mxc://other.fixture.test/fixtureMedia' });
  }));
  assert.equal(requests, 1);
  const forbidden = new AbortController();
  await assert.rejects(new MatrixImageUpload(encoded).complete(session, forbidden.signal, async () => forbidden.abort(), async () => {
    requests++;
    return Response.json({});
  }));
  assert.equal(requests, 1);
  let stage = 0;
  await assert.rejects(new MatrixImageUpload(encoded).complete(session, signal(), authorized, async () => {
    stage++;
    return stage === 1 ? Response.json({ content_uri: media }) : stage === 2 ?
      Response.json({ errcode: 'M_CANNOT_OVERWRITE_MEDIA' }, { status: 409 }) : new Response(new Uint8Array(png.buffer));
  }));
  assert.equal(stage, 3);
});

test('reproves authority after an opaque reservation and cannot rebind a draft to another login', async () => {
  const encoded = await encryptMatrixImage(png, signal());
  const upload = new MatrixImageUpload(encoded);
  const controller = new AbortController();
  let proofs = 0;
  const calls = [];
  const server = async (url, init) => {
    calls.push(init.method);
    return Response.json({ content_uri: media });
  };
  await assert.rejects(upload.complete(session, controller.signal, async () => {
    if (++proofs === 2) controller.abort();
  }, server));
  assert.deepEqual(calls, ['POST']);
  await assert.rejects(upload.complete({ ...session, token: 'replacement-token' }, signal(), authorized, server));
  assert.deepEqual(calls, ['POST']);
});

test('only a definitive missing media ID allows a fresh reservation on an explicit retry', async () => {
  const encoded = await encryptMatrixImage(png, signal());
  for (const errcode of ['M_NOT_FOUND', 'M_UNRECOGNIZED']) {
    const upload = new MatrixImageUpload(encoded);
    let reservations = 0, uploads = 0;
    const server = async (_url, init) => {
      if (init.method === 'POST') return Response.json({ content_uri: media + ++reservations });
      return ++uploads === 1 ? Response.json({ errcode }, { status: 404 }) : Response.json({});
    };
    await assert.rejects(upload.complete(session, signal(), authorized, server));
    const result = await upload.complete(session, signal(), authorized, server);
    assert.equal(reservations, errcode === 'M_NOT_FOUND' ? 2 : 1);
    assert.equal(result.file.url, media + reservations);
  }
});
