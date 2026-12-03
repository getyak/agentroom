import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FederatedAgentHost } from './federated-agent-host.mjs';
import { createPersonalServer } from './index.mjs';
import { PersonalWorker } from './runtime.mjs';
import { APIError, PersonalStore } from './store.mjs';

const caller = { mxid: '@reader:alpha.test', identityKey: 'reader-cross-signing-key' };
const other = { mxid: '@second:alpha.test', identityKey: 'second-cross-signing-key' };
const ownerMxid = '@owner:beta.test';
const day = 86_400_000;

async function fixture(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agentroom-federated-host-'));
  let time = Date.now();
  let store, worker, host;
  const steps = [];
  const receipts = [];
  const access = { ownerMxid, agentId: 'agent-a', publicationVersion: 1, bindingId: 'bound-a', bindingVersion: 1,
    membershipGeneration: 'member-first', channelGeneration: 'accepted-first', capability: 'conversation', verifiedContact: true, costUnits: 1 };
  const open = () => {
    store = new PersonalStore(dir);
    store.recover();
    store.put('contact', { id: 'agent-a', name: 'Owner-private display', kind: 'agent', instructions: 'OWNER-PRIVATE-PERSONA',
      binding: { type: 'local', localAgentId: 'codex' }, configuration: {} });
    store.put('memory', { id: 'private-memory', text: 'OWNER-PRIVATE-MEMORY' });
    worker = new PersonalWorker(store, {}, () => {});
    host = new FederatedAgentHost(store, worker, {
      clock: () => time,
      resolveAccess: input => overrides.resolveAccess ? overrides.resolveAccess(input, access) : access.membershipGeneration ? access : null,
      execute: async input => {
        steps.push(input.context);
        return overrides.execute ? overrides.execute(input) : { markdown: `normalized output ${steps.length}` };
      },
      publish: async payload => {
        receipts.push(payload);
        return overrides.publish?.(payload);
      },
    });
    worker.options.federatedAgentHost = host;
  };
  open();
  const shut = async () => { await worker.close(); await host.close(); store.close(); };
  t.after(async () => { await shut(); await rm(dir, { recursive: true, force: true }); });
  return {
    steps, receipts, access,
    get store() { return store; }, get worker() { return worker; }, get host() { return host; },
    async reopen() { await shut(); open(); },
    advance(ms) { time += ms; },
    receive(requestId = 'request-1', purpose = 'First prompt', identity = caller, changes = {}) {
      return host.receive(identity, { version: 1, requestId, publicationId: 'publication-a', roomId: '!source:beta.test',
        channelRoomId: '!private:beta.test', purpose, inputRefs: [], ...changes }, { eventRoomId: '!private:beta.test', eventTimestamp: time });
    },
    allow(record, options = {}) {
      return host.decide(record.id, { ownerMxid, version: record.version, action: 'allow', ...options });
    },
    async settle() { await worker.promise; await host.flush(); },
  };
}

test('verified source admission and restart redelivery queue and execute once', async t => {
  const f = await fixture(t);
  const pending = f.receive();
  assert.equal(pending.state, 'pending');
  assert.deepEqual(f.store.list('thread'), []);
  assert.throws(() => f.receive('wrong-channel', 'Prompt', caller, { channelRoomId: '!other:beta.test' }), { code: 'agent_call_access_changed' });
  assert.throws(() => f.host.decide(pending.id, { ownerMxid: '@not-owner:beta.test', version: pending.version, action: 'allow' }), { code: 'agent_call_access_changed' });
  f.allow(pending);
  await f.settle();
  assert.equal(f.steps.length, 1);
  assert.equal(f.store.list('thread')[0].runs.length, 1);
  assert.ok(f.receipts.some(payload => payload.event.state === 'allowed'));
  const result = f.receipts.find(payload => payload.event.state === 'succeeded');
  assert.equal(result.recipientMxid, caller.mxid);
  assert.equal(result.recipientIdentityKey, caller.identityKey);
  assert.equal(result.event.result, 'normalized output 1');
  assert.deepEqual(Object.keys(result.event).sort(), ['publicationId', 'requestId', 'requestVersion', 'result', 'state', 'version']);
  await f.reopen();
  assert.equal(f.receive().state, 'succeeded');
  await f.settle();
  assert.equal(f.steps.length, 1);
  assert.equal(f.store.list('thread')[0].runs.length, 1);
});

test('a reply that filters to empty publishes a body-free failure', async t => {
  const f = await fixture(t, { execute: async () => ({ markdown: '\u0001' }) });
  f.allow(f.receive('empty-result'));
  await f.settle();
  await f.host.flush();

  assert.equal(f.receipts.some(({ event }) => event.state === 'succeeded'), false);
  const failure = f.receipts.find(({ event }) => event.state === 'failed');
  assert.ok(failure);
  assert.equal(failure.event.result, undefined);
});

test('a denied request produces a minimal status without an accepted run', async t => {
  const f = await fixture(t);
  const pending = f.receive('denied-1');
  f.host.decide(pending.id, { ownerMxid, version: pending.version, action: 'deny' });
  await f.settle();
  assert.deepEqual(f.steps, []);
  assert.deepEqual(f.store.list('thread'), []);
  const denial = f.receipts.find(payload => payload.event.state === 'denied');
  assert.ok(denial);
  assert.equal(denial.event.result, undefined);
});

test('the worker keeps transcript context inside one peer and membership generation', async t => {
  const f = await fixture(t);
  const first = f.receive('scope-1', 'PEER ONE CONTEXT');
  f.allow(first, { duration: 'week', maxUses: 5, maxConcurrent: 1, maxCostUnits: 5 });
  await f.settle();
  f.receive('scope-2', 'Same peer follow-up');
  await f.settle();
  assert.deepEqual(f.steps[1].messages.map(item => item.text), ['PEER ONE CONTEXT', 'normalized output 1']);
  f.allow(f.receive('other-peer', 'Independent question', other));
  await f.settle();
  f.access.membershipGeneration = 'member-second';
  f.allow(f.receive('new-membership', 'Question after rejoin'));
  await f.settle();
  assert.deepEqual(f.steps[2].messages, []);
  assert.deepEqual(f.steps[3].messages, []);
  assert.equal(f.store.list('thread').length, 3);
  assert.doesNotMatch(JSON.stringify(f.steps), /OWNER-PRIVATE|Owner-private display/);
  assert.deepEqual(f.store.list('conversation_session'), []);
});

test('revocation cancels and blocks active tool reads and undelivered results', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await fixture(t, { execute: async input => {
    started.resolve(input);
    await release.promise;
    return { markdown: 'SHOULD STAY PRIVATE' };
  } });
  const approved = f.allow(f.receive(), { duration: 'day', maxUses: 2, maxConcurrent: 1, maxCostUnits: 2 });
  const execution = await started.promise;
  const grant = f.host.permissions.getGrant(approved.grantId);
  f.host.revoke(grant.id, { ownerMxid, version: grant.version });
  assert.equal(execution.signal.aborted, true);
  assert.throws(execution.beforeTool, { code: 'agent_call_revoked' });
  release.resolve();
  await f.settle();
  assert.ok(f.receipts.some(payload => payload.event.state === 'revoked'));
  assert.doesNotMatch(JSON.stringify(f.receipts), /SHOULD STAY PRIVATE/);
  assert.equal(f.receive('after-revoke').state, 'pending');
});

test('outbox retries the same transaction after restart and suppresses an expired result', async t => {
  let online = false;
  const f = await fixture(t, { publish: () => { if (!online) throw new Error('loopback transport offline'); } });
  const approved = f.allow(f.receive(), { duration: 'day', maxUses: 2, maxConcurrent: 1, maxCostUnits: 2 });
  await f.settle();
  const failed = f.receipts[0];
  assert.ok(failed);
  assert.equal(f.host.permissions.getRequest(approved.id).state, 'succeeded');
  await f.reopen();
  f.advance(day);
  online = true;
  await f.host.flush();
  assert.ok(f.receipts.filter(payload => payload.transactionId === failed.transactionId).length >= 2);
  assert.ok(!f.receipts.some(payload => payload.event.result));
  assert.ok(f.receipts.some(payload => payload.event.state === 'expired'));
  assert.equal(f.steps.length, 1);
});

test('a queued call waits for an uncertain membership snapshot before dispatch', async t => {
  let paused = false;
  const f = await fixture(t, { resolveAccess: (_input, access) => {
    if (paused) throw new APIError(503, 'agent_call_authority_paused', 'membership history gap');
    return access;
  } });
  f.allow(f.receive());
  paused = true;
  await f.settle();
  assert.equal(f.store.list('thread')[0].runs[0].status, 'queued');
  assert.equal(f.steps.length, 0);
  paused = false;
  f.host.authorityChanged();
  await f.settle();
  assert.equal(f.steps.length, 1);
});

test('a recovered source attempt preserves the original unknown outcome without dispatching', async t => {
  const f = await fixture(t);
  const approved = f.allow(f.receive());
  const persisted = f.store.list('thread')[0];
  const runId = persisted.runs[0].id;
  const callId = persisted.runs[0].federatedCallId;
  f.store.put('federated_call_attempt', { id: callId, threadId: persisted.id, runId, processId: process.pid });
  f.store.updateThread(persisted.id, thread => { thread.runs[0].status = 'running'; });
  await f.reopen();
  f.host.authorityChanged();
  await f.settle();
  assert.equal(f.host.permissions.getRequest(approved.id).state, 'unknown');
  assert.equal(f.receive().state, 'unknown');
  assert.equal(f.store.require('thread', persisted.id).runs[0].stopUnconfirmed, true);
  assert.equal(f.store.list('thread')[0].runs.length, 1);
  assert.equal(f.steps.length, 0);
  const pending = f.host.permissions.getRequest(approved.id);
  await assert.rejects(f.host.reconcile(pending.id, { ownerMxid, version: pending.version }), { code: 'agent_call_stop_unconfirmed' });
  const otherCall = f.allow(f.receive('after-detached-attempt', 'Independent prompt', other));
  await f.settle();
  assert.equal(f.host.permissions.getRequest(otherCall.id).state, 'failed');
  assert.equal(f.steps.length, 0);

  const root = join(f.store.dataDir, 'federated-call-work');
  const protectedHome = join(root, callId, 'guest-home-active');
  const staleHome = join(root, 'callrun_unrelated', 'guest-home-stale');
  await Promise.all([mkdir(protectedHome, { recursive: true }), mkdir(staleHome, { recursive: true })]);
  const background = new FederatedAgentHost(f.store, f.worker, { resolveAccess: () => null });
  await background.close();
  await access(protectedHome);
  await assert.rejects(access(staleHome), { code: 'ENOENT' });
});

test('a crash before any dispatch attempt restores the original queue entry exactly once', async t => {
  const f = await fixture(t);
  const approved = f.allow(f.receive());
  const persisted = f.store.list('thread')[0];
  f.store.updateThread(persisted.id, thread => { thread.runs[0].status = 'running'; });
  await f.reopen();
  assert.equal(f.store.require('thread', persisted.id).runs[0].status, 'queued');
  f.host.authorityChanged();
  await f.settle();
  assert.equal(f.host.permissions.getRequest(approved.id).state, 'succeeded');
  assert.equal(f.store.require('thread', persisted.id).runs.length, 1);
  assert.equal(f.steps.length, 1);
});

test('a recovered job misses its request deadline before dispatch even under a reusable grant', async t => {
  let paused = false;
  const f = await fixture(t, { resolveAccess: (_input, access) => {
    if (paused) throw new APIError(503, 'agent_call_authority_paused', 'source offline');
    return access;
  } });
  const approved = f.allow(f.receive('queued-before-outage'), { duration: 'week', maxUses: 4, maxConcurrent: 1, maxCostUnits: 4 });
  paused = true;
  await f.settle();
  assert.equal(f.store.list('thread')[0].runs[0].status, 'queued');
  await f.reopen();
  f.advance(day + 1);
  f.host.authorityChanged();
  await f.settle();
  paused = false;
  f.host.authorityChanged();
  await f.settle();
  assert.equal(f.host.permissions.getRequest(approved.id).state, 'expired');
  assert.deepEqual(f.store.list('federated_call_attempt'), []);
  assert.equal(f.steps.length, 0);
  assert.ok(f.receipts.some(payload => payload.event.state === 'expired' && !Object.hasOwn(payload.event, 'result')));

  const next = f.receive('fresh-after-recovery');
  await f.settle();
  assert.equal(next.grantId, approved.grantId);
  assert.equal(f.host.permissions.getRequest(next.id).state, 'succeeded');
  assert.equal(f.steps.length, 1);
});

test('the dispatch deadline does not interrupt an attempted run with an active grant', async t => {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const f = await fixture(t, { execute: () => {
    started.resolve();
    return response.promise;
  } });
  try {
    const approved = f.allow(f.receive(), { duration: 'week', maxUses: 4, maxConcurrent: 1, maxCostUnits: 4 });
    await started.promise;
    assert.equal(f.store.list('federated_call_attempt').length, 1);
    f.advance(day + 1);
    f.host.authorityChanged();
    response.resolve({ markdown: 'Completed after the dispatch deadline' });
    await f.settle();
    assert.equal(f.host.permissions.getRequest(approved.id).state, 'succeeded');
    assert.equal(f.steps.length, 1);
  } finally {
    response.resolve({ markdown: 'Completed' });
  }
});

test('a pending request expired by an owner status read recovers its receipt after reconnect', async t => {
  let online = true;
  const f = await fixture(t, { publish: () => {
    if (!online) throw new Error('transport offline');
  } });
  const pending = f.receive();
  await f.settle();
  online = false;
  f.advance(day + 1);
  const expired = f.host.permissions.getRequest(pending.id);
  assert.equal(expired.state, 'expired');
  assert.equal(f.store.list('federated_call_receipt').length, 1);
  f.host.authorityChanged();
  await f.settle();
  assert.equal(f.store.list('federated_call_receipt').find(row => row.state === 'expired').delivery, 'queued');
  online = true;
  f.host.authorityChanged();
  await f.settle();
  const expirationReceipts = f.store.list('federated_call_receipt').filter(row => row.state === 'expired');
  assert.equal(expirationReceipts.length, 1);
  assert.equal(expirationReceipts[0].createdAt, Date.parse(expired.updatedAt));
  assert.equal(expirationReceipts[0].delivery, 'sent');
  assert.ok(f.receipts.some(payload => payload.event.state === 'expired' && !Object.hasOwn(payload.event, 'result')));
});

test('owner acknowledgment releases an unknown run only after the original recorded PID is absent', async t => {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(child, 'close');
  const f = await fixture(t);
  const approved = f.allow(f.receive());
  const persisted = f.store.list('thread')[0];
  const run = persisted.runs[0];
  f.store.put('federated_call_attempt', { id: run.federatedCallId, threadId: persisted.id, runId: run.id, processId: child.pid });
  f.store.updateThread(persisted.id, thread => { thread.runs[0].status = 'running'; });
  await f.reopen();
  f.host.authorityChanged();
  const unknown = f.host.permissions.getRequest(approved.id);
  await assert.rejects(f.host.reconcile(unknown.id, { ownerMxid: caller.mxid, version: unknown.version }), { code: 'agent_call_access_changed' });
  const reconciled = await f.host.reconcile(unknown.id, { ownerMxid, version: unknown.version });
  assert.equal(reconciled.state, 'failed');
  assert.equal(f.store.require('thread', persisted.id).runs[0].executionUnverified, true);
  assert.deepEqual(f.host.permissions.getGrant(approved.grantId).activeRunIds, []);
  assert.equal(f.receive().state, 'failed');
  assert.equal(f.steps.length, 0);
});

test('the worker preserves an unconfirmed provider stop instead of freeing its run', async t => {
  const f = await fixture(t, { execute: async () => { throw Object.assign(new Error('no confirmed process exit'), { code: 'stop_unconfirmed' }); } });
  const approved = f.allow(f.receive());
  await f.settle();
  const run = f.store.list('thread')[0].runs[0];
  assert.equal(run.status, 'unknown');
  assert.equal(run.stopUnconfirmed, true);
  const request = f.host.permissions.getRequest(approved.id);
  assert.equal(request.state, 'unknown');
  assert.deepEqual(f.host.permissions.getGrant(approved.grantId).activeRunIds, [request.runId]);
});

test('the personal server registers this authority without exposing it in ordinary message routes', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agentroom-federated-server-'));
  const succeeded = Promise.withResolvers();
  const app = await createPersonalServer({ dataDir: dir, port: 0, assistantManager: false, codexCommand: '/missing-codex',
    discoverLocalAgents: async () => ({ agents: [] }), federatedAgentCalls: {
      resolveAccess: () => ({ ownerMxid, agentId: 'agent-a', publicationVersion: 1, bindingId: 'bound-a', bindingVersion: 1,
        membershipGeneration: 'member-first', channelGeneration: 'accepted-first', capability: 'conversation', verifiedContact: true, costUnits: 1 }),
      execute: async () => ({ markdown: 'from the isolated queue' }),
      publish: async ({ event }) => { if (event.state === 'succeeded') succeeded.resolve(); },
    } });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  app.store.put('contact', { id: 'agent-a', name: 'Agent A', kind: 'agent', binding: { type: 'local', localAgentId: 'codex' } });
  const room = '!private:beta.test';
  const record = app.federatedAgentHost.receive(caller, { version: 1, requestId: 'known', publicationId: 'publication-a', roomId: room,
    channelRoomId: room, purpose: 'A verified call', inputRefs: [] }, { eventRoomId: room, eventTimestamp: Date.now() });
  app.federatedAgentHost.decide(record.id, { ownerMxid, version: record.version, action: 'allow' });
  await succeeded.promise;
  assert.equal(app.federatedAgentHost.permissions.getRequest(record.id).state, 'succeeded');
  const { port } = await app.listen();
  const thread = app.store.list('thread').find(item => item.federatedAgentScope);
  for (const action of ['messages', 'retry']) {
    const response = await fetch(`http://127.0.0.1:${port}/api/threads/${thread.id}/${action}`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId: 'untrusted-request', text: 'escape route' }) });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'federated_call_thread');
  }
  assert.equal(app.store.require('thread', thread.id).runs.length, 1);
});
