import { normalizeAgentAvatar } from './agent-avatar.mjs';

const portraits = new Map();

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
