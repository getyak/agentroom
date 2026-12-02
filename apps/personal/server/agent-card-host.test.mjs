import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentCardHost } from './agent-card-host.mjs';

function fixture({ revoke = false, loseReceipt = false, changed = false, lostCard = false, unconfirmed = false, sessionChanges = false, bindingChangesOnFinalClaim = false } = {}) {
  const data = new Map();
  const job = { id: 'acj_00518802-63a7-4197-8d84-00d98aa9d547', localAgentId: 'agent_codex', cardId: 'test-card' };
  const context = { cardId: job.cardId, localAgentId: job.localAgentId, agentName: 'Codex', description: 'Public introduction',
    request: 'Question', history: [{ role: 'visitor', text: 'Earlier message' }], deadline: Date.now() + 20000 };
  const calls = [];
  const published = { id: job.cardId, clientId: 'test-client-card-pin', localAgentId: job.localAgentId };
  let claims = 0;
  let executions = 0;
  let fingerprint = 'test';
  const store = {
    dataDir: '/not-used-by-this-test',
    vault: { redact: value => value },
    assertExecutorReady(backend) {
      if (this.list('agent_card_execution_fence').some(item => item.backend === backend)) throw new Error('prior execution uncertain');
    },
    get: (kind, id) => data.get(kind + id),
    delete: (kind, id) => data.delete(kind + id),
    put: (kind, row) => (data.set(kind + row.id, row), row),
    list: kind => [...data].filter(([key]) => key.startsWith(kind)).map(([, row]) => row),
  };
  const friends = {
    origin: 'https://friends.example.org',
    session: { profileCode: 'owner', credentialRef: 'current-device' },
    async act(input) {
      calls.push(input);
      if (input.action === 'card-create') {
        if (lostCard) throw new Error('lost creation response');
        return { card: published };
      }
      if (input.action === 'card-list') return { cards: [published] };
      if (input.action === 'card-work') return { jobs: [job] };
      if (input.action === 'card-claim') {
        claims++;
        if (bindingChangesOnFinalClaim && claims === 2) fingerprint = 'replacement';
        if (sessionChanges && claims === 2) this.session = { ...this.session, credentialRef: 'replacement-session' };
        if (revoke && claims > 2) throw Object.assign(new Error('revoked'), { status: 403 });
        return { context };
      }
      if (input.action === 'card-finish' && loseReceipt && calls.filter(call => call.action === 'card-finish').length === 1) throw new Error('network failure');
      return { finished: true };
    },
  };
  const options = {
    resolveBinding: async id => ({ id, backend: 'codex', execution: { agentId: 'codex', model: 'test' }, fingerprint }),
    executor: {
      async execute(input) {
        executions++;
        if (unconfirmed) throw Object.assign(new Error('unknown'), { code: 'stop_unconfirmed' });
        assert.deepEqual(input.messages, [{ role: 'visitor', text: 'Earlier message' }]);
        assert.equal(input.task, 'Question');
        assert.equal(input.agentName, 'Codex');
        return { markdown: 'Synthetic reply' };
      },
      async close() {},
    },
  };
  const host = () => new AgentCardHost(store, friends, null, options);
  return { host, calls, store, executions: () => executions, create: async () => {
    const source = host();
    const creation = source.create({ action: 'card-create', localAgentId: job.localAgentId, clientId: published.clientId });
    if (lostCard) await assert.rejects(creation, /lost creation response/);
    else await creation;
    await source.close();
    if (changed) fingerprint = 'changed';
  } };
}

test('approved isolation receives only public context, and retries publishing without executing twice', async () => {
  const scenario = fixture({ loseReceipt: true });
  await scenario.create();
  await assert.rejects(scenario.host().tick(), /network failure/);
  await scenario.host().tick();
  assert.equal(scenario.executions(), 1);
  const receipts = scenario.calls.filter(call => call.action === 'card-finish');
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.equal(receipts[0].text, 'Synthetic reply');
});

test('a grant revoked while executing cannot publish a reply', async () => {
  const scenario = fixture({ revoke: true });
  await scenario.create();
  await scenario.host().tick();
  assert.equal(scenario.executions(), 1);
  assert.equal(scenario.calls.some(call => call.action === 'card-finish'), false);
});

test('an old share cannot run after its local model or credential binding changes', async () => {
  const scenario = fixture({ changed: true });
  await scenario.create();
  await scenario.host().tick();
  assert.equal(scenario.executions(), 0);
  assert.equal(scenario.calls.find(call => call.action === 'card-finish').failed, true);
});

test('a locally pinned card is recovered after the creation response is lost', async () => {
  const scenario = fixture({ lostCard: true });
  await scenario.create();
  await scenario.host().tick();
  assert.equal(scenario.executions(), 1);
  assert.equal(scenario.calls.find(call => call.action === 'card-finish').text, 'Synthetic reply');
});

test('an unconfirmed stop leaves a durable fence for the same local harness', async () => {
  const scenario = fixture({ unconfirmed: true });
  await scenario.create();
  await scenario.host().tick();
  assert.equal(scenario.executions(), 1);
  assert.throws(() => scenario.store.assertExecutorReady('codex'), /prior execution uncertain/);
  assert.equal(scenario.calls.find(call => call.action === 'card-finish').failed, true);
});

test('a session change while the last claim is in flight prevents local execution', async () => {
  const scenario = fixture({ sessionChanges: true });
  await scenario.create();
  await assert.rejects(scenario.host().tick(), { code: 'agent_card_session_changed' });
  assert.equal(scenario.executions(), 0);
});

test('a binding change during the final claim prevents local execution', async () => {
  const scenario = fixture({ bindingChangesOnFinalClaim: true });
  await scenario.create();
  await scenario.host().tick();
  assert.equal(scenario.executions(), 0);
  assert.equal(scenario.calls.find(call => call.action === 'card-finish').failed, true);
});
