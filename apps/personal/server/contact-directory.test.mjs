import test from 'node:test';
import assert from 'node:assert/strict';
import { agentDirectoryGroup, canStartContactChat, compareDirectoryContacts,
  contactDisplayName, directoryContacts, isPriorityAgent, savedContacts } from '../src/contact-directory.mjs';

test('directory includes discovered agents while chat adoption remains explicit', () => {
  const contacts = Object.freeze([Object.freeze({ id: 'found', added: false }), Object.freeze({ id: 'saved', added: true }), Object.freeze({ id: 'remote' })]);
  assert.deepEqual(directoryContacts(contacts).map(c => c.id), ['found', 'saved', 'remote']);
  assert.deepEqual(savedContacts(contacts).map(c => c.id), ['saved', 'remote']);
  assert.equal(contacts[0].added, false);
});
test('guest and legacy group identities stay out of the personal directory', () => {
  const contacts = [{ id: 'guest', externalGuest: true, added: true }, { id: 'legacy', groupLegacy: true }, { id: 'own', added: false }];
  assert.deepEqual(directoryContacts(contacts).map(c => c.id), ['own']);
});
test('the directory shows the current guide once while people with the old name stay visible', () => {
  const contacts = [
    { id: 'agentroom_roomie', name: '阿屋 Roo', systemRole: 'guide' },
    { id: 'agentroom_guide', name: '阿屋 Roo', systemRole: 'guide' },
    { id: 'my-agent', name: 'Kit' },
  ];
  assert.deepEqual(directoryContacts(contacts, 'agentroom_guide').map(c => c.id), ['agentroom_guide', 'my-agent']);
  assert.deepEqual(savedContacts(contacts, 'agentroom_roomie').map(c => c.id), ['agentroom_roomie', 'my-agent']);
  assert.deepEqual(directoryContacts(contacts, 'missing'), contacts);
});
test('unavailable directory entries cannot start chat, while reconnect and login flows remain available', () => {
  assert.equal(canStartContactChat({ kind: 'agent', availability: 'unsupported' }), false);
  assert.equal(canStartContactChat({ kind: 'agent', availability: 'not_installed' }), false);
  assert.equal(canStartContactChat({ kind: 'agent', availability: 'ready' }), true);
  assert.equal(canStartContactChat({ kind: 'agent', availability: 'login_required' }), true);
  assert.equal(canStartContactChat({ kind: 'agent', availability: 'disconnected' }), true);
  assert.equal(canStartContactChat({ kind: 'human' }), true);
});

const localAgent = Object.freeze({ id: 'local', kind: 'agent', name: 'Zulu', agentOrigin: 'local',
  binding: { type: 'local', localAgentId: 'codex' }, execution: { agentId: 'codex' }, availability: 'ready' });
const remoteAgent = Object.freeze({ id: 'remote', kind: 'agent', name: 'Alpha', agentOrigin: 'remote-device',
  binding: { type: 'connection' }, availability: 'ready', presence: { state: 'online', deviceName: 'Studio Mac' } });

test('priority requires adoption plus usable local configuration or observed remote presence', () => {
  const unobserved = { ...remoteAgent, agentOrigin: 'service', presence: { state: 'unknown' } };
  assert.equal(isPriorityAgent(localAgent), true);
  assert.equal(isPriorityAgent(remoteAgent), true);
  assert.equal(isPriorityAgent({ ...localAgent, execution: null }), false);
  assert.equal(isPriorityAgent({ ...localAgent, configurationError: 'missing model' }), false);
  assert.equal(isPriorityAgent({ ...remoteAgent, added: false }), false);
  assert.equal(agentDirectoryGroup({ ...remoteAgent, added: false }), 'ready');
  assert.equal(isPriorityAgent(unobserved), false);
  assert.equal(isPriorityAgent({ ...localAgent, kind: 'human' }), false);
});

test('live availability changes move saved contacts out of priority and back', () => {
  const state = (availability, presence) => agentDirectoryGroup({ ...remoteAgent, availability, presence: { state: presence } });
  assert.equal(state('ready', 'online'), 'ready');
  assert.equal(state('disconnected', 'reconnecting'), 'offline');
  assert.equal(state('disconnected', 'offline'), 'offline');
  assert.equal(state('ready', 'unknown'), 'offline');
  assert.equal(state('login_required', 'attention'), 'setup');
  assert.equal(state('ready', 'online'), 'ready');
});

test('Agents sort by readiness, local configuration, and saved state before name', () => {
  const entries = Object.freeze([
    Object.freeze({ ...localAgent, id: 'discoverable', name: 'Aardvark', added: false }),
    remoteAgent,
    Object.freeze({ ...remoteAgent, id: 'reconnecting', name: 'Aaron', presence: { state: 'reconnecting' } }),
    Object.freeze({ ...localAgent, id: 'needs-login', name: 'Abigail', availability: 'login_required' }),
    localAgent,
    Object.freeze({ ...localAgent, id: 'uninstalled', name: 'Adam', added: false, availability: 'not_installed' }),
  ]);
  assert.deepEqual(entries.toSorted(compareDirectoryContacts).map(contact => contact.id),
    ['local', 'remote', 'discoverable', 'reconnecting', 'needs-login', 'uninstalled']);
  assert.deepEqual(entries.map(contact => contact.id), ['discoverable', 'remote', 'reconnecting', 'needs-login', 'local', 'uninstalled']);
});

test('people sort by localized name and matching names sort by stable contact ID', () => {
  const entries = [
    { id: 'person-3', kind: 'human', name: '张三' },
    { id: 'person-2', kind: 'human', name: '陈一' },
    remoteAgent,
    { id: 'person-1', kind: 'human', name: '陈一' },
  ];
  assert.deepEqual(entries.toSorted(compareDirectoryContacts).map(contact => contact.id),
    ['person-1', 'person-2', 'person-3', 'remote']);
});

test('a provider label loses only its matching device suffix at display time', () => {
  const sourceName = 'Research · Studio Mac · Studio Mac';
  const contact = Object.freeze({ ...remoteAgent, name: 'Research', sourceName, providerName: sourceName, nameSource: 'provider' });
  assert.equal(contactDisplayName(contact), 'Research · Studio Mac');
  assert.equal(contactDisplayName({ ...contact, name: sourceName, presence: { state: 'online', deviceName: 'Other Mac' } }), sourceName);
  assert.equal(contact.sourceName, sourceName);
});

test('provider heading cleanup preserves custom, ambiguous and local names exactly', () => {
  const name = '  ## Research partner\nA long provider description';
  const contact = { ...remoteAgent, agentOrigin: 'service', name, sourceName: name, nameSource: 'provider' };
  assert.equal(contactDisplayName(contact), 'Research partner');
  assert.equal(contactDisplayName({ ...contact, nameSource: 'custom' }), name);
  assert.equal(contactDisplayName({ ...contact, nameSource: undefined }), name);
  assert.equal(contactDisplayName({ ...localAgent, name, sourceName: name, nameSource: 'provider' }), name);
  assert.equal(contactDisplayName({ ...contact, name: 'Ada · Lovelace' }), 'Ada · Lovelace');
});
