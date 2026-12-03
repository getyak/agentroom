import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonical } from './decisions.mjs';
import { FederatedAgentDirectory, readFederatedAgentDirectory } from './federated-agent-directory.mjs';
import { digest, PersonalStore } from './store.mjs';

const ownerMxid = '@owner:alpha.test';
const alice = { ownerMxid, peerMxid: '@alice:beta.test', roomId: '!alice:alpha.test' };
const cory = { ownerMxid, peerMxid: '@cory:gamma.test', roomId: '!cory:alpha.test' };
const peerProof = (scope, overrides = {}) => ({ ...scope, verified: true, peerIdentityKey: `trusted:${scope.peerMxid}`, membershipGeneration: 'joined-1', channelGeneration: 'accepted-1', sourceDeviceId: 'owner-device', ...overrides });
const agent = (id, overrides = {}) => ({ id, kind: 'agent', adopted: true, shareable: true, visibility: 'shared',
  bindingId: `binding:${id}`, bindingVersion: 1, visibilityVersion: 1, name: `Agent ${id}`, capability: 'conversation', availability: 'ready', costUnits: 1, ...overrides });
const avatar = { version: 1, style: 'bottts', seed: 'friend-card-avatar', palette: 'violet', eyes: 'happy', mouth: 'smile01', top: 'radar', motion: true };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agentroom-friend-directory-'));
  const agents = new Map([
    ['writer', agent('writer', { name: '  Travel Writer  ', avatar, instructions: 'PRIVATE PERSONALITY', credentialRef: 'SECRET TOKEN',
      skillCatalog: [{ id: 'good', name: 'Trip Planning', text: 'PRIVATE SKILL BODY' }, { id: 'off', name: 'Unpublished Skill' }, { id: 'private', name: '~/private/skill.md' }] })],
    ['reader', agent('reader', { name: 'Researcher', capability: 'read-only', availability: 'unavailable' })],
    ['private', agent('private', { name: 'Hidden Agent', visibility: 'private' })],
    ['discovered', agent('discovered', { adopted: false })],
    ['unsafe', agent('unsafe', { shareable: false })],
  ]);
  const friends = new Map([[alice.roomId, peerProof(alice)], [cory.roomId, peerProof(cory)]]);
  let store = new PersonalStore(dir), directory;
  const start = () => directory = new FederatedAgentDirectory(store, { resolveFriend: ({ roomId }) => friends.get(roomId),
    listAgents: () => [...agents.values()], resolveAgent: agentId => agents.get(agentId) });
  start();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { agents, friends, get store() { return store; }, get directory() { return directory; }, restart() { store.close(); store = new PersonalStore(dir); start(); } };
}

const selection = (agentId, skillIds = []) => ({ agentId, skillIds });
const invitationSelection = (agentId, visibilityVersion = 1) => ({ ...selection(agentId), visibilityVersion });

test('an owner enables or withdraws template import for one friend without changing the call publication', t => {
  const f = fixture(t);
  const identityFiles = [{ path: 'SOUL.md', revision: 1 }];
  f.agents.get('writer').identityFiles = [{ ...identityFiles[0], text: 'Selected role' }];
  const save = (scope, expectedVersion, allowTemplateImport) => f.directory.save(scope, { expectedVersion,
    selections: [{ ...selection('writer'), identityFiles, allowTemplateImport }] });
  assert.throws(() => f.directory.save(alice, { expectedVersion: 0, selections: [{ ...selection('writer'), allowTemplateImport: true }] }));
  const initial = save(alice, 0, false);
  const other = save(cory, 0, false);
  const shared = save(alice, initial.revision, true);
  assert.equal(readFederatedAgentDirectory(shared).cards[0].allowTemplateImport, true);
  assert.equal(f.directory.selections(alice)[0].allowTemplateImport, true);
  assert.equal(other.cards[0].allowTemplateImport, undefined);
  const removed = save(alice, shared.revision, false);
  assert(removed.revision > shared.revision && shared.revision > initial.revision);
  assert.deepEqual(removed.cards, initial.cards);
  assert.equal(shared.cards[0].publicationVersion, initial.cards[0].publicationVersion);
});

test('identity sharing gives one friend the selected revision and keeps later private edits out of the directory', t => {
  const f = fixture(t);
  const file = { path: 'IDENTITY.md', revision: 1, text: 'Shared identity' };
  f.agents.get('writer').identityFiles = [file, { path: 'USER.md', revision: 1, text: 'Private owner details' }];
  assert.throws(() => f.directory.save(alice, { expectedVersion: 0, selections: [{ ...selection('writer'), identityFiles: [{ path: 'USER.md', revision: 1 }] }] }));
  const first = f.directory.save(alice, { expectedVersion: 0, selections: [{ ...selection('writer'), identityFiles: [{ path: file.path, revision: 1 }] }] });
  const other = f.directory.save(cory, { expectedVersion: 0, selections: [selection('writer')] });
  const { shareId } = first.cards[0].identityFiles[0];
  assert.deepEqual(readFederatedAgentDirectory(first).cards[0].identityFiles, [{ ...file, shareId }]);
  assert.equal(other.cards[0].identityFiles, undefined);
  f.agents.get('writer').identityFiles = [{ ...file, revision: 2, text: 'Unpublished local edit' }];
  f.restart();
  assert.deepEqual(f.directory.view(alice).cards[0].identityFiles, [{ ...file, shareId }]);
  const latest = f.agents.get('writer').identityFiles[0];
  const advanced = f.directory.advanceIdentity(alice, first.cards[0].publicationId, shareId, 1, latest);
  assert.deepEqual(advanced.cards[0].identityFiles, [{ ...latest, shareId }]);
  assert.equal(advanced.cards[0].publicationVersion, first.cards[0].publicationVersion);
  assert.equal(f.directory.view(cory).cards[0].identityFiles, undefined);
});

test('a directory near the transport limit still delivers privacy withdrawals after display names grow', t => {
  const f = fixture(t);
  const file = { path: 'IDENTITY.md', revision: 1, text: 'a'.repeat(1770) };
  const selections = Array.from({ length: 12 }, (_, i) => {
    const agentId = `r${i}`;
    f.agents.set(agentId, agent(agentId, { name: agentId, identityFiles: [file] }));
    return { ...selection(agentId), identityFiles: [{ path: file.path, revision: 1 }] };
  });
  const first = f.directory.save(alice, { expectedVersion: 0, selections });
  assert.equal(first.cards.length, 12);
  for (const { agentId } of selections.slice(0, -1)) f.agents.get(agentId).name = '长'.repeat(80);
  f.agents.get(selections.at(-1).agentId).visibility = 'private';
  const shorter = f.directory.view(alice);
  assert.equal(shorter.cards.length, 11);
  assert(shorter.cards.some(card => !card.identityFiles), 'the profile should require compaction');
  assert(shorter.revision > first.revision && Buffer.byteLength(JSON.stringify(shorter)) <= 25_000);
  assert.deepEqual(f.directory.selections(alice), selections.slice(0, -1));
  const explicit = f.directory.save(alice, { expectedVersion: shorter.revision, selections: selections.slice(0, -2) });
  assert.equal(explicit.cards.length, 10);
  assert(explicit.cards.every(card => card.identityFiles?.length));
});

test('only explicit eligible choices are published to each verified friend and a restart preserves them', t => {
  const f = fixture(t);
  assert.deepEqual(f.directory.candidates().map(card => card.agentId).sort(), ['reader', 'writer']);
  assert.deepEqual(f.directory.view(alice), { version: 1, revision: 0, cards: [] });
  assert.throws(() => f.directory.save(alice, { expectedVersion: 0, selections: [selection('private')] }), { code: 'federated_agent_unavailable' });
  const a = f.directory.save(alice, { expectedVersion: 0, selections: [selection('writer', ['good'])] });
  const c = f.directory.save(cory, { expectedVersion: 0, selections: [selection('reader')] });
  assert.equal(a.revision, 1);
  assert.deepEqual(a.cards.map(card => card.agentId), ['writer']);
  assert.deepEqual(c.cards.map(card => card.agentId), ['reader']);
  assert.throws(() => f.directory.save(alice, { expectedVersion: 0, selections: [] }), { code: 'federated_agent_directory_conflict' });
  assert.equal(f.directory.access(cory, { publicationId: a.cards[0].publicationId, identityKey: peerProof(cory).peerIdentityKey }), null);
  assert.equal(f.directory.view({ ...alice, peerMxid: cory.peerMxid }), null);
  f.restart();
  assert.deepEqual(f.directory.view(alice), a);
  assert.deepEqual(f.directory.view(cory), c);
  assert.deepEqual(f.directory.save(alice, { expectedVersion: a.revision, selections: [] }).cards, []);
  assert.deepEqual(f.directory.view(cory).cards, c.cards);
});

test('invitation choices apply once per verified epoch, including after a prior directory tombstone', t => {
  const f = fixture(t);
  const first = f.directory.applyInvitation(alice, [invitationSelection('writer')]);
  assert.deepEqual(first.cards.map(card => card.agentId), ['writer']);
  assert.deepEqual(f.directory.applyInvitation(alice, [invitationSelection('reader')]), first);
  f.friends.set(alice.roomId, peerProof(alice, { membershipGeneration: 'joined-2', channelGeneration: 'accepted-2' }));
  const tombstone = f.directory.view(alice);
  assert(tombstone.revision > first.revision && !tombstone.cards.length);
  const second = f.directory.applyInvitation(alice, [invitationSelection('reader')]);
  assert.deepEqual(second.cards.map(card => card.agentId), ['reader']);
  const withdrawn = f.directory.save(alice, { expectedVersion: second.revision, selections: [] });
  assert.deepEqual(f.directory.applyInvitation(alice, [invitationSelection('writer')]), withdrawn);
});

test('unconsumed invitations cannot republish an Agent after its owner toggles privacy', t => {
  const f = fixture(t);
  const original = invitationSelection('writer');
  Object.assign(f.agents.get('writer'), { visibility: 'private', visibilityVersion: 2 });
  f.restart();
  Object.assign(f.agents.get('writer'), { visibility: 'shared', visibilityVersion: 3 });
  const snapshot = f.directory.applyInvitation(alice, [original, invitationSelection('reader')]);
  assert.deepEqual(snapshot.cards.map(card => card.agentId), ['reader']);
  assert.deepEqual(f.directory.applyInvitation(cory, [selection('writer')]).cards, []);
  const confirmed = f.directory.save(alice, { expectedVersion: snapshot.revision, selections: [selection('writer')] });
  assert.deepEqual(confirmed.cards.map(card => card.agentId), ['writer']);
});

test('new invitations can choose callable Agents while defaulting to all visible profiles', t => {
  const f = fixture(t);
  const shared = f.directory.applyInvitation(alice, [invitationSelection('writer')], true);
  assert.deepEqual(shared.cards.map(card => card.agentId), ['writer']);
  assert.equal(f.directory.profileSelection(alice), null);
  f.directory.setShared(alice, { expectedVersion: shared.revision, agentId: 'reader', enabled: true });
  assert.equal(f.directory.profileSelection(alice), null);
  const legacy = f.directory.applyInvitation(cory, [invitationSelection('reader')]);
  assert.deepEqual(f.directory.profileSelection(cory), new Set(['reader']));
  assert.deepEqual(f.directory.applyInvitation(cory, [], true), legacy);
  assert.deepEqual(f.directory.profileSelection(cory), new Set(['reader']));
});

test('a card projects safe appearance and only explicitly approved live skill names', t => {
  const f = fixture(t);
  assert.throws(() => f.directory.save(alice, { expectedVersion: 0, selections: [selection('writer', ['private'])] }), { code: 'federated_agent_invalid_skill' });
  const result = f.directory.save(alice, { expectedVersion: 0, selections: [selection('writer', ['good'])] });
  const card = result.cards[0];
  assert.deepEqual(Object.keys(card).sort(), ['agentId', 'availability', 'avatar', 'capability', 'name', 'publicationId', 'publicationVersion', 'skills']);
  assert.equal(card.name, 'Travel Writer');
  assert.equal(card.avatar.palette, 'violet');
  assert.equal(card.avatar.seed, avatar.seed);
  assert.deepEqual(card.skills, ['Trip Planning']);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|SECRET|Unpublished|private\/skill|trusted:|binding:|owner-device/);
  f.agents.get('writer').avatar = { ...avatar, seed: '/Users/owner/private.png' };
  f.agents.get('writer').skillCatalog[0].name = 'Changed skill label';
  assert.deepEqual(f.directory.view(alice).cards[0].skills, []);
  assert.doesNotMatch(JSON.stringify(f.directory.view(alice)), /Users\/owner|private\.png/);
});

test('an existing Matrix publication does not disclose new private owner card details', t => {
  const f = fixture(t);
  const source = f.agents.get('writer');
  const before = f.directory.save(alice, { expectedVersion: 0, selections: [selection('writer')] });
  f.restart();
  source.cardDetails = { description: 'Private owner context', color: 'violet', icon: 'auto', harness: 'codex' };
  assert.deepEqual(f.directory.view(alice), before);
  assert.deepEqual(f.directory.view(cory).cards, []);

  source.name = 'Weekend Planner';
  const after = f.directory.view(alice);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.cards[0].publicationId, before.cards[0].publicationId);
  assert.equal(after.cards[0].publicationVersion, before.cards[0].publicationVersion);
  assert.equal(after.cards[0].name, 'Weekend Planner');
  assert.equal(after.cards[0].cardDetails, undefined);
  const forged = { ...after.cards[0], cardDetails: source.cardDetails };
  assert.throws(() => readFederatedAgentDirectory({ ...after, cards: [forged] }), { code: 'federated_agent_directory_invalid' });
});

test('an outward change gets a durable revision while identical views and saves keep the same one', t => {
  const f = fixture(t);
  const selections = [selection('writer', ['good'])];
  const published = f.directory.save(alice, { expectedVersion: 0, selections });
  assert.deepEqual(f.directory.view(alice), published);
  assert.deepEqual(f.directory.save(alice, { expectedVersion: published.revision, selections }), published);
  f.agents.get('writer').name = 'Renamed Agent';
  f.agents.get('writer').skillCatalog.shift();
  const newCard = f.directory.view(alice);
  assert.equal(newCard.revision, published.revision + 1);
  assert.equal(newCard.cards[0].name, 'Renamed Agent');
  assert.deepEqual(newCard.cards[0].skills, []);
  assert.equal(newCard.cards[0].publicationVersion, published.cards[0].publicationVersion);
  f.restart();
  assert.deepEqual(f.directory.view(alice), newCard);
});

test('migrating an epoch-keyed selection keeps its approved publication and supersedes its previously sent revision', t => {
  const f = fixture(t), { verified: _verified, ...epoch } = peerProof(alice);
  f.store.put('federated_agent_directory', { id: digest(canonical(epoch)), revision: 7, publications: [{
    agentId: 'writer', publicationId: 'pub-existing', publicationVersion: 3,
    policy: { bindingId: 'binding:writer', bindingVersion: 1, visibilityVersion: 1, capability: 'conversation', approvedSkills: [] },
  }] });
  const migrated = f.directory.view(alice);
  assert.equal(migrated.revision, 8);
  assert.equal(migrated.cards[0].publicationId, 'pub-existing');
  assert.equal(f.directory.access(alice, { publicationId: 'pub-existing', identityKey: epoch.peerIdentityKey }).publicationVersion, 3);
  f.restart();
  assert.deepEqual(f.directory.view(alice), migrated);
});

test('room and device epochs, binding revisions, and privacy changes cut old source grants', t => {
  const f = fixture(t);
  const a = f.directory.save(alice, { expectedVersion: 0, selections: [selection('writer')] });
  const [card] = a.cards;
  const access = (publicationId = card.publicationId, identityKey = peerProof(alice).peerIdentityKey) => f.directory.access(alice, { publicationId, identityKey });
  assert.deepEqual(access(), { ownerMxid, agentId: 'writer', publicationVersion: 1, bindingId: 'binding:writer', bindingVersion: 1,
    membershipGeneration: 'joined-1', channelGeneration: 'accepted-1', capability: 'conversation', verifiedContact: true, costUnits: 1,
    publicName: '  Travel Writer  ' });
  assert.equal(access(card.publicationId, 'stale-key'), null);
  f.agents.get('writer').availability = 'unavailable';
  const availability = f.directory.view(alice);
  assert.equal(availability.revision, a.revision + 1);
  assert.equal(availability.cards[0].availability, 'unavailable');
  f.agents.get('writer').bindingVersion = 2;
  assert.equal(access(), null);
  assert.equal(f.store.list('federated_agent_directory')[0].revision, availability.revision, 'source access checks must stay read-only');
  const withdrawal = f.directory.view(alice);
  assert.deepEqual(withdrawal, { version: 1, revision: availability.revision + 1, cards: [] });
  assert.deepEqual(f.directory.view(alice), withdrawal);
  const rebound = f.directory.save(alice, { expectedVersion: withdrawal.revision, selections: [selection('writer')] });
  assert.equal(rebound.cards[0].publicationVersion, 2);
  assert.equal(access(), null);
  assert.equal(access(rebound.cards[0].publicationId).bindingVersion, 2);
  Object.assign(f.agents.get('writer'), { visibility: 'private', visibilityVersion: 2 });
  assert.equal(access(), null);
  const privacyWithdrawal = f.directory.view(alice);
  assert.deepEqual(privacyWithdrawal, { version: 1, revision: rebound.revision + 1, cards: [] });
  f.restart();
  assert.deepEqual(f.directory.view(alice), privacyWithdrawal);
  Object.assign(f.agents.get('writer'), { visibility: 'shared', visibilityVersion: 3 });
  assert.deepEqual(f.directory.view(alice), privacyWithdrawal);
  f.friends.set(alice.roomId, peerProof(alice, { membershipGeneration: 'joined-2', sourceDeviceId: 'new-owner-device' }));
  const newAudience = f.directory.view(alice);
  assert.deepEqual(newAudience, { version: 1, revision: privacyWithdrawal.revision + 1, cards: [] });
  const renewed = f.directory.save(alice, { expectedVersion: newAudience.revision, selections: [selection('writer')] });
  assert.notEqual(renewed.cards[0].publicationId, card.publicationId);
  assert.equal(access(), null);
  f.friends.set(alice.roomId, peerProof(alice, { verified: false }));
  assert.equal(f.directory.view(alice), null);
  assert.throws(() => f.directory.save(alice, { expectedVersion: 0, selections: [] }), { code: 'federated_agent_friend_unverified' });
});

test('remote directory decoder rejects malformed skill names, extra payloads, and duplicate publications', t => {
  const card = { agentId: 'agent-a', publicationId: 'pub-share-a', publicationVersion: 1, name: 'Shared Agent', avatar,
    capability: 'conversation', availability: 'unknown', skills: ['Trip Planning'] };
  const payload = { version: 1, revision: 2, cards: [card] };
  assert.deepEqual(readFederatedAgentDirectory(payload), payload);
  for (const cards of [[{ ...card, instructions: 'private' }], [{ ...card, skills: ['/private/tools.md'] }], [card, { ...card, agentId: 'other-agent' }]]) {
    assert.throws(() => readFederatedAgentDirectory({ ...payload, cards }), { code: 'federated_agent_directory_invalid' });
  }
});

test('changing one share preserves a dormant second Agent and its publication and options', t => {
  const f = fixture(t);
  const file = { path: 'IDENTITY.md', revision: 1, text: 'Selected role' };
  const writer = { ...f.agents.get('writer'), identityFiles: [file] };
  f.agents.set('writer', writer);
  const saved = f.directory.save(alice, { expectedVersion: 0,
    selections: [{ ...selection('writer', ['good']), identityFiles: [{ path: file.path, revision: file.revision }], allowTemplateImport: true }] });
  f.agents.delete('writer');
  const paused = f.directory.view(alice);
  assert.deepEqual(paused.cards, []);
  const expanded = f.directory.setShared(alice, { expectedVersion: paused.revision, agentId: 'reader', enabled: true });
  assert.deepEqual(expanded.cards.map(card => card.agentId), ['reader']);
  assert.throws(() => f.directory.setShared(alice, { expectedVersion: paused.revision, agentId: 'reader', enabled: false }),
    { code: 'federated_agent_directory_conflict' });
  f.agents.set('writer', writer);
  const restored = f.directory.view(alice);
  assert.deepEqual(restored.cards.find(card => card.agentId === 'writer'), saved.cards[0]);
  f.directory.setShared(alice, { expectedVersion: restored.revision, agentId: 'reader', enabled: false });
  assert.deepEqual(f.directory.view(alice).cards, saved.cards);
});
