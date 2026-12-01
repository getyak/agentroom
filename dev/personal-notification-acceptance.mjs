// Packaged desktop acceptance in a disposable personal profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { launchDesktopTest } from './desktop-test-env.mjs';

const bundle = process.env.AGENTSTUDIO_PACKAGED_APP;
const evidence = process.env.AGENTROOM_NOTIFICATION_EVIDENCE_DIR;
assert.ok(bundle && isAbsolute(bundle) && evidence && isAbsolute(evidence), 'Provide the packaged App and an isolated evidence directory');
await mkdir(evidence, { recursive: true });
const output = await mkdtemp(join(evidence, 'notifications-'));
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { expect } = requireDesktop('@playwright/test');
const { _electron } = createRequire(requireDesktop.resolve('@playwright/test'))('playwright');
const checks = [], errors = [];
const check = label => { checks.push(label); console.log(`PASS ${label}`); };
let calls = 0;
const fixture = createServer(async (request, response) => {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  try {
    const rpc = JSON.parse(raw);
    if (rpc.method === 'notifications/initialized') return void response.writeHead(202).end();
    let result;
    if (rpc.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'Synthetic tool', version: '1' } };
    else if (rpc.method === 'tools/list') result = { tools: [{ name: 'save_fixture', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] };
    else if (rpc.method === 'tools/call') {
      calls++;
      result = { content: [{ type: 'text', text: 'Synthetic fixture result' }] };
    } else return void response.writeHead(400).end();
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  } catch { response.writeHead(400).end(); }
});
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const env = {
  ...process.env,
  AGENTSTUDIO_WORKSPACE: 'personal',
  AGENTSTUDIO_USER_DATA_DIR: join(output, 'profile'),
  AGENTSTUDIO_CODEX_BIN: '/missing-notification-codex-fixture',
  AGENTSTUDIO_CLAUDE_BIN: '/missing-notification-claude-fixture',
  AGENTSTUDIO_PI_BIN: '/missing-notification-pi-fixture',
};
let application;
try {
  application = await launchDesktopTest(_electron, { env, executablePath: join(bundle, 'Contents/MacOS/AgentRoom'), args: [], timeout: 30_000 });
  const page = await application.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  const rpc = (path, body) => page.evaluate(async ({ path, body }) => {
    const reply = await window.agentStudioPersonal.request({ method: body ? 'POST' : 'GET', path: `/api${path}`, ...(body ? { body } : {}) });
    if (reply.status >= 400) throw new Error(`HTTP ${reply.status} ${JSON.stringify(reply.body)}`);
    return reply.body;
  }, { path, body });
  const log = () => application.evaluate(() => {
    const { shown, badge } = globalThis.__agentRoomPersonalNotifications;
    return { shown, badge };
  });
  const noticesFor = async id => (await log()).shown.filter(notice => notice.target?.threadId === id);
  const clickNotice = (id, kind) => application.evaluate((_electron, { id, kind }) => {
    const log = globalThis.__agentRoomPersonalNotifications;
    log.click(log.shown.findIndex(notice => notice.target?.threadId === id && notice.target.kind === kind));
  }, { id, kind });
  const restart = () => page.evaluate(() => window.agentStudioPersonal.restart());
  await expect(page.getByTestId('im-app')).toBeVisible();
  const connection = await rpc('/connections', {
    name: 'Synthetic tool', url: `http://127.0.0.1:${fixture.address().port}/mcp`, type: 'mcp', clientId: randomUUID(),
  });
  await page.getByTestId('im-settings').click();
  await page.getByTestId('personal-tab-notifications').click();
  const enabled = page.getByTestId('personal-notification-enabled');
  await expect(enabled).not.toBeChecked();
  await enabled.click();
  await expect(enabled).toBeChecked();
  await page.getByTestId('personal-notification-test').click();
  expect((await log()).shown.filter(notice => !notice.target).length).toBe(2);
  await page.screenshot({ path: join(output, 'notification-settings.png') });
  await page.getByTestId('personal-modal-close').click();
  check('packaged settings enable local OS delivery and submit a test notification');

  const submitApproval = () => rpc('/threads', { text: 'Synthetic private content that must stay inside AgentRoom',
    mode: 'connection', connectionId: connection.id, clientId: randomUUID(),
    action: { toolName: 'save_fixture', arguments: { text: 'local fixture' } } });
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  const first = await submitApproval();
  await expect.poll(async () => (await noticesFor(first.id)).length).toBe(1);
  const notice = (await noticesFor(first.id))[0];
  expect(notice.title).toBe('AgentRoom');
  expect(notice.body).not.toContain('private');
  expect((await log()).badge).toBe(1);
  assert.equal(calls, 0);
  await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(false);
  await clickNotice(first.id, 'approval');
  await expect(page.getByTestId('personal-decision-approve')).toBeVisible();
  await expect(page.getByTestId('personal-decision')).toHaveAttribute('data-decision-id', notice.target.id);
  await page.screenshot({ path: join(output, 'notification-opens-approval.png') });
  check('a background approval increments Dock attention and opens the exact current approval');

  await restart();
  await expect.poll(async () => (await rpc(`/threads/${first.id}`)).attentionKind).toBe('approval');
  await expect.poll(async () => (await log()).badge).toBe(1);
  expect((await noticesFor(first.id)).length).toBe(1);
  await page.getByTestId('personal-decision-approve').click();
  await expect.poll(async () => (await noticesFor(first.id)).some(item => item.target.kind === 'result')).toBe(true);
  await expect.poll(async () => (await log()).badge).toBe(0);
  assert.equal(calls, 1);
  await clickNotice(first.id, 'approval');
  await expect(page.getByTestId('im-timeline')).toBeVisible();
  await expect(page.getByTestId('im-notification-notice')).toContainText('当前会话');
  await page.screenshot({ path: join(output, 'notification-stale-fallback.png') });
  await clickNotice(first.id, 'result');
  await expect(page.getByTestId('im-message').filter({ hasText: 'Synthetic fixture result' })).toHaveAttribute('data-notification-focus', '');
  await page.screenshot({ path: join(output, 'notification-focuses-reply.png') });
  check('restart preserves one approval alert, stale click resolves to the chat, and result click anchors the reply');

  await page.getByTestId('im-settings').click();
  await page.getByTestId('personal-tab-notifications').click();
  await enabled.click();
  await expect(enabled).not.toBeChecked();
  await page.getByTestId('personal-modal-close').click();
  const second = await submitApproval();
  await expect.poll(async () => (await log()).badge).toBe(1);
  expect(await noticesFor(second.id)).toEqual([]);
  await page.getByTestId('im-filter-toggle').click();
  await page.getByTestId('im-filter-attention').click();
  await expect(page.getByTestId(`im-chat-${second.id}`)).toContainText('等待你审批');
  check('disabling notifications preserves pending conversations and the Dock count');
  await page.getByTestId(`im-chat-${second.id}`).click({ button: 'right' });
  await page.getByTestId('im-notify-mute').click();
  await expect.poll(() => page.evaluate(async id =>
    (await window.agentStudioPersonal.notifications({ kind: 'state' })).modes[id], second.id)).toBe('mute');
  await page.getByTestId(`im-chat-${second.id}`).click({ button: 'right' });
  await expect(page.getByTestId('im-notify-mute')).toHaveAttribute('aria-checked', 'true');
  check('the conversation menu persists and reflects its local reminder mode');
  assert.deepEqual(errors, []);
  if (process.env.AGENTROOM_NOTIFICATION_OS_PROBE === '1') {
    const result = await application.evaluate(({ Notification }) => new Promise(resolve => {
      const probe = new Notification({ title: 'AgentRoom · 通知验收', body: '这是一条本机测试通知。', silent: true });
      const timeout = setTimeout(() => resolve('awaiting-os-authorization-or-delivery'), 8_000);
      const finish = status => { clearTimeout(timeout); probe.close(); resolve(status); };
      probe.once('failed', () => finish('native-show-failed'));
      probe.once('show', async () => {
        const history = await Notification.getHistory().catch(() => []);
        finish(history.some(item => item.id === probe.id) ? 'notification-center-delivered' : 'native-show-reported');
      });
      probe.show();
    }));
    console.log(`OS_PROBE ${result}`);
    if (result === 'notification-center-delivered') check('the signed package delivers a real macOS Notification Center item');
  }
} finally {
  await application?.close();
  await new Promise(resolve => fixture.close(resolve));
  await writeFile(join(output, 'summary.json'), JSON.stringify({ checks, errors }, null, 2));
}
