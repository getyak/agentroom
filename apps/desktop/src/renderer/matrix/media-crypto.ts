import type { MatrixMedia } from "../../../../personal/src/matrix-contract";

const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=+$/, "");
const decode = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0));

export function matrixMediaName(name: string) {
  return name.replace(/[\\/:*?"<>|\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, "_").trim().replace(/^\.+/, "").slice(0, 160) || "附件";
}

export function matrixMediaLocation(value: unknown) {
  if (typeof value !== "string" || value.length > 512) return;
  const parts = /^mxc:\/\/([A-Za-z0-9.:[\]-]+)\/([A-Za-z0-9_-]+)$/.exec(value);
  if (!parts) return;
  const [, server, id] = parts;
  if (server && id && server !== "." && server !== "..") return { url: value, server, id };
}

export function matrixMediaMime(value: unknown, kind: MatrixMedia["kind"]): string {
  const mime = typeof value === "string" ? value.split(";")[0]!.trim().toLowerCase() : "";
  if (kind === "image" && /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(mime)) return mime;
  if (kind === "audio" && /^audio\/(webm|ogg|mpeg|mp4|wav|x-wav|aac|flac|x-m4a)$/.test(mime)) return mime;
  return "application/octet-stream";
}

type FileKey = { kty: "oct"; alg: "A256CTR"; ext: true; key_ops: ["encrypt", "decrypt"]; k: string };
type FileEncryption = { v: "v2"; key: FileKey; iv: string; hashes: { sha256: string } };
type MatrixEncryptedFile = FileEncryption & { url: string };

export function readEncryptedMatrixFile(value: unknown) {
  const file = value as Partial<MatrixEncryptedFile> | undefined;
  const location = matrixMediaLocation(file?.url);
  if (!file || !location || file.v !== "v2" || file.key?.kty !== "oct" || file.key.alg !== "A256CTR" ||
      typeof file.key.k !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(file.key.k) ||
      typeof file.iv !== "string" || !/^[A-Za-z0-9+/]{22}$/.test(file.iv) ||
      typeof file.hashes?.sha256 !== "string" || !/^[A-Za-z0-9+/]{43}$/.test(file.hashes.sha256)) return;
  return { location, file: { v: "v2", url: location.url, key: { kty: "oct", alg: "A256CTR", ext: true, key_ops: ["encrypt", "decrypt"], k: file.key.k },
    iv: file.iv, hashes: { sha256: file.hashes.sha256 } } satisfies MatrixEncryptedFile };
}

export function readMatrixMedia(content: Record<string, unknown>) {
  const kind = content.msgtype === "m.image" ? "image" : content.msgtype === "m.audio" ? "audio" : content.msgtype === "m.file" ? "file" : undefined;
  if (!kind || typeof content.body !== "string") return;
  const encrypted = readEncryptedMatrixFile(content.file);
  if (!encrypted) return;
  const info = content.info as { mimetype?: unknown; size?: unknown; duration?: unknown } | undefined;
  const size = typeof info?.size === "number" && Number.isSafeInteger(info.size) && info.size >= 0 ? info.size : undefined;
  const duration = kind === "audio" && typeof info?.duration === "number" && Number.isSafeInteger(info.duration) && info.duration >= 0 ? info.duration : undefined;
  const name = matrixMediaName(typeof content.filename === "string" ? content.filename : content.body);
  const media: MatrixMedia = { kind, name, mime: matrixMediaMime(info?.mimetype, kind),
    ...(size === undefined ? {} : { size }), ...(duration === undefined ? {} : { duration }) };
  return { media, ...encrypted };
}

export async function encryptMatrixMedia(input: ArrayBuffer) {
  const key = await crypto.subtle.generateKey({ name: "AES-CTR", length: 256 }, true, ["encrypt", "decrypt"]);
  const counter = new Uint8Array(16);
  crypto.getRandomValues(counter.subarray(0, 8));
  const bytes = await crypto.subtle.encrypt({ name: "AES-CTR", counter, length: 64 }, key, input);
  const jwk = await crypto.subtle.exportKey("jwk", key);
  const file: FileEncryption = { v: "v2", key: { kty: "oct", alg: "A256CTR", ext: true, key_ops: ["encrypt", "decrypt"], k: jwk.k! },
    iv: encode(counter), hashes: { sha256: encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))) } };
  return { bytes, file };
}

export async function decryptMatrixMedia(input: ArrayBuffer, file: FileEncryption): Promise<ArrayBuffer> {
  const digest = encode(new Uint8Array(await crypto.subtle.digest("SHA-256", input)));
  if (digest !== file.hashes.sha256) throw new Error("附件未通过完整性校验");
  const key = await crypto.subtle.importKey("jwk", file.key, "AES-CTR", false, ["decrypt"]);
  return crypto.subtle.decrypt({ name: "AES-CTR", counter: decode(file.iv), length: 64 }, key, input);
}

export async function readMediaBytes(response: Response, limit: number) {
  if (!response.ok || !response.body) throw new Error("无法下载附件");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    if (Number(response.headers.get("Content-Length")) > limit) throw new Error("附件太大");
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new Error("附件太大");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.byteLength; }
  return bytes.buffer;
}
