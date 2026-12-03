import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createPersonalServer } from '../apps/personal/server/index.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium } = createRequire(requireDesktop.resolve('@playwright/test'))('playwright');
const { expect } = requireDesktop('@playwright/test');
const evidence = resolve(process.env.AGENTSTUDIO_CONVERSATION_EVIDENCE_DIR || 'output/playwright/conversations');
await mkdir(evidence, { recursive: true });
const data = await mkdtemp(join(evidence, 'pending-send-'));
let server, browser, page;
const captured = Promise.withResolvers(), release = Promise.withResolvers();
const duplicateCaptured = Promise.withResolvers(), commitDuplicate = Promise.withResolvers();
const committed = Promise.withResolvers(), releaseCommitted = Promise.withResolvers();
const attempts = [];
const errors = [];
try {
  server = await createPersonalServer({
    dataDir: data, port: 0, assistantManager: false, discoverLocalAgents: async () => ({ agents: [] }),
    staticDir: resolve(process.env.AGENTROOM_PERSONAL_STATIC_DIR || 'apps/personal/dist'),
  });
  await server.listen();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, body) => {
    const response = await fetch(origin + '/api' + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.ok, true, `${path}: ${response.status}`);
    return response.json();
  };
  const existing = async (tag, start) => {
    const contact = await request('/contacts', { kind: 'human', name: start, handle: tag, clientId: `contact-${tag}` });
    const thread = await request('/chats', { kind: 'direct', memberIds: [contact.id], clientId: `chat-${tag}` });
    await request(`/threads/${thread.id}/messages`, { text: start, clientId: `initial-${tag}` });
    return thread;
  };
  const original = await existing('pending-origin', '合成直聊甲');
  const other = await existing('pending-other', '合成直聊乙');
  const text = '合成消息：回执未返回';
  const nextDraft = '合成消息：后来编辑的草稿';
  const otherDraft = '另一段会话的合成草稿';
  const rejected = '合成消息：明确拒绝';
  const duplicate = '合成消息：正文相同的两次提交';
  const messagePath = `/threads/${original.id}/messages`;
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' && { channel: 'chrome' }) });
  page = await (await browser.newContext({ viewport: { width: 1190, height: 770 } })).newPage();
  page.on('pageerror', error => errors.push(error.name));
  const messages = value => page.getByTestId('im-message').filter({ hasText: value });
  const pending = page.getByTestId('im-pending-chat-send');
  const input = page.getByTestId('im-message-input');
  const send = page.getByTestId('im-send');
  await page.goto(`${origin}/?thread=${original.id}`);
  await expect(messages('合成直聊甲')).toBeVisible();
  const draftKey = `agentstudio.messenger.draft.${original.id}`;
  await page.evaluate(key => localStorage.setItem(key, JSON.stringify({
    text: '旧版未确认草稿', attachments: [], revision: 1,
    pending: { body: { text: '旧版未确认草稿', clientId: 'legacy-pending-send' }, revision: 1 },
  })), draftKey);
  await page.reload();
  await expect(page.getByTestId('im-send-recovery')).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(input).toHaveValue('旧版未确认草稿');
  await page.evaluate(key => localStorage.removeItem(key), draftKey);
  await page.reload();
  await expect(input).toHaveValue('');
  await page.route(`**/api${messagePath}`, async route => {
    const body = route.request().postDataJSON();
    if (body.text === rejected) return route.fulfill({ status: 409,
      json: { error: { code: 'agent_unavailable', message: '合成发送失败' } } });
    if (body.text === duplicate) {
      duplicateCaptured.resolve();
      await commitDuplicate.promise;
      const response = await route.fetch();
      committed.resolve({ ok: response.ok(), clientId: body.clientId });
      await releaseCommitted.promise;
      return route.abort();
    }
    attempts.push(body);
    if (attempts.length > 1) return route.continue();
    captured.resolve();
    await release.promise;
    await route.abort();
  });

  await input.fill(text);
  await send.click();
  await captured.promise;
  await expect(messages(text)).toBeVisible({ timeout: 3000 });
  await expect(pending).toHaveText('发送中');
  const before = await request(`/threads/${original.id}`);
  assert.equal(before.messages.some(message => message.text === text), false);
  console.log('PASS the existing local chat shows an uncommitted outgoing bubble while its write is held');

  await input.fill(nextDraft);
  await page.getByTestId(`im-chat-${other.id}`).click();
  await expect(messages('合成直聊乙')).toBeVisible();
  await expect(messages(text)).toHaveCount(0);
  await expect(pending).toHaveCount(0);
  await input.fill(otherDraft);
  release.resolve();
  await expect(send).toBeEnabled();
  await expect(input).toHaveValue(otherDraft);
  await expect(page.getByTestId('im-error')).toHaveCount(0);
  await page.getByTestId(`im-chat-${original.id}`).click();
  await expect(pending).toHaveText('发送尚未确认');
  await expect(input).toHaveValue(nextDraft);
  await page.reload();
  await expect(pending).toHaveText('发送尚未确认');
  await send.click();
  await expect(pending).toHaveCount(0);
  await expect(messages(text)).toHaveCount(1);
  await expect(input).toHaveValue(nextDraft);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal((await request(`/threads/${original.id}`)).messages.filter(message => message.text === text).length, 1);
  console.log('PASS the other chat stays clean, and retrying an unconfirmed send preserves both drafts and the original client ID');

  await request(messagePath, { text: duplicate, clientId: 'first-equal-text' });
  await expect(messages(duplicate)).toHaveCount(1);
  await input.fill(duplicate);
  await send.click();
  await duplicateCaptured.promise;
  await expect(pending).toHaveText('发送中');
  await expect(messages(duplicate)).toHaveCount(2);
  await input.fill(nextDraft);
  commitDuplicate.resolve();
  const receipt = await committed.promise;
  assert.equal(receipt.ok, true);
  assert.ok((await request(`/threads/${original.id}`)).localTextSendClientIds.includes(receipt.clientId));
  assert.ok(!(await request(`/threads/${other.id}`)).localTextSendClientIds.includes(receipt.clientId));
  await expect(pending).toHaveCount(0);
  await expect(messages(duplicate)).toHaveCount(2);
  releaseCommitted.resolve();
  await expect(page.getByTestId('im-send-recovery')).toHaveCount(0);
  await expect(input).toHaveValue(nextDraft);
  await expect(send).toHaveAccessibleName('发送消息');
  console.log('PASS exact local history replaces a committed pending bubble while its response remains held, even with two equal texts');

  await input.fill(rejected);
  await send.click();
  await expect(page.getByTestId('im-error')).toHaveText('合成发送失败');
  await expect(pending).toHaveCount(0);
  await expect(messages(rejected)).toHaveCount(0);
  await expect(input).toHaveValue(rejected);
  assert.deepEqual(errors, []);
  console.log('PASS a definitive failure leaves the text in the composer and removes its pending bubble');
} finally {
  release.resolve();
  commitDuplicate.resolve();
  releaseCommitted.resolve();
  await page?.unrouteAll({ behavior: 'wait' });
  await browser?.close();
  await server?.close();
  await rm(data, { recursive: true, force: true });
}
