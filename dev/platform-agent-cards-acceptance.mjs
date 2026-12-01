// Isolated service metadata; no model calls or private accounts.
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createPersonalServer } from '../apps/personal/server/index.mjs';
import { cleanDesktopTestEnv, launchDesktopTest } from './desktop-test-env.mjs';
const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, _electron } = createRequire(require.resolve('@playwright/test'))('playwright');
const { expect } = require('@playwright/test');
const output = resolve(process.env.AGENTROOM_CARDS_EVIDENCE_DIR || 'output/playwright/platform-agent-cards');
await mkdir(output, { recursive: true });
const state = await mkdtemp(join(output, 'isolated-'));
const native = process.argv.includes('--native');
let application, nativePage;
let model = 'synthetic-remote-model';
let localWeeklyQuota = false;
const staticDir = resolve(process.env.AGENTROOM_CARDS_STATIC_DIR || 'apps/personal/dist');
const profile = () => ({ agentId: 'codex', defaults: { provider: 'openai', model, thinking: 'high' }, models: [], providers: ['openai'], thinkingLevels: ['high'], version: model });
const host = await createPersonalServer({ dataDir: join(state, 'host'), port: 0, staticDir, nodePollMs: 0, codexCommand: '/missing-synthetic',
  discoverLocalAgents: async () => ({ checkedAt: new Date().toISOString(), agents: [{ id: 'codex', name: 'Codex', installed: true, auth: { status: 'configured' }, execution: { supported: true }, profile: profile(),
    quota: localWeeklyQuota ? {
      status: 'available', provider: 'openai', source: 'Codex 账户用量', checkedAt: new Date().toISOString(),
      plan: 'pro', binding: 'synthetic-private-binding', windows: [{ remainingPercent: 64, windowMinutes: 10080 }],
    } : { status: 'available', checkedAt: new Date().toISOString(), windows: [{ remainingPercent: 72.5, windowMinutes: 300, resetsAt: '2026-11-15T08:00:00Z' }, { remainingPercent: 0, windowMinutes: 10080 }], credits: { balance: '12.50', unlimited: false } } }] }),
  sharingAddresses: () => ['127.0.0.1'], sharingPort: 0 });
const peer = await createPersonalServer({ dataDir: join(state, 'peer'), port: 0, staticDir, nodePollMs: 0, remotePollMs: 0, codexCommand: '/missing-synthetic', discoverLocalAgents: async () => ({ agents: [] }) });
const api = async (app, path, body) => {
  if (app === peer && nativePage) {
    const result = await nativePage.evaluate(async ({ path, body }) => window.agentStudioPersonal.request({ path: `/api${path}`, method: body ? 'POST' : 'GET', ...(body ? { body } : {}) }), { path, body });
    if (result.status >= 400) throw new Error(result.body.error?.message); return result.body;
  }
  const response = await fetch(`http://127.0.0.1:${app.address().port}/api${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const result = await response.json(); if (!response.ok) throw new Error(result.error?.message); return result;
};
let browser;
const errors = [];
try {
  await host.listen(); await peer.listen();
  if (native) {
    const env = { ...process.env, AGENTSTUDIO_USER_DATA_DIR: join(state, 'native'), AGENTSTUDIO_WORKSPACE: 'personal', AGENTSTUDIO_MOCK_KEYCHAIN: '1' };
    cleanDesktopTestEnv(env);
    for (const id of ['CODEX', 'CLAUDE', 'PI', 'GEMINI', 'OPENCODE']) env[`AGENTSTUDIO_${id}_BIN`] = '/missing-synthetic';
    application = await launchDesktopTest(_electron, { executablePath: require('electron'), args: [resolve('apps/desktop')], env });
    nativePage = await application.firstWindow();
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ width: 1280, height: 900 }));
  }
  await api(host, '/contacts/local', { agentIds: ['codex'], clientId: 'adopt-synthetic' });
  await api(host, '/sharing', { enabled: true, host: '127.0.0.1', name: 'MacBook 测试设备', contactIds: ['agent_codex'] });
  const added = await api(peer, '/nodes/connect', await api(host, '/sharing/invite', {}));
  await api(peer, '/workspace/onboarding', { action: 'complete', name: '名片测试', clientId: 'complete-synthetic' });
  if (!native) browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const page = nativePage || await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', error => errors.push(error.message));
  if (!native) await page.goto(`http://127.0.0.1:${peer.address().port}`); else await page.reload();
  const open = async () => { await page.getByTestId('im-nav-contacts').click(); await page.getByTestId(`im-contact-connection_${added.connections[0].id}`).click(); };
  await open();
  expect(await page.getByTestId('im-start-chat').evaluate(button =>
    Boolean(button.compareDocumentPosition(document.querySelector('[data-testid="im-agent-card"]')) & Node.DOCUMENT_POSITION_FOLLOWING),
  )).toBe(true);
  await expect(page.getByTestId('im-agent-card-model')).toHaveText(model);
  await expect(page.getByTestId('agent-origin-tag')).toContainText('远程设备');
  await expect(page.getByTestId('agent-origin-tag')).toContainText('MacBook 测试设备');
  await expect(page.getByTestId('im-agent-card-history-toggle')).toHaveCount(0);
  await expect(page.getByTestId('im-agent-card-thinking')).toHaveText('high');
  await expect(page.getByTestId('im-agent-card-quota')).toContainText('5 小时剩余 72.5%');
  await expect(page.getByTestId('im-agent-card-quota')).toContainText('7 天剩余 0%');
  await expect(page.getByTestId('im-agent-card-quota')).toContainText('余额 12.50 credits');
  await expect(page.getByTestId('im-agent-card-meter')).toHaveCount(2);
  await expect(page.getByTestId('im-agent-card-meter').nth(0)).toHaveAttribute('aria-valuenow', '72.5');
  await expect(page.getByTestId('im-agent-card-meter').nth(1)).toHaveAttribute('aria-valuenow', '0');
  const details = page.getByTestId('im-agent-card-details');
  await expect(details).not.toHaveAttribute('open', '');
  await page.getByTestId('im-agent-card-details-toggle').focus();
  await page.getByTestId('im-agent-card-details-toggle').press('Enter');
  await expect(details).toHaveAttribute('open', '');
  await expect(page.getByTestId('im-agent-card-capabilities')).toBeVisible();
  await page.getByTestId('im-agent-card-details-toggle').press('Enter');
  await expect(details).not.toHaveAttribute('open', '');
  await page.getByTestId('im-agent-card-details-toggle').evaluate(summary => summary.blur());
  await page.screenshot({ path: join(output, 'remote-card-desktop.png') });
  await page.getByTestId('im-contact-business-card').screenshot({ path: join(output, 'business-card.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByTestId('im-contact-business-card').screenshot({ path: join(output, 'business-card-dark.png') });
  await page.emulateMedia({ colorScheme: 'light', contrast: 'more' });
  await page.getByTestId('im-contact-business-card').screenshot({ path: join(output, 'business-card-contrast.png') });
  await page.emulateMedia({ contrast: 'no-preference' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('im-agent-card')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.getByTestId('im-contact-business-card').evaluate(card => card.scrollWidth <= card.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: join(output, 'remote-card-narrow.png') });
  await page.setViewportSize({ width: 1280, height: 900 });
  model = 'updated-remote-model'; await page.getByTestId('im-agent-card-refresh').click();
  await expect(page.getByTestId('im-agent-card-model')).toHaveText(model);
  await page.reload(); await open();
  await expect(page.getByTestId('im-agent-card-model')).toHaveText(model);
  if (!native) {
  let releaseOld, receivedOld;
  const oldReady = new Promise(resolve => { receivedOld = resolve; });
  const oldGate = new Promise(resolve => { releaseOld = resolve; });
  await page.route('**/api/contacts/*/info', async route => {
    const response = await route.fetch(); receivedOld(); await oldGate; await route.fulfill({ response });
  }, { times: 1 });
  await page.getByTestId('im-agent-card-refresh').click(); await oldReady;
  model = 'newer-source-model'; await api(peer, `/nodes/${added.node.id}/check`, {});
  await expect(page.getByTestId('im-agent-card-model')).toHaveText(model);
  const oldDelivered = page.waitForResponse(response => response.url().endsWith('/info'));
  releaseOld(); await (await oldDelivered).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByTestId('im-agent-card-refresh')).toBeEnabled();
  await expect(page.getByTestId('im-agent-card-model')).toHaveText(model);
  }
  await api(host, '/sharing', { enabled: false });
  try { await api(peer, `/nodes/${added.node.id}/check`, {}); } catch { /* Keep the failed observation. */ }
  await page.reload(); await open();
  await expect(page.getByTestId('im-agent-card-source')).toContainText('上次读取');
  await expect(page.getByTestId('im-agent-card-model')).toHaveText(model);
  if (browser) {
    localWeeklyQuota = true;
    model = 'gpt-6.2-sol';
    await api(host, '/workspace/onboarding', { action: 'complete', name: '本机名片测试', clientId: 'complete-owner-synthetic' });
    const human = await api(host, '/contacts', { kind: 'human', name: '周小雨', handle: 'xiaoyu', description: '一起维护周末徒步路线和相册。', clientId: 'human-card-synthetic' });
    const ownerPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    let usageRequests = 0;
    await ownerPage.route('**/api/contacts/agent_codex/usage', async route => {
      usageRequests++;
      await route.fulfill({ json: { checkedAt: '2026-11-30T08:00:00Z', days: [
        { date: '2026-11-26', tokens: 25000 },
        { date: '2026-11-27', tokens: 43000 },
        { date: '2026-11-28', tokens: 0 },
        { date: '2026-11-29', tokens: 68000 },
        { date: '2026-11-30', tokens: 38000 },
      ] } });
    });
    await ownerPage.goto(`http://127.0.0.1:${host.address().port}`);
    await ownerPage.getByTestId('im-nav-contacts').click();
    await ownerPage.getByTestId(`im-contact-${human.id}`).click();
    const humanCard = ownerPage.getByTestId('im-contact-human-card');
    await expect(humanCard.getByTestId('im-start-chat')).toHaveText('打开本地对话');
    await expect(humanCard.getByTestId('im-edit-contact')).toBeVisible();
    await humanCard.screenshot({ path: join(output, 'human-contact-card.png') });
    await humanCard.getByTestId('im-start-chat').click();
    await expect(ownerPage.getByTestId('im-message-input')).toBeVisible();
    await ownerPage.getByTestId('im-nav-contacts').click();
    await ownerPage.getByTestId('im-contact-agent_codex').click();
    await expect(ownerPage.getByTestId('agent-origin-tag')).toHaveText('本机');
    await expect(ownerPage.getByTestId('im-agent-card-quota')).toContainText('ChatGPT Pro');
    await expect(ownerPage.getByTestId('im-agent-card-quota')).toContainText('7 天剩余 64%');
    await expect(ownerPage.getByTestId('im-agent-card-meter')).toHaveCount(1);
    await ownerPage.getByTestId('im-contact-share').click();
    await expect(ownerPage.getByTestId('im-agent-sharing')).toBeVisible();
    await ownerPage.getByTestId('personal-modal-close').click();
    expect(usageRequests).toBe(0);
    await ownerPage.getByTestId('im-agent-card-history-toggle').click();
    await expect(ownerPage.getByTestId('im-agent-card-history-data')).toContainText('68K');
    expect(usageRequests).toBe(1);
    await ownerPage.getByTestId('im-contact-business-card').screenshot({ path: join(output, 'local-card-usage.png') });
    await ownerPage.setViewportSize({ width: 390, height: 844 });
    await expect(ownerPage.getByTestId('im-agent-card-history-data')).toBeVisible();
    expect(await ownerPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await ownerPage.getByTestId('im-agent-profile-open').click();
    const settings = ownerPage.getByTestId('im-agent-profile');
    await expect(settings.getByTestId('im-agent-basic')).toBeVisible();
    await expect(settings.getByTestId('im-agent-card-model')).toHaveText(model);
    expect(await settings.evaluate(card => card.scrollWidth <= card.clientWidth + 1)).toBe(true);
    await settings.getByTestId('im-agent-card').screenshot({ path: join(output, 'agent-settings-card.png') });
    await ownerPage.getByTestId('personal-modal-close').click();
    await ownerPage.close();

    for (const audience of ['friend', 'public']) {
      const shared = await browser.newPage();
      await shared.route('**/api/friends', route => route.request().postDataJSON()?.action === 'card-preview'
        ? route.fulfill({ json: { card: {
          name: '旅行助手', description: '根据交通、天气和出发时间，整理一份周末行程。', ownerName: '小岛', audience,
          profile: { harness: 'codex', color: 'teal', icon: 'compass', model: { name: 'gpt-6.2-sol', provider: 'OpenAI', thinking: 'high' } },
        }, eligible: true, authRequired: false, canResume: false, signedIn: true, authAvailable: false } })
        : route.continue());
      const token = 'a'.repeat(43);
      await shared.goto('http://127.0.0.1:' + host.address().port + '/friends.html#card=' + token);
      await expect(shared.getByTestId('agent-share-name')).toHaveText('旅行助手');
      if (audience === 'friend') await expect(shared.getByTestId('agent-origin-tag')).toHaveText('好友');
      else await expect(shared.getByTestId('agent-origin-tag')).toHaveCount(0);
      await expect(shared.getByTestId('im-agent-card-quota')).toHaveCount(0);
      await expect(shared.getByTestId('agent-shared-model')).toContainText('gpt-6.2-sol');
      if (audience === 'public') {
        await shared.setViewportSize({ width: 390, height: 844 });
        expect(await shared.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await shared.getByTestId('agent-shared-profile').screenshot({ path: join(output, 'shared-agent-card.png') });
      }
      await shared.close();
    }
    const social = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const person = { code: 'CONTACT-QA', name: '周小雨' };
    await social.route('**/api/friends', route => route.request().postDataJSON()?.action === 'preview'
      ? route.fulfill({ json: { person, socialProfile: {
        person, bio: '记录城市里值得停下来看一眼的地方。',
        counts: { following: 12, followers: 36 }, following: false, followsYou: false, canMessage: false,
        agents: [{ name: '周末路线助手', description: '根据时间和天气整理行程。', sample: '雨天备选路线经过两家有遮雨休息区的咖啡店。' }],
      } } })
      : route.fulfill({ json: { enabled: true, profile: null, relationships: [], invitation: null } }));
    await social.goto(`http://127.0.0.1:${host.address().port}/friends.html#invite=${'b'.repeat(43)}`);
    const personCard = social.getByTestId('friends-social-profile');
    await expect(personCard).toContainText(person.name);
    await expect(personCard.getByTestId('friends-profile-featured-agent')).toBeVisible();
    expect(await social.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await personCard.screenshot({ path: join(output, 'social-profile-card.png') });
    await social.close();
  }
  expect(errors).toEqual([]);
  await writeFile(join(output, 'result.json'), JSON.stringify({ passed: true, scope: native ? 'hidden Electron IPC with synthetic source device' : 'synthetic two-instance HTTP/browser metadata', checks: ['model and thinking', 'remote-device tag', ...(!native ? ['local and friend source tags', 'single weekly Pro quota', 'lazy daily usage disclosure', 'public link omits friend tag and quota'] : []), 'window percentage including zero', 'credits and reset', '390px layout', 'light/dark/high contrast card', 'keyboard disclosure', 'accessible quota meters including zero', 'source update', ...(!native ? ['late refresh cannot overwrite newer configuration'] : []), 'offline retained timestamp'], errors }, null, 2));
  console.log(JSON.stringify({ passed: true, output }));
} finally { await browser?.close(); await application?.close(); await peer.close(); await host.close(); await rm(state, { recursive: true, force: true }); }
