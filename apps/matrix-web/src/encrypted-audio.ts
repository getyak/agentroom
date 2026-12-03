import { decryptMatrixMedia, downloadMatrixMedia, parseEncryptedMedia, type EncryptedMedia } from './encrypted-image.ts';
import type { Session } from './transport.ts';

export const matrixAudioByteLimit = 4 * 1024 * 1024;
const waveHeaderBytes = 44;
const maximumSeconds = 60;
const waveMime = /^audio\/(?:wav|wave|x-wav)$/i;

export type EncryptedAudio = EncryptedMedia & { audio: true; size: number };

export function parseEncryptedAudio(value: unknown): EncryptedAudio | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { msgtype, info } = value as Record<string, unknown>;
  if (msgtype !== 'm.audio' || !info || typeof info !== 'object' || !('mimetype' in info) ||
      typeof info.mimetype !== 'string' || !waveMime.test(info.mimetype)) return undefined;
  const audio = parseEncryptedMedia(value, matrixAudioByteLimit);
  if (audio?.size === undefined || audio.size <= waveHeaderBytes) return undefined;
  return { ...audio, audio: true, size: audio.size, revision: JSON.stringify([audio.revision, info.mimetype]) };
}

export function matrixWaveAudio(bytes: Uint8Array<ArrayBuffer>): Blob {
  const invalid = () => new Error('The encrypted Matrix attachment is not supported PCM WAV audio.');
  if (bytes.byteLength <= waveHeaderBytes || bytes.byteLength > matrixAudioByteLimit) throw invalid();
  const header = new DataView(bytes.buffer, bytes.byteOffset, waveHeaderBytes);
  const label = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (label(0) !== 'RIFF' || header.getUint32(4, true) !== bytes.byteLength - 8 || label(8) !== 'WAVE' ||
      label(12) !== 'fmt ' || header.getUint32(16, true) !== 16 || header.getUint16(20, true) !== 1 ||
      label(36) !== 'data') throw invalid();
  const channels = header.getUint16(22, true), rate = header.getUint32(24, true);
  const samples = header.getUint32(40, true), frameBytes = channels * 2;
  if (channels < 1 || channels > 2 || rate < 8000 || rate > 48000 || header.getUint16(34, true) !== 16 ||
      header.getUint16(32, true) !== frameBytes || header.getUint32(28, true) !== rate * frameBytes ||
      samples !== bytes.byteLength - waveHeaderBytes || samples % frameBytes !== 0 || samples > rate * frameBytes * maximumSeconds) throw invalid();
  return new Blob([bytes], { type: 'audio/wav' });
}

export async function readMatrixAudio(session: Pick<Session, 'home' | 'token'>, audio: EncryptedAudio,
  signal: AbortSignal, guard: () => void, transport = fetch): Promise<Blob> {
  const ciphertext = await downloadMatrixMedia(session, audio, matrixAudioByteLimit, signal, guard, transport);
  const plain = await decryptMatrixMedia(audio, ciphertext, matrixAudioByteLimit, signal);
  try {
    guard();
    signal.throwIfAborted();
    return matrixWaveAudio(plain);
  } finally {
    plain.fill(0);
  }
}
