import { createHash } from 'node:crypto';
import { avatarChoices, defaultAgentAvatar, normalizeAgentAvatar } from './agent-avatar.mjs';

export const agentCardIcons = ['auto', 'spark', 'code', 'research', 'write', 'compass', 'brain', 'person'];

export function agentCardDetails(contact, harness) {
  const description = contact?.discovered && ['这台 Mac 上的助手', '本机上的助手'].includes(contact.description) ? '' : contact?.description;
  return {
    description: (typeof description === 'string' ? description : '')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '').trim().slice(0, 300),
    harness,
    color: avatarChoices.palette.includes(contact?.color) ? contact.color : 'teal',
    icon: agentCardIcons.includes(contact?.icon) ? contact.icon : 'auto',
  };
}

export function agentCardAvatar(contact) {
  if (!contact || contact.icon && contact.icon !== 'auto') return null;
  const source = contact.avatar === undefined && !contact.discovered ? defaultAgentAvatar(contact) : contact.avatar;
  if (!source) return null;
  try {
    const avatar = normalizeAgentAvatar(source);
    const generated = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(avatar.seed);
    return generated ? avatar : { ...avatar, seed: createHash('sha256').update(JSON.stringify([contact.id, avatar.seed])).digest('hex') };
  } catch { return null; }
}
