import sharp from 'sharp';

export async function normalizeDirectImage(input) {
  const normalized = await sharp(input, { limitInputPixels: 4_000_000, autoOrient: true, ignoreIcc: true })
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer({ resolveWithObject: true });
  return { data: normalized.data, width: normalized.info.width, height: normalized.info.height };
}
