import { matrixMediaLocation, readMatrixBytes } from './encrypted-image.ts';
import { AuthorityFailure, matrixFetch, type Session } from './transport.ts';

type MediaSession = Pick<Session, 'home' | 'mxid' | 'token'>;
type MediaReservation = { uri: string; path: string; expires?: number };
export type MatrixMediaFile = {
  v: 'v2';
  iv: string;
  key: { alg: 'A256CTR'; ext: true; k: string; kty: 'oct'; key_ops: ['encrypt', 'decrypt'] };
  hashes: { sha256: string };
  url: string;
};
export type EncodedMatrixMedia = { ciphertext: Uint8Array<ArrayBuffer>; file: Omit<MatrixMediaFile, 'url'> };
const unavailableMedia = () => new Error('无法确认加密附件的上传结果。');
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=+$/, '');

export async function encryptMatrixMedia(bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<EncodedMatrixMedia> {
  signal.throwIfAborted();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const counter = new Uint8Array(16);
  crypto.getRandomValues(counter.subarray(0, 8));
  let key: CryptoKey;
  let encodedKey: string;
  try {
    key = await crypto.subtle.importKey('raw', secret, 'AES-CTR', false, ['encrypt']);
    encodedKey = encode(secret).replaceAll('+', '-').replaceAll('/', '_');
  } finally { secret.fill(0); }
  signal.throwIfAborted();
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 64 }, key, bytes));
  signal.throwIfAborted();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', ciphertext));
  signal.throwIfAborted();
  return { ciphertext,
    file: { v: 'v2', iv: encode(counter), key: { alg: 'A256CTR', ext: true, k: encodedKey, kty: 'oct', key_ops: ['encrypt', 'decrypt'] },
      hashes: { sha256: encode(hash) } } };
}

async function mediaReply(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) throw unavailableMedia();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let count = 0, text = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      count += value.length;
      if (count > 4096) throw unavailableMedia();
      text += decoder.decode(value, { stream: true });
    }
    signal.throwIfAborted();
    const result: unknown = JSON.parse(text + decoder.decode());
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw unavailableMedia();
    return result as Record<string, unknown>;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class MatrixMediaUpload<Content> {
  private reservation?: MediaReservation;
  private uploaded?: Content;
  private session?: MediaSession;
  private started = false;
  private readonly encoded: EncodedMatrixMedia;
  private readonly content: (file: MatrixMediaFile) => Content;

  constructor(encoded: EncodedMatrixMedia, content: (file: MatrixMediaFile) => Content) {
    this.encoded = encoded;
    this.content = content;
  }

  async complete(session: MediaSession, signal: AbortSignal, authorize: () => Promise<void>, transport: typeof fetch = fetch) {
    signal.throwIfAborted();
    if (this.session && this.session !== session) throw unavailableMedia();
    this.session = session;
    if (this.uploaded) return this.uploaded;
    const network = matrixFetch(session.home, signal, transport, () => signal.throwIfAborted());
    const request = async (path: string, method: 'POST' | 'PUT', bytes?: Uint8Array<ArrayBuffer>) => {
      await authorize();
      signal.throwIfAborted();
      const response = await network(session.home + path, {
        method, headers: { Authorization: 'Bearer ' + session.token, ...(bytes && { 'Content-Type': 'application/octet-stream' }) },
        referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.timeout(20_000), body: bytes,
      });
      signal.throwIfAborted();
      if (response.status === 401) {
        void response.body?.cancel().catch(() => {});
        throw new AuthorityFailure('无法确认 Matrix 设备。', true);
      }
      return response;
    };

    if (!this.started && this.reservation?.expires !== undefined && this.reservation.expires <= Date.now()) this.reservation = undefined;
    if (!this.reservation) {
      const response = await request('/_matrix/media/v1/create', 'POST');
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        throw unavailableMedia();
      }
      const reply = await mediaReply(response, signal);
      const target = matrixMediaLocation(reply.content_uri);
      const expected = session.mxid.slice(session.mxid.indexOf(':') + 1);
      const expires = reply.unused_expires_at;
      if (typeof reply.content_uri !== 'string' || !target || target.server !== expected ||
          (expires !== undefined && (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= Date.now()))) throw unavailableMedia();
      this.reservation = { uri: reply.content_uri, path: [target.server, target.mediaId].map(encodeURIComponent).join('/'),
        expires: typeof expires === 'number' ? expires : undefined };
    }
    const { ciphertext, file } = this.encoded;
    const reservation = this.reservation;
    this.started = true;
    const response = await request('/_matrix/media/v3/upload/' + reservation.path, 'PUT', ciphertext);
    if (response.status === 409) {
      const { errcode } = await mediaReply(response, signal);
      if (errcode !== 'M_CANNOT_OVERWRITE_MEDIA') throw unavailableMedia();
      await authorize();
      signal.throwIfAborted();
      const downloaded = await readMatrixBytes(session, '/_matrix/client/v1/media/download/' + reservation.path, ciphertext.length,
        signal, () => signal.throwIfAborted(), transport);
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', downloaded));
      signal.throwIfAborted();
      if (downloaded.length !== ciphertext.length || encode(hash) !== file.hashes.sha256) throw unavailableMedia();
    } else if (response.status === 404) {
      const { errcode } = await mediaReply(response, signal);
      if (errcode === 'M_NOT_FOUND') { this.reservation = undefined; this.started = false; }
      throw unavailableMedia();
    } else {
      void response.body?.cancel().catch(() => {});
      if (response.status !== 200) throw unavailableMedia();
    }
    this.uploaded = this.content({ ...file, url: reservation.uri });
    return this.uploaded;
  }
}
