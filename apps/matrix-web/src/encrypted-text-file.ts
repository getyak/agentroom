import { decryptMatrixMedia, downloadMatrixMedia, parseEncryptedMedia, type EncryptedMedia } from './encrypted-image.ts';
import type { Session } from './transport.ts';

export const matrixTextFileByteLimit = 64 * 1024;
const textType = /^(?:text\/(?:plain|markdown)(?:;\s*charset=utf-8)?|application\/octet-stream)$/i;
const invalidControl = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;

export type EncryptedTextFile = EncryptedMedia & { name: string; size: number };
export type TextFileContent = { name: string; text: string };

export function matrixTextFileName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160 && /^.+\.(?:txt|md)$/i.test(value) &&
    !/[\\/\p{Cc}\p{Cf}]/u.test(value);
}

export function decodeMatrixTextFile(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (invalidControl.test(text)) throw new Error('The encrypted Matrix file is not plain UTF-8 text.');
  return text;
}

export function parseEncryptedTextFile(value: unknown): EncryptedTextFile | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { msgtype, filename, body, info } = value as Record<string, unknown>;
  if (msgtype !== 'm.file') return undefined;
  const name = filename ?? body;
  if (!matrixTextFileName(name)) return undefined;
  const mimetype = info && typeof info === 'object' && 'mimetype' in info ? info.mimetype : undefined;
  if (mimetype !== undefined && (typeof mimetype !== 'string' || !textType.test(mimetype))) return undefined;
  const file = parseEncryptedMedia(value, matrixTextFileByteLimit);
  if (!file?.size) return undefined;
  return { ...file, name, size: file.size, revision: JSON.stringify([file.revision, name]) };
}

export async function readMatrixTextFile(session: Pick<Session, 'home' | 'token'>, file: EncryptedTextFile,
  signal: AbortSignal, guard: () => void, transport = fetch): Promise<TextFileContent> {
  const ciphertext = await downloadMatrixMedia(session, file, matrixTextFileByteLimit, signal, guard, transport);
  const bytes = await decryptMatrixMedia(file, ciphertext, matrixTextFileByteLimit, signal);
  try {
    return { name: file.name, text: decodeMatrixTextFile(bytes) };
  } finally {
    bytes.fill(0);
  }
}
