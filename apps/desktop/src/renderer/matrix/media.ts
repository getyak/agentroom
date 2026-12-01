import { EventStatus, EventType, MsgType, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import type { RoomMessageEventContent } from "matrix-js-sdk/lib/@types/events";
import { matrixMediaLimit, type MatrixMediaData, type MatrixMediaInput } from "../../../../personal/src/matrix-contract";
import { decryptMatrixMedia, encryptMatrixMedia, matrixMediaLocation, matrixMediaMime, matrixMediaName, readMatrixMedia, readMediaBytes } from "./media-crypto";
import { eventForTransaction } from "./messages";

const types = { image: MsgType.Image, audio: MsgType.Audio, file: MsgType.File } as const;
type MediaClient = Pick<MatrixClient, "getUserId" | "sendMessage" | "resendEvent">;
type MediaContent = {
  body: string; filename: string;
  info: { mimetype: string; size: number; duration?: number };
  file: Awaited<ReturnType<typeof encryptMatrixMedia>>["file"] & { url: string };
} & RoomMessageEventContent;
const uploads = new WeakMap<MediaClient, Map<string, { fingerprint: string; content?: MediaContent }>>();

export class MatrixMediaError extends Error {}

export async function sendMatrixMedia(client: MediaClient, room: Room, media: MatrixMediaInput, transactionId: string,
  request: (path: string, init: RequestInit) => Promise<Response>, assertAllowed: () => void,
  publish: (send: () => Promise<unknown>) => Promise<unknown> = send => send()) {
  const name = matrixMediaName(media.name);
  const mime = matrixMediaMime(media.mime, media.kind);
  if (mime === "application/octet-stream" && media.kind !== "file") throw new MatrixMediaError("无法预览这种格式，请作为文件发送");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", media.bytes));
  const fingerprint = JSON.stringify([name, mime, media.kind, media.duration, Array.from(digest)]);
  const key = JSON.stringify([room.roomId, transactionId]);
  let entries = uploads.get(client);
  if (!entries) uploads.set(client, entries = new Map());
  const prior = entries.get(key);
  const existing = eventForTransaction(room, client.getUserId(), transactionId);
  const conflict = () => new MatrixMediaError("相同的发送标识对应不同附件");
  assertAllowed();
  if (prior && prior.fingerprint !== fingerprint) throw conflict();
  if (existing) {
    if (existing.isRedacted()) throw new MatrixMediaError("原附件已撤回");
    if (existing.getSender() !== client.getUserId() || !prior?.content ||
        existing.getOriginalContent().file?.url !== prior.content.file.url) throw conflict();
    if (existing.status === null || existing.status === EventStatus.SENT) return;
    if (existing.status !== EventStatus.NOT_SENT) throw new MatrixMediaError("附件正在发送，请稍后重试");
    await publish(() => client.resendEvent(existing, room));
    return;
  }
  const entry = prior ?? { fingerprint };
  if (!entry.content) {
    const encrypted = await encryptMatrixMedia(media.bytes);
    assertAllowed();
    const response = await request("/_matrix/media/v3/upload", {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: encrypted.bytes,
    });
    if (response.status === 413) throw new MatrixMediaError("附件超过 Matrix 服务器的大小限制");
    const uploaded = response.ok ? await response.json() as { content_uri?: unknown } | null : null;
    const location = matrixMediaLocation(uploaded?.content_uri);
    if (!location) throw new MatrixMediaError("附件上传失败，请重试");
    const descriptor = { body: name, filename: name,
      info: { mimetype: mime, size: media.bytes.byteLength, ...(media.duration === undefined ? {} : { duration: media.duration }) },
      file: { ...encrypted.file, url: location.url } };
    entry.content = media.kind === "image" ? { ...descriptor, msgtype: types.image }
      : media.kind === "audio" ? { ...descriptor, msgtype: types.audio } : { ...descriptor, msgtype: types.file };
    if (!prior && entries.size >= 64) entries.delete(entries.keys().next().value!);
    entries.set(key, entry);
  }
  assertAllowed();
  const content = entry.content;
  await publish(() => client.sendMessage(room.roomId, content, transactionId));
}

export function matrixMediaEvent(event: MatrixEvent | undefined) {
  if (event?.getWireType() !== EventType.RoomMessageEncrypted || event.getType() !== EventType.RoomMessage ||
      event.isRedacted() || event.isDecryptionFailure() || event.status && event.status !== EventStatus.SENT) return;
  return readMatrixMedia(event.getOriginalContent());
}

export async function downloadMatrixMedia(attachment: NonNullable<ReturnType<typeof matrixMediaEvent>>,
  request: (path: string, init: RequestInit) => Promise<Response>): Promise<MatrixMediaData> {
  const { location, media, file } = attachment;
  if (media.size !== undefined && media.size > matrixMediaLimit) throw new MatrixMediaError("附件超过 20 MB");
  try {
    const response = await request(`/_matrix/client/v1/media/download/${encodeURIComponent(location.server)}/${location.id}`, {})
      .catch(() => { throw new Error("无法从当前 Matrix 服务器下载附件"); });
    const bytes = await readMediaBytes(response, matrixMediaLimit);
    if (media.size !== undefined && bytes.byteLength !== media.size) throw new Error("附件大小校验失败");
    return { info: media, bytes: await decryptMatrixMedia(bytes, file) };
  } catch (error) {
    throw new MatrixMediaError(error instanceof Error ? error.message : "无法下载附件");
  }
}
