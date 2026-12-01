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
const testRouting = process.env.AGENTROOM_EVAL_GROUP_ROUTING === '1';
const routing = [];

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
  const second = testRouting ? await api('/contacts', {
    kind: 'agent', name: '验收复核 Agent', handle: 'eval-group-second', clientId: randomUUID(),
    binding: { type: 'local', localAgentId: 'codex' },
    configuration: { modelMode: 'fixed', provider: 'openai', model, thinking: 'low' },
  }) : null;
  const thread = await api('/chats', { kind: 'group', title: '混合群输入验收',
    memberIds: [human.id, agent.id, ...(second ? [second.id] : [])], clientId: randomUUID() });
  if (second) await api('/chats/' + thread.id, { version: thread.version,
    responsePolicies: { [agent.id]: 'mention', [second.id]: 'mention' }, clientId: randomUUID() });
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
  if (process.env.AGENTROOM_EVAL_QUOTES === '1') {
    const originalMessage = state.messages.find(message => message.role === 'assistant' && message.text.trim() === marker);
    const row = page.getByTestId('im-message').last();
    assert.equal(await row.getAttribute('data-message-id'), originalMessage.id);
    await row.hover();
    await row.getByTestId('im-reply-message').click();
    const followup = '只复述引用的那条回复中的记号，不需要解释。';
    await input.fill(followup);
    await input.press('Enter');
    let quoted;
    await expect.poll(async () => {
      quoted = await api('/threads/' + thread.id);
      const last = quoted.runs.at(-1);
      if (last?.id !== state.runs[0].id && ['unknown', 'failed'].includes(last?.status)) throw new Error(`The quoted Codex execution ended as ${last.status}`);
      return quoted.runs.length === 2 && last?.status === 'completed';
    }, { timeout: 150_000 }).toBe(true);

    assert.equal(quoted.messages.find(message => message.text === followup).replyTo, originalMessage.id);
    assert.equal(quoted.runs[1].contactId, agent.id);
    assert.equal(quoted.messages.at(-1).text.trim(), marker);
    const quote = page.getByTestId('im-reply-quote');
    await quote.click();
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-message-id'));
    assert.equal(focused, originalMessage.id);
    await page.screenshot({ path: join(output, 'mixed-group-quote.png') });
    console.log('The real Codex followed the quoted request, and the quote focused exactly the original reply');
  }
  if (second) {
    async function sendAndRead(text, expected, label) {
      const before = await api('/threads/' + thread.id);
      const prior = new Set(before.runs.map(run => run.id));
      await input.fill(text);
      await input.press('Enter');
      let chat, message, runs;
      await expect.poll(async () => {
        chat = await api('/threads/' + thread.id);
        message = chat.messages.find(item => item.role === 'user' && item.text === text);
        runs = chat.runs.filter(run => !prior.has(run.id));
        if (runs.some(run => ['failed', 'unknown', 'canceled', 'blocked'].includes(run.status)))
          throw new Error(`Unexpected terminal run for ${label}`);
        return Boolean(message && runs.length === expected.length && runs.every(run => run.status === 'completed'));
      }, { timeout: 150_000 }).toBe(true);
      assert.deepEqual(runs.map(run => run.contactId).sort(), [...expected].sort(), label);
      assert(runs.every(run => run.messageId === message.id && run.executionSnapshot?.model === model));
      const replies = chat.messages.filter(item => item.role === 'assistant' && runs.some(run => run.id === item.runId));
      assert.equal(replies.length, expected.length);
      if (!expected.length) {
        const outgoing = page.getByTestId('im-message').filter({ hasText: text }).last();
        await expect(outgoing).toContainText('未派发给 Agent');
      }
      if (runs.some(run => run.groupTask)) {
        const task = runs.at(-1);
        await expect(page.getByTestId(`im-response-${task.id}`).getByTestId('im-group-task-stage')).toContainText('接续前序结果');
      }
      const latest = page.getByTestId('im-message').last();
      await latest.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `group-routing-${label}.png`) });
      routing.push({ label, runs: runs.map(({id, contactId, groupTask}) => ({id, contactId, groupTask: groupTask?.prerequisiteRunIds ?? [] })),
        replies: replies.length });
      return { runs, replies };
    }
    await sendAndRead('继续', [agent.id], 'focused-follow-up');
    await sendAndRead('收到，周五见。', [], 'casual-no-dispatch');
    await sendAndRead('继续。', [], 'ambiguous-no-dispatch');
    const sequential = await sendAndRead('请先让 @eval-group-codex Pick ten uncommon uppercase letters and output only those ten letters，再让 @eval-group-second Read the previous partner reply and return only the last four letters of their reply.',
      [agent.id, second.id], 'serial-handoff');
    const a = sequential.runs.find(run => run.contactId === agent.id);
    const b = sequential.runs.find(run => run.contactId === second.id);
    assert.deepEqual(b.groupTask.prerequisiteRunIds, [a.id]);
    const initial = sequential.replies.find(reply => reply.runId === a.id)?.text.trim();
    const followup = sequential.replies.find(reply => reply.runId === b.id)?.text.trim();
    assert.match(initial, /^[A-Z]{10}$/);
    assert.equal(followup, initial.slice(-4));
    const parallel = await sendAndRead('请先让 @eval-group-codex 和 @eval-group-second Each respond with only READY，最后由 @eval-group-codex Reply with only the number of preceding partners that replied.',
      [agent.id, second.id, agent.id], 'parallel-handoff');
    const ordered = parallel.runs.sort((a, b) => a.groupTask.step - b.groupTask.step);
    assert.deepEqual(ordered.slice(0, 2).map(run => run.groupTask.prerequisiteRunIds), [[], []]);
    assert.deepEqual(ordered[2].groupTask.prerequisiteRunIds, ordered.slice(0, 2).map(run => run.id));
    assert.equal(parallel.replies.filter(reply => reply.text.trim() === 'READY').length, 2);
    assert.equal(parallel.replies.find(reply => reply.runId === ordered[2].id)?.text.trim(), '2');
    console.log('Real model group dispatch passed focus, silent cases, serial context and parallel dependencies');
  }
  assert.deepEqual(errors, []);
  await writeFile(join(output, 'mixed-group-receipt.json'), JSON.stringify({
    host: hostname(), model, participants: ['self', 'local-human', 'codex'], runs: 1, replies: 1, ...(testRouting && { routing }),
  }, null, 2) + '\n', { mode: 0o600 });
  console.log('Mixed group composer delivered one emoji-bearing message to the addressed real Codex and received one reply');
} finally {
  await app.close();
}
