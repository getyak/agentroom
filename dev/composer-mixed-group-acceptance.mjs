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
assert(model && parent, 'Set the model verified for this Codex account and an isolated output directory');
await mkdir(parent, { recursive: true, mode: 0o700 });
const output = await mkdtemp(join(parent, 'mixed-group-'));
const marker = `GROUP_${randomUUID().slice(0, 8)}`;
const errors = [];

const app = await launchDesktopTest(_electron, {
  args: [resolve('apps/desktop')],
  timeout: 60_000,
  env: { ...process.env, AGENTSTUDIO_USER_DATA_DIR: join(output, 'profile'), AGENTSTUDIO_MOCK_KEYCHAIN: '1' },
});
const page = await app.firstWindow();
page.on('pageerror', error => errors.push(error.message));

function api(path, body) {
  return page.evaluate(async ({ path, body }) => {
    const bridge = window.agentStudioPersonal;
    const result = await bridge.request({ path: '/api' + path, method: body ? 'POST' : 'GET', ...(body ? { body } : {}) });
    if (result.status >= 400) throw new Error(`Unexpected workspace status ${result.status} at ${path}`);
    return result.body;
  }, { path, body });
}

try {
  await expect(page.getByTestId('im-app')).toBeVisible();
  await api('/workspace/onboarding', { action: 'complete', name: '验收所有者', clientId: randomUUID() });
  await api('/contacts');
  const human = await api('/contacts', { kind: 'human', name: '验收联系人', handle: 'eval-person', clientId: randomUUID() });
  const agent = await api('/contacts', {
    kind: 'agent', name: '验收 Codex', handle: 'eval-group-codex', clientId: randomUUID(),
    binding: { type: 'local', localAgentId: 'codex' },
    configuration: { modelMode: 'fixed', provider: 'openai', model, thinking: 'low' },
  });
  const thread = await api('/chats', { kind: 'group', title: '混合群输入验收', memberIds: [human.id, agent.id], clientId: randomUUID() });
  await page.evaluate(id => {
    const url = new URL(location.href);
    url.searchParams.set('thread', id);
    history.replaceState(null, '', url);
    location.reload();
  }, thread.id);

  const input = page.getByTestId('im-message-input');
  const text = `@eval-group-codex Reply with exactly ${marker} with no tools. `;
  await input.fill(text);
  await page.getByTestId('im-composer-emoji').click();
  await page.screenshot({ path: join(output, 'mixed-group-picker.png') });
  await page.getByTestId('im-composer-emoji-👍🏽').click();
  await expect(input).toHaveValue(text + '👍🏽');
  await expect(input).toBeFocused();
  await input.press('Enter');
  let state;
  await expect.poll(async () => {
    state = await api('/threads/' + thread.id);
    const status = state.runs.at(-1)?.status;
    if (['unknown', 'failed'].includes(status)) throw new Error(`The real Codex execution ended as ${status}`);
    return status;
  }, { timeout: 150_000 }).toBe('completed');

  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].contactId, agent.id);
  assert.equal(state.runs[0].executionSnapshot?.model, model);
  assert.equal(state.messages.filter(message => message.role === 'user' && message.text === text + '👍🏽').length, 1);
  assert.equal(state.messages.filter(message => message.role === 'assistant' && message.text.trim() === marker).length, 1);
  const reply = page.getByTestId('im-message-content').filter({ hasText: marker }).last();
  await expect(reply).toBeVisible();
  await reply.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, 'mixed-group-reply.png') });
  if (process.env.AGENTROOM_EVAL_REACTIONS === '1') {
    const replyId = state.messages.find(message => message.role === 'assistant' && message.text.trim() === marker).id;
    const toggle = page.getByTestId(`im-react-${replyId}`);
    const chip = emoji => page.getByTestId(`im-reaction-${replyId}-${emoji}`);
    await reply.hover();
    for (const emoji of ['👍', '❤️']) {
      await toggle.click();
      await page.getByTestId(`im-react-choice-${replyId}-${emoji}`).click();
      await expect(chip(emoji)).toHaveAttribute('aria-pressed', 'true');
    }
    await expect(chip('👍')).toHaveCount(0);
    await expect.poll(async () => {
      const current = await api('/threads/' + thread.id);
      return current.messages.find(message => message.id === replyId).reactions.map(reaction => reaction.emoji);
    }).toEqual(['❤️']);
    await page.screenshot({ path: join(output, 'mixed-group-reaction.png') });
    await chip('❤️').click();
    await expect(chip('❤️')).toHaveCount(0);
    await expect.poll(async () => {
      const current = await api('/threads/' + thread.id);
      return current.messages.find(message => message.id === replyId).reactions.length;
    }).toBe(0);
    console.log('Replaced and withdrew the owner reaction to the real Codex reply');
  }
  assert.deepEqual(errors, []);
  await writeFile(join(output, 'mixed-group-receipt.json'), JSON.stringify({
    host: hostname(), model, participants: ['self', 'local-human', 'codex'], runs: 1, replies: 1,
  }, null, 2) + '\n', { mode: 0o600 });
  console.log('Mixed group composer delivered one emoji-bearing message to the addressed real Codex and received one reply');
} finally {
  await app.close();
}
