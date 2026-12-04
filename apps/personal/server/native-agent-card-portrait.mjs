import { normalizeAgentAvatar } from './agent-avatar.mjs';

const portraits = new Map();

export function nativePortraitBytes(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 42_668 ||
      !/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length > 33 && bytes.length <= 32_000 ? bytes : null;
}

export async function nativeContactPhoto(photo) {
  if (!photo) return undefined;
  try {
    const { default: sharp } = await import('sharp');
    const png = await sharp(photo, { limitInputPixels: 256 * 256 })
      .resize(96, 96, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    return png.length <= 32_000 ? png.toString('base64') : undefined;
  } catch { return undefined; }
}

export async function nativeAgentCardPortrait(avatar) {
  if (!avatar) return undefined;
  const config = normalizeAgentAvatar(avatar);
  const key = JSON.stringify(config);
  if (!portraits.has(key)) {
    if (portraits.size >= 128) portraits.delete(portraits.keys().next().value);
    const pending = Promise.all([import('sharp'), import('./agent-card-portrait.mjs')])
      .then(async ([{ default: sharp }, { robotPortrait }]) => {
        const png = await sharp(Buffer.from(robotPortrait(config).toString())).png().toBuffer();
        return png.length <= 32_000 ? png.toString('base64') : undefined;
      }).catch(() => { if (portraits.get(key) === pending) portraits.delete(key); });
    portraits.set(key, pending);
  }
  return portraits.get(key);
}
