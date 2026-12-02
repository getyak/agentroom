import assert from "node:assert/strict";
import test from "node:test";
import { decryptMatrixMedia, encryptMatrixMedia, readMatrixMedia, readMediaBytes } from "../src/renderer/matrix/media-crypto.ts";

test("Matrix attachment uses a v2 AES-CTR descriptor and rejects tampered downloads", async () => {
  const bytes = new TextEncoder().encode("synthetic attachment").buffer;
  const encrypted = await encryptMatrixMedia(bytes);
  assert.equal(encrypted.file.v, "v2");
  assert.equal(encrypted.file.key.alg, "A256CTR");
  assert.equal(encrypted.file.key.k.length, 43);
  assert.match(encrypted.file.iv, /^[A-Za-z0-9+/]{22}$/);
  assert.notDeepEqual(encrypted.bytes, bytes);
  const content = { msgtype: "m.image", body: "hello.png", info: { mimetype: "image/png", size: bytes.byteLength },
    file: { ...encrypted.file, url: "mxc://matrix.example/Abcd123" } };
  const attachment = readMatrixMedia(content);
  assert.deepEqual(attachment.media, { kind: "image", name: "hello.png", mime: "image/png", size: bytes.byteLength });
  assert.deepEqual(await decryptMatrixMedia(encrypted.bytes, attachment.file), bytes);
  new Uint8Array(encrypted.bytes)[0] ^= 1;
  await assert.rejects(decryptMatrixMedia(encrypted.bytes, attachment.file), /完整性/);
  assert.equal(readMatrixMedia({ ...content, file: undefined, url: content.file.url }), undefined);
  assert.equal(readMatrixMedia({ ...content, file: { ...content.file, url: "https://example.org/file" } }), undefined);
  assert.equal(readMatrixMedia({ ...content, file: { ...content.file, url: "mxc://matrix.example/../file" } }), undefined);
  assert.equal(readMatrixMedia({ ...content, file: { ...content.file, url: "mxc://../file" } }), undefined);
  assert.equal(readMatrixMedia({ ...content, file: { ...content.file, iv: "garbage" } }), undefined);
  assert.equal(readMatrixMedia({ ...content, info: { mimetype: "image/svg+xml" } }).media.mime, "application/octet-stream");
});

test("download reader enforces the limit even without a Content-Length header", async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  assert.deepEqual(new Uint8Array(await readMediaBytes(new Response(bytes), 4)), bytes);
  await assert.rejects(readMediaBytes(new Response(new ReadableStream({
    start(controller) { controller.enqueue(bytes); controller.enqueue(bytes); controller.close(); }
  })), 4), /太大/);
});
