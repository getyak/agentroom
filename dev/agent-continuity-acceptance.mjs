import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { launchDesktopTest } from './desktop-test-env.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { _electron, expect } = requireDesktop('@playwright/test');
const model = process.env.AGENTROOM_EVAL_CODEX_MODEL;
const parent = process.env.AGENTROOM_EVIDENCE_DIR;
assert(model && parent, 'Set a verified Codex model and a managed evidence directory');
await mkdir(parent, { recursive: true, mode: 0o700 });
const output = await mkdtemp(join(parent, 'agent-continuity-'));
const profile = join(output, 'profile');
const initial = `COLD_${randomUUID().slice(0, 8)}`;
const corrected = `FINAL_${randomUUID().slice(0, 8)}`;
const errors = [], receipts = [];

async function launch() {
  const app = await launchDesktopTest(_electron, {
    args: [resolve('apps/desktop')],
    timeout: 60_000,
    env: { ...process.env, AGENTSTUDIO_USER_DATA_DIR: profile, AGENTSTUDIO_MOCK_KEYCHAIN: '1' },
  });
  const page = await app.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByTestId('im-app')).toBeVisible();
  return { app, page };
}

async function api(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const result = await window.agentStudioPersonal.request({ path: '/api' + path,
      method: body ? 'POST' : 'GET', ...(body ? { body } : {}) });
    if (result.status >= 400) throw new Error(`Workspace returned ${result.status} for ${path}`);
    return result.body;
  }, { path, body });
}

async function openChat(page, id) {
  await page.getByTestId('im-nav-chats').click();
  await page.getByTestId(`im-chat-${id}`).click();
  await expect(page.getByTestId('im-message-input')).toBeVisible();
}

async function speak(page, thread, agent, text, answer, step) {
  const before = await api(page, '/threads/' + thread.id);
  const input = page.getByTestId('im-message-input');
  await input.fill(text);
  await input.press('Enter');
  let state, run;
  await expect.poll(async () => {
    state = await api(page, '/threads/' + thread.id);
    if (state.runs.length === before.runs.length) return 'missing';
    assert.equal(state.runs.length, before.runs.length + 1);
    run = state.runs.at(-1);
    if (['unknown', 'failed', 'canceled'].includes(run.status)) throw new Error(`Run ended as ${run.status}`);
    return run.status;
  }, { timeout: 120_000 }).toBe('completed');
  assert.equal(run.contactId, agent.id);
  assert.equal(run.executionSnapshot?.model, model);
  const replies = state.messages.filter(message => message.role === 'assistant' && message.runId === run.id);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text.trim(), answer);
  assert.equal(state.messages.find(message => message.id === run.messageId)?.text, text);
  const row = page.getByTestId('im-message').filter({ hasText: answer }).last();
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, `${step}.png`) });
  receipts.push({ step, threadId: thread.id, contactId: agent.id, runId: run.id, replyCount: replies.length });
}

let session = await launch();
try {
  await api(session.page, '/workspace/onboarding', { action: 'complete', name: '冷启动验收', clientId: randomUUID() });
  await api(session.page, '/contacts');
  const create = name => api(session.page, '/contacts', { kind: 'agent', name,
    handle: `cold-${randomUUID().slice(0, 8)}`, clientId: randomUUID(),
    binding: { type: 'local', localAgentId: 'codex' },
    configuration: { modelMode: 'fixed', provider: 'openai', model, thinking: 'low' },
  });
  const agent = await create('延续验收 Agent'), other = await create('独立验收 Agent');
  const open = person => api(session.page, '/chats', { kind: 'direct', memberIds: [person.id], clientId: randomUUID() });
  const original = await open(agent), unrelated = await open(other);
  await session.page.getByTestId('im-refresh').click();
  await openChat(session.page, original.id);
  await speak(session.page, original, agent, `Remember that the current dispatch key is ${initial}. Reply with exactly ACK1.`, 'ACK1', 'first-fact');
  await speak(session.page, original, agent, `Correction: the current dispatch key is now ${corrected}. Replace the previous one. Reply with exactly ACK2.`, 'ACK2', 'corrected-fact');

  await session.app.close();
  session = await launch();
  await openChat(session.page, original.id);
  await expect(session.page.getByTestId('im-message').filter({ hasText: 'ACK2' }).last()).toBeVisible();
  await session.page.screenshot({ path: join(output, 'reopened-existing-chat.png') });
  const query = 'Return only our current dispatch key from this conversation. If it was never shared in this conversation, return exactly UNKNOWN.';
  await speak(session.page, original, agent, query, corrected, 'cold-follow-up');
  await expect(session.page.getByTestId('im-header-status')).not.toContainText('正在处理');
  await session.page.getByTestId('im-results').click();
  const originalRun = session.page.getByTestId('im-execution-record').last();
  await originalRun.getByTestId('im-execution-toggle').click();
  await expect(originalRun.getByTestId('im-context-dispatch')).toContainText('完成回执与回复已保存');
  await originalRun.scrollIntoViewIfNeeded();
  await session.page.screenshot({ path: join(output, 'cold-context-evidence.png') });
  await session.page.getByTestId('personal-modal-close').click();
  await openChat(session.page, unrelated.id);
  await speak(session.page, unrelated, other, query, 'UNKNOWN', 'isolated-chat');
  await expect(session.page.getByTestId('im-header-status')).not.toContainText('正在处理');
  assert.deepEqual(errors, []);
  await writeFile(join(output, 'continuity-receipt.json'), JSON.stringify({ host: hostname(), model, receipts }, null, 2) + '\n', { mode: 0o600 });
  console.log('Real Codex retained the corrected fact after desktop restart and kept it out of an unrelated Agent chat');
} finally {
  await session.app.close();
}
