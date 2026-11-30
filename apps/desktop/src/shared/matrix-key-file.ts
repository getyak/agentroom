import { decodeBase64, encodeBase64 } from "matrix-js-sdk/lib/base64";
import { matrixKeyFileLimit } from "./federated-matrix";

const begin = "-----BEGIN MEGOLM SESSION DATA-----";
const end = "-----END MEGOLM SESSION DATA-----";
const rounds = 500_000;
const headerSize = 37;
const tagSize = 32;

async function deriveKeys(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const { subtle } = crypto;
  const password = await subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveBits"]);
  const bytes = new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-512", salt, iterations }, password, 512));
  try {
    const [cipher, mac] = await Promise.all([
      subtle.importKey("raw", bytes.subarray(0, 32), "AES-CTR", false, ["encrypt", "decrypt"]),
      subtle.importKey("raw", bytes.subarray(32), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]),
    ]);
    return { cipher, mac };
  } finally { bytes.fill(0); }
}

export async function encryptMatrixKeyFile(json: string, passphrase: string): Promise<string> {
  const plaintext = new TextEncoder().encode(json);
  const encodedLength = Math.ceil((headerSize + plaintext.byteLength + tagSize) / 3) * 4;
  if (encodedLength + Math.ceil(encodedLength / 64) + begin.length + end.length + 2 > matrixKeyFileLimit) {
    throw new Error("房间密钥超过可导出的文件大小");
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const counter = crypto.getRandomValues(new Uint8Array(16));
  counter[8] = counter[8]! & 0x7f; // Clear bit 63 as required by the Matrix key export format.
  const { cipher, mac } = await deriveKeys(passphrase, salt, rounds);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-CTR", counter, length: 64 }, cipher, plaintext);
  const payload = new Uint8Array(headerSize + ciphertext.byteLength + tagSize);
  payload[0] = 1;
  payload.set(salt, 1);
  payload.set(counter, 17);
  new DataView(payload.buffer).setUint32(33, rounds);
  payload.set(new Uint8Array(ciphertext), headerSize);
  const tagOffset = payload.length - tagSize;
  payload.set(new Uint8Array(await crypto.subtle.sign("HMAC", mac, payload.subarray(0, tagOffset))), tagOffset);
  return begin + "\n" + encodeBase64(payload).match(/.{1,64}/g)!.join("\n") + "\n" + end + "\n";
}

export async function decryptMatrixKeyFile(file: string, passphrase: string): Promise<string> {
  const invalid = () => new Error("无法打开密钥文件，请检查文件和密码");
  if (file.length > matrixKeyFileLimit) throw invalid();
  const lines = file.trim();
  if (!lines.startsWith(begin) || !lines.endsWith(end)) throw invalid();
  const encoded = lines.slice(begin.length, -end.length);
  if (!/^\r?\n[A-Za-z0-9+/=\r\n]+\r?\n$/.test(encoded)) throw invalid();
  const payload = decodeBase64(encoded.replace(/[\r\n]/g, ""));
  if (payload.length <= headerSize + tagSize || payload[0] !== 1 || (payload[25]! & 0x80)) throw invalid();
  const iterations = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(33);
  if (!iterations || iterations > 2_000_000) throw invalid();
  const { cipher, mac } = await deriveKeys(passphrase, payload.subarray(1, 17), iterations);
  const tagOffset = payload.length - tagSize;
  if (!await crypto.subtle.verify("HMAC", mac, payload.subarray(tagOffset), payload.subarray(0, tagOffset))) throw invalid();
  const plaintext = await crypto.subtle.decrypt({ name: "AES-CTR", counter: payload.subarray(17, 33), length: 64 }, cipher,
    payload.subarray(headerSize, tagOffset));
  return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
}
