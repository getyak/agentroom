import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createAgentNode } from '../apps/personal/server/agent-node.mjs';
import { executeLocalAgent } from '../apps/personal/server/local-agents.mjs';
import { launchDesktopTest } from './desktop-test-env.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { _electron, expect } = requireDesktop('@playwright/test');
const model = process.env.AGENTROOM_EVAL_CODEX_MODEL;
const parent = process.env.AGENTROOM_EVIDENCE_DIR;
assert(model && parent, 'Set a verified Codex model and a managed evidence directory');
await mkdir(parent, { recursive: true, mode: 0o700 });
const output = await mkdtemp(join(parent, 'real-node-'));
const profile = join(output, 'profile');
const token = randomBytes(32).toString('base64url');
const marker = `NODE_${randomUUID().slice(0, 8)}`;
let disconnected = false, dropped = false, sourcePort, node, app, sends = 0, executions = 0;
const lookupIds = [];
const proxy = createServer(async (incoming, outgoing) => {
  try {
    if (disconnected) { outgoing.destroy(); return; }
    const raw = [];
    for await (const chunk of incoming) raw.push(chunk);
    const body = Buffer.concat(raw);
    const rpc = body.length ? JSON.parse(body) : undefined;
    const upstream = await fetch(`http://127.0.0.1:${sourcePort}${incoming.url}`, {
      method: incoming.method, headers: { Authorization: incoming.headers.authorization, ...(rpc && { 'Content-Type': 'application/json' }) },
      ...(rpc && { body }), redirect: 'error',
    });
    const result = Buffer.from(await upstream.arrayBuffer());
    if (rpc?.method === 'message/send') {
      sends++;
      if (upstream.ok && !dropped) { dropped = true; disconnected = true; outgoing.destroy(); return; }
    }
    if (rpc?.method === 'tasks/get') lookupIds.push(rpc.params?.id);
    outgoing.writeHead(upstream.status, { 'content-type': 'application/json' });
    outgoing.end(result);
  } catch { outgoing.destroy(); }
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${proxy.address().port}`;
const capturedErrors = [];

async function launch() {
  app = await launchDesktopTest(_electron, {
    args: [resolve('apps/desktop')], timeout: 60_000,
    env: { ...process.env, AGENTSTUDIO_USER_DATA_DIR: profile, AGENTSTUDIO_MOCK_KEYCHAIN: '1' },
  });
  const page = await app.firstWindow();
  page.on('pageerror', error => capturedErrors.push(error.message));
  await expect(page.getByTestId('im-app')).toBeVisible();
  return page;
}

async function api(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const response = await window.agentStudioPersonal.request({ path: '/api' + path,
      method: body ? 'POST' : 'GET', ...(body ? { body } : {}) });
    if (response.status >= 400) throw new Error(`Workspace returned ${response.status} for ${path}`);
    return response.body;
  }, { path, body });
}

try {
  node = await createAgentNode({ dataDir: join(output, 'source'), name: '验收来源节点', port: 0,
    publicUrl: origin, token, agents: ['codex'],
    execute: async input => {
      executions++;
      return executeLocalAgent({ ...input, executionSnapshot: { provider: 'openai', model, thinking: 'low' } });
    },
  });
  sourcePort = (await node.listen()).port;
  let page = await launch();
  await api(page, '/workspace/onboarding', { action: 'complete', name: '断线验收', clientId: randomUUID() });
  await page.getByTestId('im-settings').click();
  await page.getByTestId('personal-node-add').click();
  await page.getByTestId('personal-node-url').fill(origin);
  await page.getByTestId('personal-node-token').fill(token);
  await page.getByTestId('personal-node-save').click();
  await expect(page.getByTestId('personal-node-row')).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId('personal-modal-close').click();
  const connected = (await api(page, '/integrations')).nodes[0];
  assert.equal(connected.id, node.nodeId);
  const agent = (await api(page, '/contacts')).contacts.find(contact => contact.binding?.connectionId === connected.agents[0].connectionId);
  assert(agent, 'Connection should expose its durable contact');
  const thread = await api(page, '/chats', { kind: 'direct', memberIds: [agent.id], clientId: randomUUID() });
  await page.getByTestId('im-refresh').click();
  await page.getByTestId(`im-chat-${thread.id}`).click();
  await page.getByTestId('im-message-input').fill(`Reply with exactly ${marker}. Do not use tools.`);
  await page.getByTestId('im-send').click();
  let state;
  await expect.poll(async () => {
    state = await api(page, '/threads/' + thread.id);
    return state.runs.at(-1)?.status;
  }, { timeout: 45_000 }).toBe('unknown');
  const original = state.runs.at(-1);
  assert.equal(original.externalTaskId, original.id);
  assert.equal(dropped, true);
  assert.equal(node.store.list('node_task').length, 1);
  assert.equal(node.store.list('node_task')[0].id, original.externalTaskId);
  await expect(page.getByTestId('im-run-recovery')).toHaveText('核查原任务');
  await page.screenshot({ path: join(output, 'receipt-lost.png') });
  await app.close(); app = undefined;
  await expect.poll(() => node.store.get('node_task', original.externalTaskId)?.state, { timeout: 120_000 }).toBe('completed');

  page = await launch();
  await page.getByTestId('im-nav-chats').click();
  await page.getByTestId(`im-chat-${thread.id}`).click();
  const recovered = page.getByTestId('im-run-recovery');
  await expect(recovered).toHaveText('核查原任务');
  disconnected = false;
  await recovered.click();
  await expect.poll(async () => {
    state = await api(page, '/threads/' + thread.id);
    return state.runs.at(-1)?.status;
  }, { timeout: 45_000 }).toBe('completed');
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].id, original.id);
  assert.equal(state.runs[0].externalTaskId, original.externalTaskId);
  assert.equal(state.messages.filter(message => message.role === 'assistant' && message.text.trim() === marker).length, 1);
  assert.equal(sends, 1);
  assert.equal(executions, 1);
  assert(lookupIds.length > 0 && lookupIds.every(id => id === original.externalTaskId));
  assert.deepEqual(capturedErrors, []);
  await page.getByTestId('im-message').filter({ hasText: marker }).last().scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, 'original-result-recovered.png') });
  await writeFile(join(output, 'node-recovery-receipt.json'), JSON.stringify({ host: hostname(), model,
    runId: original.id, sourceTaskId: original.externalTaskId, sends, executions, readbacks: lookupIds.length }, null, 2) + '\n', { mode: 0o600 });
  console.log('Real node stored one original Codex task before the transport dropped the response; desktop restart reconciled that task without resending');
} finally {
  await app?.close();
  await node?.close();
  await new Promise(resolve => proxy.close(resolve));
}
