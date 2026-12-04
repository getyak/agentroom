import { suggestContactName } from '../server/contact-names.mjs';

const isGuide = contact => contact.systemRole === 'guide' || contact.systemRole === 'roomie';

export function directoryContacts(contacts, guideContactId) {
  const visible = contacts.filter(contact => !contact.externalGuest && !contact.groupLegacy);
  const guide = guideContactId && visible.find(contact => contact.id === guideContactId && isGuide(contact));
  // Older profiles can contain both built-in identities. Historical chats still resolve either ID.
  return guide ? visible.filter(contact => contact === guide || !isGuide(contact) || contact.name !== guide.name) : visible;
}

export function savedContacts(contacts, guideContactId) {
  return directoryContacts(contacts, guideContactId).filter(contact => contact.added !== false);
}
export function canStartContactChat(contact) { return contact.kind !== 'agent' || !['unsupported', 'not_installed'].includes(contact.availability); }

const setupAvailability = new Set(['configuration_required', 'unsupported', 'not_installed', 'login_required']);
const groupOrder = { ready: 0, offline: 1, setup: 2 };
const nameOrder = new Intl.Collator('zh-CN');

function localRuntimeId(contact) {
  return contact.binding?.type === 'local' ? contact.binding.localAgentId : contact.chatBackend?.localAgentId;
}

const awaitingServicePresence = contact => contact.connectionType === 'a2a' && contact.agentOrigin === 'service' &&
  (!contact.presence?.state || contact.presence.state === 'unknown');

/** A configured service awaiting its first observation belongs in the directory without a status. */
export function agentDirectoryGroup(contact) {
  if (contact.kind !== 'agent' || contact.externalGuest || contact.groupLegacy ||
      contact.configurationError || setupAvailability.has(contact.availability)) return 'setup';

  const state = contact.presence?.state;
  if (state === 'attention') return 'setup';
  if (state === 'offline' || state === 'reconnecting' || contact.availability === 'disconnected') return 'offline';
  if (contact.availability !== 'ready') return 'setup';

  const runtimeId = localRuntimeId(contact);
  if (state === 'online' || (runtimeId && contact.execution?.agentId === runtimeId) || awaitingServicePresence(contact)) return 'ready';
  return runtimeId ? 'setup' : 'offline';
}

export function isPriorityAgent(contact) {
  return contact.added !== false && agentDirectoryGroup(contact) === 'ready' && !awaitingServicePresence(contact);
}

export function contactDisplayName(contact) {
  const { name, nameSource, kind, sourceName, providerName, agentOrigin } = contact;
  const local = contact.binding?.type === 'local' || (!contact.binding && agentOrigin === 'local' && !contact.avatarService);
  if (kind !== 'agent' || nameSource !== 'provider' || local) return name;

  const source = sourceName || providerName;
  const deviceName = agentOrigin === 'remote-device' && contact.presence?.deviceName;
  const deviceSuffix = deviceName && ` · ${deviceName}`;
  if (deviceSuffix && source?.endsWith(deviceSuffix)) {
    const label = source.slice(0, -deviceSuffix.length);
    if (label.trim()) return suggestContactName(label, '个人助手', contact.handle);
  }
  if (name === source && (/^\s*#{1,6}[ \t]+/.test(name) || /[\r\n]/.test(name))) {
    return suggestContactName(name, '个人助手', contact.handle);
  }
  return name;
}

export function compareDirectoryContacts(a, b) {
  if (a.kind !== b.kind) return a.kind === 'human' ? -1 : 1;
  if (a.kind === 'agent') {
    const aGroup = agentDirectoryGroup(a);
    const bGroup = agentDirectoryGroup(b);
    const byGroup = groupOrder[aGroup] - groupOrder[bGroup];
    if (byGroup) return byGroup;
    const byPresence = Number(awaitingServicePresence(a)) - Number(awaitingServicePresence(b));
    if (byPresence) return byPresence;
    const bySaved = Number(a.added === false) - Number(b.added === false);
    if (bySaved) return bySaved;
    if (aGroup === 'ready') {
      const byLocal = Number(Boolean(localRuntimeId(b))) - Number(Boolean(localRuntimeId(a)));
      if (byLocal) return byLocal;
    }
  }
  return nameOrder.compare(contactDisplayName(a), contactDisplayName(b)) || nameOrder.compare(a.id, b.id);
}
