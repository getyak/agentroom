import { key, RequestError } from "./api";
import { friendAction } from "./friend-api";

export type FriendMediaTarget = { code: string } | { groupId: string };
export type FriendMediaRef = { id: string; name: string };
export type FriendMediaFile = FriendMediaRef & {
  type: "image" | "video" | "audio" | "file";
  mime: string;
  bytes: number;
  sha256: string;
};

const chunkBytes = 48 * 1024;
const maxBytes = 16 * 1024 * 1024;

async function hash(bytes: ArrayBuffer) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function base64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes));
}

export function friendMediaFile(value: unknown): value is FriendMediaFile {
  if (!value || typeof value !== "object") return false;
  const file = value as Partial<FriendMediaFile>;
  return typeof file.id === "string" && typeof file.name === "string" && typeof file.mime === "string" &&
    ["image", "video", "audio", "file"].includes(file.type ?? "") && typeof file.bytes === "number" &&
    Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= maxBytes &&
    typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256);
}

export async function uploadFriendMedia(
  file: File, id: string, actorCode: string, target: FriendMediaTarget, signal: AbortSignal,
  progress: (sent: number) => void,
): Promise<FriendMediaRef> {
  if (file.size < 1 || file.size > maxBytes) throw new Error("请选择不超过 16 MB 的附件。");
  const bytes = await file.arrayBuffer();
  const sha256 = await hash(bytes);
  signal.throwIfAborted();
  const opened = await friendAction<{ id: string; offset: number }>("media-start", {
    actorCode, ...target, id, name: file.name, mime: file.type, bytes: bytes.byteLength, sha256,
  });
  if (opened.id !== id || !Number.isSafeInteger(opened.offset) || opened.offset < 0 || opened.offset > bytes.byteLength ||
      opened.offset !== bytes.byteLength && opened.offset % chunkBytes !== 0) throw new Error("附件上传回执无效。");
  for (let offset = opened.offset; offset < bytes.byteLength; offset += chunkBytes) {
    signal.throwIfAborted();
    const chunk = new Uint8Array(bytes, offset, Math.min(chunkBytes, bytes.byteLength - offset));
    const result = await friendAction<{ id: string; offset: number }>("media-append", { actorCode, id, offset, base64: base64(chunk) });
    if (result.id !== id || result.offset !== offset + chunk.byteLength) throw new Error("附件上传回执无效。");
    progress(result.offset / bytes.byteLength);
  }
  signal.throwIfAborted();
  return { id, name: file.name };
}

export async function readFriendMedia(
  file: FriendMediaFile, messageId: string, actorCode: string, target: FriendMediaTarget, signal: AbortSignal,
) {
  const data = new Uint8Array(file.bytes);
  for (let offset = 0; offset < data.byteLength; offset += chunkBytes) {
    signal.throwIfAborted();
    const response = await friendAction<{ file: FriendMediaFile; offset: number; base64: string }>("media-read", {
      actorCode, ...target, id: file.id, messageId, offset,
    });
    if (response.file?.id !== file.id || response.file.sha256 !== file.sha256 || response.offset !== offset) {
      throw new Error("附件内容或会话已变化。");
    }
    const decoded = atob(response.base64);
    if (decoded.length !== Math.min(chunkBytes, data.byteLength - offset)) throw new Error("附件大小不匹配。");
    data.set(Uint8Array.from(decoded, value => value.charCodeAt(0)), offset);
  }
  if (await hash(data.buffer) !== file.sha256) throw new Error("附件校验失败。");
  signal.throwIfAborted();
  return new Blob([data], { type: file.mime });
}

export const newFriendMediaID = key;

export function abandonFriendMedia(actorCode: string, files: FriendMediaRef[] | undefined) {
  for (const file of files ?? []) void friendAction("media-abandon", { actorCode, id: file.id }).catch(() => {});
}

export function friendMediaNeedsReselection(error: unknown) {
  return error instanceof RequestError && ["friend_media_expired", "friend_media_audience_changed"].includes(error.code);
}
