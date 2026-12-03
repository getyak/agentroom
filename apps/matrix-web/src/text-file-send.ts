import type { FileContent } from 'matrix-js-sdk/lib/@types/media.js';
import { decodeMatrixTextFile, matrixTextFileByteLimit, matrixTextFileName } from './encrypted-text-file.ts';
import { encryptMatrixMedia, MatrixMediaUpload, type MatrixMediaFile } from './media-send.ts';

type TextFileInfo = { mimetype: 'text/plain' | 'text/markdown'; size: number };
export type MatrixTextFileContent = FileContent & { filename: string; url?: never; info: TextFileInfo; file: MatrixMediaFile };

export async function prepareMatrixTextFile(file: File, signal: AbortSignal) {
  signal.throwIfAborted();
  const { name, size } = file;
  if (!matrixTextFileName(name) || !size || size > matrixTextFileByteLimit) throw new Error('无法打开这份文本文件。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    signal.throwIfAborted();
    const preview = decodeMatrixTextFile(bytes);
    const encrypted = await encryptMatrixMedia(bytes, signal);
    const info: TextFileInfo = { mimetype: /\.md$/i.test(name) ? 'text/markdown' : 'text/plain', size: bytes.length };
    const upload = new MatrixMediaUpload<MatrixTextFileContent>(encrypted, file => ({
      msgtype: 'm.file' as FileContent['msgtype'], filename: name, body: name, info, file,
    }));
    return { upload, preview, label: name };
  } finally {
    bytes.fill(0);
  }
}
