import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FederatedAgentUtility } from './federated-agent-utility.mjs';
import { Messenger } from './messenger.mjs';
import { createPersonalServer } from './index.mjs';

const owner = { ownerMxid: '@owner:beta.test', sourceDeviceId: 'DEVICE-A', sourceGeneration: 'owner-signing-key-a' };
const peerMxid = '@peer:alpha.test';
const roomId = '!verified:beta.test';
const scope = { ownerMxid: owner.ownerMxid, peerMxid, roomId };
const peerDevice = { deviceId: 'VERIFIED-DEVICE', curveKey: 'verified-curve', edKey: 'verified-ed' };
const channel = { roomId, peerMxid, state: 'verified', peerIdentityKey: 'peer-signing-key', peerDeviceIds: ['VERIFIED-DEVICE'],
  deviceKeys: { 'VERIFIED-DEVICE': peerDevice, SECOND: peerDevice }, membershipGeneration: 'peer-join-1', channelGeneration: 'accepted-1' };
const requestId = 'verified-request-ID-001';

test('verified identity proposals update only the accepted revision and report conflicts or rejection', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const workspace = f.application.agentWorkspaces;
  workspace.save('agent_codex', { path: 'IDENTITY.md', expectedRevision: 0, text: 'Base identity' });
  const directory = await f.command({ action: 'save-directory', scope, input: { expectedVersion: 0, selections: [{ agentId: 'agent_codex', skillIds: [],
    identityFiles: [{ path: 'IDENTITY.md', revision: 1 }] }] } });
  const publicationId = directory.cards[0].publicationId;
  const shareId = directory.cards[0].identityFiles[0].shareId;
  const submit = (id, expectedRevision, text) => f.packet({ kind: 'identity-proposal', proposal: { id, publicationId, path: 'IDENTITY.md', shareId, expectedRevision, text } });
  await submit(requestId, 1, 'Accepted identity');
  await submit(requestId, 1, 'Accepted identity');
  const pending = (await f.command({ action: 'device-view', scope })).identityRequests;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].baseText, 'Base identity');
  assert.equal(workspace.get('agent_codex').files[0].revision, 1);
  const review = (proposal, choice) => f.command({ action: 'device-identity-review', scope, proposalId: proposal.id, version: proposal.version, choice });
  assert.equal((await review(pending[0], 'approve')).state, 'approved');
  assert.equal(workspace.get('agent_codex').files[0].text, 'Accepted identity');
  assert.equal((await f.command({ action: 'directory', scope })).cards[0].identityFiles[0].revision, 2);
  await submit('verified-request-ID-002', 2, 'Stale proposal');
  const stale = (await f.command({ action: 'device-view', scope })).identityRequests.find(item => item.state === 'pending');
  workspace.save('agent_codex', { path: 'IDENTITY.md', expectedRevision: 2, text: 'Local edit' });
  assert.equal((await review(stale, 'approve')).state, 'conflict');
  await submit('verified-request-ID-003', 2, 'Declined proposal');
  const declined = (await f.command({ action: 'device-view', scope })).identityRequests.find(item => item.state === 'pending');
  assert.equal((await review(declined, 'reject')).state, 'rejected');
  assert.equal(workspace.get('agent_codex').files[0].text, 'Local edit');
  await assert.rejects(f.packet({ kind: 'identity-proposal', proposal: { id: 'verified-request-ID-004', publicationId,
    path: 'MEMORY.md', shareId, expectedRevision: 1, text: 'Private' } }));
});

test('withdrawing a file keeps a queued proposal invalid even after sharing the same revision again', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const workspace = f.application.agentWorkspaces;
  const path = 'IDENTITY.md';
  workspace.save('agent_codex', { path, expectedRevision: 0, text: 'Base identity' });
  const setFiles = (expectedVersion, identityFiles) => f.command({ action: 'save-directory', scope, input: { expectedVersion, selections: [
    { agentId: 'agent_codex', skillIds: [], identityFiles },
  ] } });
  const first = await setFiles(0, [{ path, revision: 1 }]);
  const { publicationId, identityFiles: [{ shareId }] } = first.cards[0];
  const packet = { kind: 'identity-proposal', proposal: { id: requestId, publicationId, path, shareId, expectedRevision: 1, text: 'Old proposal' } };
  await f.packet(packet);
  const [review] = (await f.command({ action: 'device-view', scope })).identityRequests;
  const removed = await setFiles(first.revision, []);
  const reopened = await setFiles(removed.revision, [{ path, revision: 1 }]);
  assert.equal(reopened.cards[0].publicationId, publicationId);
  assert.notEqual(reopened.cards[0].identityFiles[0].shareId, shareId);
  await assert.rejects(f.packet(packet), { code: 'agent_call_access_changed' });
  await assert.rejects(f.command({ action: 'device-identity-review', scope, proposalId: review.id, version: review.version, choice: 'approve' }),
    { code: 'federated_agent_identity_changed' });
  assert.equal(workspace.get('agent_codex').files[0].revision, 1);
  assert.equal(workspace.proposals('agent_codex')[0].state, 'pending');
});

test('identity proposal attempts and receipts remain pinned to the device that published the snapshot', async t => {
  const f = await fixture(t);
  const alternate = { deviceId: 'SECOND', curveKey: 'second-curve', edKey: 'second-ed' };
  const edge = { ...channel, peerDeviceIds: [peerDevice.deviceId, alternate.deviceId], deviceKeys: { ...channel.deviceKeys, SECOND: alternate } };
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([edge]) });
  const file = { path: 'SOUL.md', revision: 1, shareId: 'test-share-0123456789', text: 'Shared soul' };
  const published = { agentId: 'agent_peer', publicationId: 'peer-publication', publicationVersion: 1, name: 'Peer',
    avatar: null, capability: 'conversation', availability: 'ready', skills: [] };
  const directory = { version: 1, revision: 1, cards: [published] };
  await f.packet({ kind: 'directory', directory }, peerDevice, edge);
  assert.equal((await f.command({ action: 'device-view', scope })).cards[0].identityFiles, undefined);
  await f.packet({ kind: 'directory', directory: { ...directory, cards: [{ ...published, name: 'Changed' }] }, identityFiles: [[file]] }, peerDevice, edge);
  assert.equal((await f.command({ action: 'device-view', scope })).cards[0].identityFiles, undefined);
  await f.packet({ kind: 'directory', directory, identityFiles: [[file]] }, peerDevice, edge);
  await f.packet({ kind: 'directory', directory }, peerDevice, edge);
  await f.packet({ kind: 'directory', directory, identityFiles: [[{ ...file, text: 'Replayed replacement' }]] }, peerDevice, edge);
  await assert.rejects(f.packet({ kind: 'directory', directory, identityFiles: [] }, peerDevice, edge), { code: 'federated_authority_invalid' });
  const { cards: [card] } = await f.command({ action: 'device-view', scope });
  assert.deepEqual(card.identityFiles, [file]);
  const proposal = { id: requestId, publicationId: card.publicationId, path: file.path, shareId: file.shareId, expectedRevision: file.revision, text: 'Suggested soul' };
  const send = () => f.command({ action: 'prepare-device-identity', scope, input: { proposal, targetKey: card.targetKey } });
  const first = await send();
  assert.deepEqual(first.peerDevice, peerDevice);
  assert.deepEqual(await send(), first);
  await f.command({ action: 'device-identity-sent', scope, proposalId: requestId });
  assert.equal(await send(), null);
  f.advance(31_000);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([edge]) });
  const retry = await send();
  assert.notEqual(retry.envelope.transactionId, first.envelope.transactionId);
  assert.deepEqual(retry.envelope.proposal, proposal);
  const event = { kind: 'identity', version: 1, requestId, publicationId: card.publicationId, requestVersion: 2, state: 'approved' };
  await assert.rejects(f.packet({ kind: 'identity-receipt', event }, alternate, edge), { code: 'agent_call_access_changed' });
  await f.packet({ kind: 'identity-receipt', event }, peerDevice, edge);
  await f.packet({ kind: 'identity-receipt', event: { ...event, requestVersion: 1, state: 'pending' } }, peerDevice, edge);
  assert.equal((await f.command({ action: 'device-view', scope, targetKey: card.targetKey })).identityOutbox[0].state, 'approved');
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agentroom-federated-authority-'));
  let time = Date.now(), sequence = 0, proof = 'synthetic-binding';
  const sent = [], executed = [], delivered = Promise.withResolvers();
  const utility = new FederatedAgentUtility({ clock: () => time, bindingIdentity: async () => proof,
    publish: async receipt => { sent.push(receipt); if (receipt.event.state === 'succeeded') delivered.resolve(receipt); } });
  const application = await createPersonalServer({ dataDir: dir, port: 0, assistantManager: false, codexCommand: '/missing-codex',
    discoverLocalAgents: async () => ({ agents: [] }), federatedAgentCalls: { ...utility.hostOptions(),
      execute: async ({ context }) => { executed.push(context); return { markdown: 'Synthetic source output' }; } } });
  utility.attach(application);
  application.store.put('contact', { id: 'agent_codex', kind: 'agent', name: 'Adopted role', added: true, availability: 'ready',
    instructions: 'PRIVATE PERSONA', binding: { type: 'local', localAgentId: 'codex' }, profile: { agentId: 'codex', defaults: { provider: 'openai', model: 'test', thinking: 'medium' },
      models: [], providers: ['openai'], thinkingLevels: ['medium'], guestCompatible: true, version: 'profile-1' } });
  t.after(async () => { await application.close(); await rm(dir, { recursive: true, force: true }); });
  return {
    utility, application, sent, executed, delivered,
    packet(envelope, sender = peerDevice, edge = channel) {
      return utility.command({ action: 'receive-device', packet: { owner, sender: { mxid: edge.peerMxid, identityKey: edge.peerIdentityKey, ...sender },
        envelope: { version: 1, transactionId: 'matrix-transport-ID-001', addressedTo: owner.ownerMxid, createdAt: time,
          roomId: edge.roomId, membershipGeneration: edge.membershipGeneration, channelGeneration: edge.channelGeneration, ...envelope } } });
    },
    advance(ms) { time += ms; },
    changeProof(value) { proof = value; },
    command: action => utility.command({ owner, ...action }),
    snapshot(channels = [channel], sourceOwner = owner) { return { sequence: ++sequence, owner: sourceOwner, observedAt: time, validUntil: time + 30_000, channels }; },
    async publish() {
      const result = await utility.command({ action: 'save-directory', owner, scope, input: { expectedVersion: 0, selections: [{ agentId: 'agent_codex', skillIds: [] }] } });
      return result.cards[0];
    },
    invoke(card, options = {}) {
      return utility.command({ action: 'receive', invocation: { owner, caller: { mxid: peerMxid, identityKey: channel.peerIdentityKey },
        eventId: '$verified-request', senderDeviceId: 'VERIFIED-DEVICE', membershipGeneration: channel.membershipGeneration, channelGeneration: channel.channelGeneration,
        eventRoomId: roomId, eventTimestamp: time, input: { version: 1, requestId: 'request-1', publicationId: card.publicationId,
          roomId, channelRoomId: roomId, purpose: 'A verified prompt', inputRefs: [] }, ...options } });
    },
  };
}

test('only current owner authority may publish a role and admit its verified caller', async t => {
  const f = await fixture(t);
  await assert.rejects(f.command({ action: 'candidates' }), { code: 'agent_call_authority_paused' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const offered = await f.command({ action: 'candidates' });
  assert.equal(offered[0].agentId, 'agent_codex');
  assert.doesNotMatch(JSON.stringify(offered), /PRIVATE PERSONA|synthetic-binding/);
  const card = await f.publish();
  assert.equal((await f.command({ action: 'directory', scope })).cards[0].publicationId, card.publicationId);
  await assert.rejects(f.invoke(card, { caller: { mxid: peerMxid, identityKey: 'forged-key' } }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { senderDeviceId: 'unverified-device' }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { membershipGeneration: 'previous-join' }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { channelGeneration: 'previous-acceptance' }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { eventId: 'local-echo' }), { code: 'agent_call_access_changed' });
  const pending = await f.invoke(card);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.requesterMxid, peerMxid);
  assert.doesNotMatch(JSON.stringify(pending), /peer-signing-key|synthetic-binding/);
  await assert.rejects(f.command({ action: 'decide', owner: { ...owner, sourceDeviceId: 'wrong-device' }, requestKey: pending.id,
    decision: { version: pending.version, action: 'allow' } }), { code: 'agent_call_access_changed' });
  await f.command({ action: 'decide', requestKey: pending.id, decision: { version: pending.version, action: 'allow' } });
  assert.equal((await f.delivered.promise).event.result, 'Synthetic source output');
  assert.equal(f.executed.length, 1);
  assert.equal((await f.invoke(card)).state, 'succeeded');
  assert.equal(f.executed.length, 1);
});

test('authority expiry and missing proof pause while device changes and known removal close old scope', async t => {
  const f = await fixture(t);
  const initial = f.snapshot();
  await f.utility.command({ action: 'replace-authority', snapshot: initial });
  const card = await f.publish();
  await f.invoke(card);
  await assert.rejects(f.utility.command({ action: 'replace-authority', snapshot: initial }), { code: 'federated_authority_version_conflict' });
  f.advance(31_000);
  await assert.rejects(f.invoke(card), { code: 'agent_call_authority_paused' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([]) });
  await assert.rejects(f.invoke(card), { code: 'agent_call_authority_paused' });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ roomId, peerMxid, state: 'closed' }]) });
  await assert.rejects(f.invoke(card), { code: 'agent_call_access_changed' });
  const next = { ...owner, sourceGeneration: 'owner-signing-key-b' };
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([channel], next) });
  await assert.rejects(f.invoke(card), { code: 'agent_call_access_changed' });
  await assert.rejects(f.invoke(card, { owner: next }), { code: 'agent_call_access_changed' });
  assert.deepEqual((await f.command({ action: 'directory', owner: next, scope })).cards, []);
});

test('local source credential binding change withdraws old publication even for the same owner and room', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const old = await f.publish();
  f.changeProof('changed-binding');
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  await assert.rejects(f.invoke(old), { code: 'agent_call_access_changed' });
  assert.deepEqual((await f.command({ action: 'directory', scope })).cards, []);
});

test('owner privacy withdraws the Agent in every scope and re-enabling requires a new publication', async t => {
  const f = await fixture(t), store = f.application.store, messenger = new Messenger(store);
  const id = 'agent_codex';
  store.put('contact', { ...store.get('contact', id), handle: 'sample_codex', color: 'blue', version: 1 });
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const original = await f.publish();
  const hidden = messenger.saveContact({ version: 1, federatedVisibility: 'private' }, id);
  assert.equal(hidden.federatedVisibility, 'private');
  assert.equal(hidden.availability, 'ready');
  assert.deepEqual((await f.command({ action: 'candidates' })).filter(item => item.agentId === id), []);
  assert.deepEqual((await f.command({ action: 'directory', scope })).cards, []);
  await assert.rejects(f.invoke(original), { code: 'agent_call_access_changed' });
  const enabled = messenger.saveContact({ version: hidden.version, federatedVisibility: 'shareable' }, id);
  assert.equal(enabled.federatedVisibility, 'shareable');
  const current = await f.command({ action: 'directory', scope });
  assert.deepEqual(current.cards, []);
  const published = await f.command({ action: 'save-directory', scope, input: { expectedVersion: current.revision, selections: [{ agentId: id, skillIds: [] }] } });
  assert.notEqual(published.cards[0].publicationId, original.publicationId);
  await assert.rejects(f.invoke(original), { code: 'agent_call_access_changed' });
});

test('durable device calls retry with a scoped transport ID and only apply versioned receipts from the publishing device', async t => {
  const f = await fixture(t);
  const second = { ...channel, roomId: '!other:beta.test', peerMxid: '@other:alpha.test' };
  const otherScope = { ...scope, roomId: second.roomId, peerMxid: second.peerMxid };
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, peerDeviceIds: ['VERIFIED-DEVICE', 'SECOND'] }, second]) });
  const directory = { version: 1, revision: 1, cards: [{ agentId: 'agent_contact', publicationId: 'publication-one', publicationVersion: 1,
    name: 'Peer role', avatar: null, capability: 'conversation', availability: 'ready', skills: ['Writing'] }] };
  await f.packet({ kind: 'directory', directory });
  await f.packet({ kind: 'directory', directory }, peerDevice, second);
  const input = { requestId, publicationId: 'publication-one', purpose: 'A real multiline task\nwith detail' };
  const prepare = (target = scope) => f.command({ action: 'prepare-device-call', scope: target, input });
  const delivery = await prepare();
  assert.deepEqual(await prepare(), delivery);
  assert.notEqual((await prepare(otherScope)).envelope.transactionId, delivery.envelope.transactionId);
  assert.deepEqual(delivery.peerDevice, peerDevice);
  await f.command({ action: 'device-call-sent', scope, requestId });
  assert.equal(await prepare(), null);
  f.advance(31_000);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, peerDeviceIds: ['VERIFIED-DEVICE', 'SECOND'] }, second]) });
  const retried = await prepare();
  assert.notEqual(retried.envelope.transactionId, delivery.envelope.transactionId);
  assert.equal(retried.envelope.requestId, delivery.envelope.requestId);
  assert.equal(retried.envelope.createdAt, delivery.envelope.createdAt);
  const event = { version: 1, requestId, publicationId: 'publication-one', requestVersion: 4, state: 'succeeded', result: 'Answer' };
  await assert.rejects(f.packet({ kind: 'receipt', event }, { ...peerDevice, deviceId: 'SECOND' }), { code: 'agent_call_access_changed' });
  await assert.rejects(f.packet({ kind: 'receipt', event }, { ...peerDevice, edKey: 'rotated-ed' }), { code: 'agent_call_access_changed' });
  await f.packet({ kind: 'receipt', event });
  await f.packet({ kind: 'receipt', event: { ...event, requestVersion: 2, state: 'pending', result: undefined } });
  const view = await f.command({ action: 'device-view', scope });
  assert.equal(view.outgoing[0].state, 'succeeded');
  assert.equal(view.outgoing[0].result, 'Answer');
  assert.deepEqual(view.cards[0].skills, ['Writing']);
  await f.packet({ kind: 'directory', directory: { ...directory, revision: 2, cards: [] } });
  await f.packet({ kind: 'directory', directory });
  assert.deepEqual((await f.command({ action: 'device-view', scope })).cards, []);
  const conversations = await f.command({ action: 'device-conversations' });
  assert.deepEqual(conversations.map(row => row.roomId).sort(), [scope.roomId, second.roomId].sort());
  assert(conversations.every(row => row.publicationId === input.publicationId && row.name === 'Peer role'));
  assert.doesNotMatch(JSON.stringify(conversations), /Answer|multiline|VERIFIED-DEVICE/);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([second]) });
  assert.deepEqual((await f.command({ action: 'device-conversations' })).map(row => row.roomId), [second.roomId]);
});

test('source retries a receipt for the same original device without admitting a second request', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([{ ...channel, peerDeviceIds: ['VERIFIED-DEVICE', 'SECOND'] }]) });
  const card = await f.publish();
  const input = { kind: 'call', requestId, publicationId: card.publicationId, purpose: 'Verified context' };
  const first = await f.packet(input);
  await f.application.federatedAgentHost.flush();
  await assert.rejects(f.packet(input, { ...peerDevice, deviceId: 'SECOND' }), { code: 'agent_call_access_changed' });
  await f.command({ action: 'decide', requestKey: first.id, decision: { action: 'deny', version: first.version } });
  await f.application.federatedAgentHost.flush();
  const replay = await f.packet({ ...input, transactionId: 'matrix-retry-transaction-002' });
  await f.application.federatedAgentHost.flush();
  const denied = f.sent.filter(item => item.event.state === 'denied');
  assert.equal(replay.id, first.id);
  assert.equal(denied.length, 2);
  assert.notEqual(denied[0].transactionId, denied[1].transactionId);
  assert.deepEqual(denied.map(item => item.recipientDevice), [peerDevice, peerDevice]);
  assert.equal(f.executed.length, 0);
});

test('same publication on two verified source devices gives independent inbox entries and destinations', async t => {
  const f = await fixture(t);
  const second = { deviceId: 'SECOND', curveKey: 'second-curve', edKey: 'second-ed' };
  const edge = { ...channel, peerDeviceIds: [peerDevice.deviceId, second.deviceId], deviceKeys: { ...channel.deviceKeys, SECOND: second } };
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot([edge]) });
  const card = { agentId: 'agent_remote', publicationId: 'reused-publication-id', publicationVersion: 1,
    avatar: null, capability: 'conversation', availability: 'ready', skills: [] };
  await f.packet({ kind: 'directory', directory: { version: 1, revision: 1, cards: [{ ...card, name: 'First device' }] } });
  await f.packet({ kind: 'directory', directory: { version: 1, revision: 1, cards: [{ ...card, name: 'Second device' }] } }, second);
  const { cards } = await f.command({ action: 'device-view', scope });
  const first = cards.find(item => item.name === 'First device'), other = cards.find(item => item.name === 'Second device');
  assert.notEqual(first.targetKey, other.targetKey);
  const input = { requestId, publicationId: card.publicationId, purpose: 'A private task' };
  const prepare = args => f.command({ action: 'prepare-device-call', scope, input: { ...input, ...args } });
  await assert.rejects(prepare(), { code: 'agent_call_access_changed' });
  assert.deepEqual((await prepare({ targetKey: first.targetKey })).peerDevice, peerDevice);
  await assert.rejects(prepare({ targetKey: other.targetKey }), { code: 'agent_call_access_changed' });
  assert.deepEqual((await prepare({ requestId: 'verified-request-ID-002', targetKey: other.targetKey })).peerDevice, second);
  const entries = await f.command({ action: 'device-conversations' });
  assert.deepEqual(new Map(entries.map(row => [row.name, row.targetKey])), new Map(cards.map(card => [card.name, card.targetKey])));
  const { outgoing } = await f.command({ action: 'device-view', scope });
  assert.deepEqual(outgoing.map(item => item.targetKey), [first.targetKey, other.targetKey]);
  const focused = await f.command({ action: 'device-view', scope, targetKey: other.targetKey });
  assert.deepEqual(focused.cards, [other]);
  assert.deepEqual(focused.outgoing, [outgoing[1]]);
});

test('a withdrawn publication returns a body-free refusal only to the original device', async t => {
  const f = await fixture(t);
  await f.utility.command({ action: 'replace-authority', snapshot: f.snapshot() });
  const card = await f.publish();
  await f.command({ action: 'save-directory', scope, input: { expectedVersion: 1, selections: [] } });
  const outcome = await f.packet({ kind: 'call', requestId, publicationId: card.publicationId, purpose: 'Withdrawn agent task' });
  assert.deepEqual(outcome, { accepted: true });
  const receipt = f.sent.find(item => item.event.state === 'denied');
  assert.deepEqual(receipt?.recipientDevice, peerDevice);
  assert.equal(receipt?.event.result, undefined);
  assert.equal(f.executed.length, 0);
});
