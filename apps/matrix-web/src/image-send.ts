import { imageThumbnail, inspectImage, matrixImageByteLimit } from './encrypted-image.ts';
import { encryptMatrixMedia, MatrixMediaUpload, type EncodedMatrixMedia, type MatrixMediaFile } from './media-send.ts';
import type { ImageContent } from 'matrix-js-sdk/lib/@types/media.js';

type EncodedImage = EncodedMatrixMedia & {
  info: { mimetype: 'image/png' | 'image/jpeg'; size: number; w: number; h: number };
};
export type MatrixImageContent = ImageContent & { url?: never; info: EncodedImage['info']; file: MatrixMediaFile };
const invalidImage = () => new Error('无法使用这张 PNG 或 JPEG 图片。');

export async function encryptMatrixImage(bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<EncodedImage> {
  signal.throwIfAborted();
  const extent = inspectImage(bytes);
  if (!extent) throw invalidImage();
  const encrypted = await encryptMatrixMedia(bytes, signal);
  return { ...encrypted, info: { mimetype: extent.type, size: bytes.length, w: extent.width, h: extent.height } };
}

export async function prepareMatrixImage(file: File, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!file.size || file.size > matrixImageByteLimit) throw invalidImage();
  const selected = new Uint8Array(await file.arrayBuffer());
  try {
    signal.throwIfAborted();
    const extent = inspectImage(selected);
    if (!extent) throw invalidImage();
    const preview = await imageThumbnail(selected, extent, signal);
    if (preview.type !== extent.type) throw invalidImage();
    const normalized = new Uint8Array(await preview.arrayBuffer());
    try {
      const encoded = await encryptMatrixImage(normalized, signal);
      if (encoded.info.mimetype !== extent.type) throw invalidImage();
      return { preview, upload: new MatrixImageUpload(encoded) };
    } finally { normalized.fill(0); }
  } finally { selected.fill(0); }
}

export class MatrixImageUpload extends MatrixMediaUpload<MatrixImageContent> {
  constructor(encoded: EncodedImage) {
    const { info } = encoded;
    const name = info.mimetype === 'image/png' ? '图片.png' : '图片.jpg';
    super(encoded, file => ({ msgtype: 'm.image' as ImageContent['msgtype'], body: name, filename: name, info, file }));
  }
}
