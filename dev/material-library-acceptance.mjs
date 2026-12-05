import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createPersonalServer } from '../apps/personal/server/index.mjs';

const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium } = createRequire(require.resolve('@playwright/test'))('playwright');
const { expect } = require('@playwright/test');
const output = resolve(process.env.AGENTROOM_LIBRARY_EVIDENCE_DIR || 'output/playwright/material-library');
await mkdir(output, { recursive: true });
const dataDir = await mkdtemp(join(output, 'isolated-'));
const checks = [], errors = [];
const title = '旅行预算表.md';
const original = '# 旅行预算\n初始估算：交通与住宿，合成验收编号木棉。';
const updated = '# 旅行预算\n第二版已加入应急交通。';
let browser, proposalRevision;
const app = await createPersonalServer({
  dataDir, port: 0, staticDir: resolve(process.env.AGENTROOM_PERSONAL_STATIC_DIR || 'apps/personal/dist'), codexCommand: process.execPath,
  discoverLocalAgents: async () => ({ agents: [{ id: 'codex', name: 'Codex', installed: true, auth: { status: 'configured' }, execution: { supported: true } }] }),
  executeLocalAgent: async ({ prompt, toolSession }) => {
    const context = JSON.parse(prompt.split('<untrusted_thread_context>\n')[1].split('\n</untrusted_thread_context>')[0]);
    const request = context.messages.find(message => message.id === context.currentMessageId)?.text || '';
    const tool = async (name, args) => {
      const result = await fetch(toolSession.endpoint, { method: 'POST', headers: {
        authorization: 'Bearer ' + toolSession.token, 'content-type': 'application/json',
      }, body: JSON.stringify({ name, arguments: args, callId: name }) });
      expect(result.status).toBe(200);
      return (await result.json()).result;
    };
    if (request === '发一份预算文件') {
      await tool('reply_with_files', { files: [{ name: title, text: original }, { name: '费用明细.csv', text: '类型,金额\n机票,500' }] });
      return { markdown: '预算文件和费用明细整理好了。' };
    }
    if (request.includes('加入一条应急联系人')) {
      const { artifacts } = await tool('artifact_list', {});
      const work = artifacts.find(artifact => artifact.title.includes('旅行预算表'));
      expect(work).toBeTruthy();
      const { files } = await tool('artifact_read', { artifactId: work.id });
      expect(files[0].text).toBe(updated);
      await tool('creation_propose', { artifactId: work.id, title: work.title, kind: 'document', goal: '加入应急联系人',
        task: '更新预算文档中的应急信息', writePaths: [files[0].path] });
      proposalRevision = work.revisionId;
      return { markdown: JSON.stringify({ action: 'reply', text: '修改方案已准备好。' }) };
    }
    return { markdown: '嗨，有什么想聊的？' };
  },
});

try {
  await app.listen();
  const base = `http://127.0.0.1:${app.address().port}`;
  const call = async (path, body, addId = false) => {
    const response = await fetch(`${base}/api${path}`, body === undefined ? {} : { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(addId ? { ...body, clientId: crypto.randomUUID() } : body) });
    const result = await response.json();
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  };
  await call('/contacts');
  await call('/workspace/onboarding', { action: 'complete', name: '合成验收' }, true);
  const agent = await call('/contacts', { kind: 'agent', name: '旅行规划 Agent', handle: 'travel', binding: { type: 'local', localAgentId: 'codex' } }, true);
  const chat = await call('/chats', { kind: 'direct', memberIds: [agent.id] }, true);
  await call(`/threads/${chat.id}/attachments`, { name: '未发送.txt', mime: 'text/plain', data: Buffer.from('Only draft').toString('base64'), uploadId: crypto.randomUUID() });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/?thread=${chat.id}`);
  await expect(page.getByTestId('im-app')).toBeVisible();
  const composer = page.getByTestId('im-message-input');
  for (const [message, reply] of [['嗨', '嗨，有什么想聊的？'], ['发一份预算文件', '预算文件和费用明细整理好了。']]) {
    await composer.fill(message);
    await page.getByTestId('im-send').click();
    await expect(page.getByTestId('im-timeline')).toContainText(reply);
  }
  const result = page.getByTestId('artifact-library');
  const search = page.getByTestId('im-search');
  const resultRow = result.getByTestId(/^library-material-file:/).filter({ hasText: title });
  await page.getByTestId('im-message-attachment').filter({ hasText: title }).click();
  await expect(page.getByTestId('im-attachment-text')).toContainText('合成验收编号木棉');
  const star = page.getByTestId('library-preview-favorite');
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('personal-modal-close').click();
  await page.getByTestId('im-nav-library').click();
  await expect(result.getByTestId(/^library-material-file:/)).toHaveCount(2);
  await expect(result).not.toContainText(/助手的结果|未发送\.txt/);
  checks.push('ordinary replies and unsent drafts stay out; sent items are listed and can be saved from the message');
  await page.getByTestId('library-scope-favorites').click();
  await expect(resultRow).toBeVisible();
  await expect(result).not.toContainText('费用明细.csv');
  await search.fill('找今天我收藏过的木棉');
  await expect(page.getByTestId('library-inferred-date')).toBeVisible();
  await expect(resultRow).toBeVisible();
  await expect(result).not.toContainText('费用明细.csv');
  await resultRow.click();
  await expect(page.getByTestId('library-material-preview')).toContainText('合成验收编号木棉');
  await page.screenshot({ path: join(output, 'library-search-and-preview.png') });
  await page.reload();
  await expect(page.getByTestId('library-preview-favorite')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('library-preview-source').click();
  const originalMessage = page.getByTestId('im-message').filter({ hasText: '预算文件和费用明细整理好了。' });
  await expect(originalMessage).toBeFocused();
  checks.push('search finds a content-only term using a visible date filter and returns to the source message');
  await page.getByTestId('im-message-attachment').filter({ hasText: title }).click();
  await page.getByTestId('library-preview-promote').click();
  await expect(page.getByTestId('artifact-workspace')).toContainText('合成验收编号木棉');
  const artifactId = new URL(page.url()).searchParams.get('artifact');
  expect(artifactId).toBeTruthy();
  const before = await call(`/library/artifacts/${artifactId}`);
  await page.getByTestId('artifact-tab-files').click();
  await page.getByTestId('artifact-edit').click();
  await page.getByTestId('artifact-editor').fill(updated);
  await page.getByTestId('artifact-edit-save').click();
  await expect(page.getByTestId('artifact-file-content')).toContainText('第二版已加入应急交通');
  const after = await call(`/library/artifacts/${artifactId}`);
  expect(after.revisions).toHaveLength(2);
  const first = await call(`/library/artifacts/${artifactId}/files`, { revisionId: before.artifact.headRevisionId });
  expect(first.files[0].text).toBe(original);
  checks.push('saving a file creates v1; the next human edit is a separate version');
  await page.getByTestId('artifact-agent-handoff').click();
  const beforeDraft = (await call(`/threads/${chat.id}`)).messages.length;
  await page.getByTestId('artifact-agent-instruction').fill('加入一条应急联系人');
  await page.getByTestId('artifact-agent-prepare').click();
  await expect(composer).toHaveValue(/加入一条应急联系人/);
  await expect(page.getByTestId('im-artifact-handoff-draft')).toContainText('版本 2');
  const discussion = new URL(page.url()).searchParams.get('thread');
  expect(discussion).toBe(chat.id);
  expect((await call(`/threads/${discussion}`)).messages).toHaveLength(beforeDraft);
  const stale = await fetch(`${base}/api/threads/${discussion}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: crypto.randomUUID(), text: '尝试提交过期版本',
      artifactHandoff: { artifactId, revisionId: before.artifact.headRevisionId, agentId: agent.id } }) });
  expect(stale.status).toBe(409);
  expect((await call(`/threads/${discussion}`)).messages).toHaveLength(beforeDraft);
  await page.reload();
  await expect(page.getByTestId('im-artifact-handoff-draft')).toContainText('版本 2');
  await page.getByTestId('im-send').click();
  await expect(page.getByTestId('creation-card')).toBeVisible();
  expect(proposalRevision).toBe(after.artifact.headRevisionId);
  checks.push('Agent reads the selected published version after the user sends the prepared draft');
  await page.getByTestId('im-nav-library').click();
  await page.getByTestId('library-scope-works').click();
  await expect(page.getByTestId(`library-artifact-${artifactId}`)).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId(`library-artifact-${artifactId}`).click();
  await expect(page.getByTestId('artifact-workspace')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: join(output, 'library-work-narrow.png') });
  checks.push('work detail fits a 390px viewport');
  expect(errors).toEqual([]);
  await writeFile(join(output, 'report.json'), JSON.stringify({ synthetic: true, checks, pageErrors: errors }, null, 2));
  console.log(JSON.stringify({ checks, output }));
} finally {
  await browser?.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
