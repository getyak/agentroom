import assert from "node:assert/strict";
import { createCipheriv, createHmac, pbkdf2Sync } from "node:crypto";
import { test } from "vitest";
import { decryptMatrixKeyFile, encryptMatrixKeyFile } from "../src/shared/matrix-key-file";
import { readMatrixCommand } from "../src/shared/federated-matrix";

const phrase = "一份只在本机用的合成测试密码";
const json = JSON.stringify([{ room_id: "!example:fixture", session_key: "synthetic-not-a-room-key" }]);

test("Matrix key files open with their password and reject changed ciphertext or a wrong password", async () => {
  const file = await encryptMatrixKeyFile(json, phrase);
  assert.match(file, /^-----BEGIN MEGOLM SESSION DATA-----\n/);
  assert(!file.includes("synthetic-not-a-room-key"));
  assert.equal(await decryptMatrixKeyFile(file.replaceAll("\n", "\r\n"), phrase), json);
  const parts = file.trim().split("\n");
  const payload = Buffer.from(parts.slice(1, -1).join(""), "base64");
  payload[40] = payload[40]! ^ 1;
  const changed = [parts[0], payload.toString("base64"), parts.at(-1)].join("\n");
  await assert.rejects(decryptMatrixKeyFile(changed, phrase), /检查文件和密码/);
  await assert.rejects(decryptMatrixKeyFile(file, "an incorrect test password"), /检查文件和密码/);
  await assert.rejects(decryptMatrixKeyFile(json, phrase));
});

test("imports a key export built by Node's independent AES and HMAC implementation", async () => {
  const header = Buffer.alloc(37);
  header[0] = 1;
  header.fill(2, 1, 17);
  header.fill(7, 17, 33);
  header.writeUInt32BE(100_000, 33);
  const derived = pbkdf2Sync(phrase, header.subarray(1, 17), 100_000, 64, "sha512");
  const cipher = createCipheriv("aes-256-ctr", derived.subarray(0, 32), header.subarray(17, 33));
  const body = Buffer.concat([header, cipher.update(json, "utf8"), cipher.final()]);
  const tag = createHmac("sha256", derived.subarray(32)).update(body).digest();
  const encoded = Buffer.concat([body, tag]).toString("base64");
  const file = ["-----BEGIN MEGOLM SESSION DATA-----", encoded, "-----END MEGOLM SESSION DATA-----"].join("\n");
  assert.equal(await decryptMatrixKeyFile(file, phrase), json);
});

test("the personal renderer can request a native picker with a password", () => {
  assert.deepEqual(readMatrixCommand({ action: "keys-import", passphrase: phrase }), { action: "keys-import", passphrase: phrase });
  assert.throws(() => readMatrixCommand({ action: "keys-import", passphrase: phrase, encryptedKeys: "renderer supplied file" }));
  assert.throws(() => readMatrixCommand({ action: "keys-export", passphrase: "tiny" }));
});
