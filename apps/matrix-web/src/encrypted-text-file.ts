import { decryptMatrixMedia, downloadMatrixMedia, parseEncryptedMedia, type EncryptedMedia } from './encrypted-image.ts';
import type { Session } from './transport.ts';

const maximumBytes = 64 * 1024;
const textType = /^(?:text\/(?:plain|markdown)(?:;\s*charset=utf-8)?|application\/octet-stream)$/i;
const invalidControl = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;

export type EncryptedTextFile = EncryptedMedia & { name: string; size: number };
export type TextFileContent = { name: string; text: string };

export function parseEncryptedTextFile(value: unknown): EncryptedTextFile | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { msgtype, filename, body, info } = value as Record<string, unknown>;
  if (msgtype !== 'm.file') return undefined;
  const name = filename ?? body;
  if (typeof name !== 'string' || name.length > 160 || !/^.+\.(?:txt|md)$/i.test(name) ||
      /[\\/\p{Cc}\p{Cf}]/u.test(name) || !name.trim()) return undefined;
  const mimetype = info && typeof info === 'object' && 'mimetype' in info ? info.mimetype : undefined;
  if (mimetype !== undefined && (typeof mimetype !== 'string' || !textType.test(mimetype))) return undefined;
  const file = parseEncryptedMedia(value, maximumBytes);
  if (!file?.size) return undefined;
  return { ...file, name, size: file.size, revision: JSON.stringify([file.revision, name]) };
}

export async function readMatrixTextFile(session: Pick<Session, 'home' | 'token'>, file: EncryptedTextFile,
  signal: AbortSignal, guard: () => void, transport = fetch): Promise<TextFileContent> {
  const ciphertext = await downloadMatrixMedia(session, file, maximumBytes, signal, guard, transport);
  const bytes = await decryptMatrixMedia(file, ciphertext, maximumBytes, signal);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (invalidControl.test(text)) throw new Error('The encrypted Matrix file is not plain UTF-8 text.');
    return { name: file.name, text };
  } finally {
    bytes.fill(0);
  }
}
