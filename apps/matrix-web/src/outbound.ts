import { matchesReplyRelation } from './replies.ts';

const roomSend = /^\/_matrix\/client\/.+\/rooms\/[^/]+\/send(?:\/|$)/;
const maximumWireLength = 128 * 1024;
const megolm = 'm.megolm.v1.aes-sha2';
const allowedFields = new Set(['algorithm', 'ciphertext', 'session_id', 'sender_key', 'device_id', 'm.relates_to']);
const base64 = /^[A-Za-z0-9+/_=-]+$/;

export type OutboundPermit = {
  path: string;
  device: string;
  replyTo?: string;
  signal: AbortSignal;
  authorize(): Promise<void>;
  startDispatch?(): void;
  noteResponse?(status: number): void;
};

export function matrixSendTransaction(draftId: string) {
  return 'agentroom-web-' + draftId;
}

export function matrixEncryptedSendPath(roomId: string, transaction: string) {
  return '/_matrix/client/v3/rooms/' + encodeURIComponent(roomId) + '/send/m.room.encrypted/' + encodeURIComponent(transaction);
}

function encryptedBody(input: BodyInit | null | undefined, permit: OutboundPermit) {
  if (typeof input !== 'string' || !input || input.length > maximumWireLength) return false;
  let body: Record<string, unknown>;
  try { body = JSON.parse(input); } catch { return false; }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).every(key => allowedFields.has(key))) return false;
  const key = (value: unknown) => typeof value === 'string' && value.length <= 256 && base64.test(value);
  return body.algorithm === megolm && typeof body.ciphertext === 'string' && base64.test(body.ciphertext) && key(body.session_id) &&
    (body.sender_key === undefined || key(body.sender_key)) && (body.device_id === undefined || body.device_id === permit.device) &&
    matchesReplyRelation(body['m.relates_to'], permit.replyTo);
}

export function protectMatrixRoomMessages(transport: typeof fetch, readPermit: () => OutboundPermit | undefined): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (!roomSend.test(url.pathname)) return transport(input, init);
    const permit = readPermit();
    if (!permit || init?.method !== 'PUT' || url.pathname !== permit.path || url.search ||
        !encryptedBody(init.body, permit)) throw new Error('Matrix room write is outside the encrypted send scope.');
    const signal = init.signal ? AbortSignal.any([init.signal, permit.signal]) : permit.signal;
    signal.throwIfAborted();
    await permit.authorize();
    signal.throwIfAborted();
    if (readPermit() !== permit) throw new Error('Matrix room write is no longer current.');
    permit.startDispatch?.();
    const response = await transport(input, { ...init, signal });
    permit.noteResponse?.(response.status);
    return response;
  };
}

export async function withinSendScope<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([work, aborted]); }
  finally { if (cancel) signal.removeEventListener('abort', cancel); }
}

export function confirmedRoomSend(receipt: unknown): boolean {
  if (!receipt || typeof receipt !== 'object' || !('event_id' in receipt)) return false;
  return typeof receipt.event_id === 'string' && /^\$[^\s\x00-\x20\x7f]{1,254}$/.test(receipt.event_id);
}


export type UnconfirmedRoomSend = { scope: string; fingerprint: string; transaction: string };

export function matchesSendDraft(receipt: UnconfirmedRoomSend, scope: string, fingerprint: string) {
  return receipt.scope === scope && receipt.fingerprint === fingerprint;
}

export class RoomSendUnconfirmed extends Error {
  readonly canRetry: boolean;
  constructor(canRetry = true) {
    super('Matrix room send has no confirmed receipt.');
    this.canRetry = canRetry;
  }
}

export function rejectedRoomSend(status: number) {
  return [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(status);
}

export async function scopedRoomSendKey(scope: readonly string[], text: string) {
  const material = new TextEncoder().encode(JSON.stringify([...scope, text]));
  const digest = await crypto.subtle.digest('SHA-256', material);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
