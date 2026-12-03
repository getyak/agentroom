import { normalizeAgentAvatar } from './agent-avatar.mjs';

const states = ['available', 'busy', 'waiting', 'offline', 'setup', 'unknown'];
const setup = new Set(['configuration_required', 'not_installed', 'login_required', 'unsupported']);
const maxBytes = 42_000;
export const maxFriendAgentRoster = 128;
export const friendAgentRosterFreshness = 10 * 60_000;
export const friendAgentProfileLifetime = 30 * 60_000;

export function friendConversationCard({ skills: _skills, identityFiles: _files, allowTemplateImport: _import, ...card }) {
  return { ...card, skills: [] };
}

function presence(contact) {
  const { availability, presence, avatarActivity } = contact;
  if (presence?.state === 'offline' || availability === 'disconnected') return 'offline';
  if (setup.has(availability)) return 'setup';
  if (presence?.state === 'reconnecting') return 'unknown';
  if (presence?.waiting > 0 || avatarActivity?.state === 'waiting') return 'waiting';
  if (presence?.running > 0 || ['queued', 'thinking', 'working'].includes(avatarActivity?.state)) return 'busy';
  return presence?.state === 'online' || (availability === 'ready' && contact.binding?.type === 'local') ? 'available' : 'unknown';
}

export const friendAgentPresence = presence;

const fits = agents => new TextEncoder().encode(JSON.stringify(agents)).length <= maxBytes;
export const friendAgentDisplayName = name => name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();

export function compactFriendAgentRoster(agents) {
  if (fits(agents)) return agents;
  // Preserve identity and status first when a directory contains many detailed portraits.
  const compact = agents.map(agent => ({ ...agent, avatar: null }));
  if (!fits(compact)) return undefined;
  return compact;
}

export function readFriendAgentRoster(agents) {
  if (!Array.isArray(agents) || agents.length > maxFriendAgentRoster || !fits(agents)) return undefined;
  const seen = new Set();
  const result = [];
  for (const agent of agents) {
    if (!agent || typeof agent !== 'object' || Array.isArray(agent) || Object.keys(agent).length !== 4) return undefined;
    const { id, name, avatar, status } = agent;
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || seen.has(id) ||
        typeof name !== 'string' || !name || name.length > 80 || friendAgentDisplayName(name) !== name || !states.includes(status)) return undefined;
    let portrait = null;
    if (avatar !== null) {
      try { portrait = normalizeAgentAvatar(avatar); } catch { return undefined; }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(portrait.seed)) return undefined;
    }
    seen.add(id);
    result.push({ id, name, status, avatar: portrait });
  }
  return result;
}
