import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FederatedAgentUtility } from './federated-agent-utility.mjs';
import { createPersonalServer } from './index.mjs';

const owner = { ownerMxid: '@owner:beta.test', sourceDeviceId: 'DEVICE-A', sourceGeneration: 'owner-signing-key-a' };
const peerMxid = '@peer:alpha.test';
const roomId = '!verified:beta.test';
const scope = { ownerMxid: owner.ownerMxid, peerMxid, roomId };
const channel = { roomId, peerMxid, state: 'verified', peerIdentityKey: 'peer-signing-key', peerDeviceIds: ['VERIFIED-DEVICE'],
  membershipGeneration: 'peer-join-1', channelGeneration: 'accepted-1' };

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
