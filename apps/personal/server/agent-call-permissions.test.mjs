import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentCallPermissions } from './agent-call-permissions.mjs';
import { PersonalStore } from './store.mjs';

const caller = { mxid: '@reader:alpha.test', identityKey: 'cross-signing-key' };
const day = 86_400_000;
const request = {
  version: 1, requestId: 'reader-request-1', publicationId: 'pub-a', roomId: '!source:beta.test',
  channelRoomId: '!private:beta.test', purpose: '整理京都雨天路线',
  inputRefs: [{ roomId: '!source:beta.test', eventId: '$rainy-day' }],
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agentroom-call-permissions-'));
  let store;
  let ledger;
  let time = Date.parse('2026-11-29T08:00:00Z');
  const access = {
    ownerMxid: '@owner:beta.test', agentId: 'agent-a', publicationVersion: 1, bindingId: 'binding-a',
    bindingVersion: 1, membershipGeneration: 'group-join-1', channelGeneration: 'accepted-1',
    capability: 'conversation', verifiedContact: true, costUnits: 2,
  };
  const connect = () => {
    store = new PersonalStore(dir);
    ledger = new AgentCallPermissions(store, {
      clock: () => time,
      resolveAccess: ({ caller: identity, request }) => access.membershipGeneration && identity.identityKey === caller.identityKey
        && request.publicationId !== access.closedPublication ? access : null,
    });
  };
  connect();
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    access,
    get store() { return store; },
    get ledger() { return ledger; },
    openAgain() { store.close(); connect(); },
    advance(ms) { time += ms; },
    receive(requestId = request.requestId, changes = {}, identity = caller, eventTimestamp = time) {
      return ledger.receive(identity, { ...request, requestId, ...changes }, { eventTimestamp });
    },
    allow(record, duration = 'once', limits = {}) {
      return ledger.decide(record.id, { version: record.version, action: 'allow', duration, ...limits });
    },
  };
}

test('one approval claims one run across replay and reopening the source workspace', async t => {
  const f = await fixture(t);
  const pending = f.receive();
  assert.equal(pending.state, 'pending');
  assert.equal(pending.version, 1);
  const allowed = f.allow(pending);
  assert.equal(allowed.state, 'allowed');
  assert.equal(allowed.version, 2);
  assert.throws(() => f.ledger.decide(pending.id, { version: 1, action: 'deny' }), { code: 'version_conflict' });
  const first = f.ledger.begin(pending.id, ({ run }) => f.store.put('test_call_queue', { id: run.id }));
  assert.equal(first.claimed, true);
  assert.equal(first.request.state, 'running');
  assert.equal(first.request.version, 3);
  assert.equal(f.ledger.getGrant(allowed.grantId).usesRemaining, 0);
  assert.equal(f.ledger.getGrant(allowed.grantId).activeRunIds.length, 1);
  f.openAgain();
  assert.equal(f.receive().id, pending.id);
  const retry = f.ledger.begin(pending.id, () => assert.fail('replayed call must never enqueue a second job'));
  assert.equal(retry.claimed, false);
  assert.equal(retry.run.id, first.run.id);
  assert.equal(f.store.list('test_call_queue').length, 1);
  assert.equal(f.receive('reader-request-2').state, 'pending');
  const receipt = f.ledger.finish(pending.id, { runId: first.run.id, state: 'succeeded', externalTaskId: 'original-task' });
  assert.equal(receipt.version, 4);
  assert.equal(f.receive().state, 'succeeded');
  assert.deepEqual(f.ledger.getGrant(allowed.grantId).activeRunIds, []);
});

test('a replay is scoped to the verified sender, and different request content conflicts', async t => {
  const f = await fixture(t);
  const initial = f.receive();
  assert.throws(() => f.receive(request.requestId, { purpose: '换一个用途' }), { code: 'idempotency_conflict' });
  f.access.closedPublication = 'closed-publication';
  assert.throws(() => f.receive(request.requestId, { publicationId: 'closed-publication' }), { code: 'idempotency_conflict' });
  assert.throws(() => f.receive('new-id', { publicationId: 'closed-publication' }), { code: 'agent_call_access_changed' });
  assert.throws(() => f.receive(request.requestId, {}, { ...caller, identityKey: 'reset-key' }), { code: 'agent_call_access_changed' });
  assert.throws(() => f.receive('new-id', { caller }), { code: 'invalid_agent_call' });
  assert.throws(() => f.receive('new-id', { version: 2 }), { code: 'invalid_agent_call' });
  assert.throws(() => f.receive('new-id', { inputRefs: [{ roomId: '!unrelated:beta.test', eventId: '$other' }] }), { code: 'invalid_agent_call' });
  const second = f.receive(request.requestId, {}, { ...caller, mxid: '@other:alpha.test' });
  assert.notEqual(second.id, initial.id);
  assert.equal(second.scope.callerMxid, '@other:alpha.test');
});

test('deny survives redelivery and a later fresh request can be approved', async t => {
  const f = await fixture(t);
  const pending = f.receive();
  const denied = f.ledger.decide(pending.id, { version: pending.version, action: 'deny' });
  assert.equal(denied.state, 'denied');
  assert.equal(denied.version, 2);
  assert.equal(denied.grantId, null);
  assert.equal(f.receive().state, 'denied');
  assert.deepEqual(f.ledger.begin(pending.id), { claimed: false, request: denied, run: null });
  assert.equal(f.allow(f.receive('reader-request-2')).state, 'allowed');
});

test('retrying the same owner decision returns the latest state without creating another grant', async t => {
  const f = await fixture(t);
  const pending = f.receive();
  const allowed = f.allow(pending);
  f.openAgain();
  assert.deepEqual(f.allow(pending), allowed);
  const result = f.ledger.begin(pending.id);
  assert.deepEqual(f.allow(pending), result.request);
  assert.equal(f.store.list('agent_call_grant').length, 1);
  assert.throws(() => f.allow(pending, 'day', limits), { code: 'version_conflict' });
});

const limits = { maxUses: 3, maxConcurrent: 1, maxCostUnits: 5 };

for (const [duration, days] of [['day', 1], ['week', 7], ['month', 30]]) {
  test(`${duration} grant authorizes calls up to its expiry`, async t => {
    const f = await fixture(t);
    const allowed = f.allow(f.receive(), duration, limits);
    assert.equal(f.ledger.getGrant(allowed.grantId).expiresAt, new Date(Date.parse('2026-11-29T08:00:00Z') + days * day).toISOString());
    f.advance(days * day - 1);
    assert.equal(f.receive('last-moment').state, 'allowed');
    f.advance(1);
    assert.equal(f.receive('after-expiry').state, 'pending');
    assert.equal(f.ledger.getGrant(allowed.grantId).status, 'expired');
  });
}

test('reusable grants enforce concurrent, use and cost budgets', async t => {
  const f = await fixture(t);
  const initial = f.allow(f.receive(), 'day', limits);
  const queued = f.receive('second-call');
  assert.equal(queued.grantId, initial.grantId);
  const first = f.ledger.begin(initial.id);
  assert.throws(() => f.ledger.begin(queued.id), { code: 'agent_call_concurrency_limit' });
  f.ledger.finish(initial.id, { runId: first.run.id, state: 'failed' });
  const second = f.ledger.begin(queued.id);
  assert.equal(second.claimed, true);
  f.ledger.finish(queued.id, { runId: second.run.id, state: 'succeeded' });
  const grant = f.ledger.getGrant(initial.grantId);
  assert.equal(grant.usesRemaining, 1);
  assert.equal(grant.costUnitsRemaining, 1);
  assert.equal(f.receive('over-cost').state, 'pending');

  const oneUse = f.allow(f.receive('one-max-use'), 'day', { ...limits, maxUses: 1 });
  const only = f.ledger.begin(oneUse.id);
  f.ledger.finish(oneUse.id, { runId: only.run.id, state: 'succeeded' });
  assert.equal(f.ledger.getGrant(oneUse.grantId).status, 'exhausted');
  assert.equal(f.receive('over-uses').state, 'pending');
});

test('long-lived authorization requires an eligible verified contact and resets only its periodic usage', async t => {
  const f = await fixture(t);
  const pending = f.receive();
  f.access.verifiedContact = false;
  assert.throws(() => f.allow(pending, 'long-lived', limits), { code: 'agent_call_long_lived_ineligible' });
  f.access.verifiedContact = true;
  const allowed = f.allow(pending, 'long-lived', { ...limits, maxUses: 1 });
  const run = f.ledger.begin(allowed.id).run;
  f.ledger.finish(allowed.id, { runId: run.id, state: 'succeeded' });
  assert.equal(f.receive('second-call').state, 'pending');
  f.advance(30 * day);
  assert.equal(f.receive('following-period').grantId, allowed.grantId);
  assert.equal(f.ledger.getGrant(allowed.grantId).usesRemaining, 1);
  assert.equal(f.ledger.getGrant(allowed.grantId).expiresAt, null);
});

test('long-lived budget rollover cannot free an unresolved concurrency slot', async t => {
  const f = await fixture(t);
  const allowed = f.allow(f.receive(), 'long-lived', limits);
  const { run } = f.ledger.begin(allowed.id);
  f.ledger.finish(allowed.id, { runId: run.id, state: 'unknown' });
  f.advance(30 * day);
  const next = f.receive('following-period');
  assert.equal(next.state, 'allowed');
  assert.throws(() => f.ledger.begin(next.id), { code: 'agent_call_concurrency_limit' });
});

test('an exhausted reusable grant cannot be replaced while an outstanding run still occupies its scope', async t => {
  const f = await fixture(t);
  const allowed = f.allow(f.receive(), 'day', { ...limits, maxUses: 1 });
  const { run } = f.ledger.begin(allowed.id);
  const next = f.receive('new-budget');
  assert.equal(next.state, 'pending');
  assert.throws(() => f.allow(next, 'day', limits), { code: 'agent_call_concurrency_limit' });
  f.ledger.finish(allowed.id, { runId: run.id, state: 'failed' });
  assert.equal(f.allow(next, 'day', limits).state, 'allowed');
});

test('a transactional enqueue failure rolls back the run, remaining budget and request state', async t => {
  const f = await fixture(t);
  const allowed = f.allow(f.receive());
  assert.throws(() => f.ledger.begin(allowed.id, ({ run }) => {
    f.store.put('test_call_queue', { id: run.id });
    throw new Error('queue write failed');
  }), /queue write failed/);
  assert.equal(f.ledger.getGrant(allowed.grantId).usesRemaining, 1);
  assert.deepEqual(f.store.list('test_call_queue'), []);
  assert.deepEqual(f.ledger.getRequest(allowed.id), allowed);
  assert.equal(f.ledger.begin(allowed.id).claimed, true);
});

test('a claim with unknown effects retains the original task and does not dispatch again', async t => {
  const f = await fixture(t);
  const allowed = f.allow(f.receive(), 'day', limits);
  const { run } = f.ledger.begin(allowed.id);
  f.ledger.finish(allowed.id, { runId: run.id, state: 'unknown', externalTaskId: 'original-task' });
  f.openAgain();
  const retry = f.ledger.begin(allowed.id);
  assert.equal(retry.claimed, false);
  assert.equal(retry.run.externalTaskId, 'original-task');
  assert.throws(() => f.ledger.begin(f.receive('another').id), { code: 'agent_call_concurrency_limit' });
  assert.throws(() => f.ledger.finish(allowed.id, { runId: run.id, state: 'succeeded', externalTaskId: 'other-task' }), { code: 'agent_call_receipt_conflict' });
  assert.equal(f.ledger.finish(allowed.id, { runId: run.id, state: 'succeeded' }).state, 'succeeded');
  assert.equal(f.ledger.begin(f.receive('another').id).claimed, true);
});

test('revocation closes the dispatch and result gates and new calls require approval', async t => {
  const f = await fixture(t);
  const allowed = f.allow(f.receive(), 'week', limits);
  const queued = f.receive('queued-call');
  const grant = f.ledger.getGrant(allowed.grantId);
  const first = f.ledger.begin(allowed.id);
  assert.equal(f.ledger.assertRunAccess(allowed.id).id, first.run.id);
  assert.throws(() => f.ledger.revoke(grant.id, { version: grant.version + 2 }), { code: 'version_conflict' });
  const revoked = f.ledger.revoke(grant.id, { version: grant.version });
  assert.equal(revoked.status, 'revoked');
  assert.deepEqual(revoked.activeRunIds, [first.run.id]);
  assert.deepEqual(f.ledger.revoke(grant.id, { version: grant.version }), revoked);
  assert.throws(() => f.ledger.assertRunAccess(allowed.id), { code: 'agent_call_revoked' });
  assert.equal(f.ledger.begin(queued.id).request.state, 'revoked');
  assert.equal(f.receive('after-revocation').state, 'pending');
  assert.equal(f.ledger.finish(allowed.id, { runId: first.run.id, state: 'succeeded' }).state, 'revoked');
});

for (const [field, newValue] of [['membershipGeneration', 'group-join-2'], ['channelGeneration', 'accepted-2'], ['publicationVersion', 2], ['bindingVersion', 2], ['agentId', 'agent-b'], ['capability', 'read-only']]) {
  test(`a change in ${field} invalidates the previous grant and running authorization`, async t => {
    const f = await fixture(t);
    const first = f.allow(f.receive(), 'week', limits);
    assert.equal(f.ledger.begin(first.id).claimed, true);
    const queued = f.receive('queued-before-change');
    f.access[field] = newValue;
    assert.throws(() => f.ledger.assertRunAccess(first.id), { code: 'agent_call_access_changed' });
    assert.throws(() => f.ledger.begin(queued.id), { code: 'agent_call_access_changed' });
    assert.equal(f.receive('fresh-after-change').state, 'pending');
  });
}

test('elapsed incoming deadlines prevent approval and retain the domain request identity', async t => {
  const f = await fixture(t);
  const fresh = f.receive();
  f.advance(day);
  assert.equal(f.ledger.begin(fresh.id).request.state, 'expired');
  assert.equal(f.receive().state, 'expired');
  const stale = f.receive('late-first-sync', {}, caller, Date.parse('2026-11-29T08:00:00Z'));
  assert.equal(stale.state, 'expired');
  assert.throws(() => f.allow(stale), { code: 'agent_call_not_pending' });
});

test('a stale owner decision commits the expiry without creating a grant', async t => {
  const f = await fixture(t);
  const fresh = f.receive();
  f.advance(day);
  assert.throws(() => f.allow(fresh), { code: 'version_conflict' });
  assert.equal(f.store.require('agent_call_request', fresh.id).state, 'expired');
  assert.deepEqual(f.store.list('agent_call_grant'), []);
});

test('publication checks fail closed for tools and completed results once the permission expires', async t => {
  const f = await fixture(t);
  const allowed = f.allow(f.receive(), 'day', limits);
  const { run } = f.ledger.begin(allowed.id);
  assert.equal(f.ledger.assertRunAccess(allowed.id, 'tool').id, run.id);
  f.ledger.finish(allowed.id, { runId: run.id, state: 'succeeded' });
  assert.equal(f.ledger.assertRunAccess(allowed.id, 'publish').id, run.id);
  f.advance(day);
  assert.throws(() => f.ledger.assertRunAccess(allowed.id, 'publish'), { code: 'agent_call_expired' });
});

test('a claimed one-use request cannot dispatch after its approval deadline', async t => {
  const f = await fixture(t);
  const allowed = f.allow(f.receive());
  const { run } = f.ledger.begin(allowed.id);
  assert.equal(f.ledger.assertRunAccess(allowed.id).id, run.id);
  f.advance(day);
  assert.throws(() => f.ledger.assertRunAccess(allowed.id), { code: 'agent_call_expired' });
});

test('owner history consent is immutable and limited to a direct friend channel', async t => {
  const f = await fixture(t);
  const direct = { roomId: request.channelRoomId, inputRefs: [], ownerReadable: true };
  const shared = f.receive('shared-request', direct);
  assert.equal(shared.request.ownerReadable, true);
  assert.throws(() => f.receive('shared-request', { ...direct, ownerReadable: undefined }), { code: 'idempotency_conflict' });
  const granted = f.allow(shared, 'week', { maxUses: 3, maxConcurrent: 1, maxCostUnits: 6 });
  const followUp = f.receive('shared-followup', direct);
  assert.equal(followUp.grantId, granted.grantId);
  const legacy = f.receive('legacy-request', { roomId: request.channelRoomId, inputRefs: [] });
  assert.equal(legacy.request.ownerReadable, undefined);
  assert.equal(legacy.state, 'pending');
  assert.equal(legacy.grantId, null);
  assert.throws(() => f.receive('legacy-request', direct), { code: 'idempotency_conflict' });
  assert.throws(() => f.receive('foreign-room', { ownerReadable: true }), { code: 'invalid_agent_call' });
  assert.throws(() => f.receive('bad-consent', { ...direct, ownerReadable: false }), { code: 'invalid_agent_call' });
});
