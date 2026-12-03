import { matrixFetch, type Session } from './transport.ts';

export const matrixImageByteLimit = 8 * 1024 * 1024;
const byteLimit = matrixImageByteLimit;
const pixelLimit = 16_000_000;
const dimensionLimit = 8192;
const megolm = 'm.megolm.v1.aes-sha2';
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const mxc = /^mxc:\/\/(\[[0-9a-fA-F:.]+\](?::[0-9]{1,5})?|[a-zA-Z0-9.-]+(?::[0-9]{1,5})?)\/([A-Za-z0-9_-]{1,255})$/;
type ImageType = 'image/jpeg' | 'image/png';
type ImageExtent = { type: ImageType; width: number; height: number };
export type RoomGeneration = { creation: string; encryption: string; membership: string; powerLevels?: string | null };

export type EncryptedMedia = {
  server: string; mediaId: string; key: Uint8Array<ArrayBuffer>; iv: Uint8Array<ArrayBuffer>; digest: Uint8Array<ArrayBuffer>;
  revision: string; size?: number;
};
export type EncryptedImage = EncryptedMedia & { width?: number; height?: number; type?: ImageType };
export type EncryptedEventAnchor = { roomId: string; eventId: string; from: string; ciphertext: string };
export type ImageAnchor = EncryptedEventAnchor & { generation: RoomGeneration; attachment: EncryptedImage };

const unavailable = () => new Error('Encrypted Matrix image unavailable');
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const within = (value: unknown, limit: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= limit;
const validExtent = (width: number, height: number) => within(width, dimensionLimit) && within(height, dimensionLimit) && width * height <= pixelLimit;

function base64(value: unknown, bytes: number, url = false) {
  if (typeof value !== 'string' || value.length !== Math.ceil(bytes * 8 / 6) ||
      !(url ? /^[A-Za-z0-9_-]+$/ : /^[A-Za-z0-9+/]+$/).test(value)) return undefined;
  const normal = url ? value.replaceAll('-', '+').replaceAll('_', '/') : value;
  try {
    const decoded = atob(normal);
    if (decoded.length !== bytes || btoa(decoded).replace(/=+$/, '') !== normal) return undefined;
    return Uint8Array.from(decoded, letter => letter.charCodeAt(0));
  } catch { return undefined; }
}

export function matrixMediaLocation(value: unknown) {
  if (typeof value !== 'string' || value.length > 518) return undefined;
  const match = mxc.exec(value);
  const server = match?.[1], mediaId = match?.[2];
  if (match?.[0] !== value || !server || server.length > 255 || !mediaId) return undefined;
  try {
    const url = new URL('http://' + server);
    const ipv6 = server.startsWith('[');
    const port = ipv6 ? server.slice(server.indexOf(']') + 1) : server.match(/:\d+$/)?.[0];
    if (port && !within(Number(port.slice(1)), 65535)) return undefined;
    const domain = port ? server.slice(0, -port.length) : server;
    if (!ipv6 && !domain.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) return undefined;
    if (!url.hostname) return undefined;
    return { server, mediaId };
  } catch { return undefined; }
}

export function parseEncryptedMedia(value: unknown, maximumBytes: number): EncryptedMedia | undefined {
  const content = object(value);
  const file = object(content?.file), keyInfo = object(file?.key), hashes = object(file?.hashes);
  if (!content || Object.hasOwn(content, 'url') || file?.v !== 'v2' ||
      keyInfo?.kty !== 'oct' || keyInfo.alg !== 'A256CTR' || !Array.isArray(keyInfo.key_ops) || !keyInfo.key_ops.includes('decrypt')) return undefined;
  const media = matrixMediaLocation(file.url), key = base64(keyInfo.k, 32, true), iv = base64(file.iv, 16), digest = base64(hashes?.sha256, 32);
  if (!media || !key || !iv || !digest || iv.subarray(8).some(byte => byte !== 0)) return undefined;
  const info = object(content.info);
  if (content.info !== undefined && !info) return undefined;
  const size = info?.size;
  if (size !== undefined && !within(size, maximumBytes)) return undefined;
  return { ...media, key, iv, digest, size, revision: JSON.stringify([media.server, media.mediaId, keyInfo.k, file.iv, hashes?.sha256, size]) };
}

export function parseEncryptedImage(value: unknown): EncryptedImage | undefined {
  const content = object(value);
  if (content?.msgtype !== 'm.image') return undefined;
  const media = parseEncryptedMedia(content, byteLimit);
  if (!media) return undefined;
  const { w: width, h: height, mimetype } = object(content.info) || {};
  if ((width !== undefined && !within(width, dimensionLimit)) ||
      (height !== undefined && !within(height, dimensionLimit)) || (width !== undefined && height !== undefined && !validExtent(width, height))) return undefined;
  const type = typeof mimetype === 'string' ? mimetype.toLowerCase() : undefined;
  if (mimetype !== undefined && type !== 'image/png' && type !== 'image/jpeg') return undefined;
  const revision = JSON.stringify([media.revision, width, height, type]);
  return { ...media, revision, width, height, type: type as ImageType | undefined };
}

function inspectPng(bytes: Uint8Array): ImageExtent | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8, extent: ImageExtent | undefined, data = false;
  for (let chunks = 0; chunks < 4096 && offset + 12 <= bytes.length; chunks++) {
    const size = view.getUint32(offset);
    const next = offset + 12 + size;
    if (next > bytes.length) return undefined;
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (!/^[a-zA-Z]{4}$/.test(type) || ['acTL', 'fcTL', 'fdAT'].includes(type)) return undefined;
    if (type === 'IHDR') {
      if (offset !== 8 || size !== 13) return undefined;
      const width = view.getUint32(offset + 8), height = view.getUint32(offset + 12);
      if (!validExtent(width, height)) return undefined;
      extent = { type: 'image/png', width, height };
    } else if (!extent) return undefined;
    else if (type === 'IDAT' && size > 0) data = true;
    else if (type === 'IEND') return size === 0 && data && next === bytes.length ? extent : undefined;
    offset = next;
  }
  return undefined;
}

function inspectJpeg(bytes: Uint8Array): ImageExtent | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2, extent: ImageExtent | undefined, scan = false, sawScan = false, segments = 0;
  while (offset < bytes.length && segments < 4096) {
    if (scan) offset = bytes.indexOf(0xff, offset);
    if (offset < 0 || bytes[offset++] !== 0xff) return undefined;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined) return undefined;
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    scan = false;
    segments++;
    if (marker === 0xd9) return sawScan && offset === bytes.length ? extent : undefined;
    if (!marker || marker === 0x01 || marker === 0xd8 || marker === 0xdc ||
        (marker >= 0xd0 && marker <= 0xd7) || offset + 2 > bytes.length) return undefined;
    const size = view.getUint16(offset), end = offset + size;
    if (size < 2 || end > bytes.length) return undefined;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (extent || ![0xc0, 0xc1, 0xc2].includes(marker) || size < 11 || bytes[offset + 2] !== 8) return undefined;
      const height = view.getUint16(offset + 3), width = view.getUint16(offset + 5), channels = bytes[offset + 7];
      if (!validExtent(width, height) || !channels || ![1, 3, 4].includes(channels) || size !== 8 + 3 * channels) return undefined;
      extent = { type: 'image/jpeg', width, height };
    } else if (marker === 0xda) {
      const channels = bytes[offset + 2];
      if (!extent || size < 8 || !channels || size !== 6 + 2 * channels) return undefined;
      scan = sawScan = true;
    }
    offset = end;
  }
  return undefined;
}

export function inspectImage(bytes: Uint8Array) {
  if (bytes.length > byteLimit) return undefined;
  if (pngSignature.every((value, index) => bytes[index] === value)) return inspectPng(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return inspectJpeg(bytes);
  return undefined;
}

export async function decryptMatrixMedia(attachment: EncryptedMedia, ciphertext: Uint8Array<ArrayBuffer>,
  maximumBytes: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!within(ciphertext.length, maximumBytes) || (attachment.size !== undefined && attachment.size !== ciphertext.length)) throw unavailable();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', ciphertext));
  signal.throwIfAborted();
  if (!digest.every((byte, index) => byte === attachment.digest[index])) throw unavailable();
  const key = await crypto.subtle.importKey('raw', attachment.key, 'AES-CTR', false, ['decrypt']);
  signal.throwIfAborted();
  const bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CTR', counter: attachment.iv, length: 64 }, key, ciphertext));
  signal.throwIfAborted();
  return bytes;
}

export async function decryptMatrixImage(attachment: EncryptedImage, ciphertext: Uint8Array<ArrayBuffer>, signal: AbortSignal) {
  const bytes = await decryptMatrixMedia(attachment, ciphertext, byteLimit, signal);
  const extent = inspectImage(bytes);
  if (!extent || (attachment.type !== undefined && attachment.type !== extent.type) ||
      (attachment.width !== undefined && attachment.width !== extent.width) ||
      (attachment.height !== undefined && attachment.height !== extent.height)) throw unavailable();
  return { bytes, extent };
}

export async function imageThumbnail(bytes: Uint8Array<ArrayBuffer>, extent: ImageExtent, signal: AbortSignal) {
  signal.throwIfAborted();
  const bitmap = await createImageBitmap(new Blob([bytes], { type: extent.type }));
  const canvas = document.createElement('canvas');
  try {
    signal.throwIfAborted();
    const { width, height } = bitmap;
    if (!((width === extent.width && height === extent.height) || (height === extent.width && width === extent.height))) throw unavailable();
    const scale = Math.min(1, 2048 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d', { alpha: extent.type === 'image/png' });
    if (!context) throw unavailable();
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const thumbnail = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, extent.type, 0.9));
    signal.throwIfAborted();
    if (!thumbnail || !within(thumbnail.size, byteLimit)) throw unavailable();
    return thumbnail;
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}

export async function readMatrixBytes(session: Pick<Session, 'home' | 'token'>, path: string, limit: number,
  signal: AbortSignal, guard: () => void, transport: typeof fetch) {
  const fetchMatrix = matrixFetch(session.home, signal, transport, guard);
  const response = await fetchMatrix(session.home + path, {
    headers: { Authorization: `Bearer ${session.token}` }, referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.timeout(10_000),
  });
  const length = response.headers.get('content-length');
  if (response.status !== 200 || !response.body || (length !== null && (!/^\d+$/.test(length) || !within(Number(length), limit)))) {
    void response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      guard();
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.length;
      if (bytesRead > limit) throw unavailable();
      if (value.length) chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  signal.throwIfAborted();
  guard();
  if (!bytesRead) throw unavailable();
  const bytes = new Uint8Array(bytesRead);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

export function downloadMatrixImage(session: Pick<Session, 'home' | 'token'>, attachment: EncryptedImage,
  signal: AbortSignal, guard: () => void, transport = fetch) {
  return downloadMatrixMedia(session, attachment, byteLimit, signal, guard, transport);
}

export function downloadMatrixMedia(session: Pick<Session, 'home' | 'token'>, attachment: EncryptedMedia, maximumBytes: number,
  signal: AbortSignal, guard: () => void, transport = fetch) {
  const path = '/_matrix/client/v1/media/download/' + [attachment.server, attachment.mediaId].map(encodeURIComponent).join('/');
  return readMatrixBytes(session, path, Math.min(attachment.size ?? maximumBytes, maximumBytes), signal, guard, transport);
}

const unredacted = (event: Record<string, unknown>) => !Object.hasOwn(object(event.unsigned) ?? {}, 'redacted_because');

async function readMatrixJSON(session: Pick<Session, 'home' | 'token'>, path: string, limit: number,
  signal: AbortSignal, guard: () => void, transport: typeof fetch) {
  const bytes = await readMatrixBytes(session, path, limit, signal, guard, transport);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
}

export async function matrixRoomProof(session: Pick<Session, 'home' | 'token' | 'mxid'>, roomId: string, generation: RoomGeneration,
  signal: AbortSignal, guard: () => void, transport = fetch) {
  const path = '/_matrix/client/v3/rooms/' + encodeURIComponent(roomId) + '/state';
  const states = await readMatrixJSON(session, path, 1024 * 1024, signal, guard, transport);
  if (!Array.isArray(states)) throw unavailable();
  const unique = (type: string, key = '') => {
    const events = states.map(object).filter(event => event && event.type === type && event.state_key === key);
    const event = events.length === 1 && events[0];
    if (!event || !unredacted(event)) throw unavailable();
    return event;
  };
  const creation = unique('m.room.create'), encryption = unique('m.room.encryption'), member = unique('m.room.member', session.mxid);
  if (generation.powerLevels !== undefined) {
    const power = states.map(object).filter(event => event?.type === 'm.room.power_levels' && event.state_key === '');
    if (generation.powerLevels === null ? power.length !== 0
      : power.length !== 1 || !power[0] || power[0].event_id !== generation.powerLevels || !unredacted(power[0])) throw unavailable();
  }
  const createContent = object(creation.content);
  if (!createContent || Object.hasOwn(createContent, 'type') || typeof createContent.room_version !== 'string' || !createContent.room_version ||
      object(encryption.content)?.algorithm !== megolm || member.sender !== session.mxid || object(member.content)?.membership !== 'join' ||
      creation.event_id !== generation.creation || encryption.event_id !== generation.encryption ||
      member.event_id !== generation.membership) throw unavailable();
  signal.throwIfAborted();
  guard();
}

export async function matrixEncryptedEventProof(session: Pick<Session, 'home' | 'token'>, anchor: EncryptedEventAnchor,
  signal: AbortSignal, guard: () => void, transport = fetch) {
  const path = '/_matrix/client/v3/rooms/' + encodeURIComponent(anchor.roomId) + '/event/' + encodeURIComponent(anchor.eventId);
  const wire = await readMatrixJSON(session, path, 128 * 1024, signal, guard, transport);
  const event = object(wire), content = object(event?.content);
  const relations = object(object(event?.unsigned)?.['m.relations']);
  if (!event || !unredacted(event) || (relations && Object.hasOwn(relations, 'm.replace')) || event.event_id !== anchor.eventId || event.sender !== anchor.from ||
      event.type !== 'm.room.encrypted' || Object.hasOwn(event, 'state_key') || event.room_id !== anchor.roomId ||
      content?.algorithm !== megolm || content?.ciphertext !== anchor.ciphertext) throw unavailable();
  signal.throwIfAborted();
  guard();
}

export async function matrixImageProof(session: Pick<Session, 'home' | 'token' | 'mxid'>,
  anchor: EncryptedEventAnchor & { generation: RoomGeneration },
  signal: AbortSignal, guard: () => void, transport = fetch) {
  await Promise.all([
    matrixRoomProof(session, anchor.roomId, anchor.generation, signal, guard, transport),
    matrixEncryptedEventProof(session, anchor, signal, guard, transport),
  ]);
  signal.throwIfAborted();
  guard();
}
