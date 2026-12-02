import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { createPersonalServer } from '../apps/personal/server/index.mjs';
import { digest } from '../apps/personal/server/store.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
const { AGENTROOM_EVIDENCE_DIR, AGENTROOM_AGENT_CARD_STATIC_DIR, AGENTROOM_OWNED_WORKSPACE_REAL_MODEL: model } = process.env;
if (!AGENTROOM_EVIDENCE_DIR || !AGENTROOM_AGENT_CARD_STATIC_DIR) {
  throw new Error('Set the guarded evidence and built web directories');
}
const directory = await mkdtemp(join(AGENTROOM_EVIDENCE_DIR, 'owned-agent-directory-'));
const codes = new Map();
const ownerEmail = 'owned-directory-owner@example.test';
const strangerEmail = 'owned-directory-other@example.test';
const sourceOrigin = 'https://owned-directory-source.example.test';
const engine = model ? 'codex' : 'pi';
const agentId = 'agent_' + engine;
const macMarker = 'Mac-' + randomBytes(6).toString('hex');
const webMarker = 'Web-' + randomBytes(6).toString('hex');
const question = marker => 'Reply with this exact code and nothing else: ' + marker;
const token = () => randomBytes(32).toString('base64url');
let clock = Date.now();
let friends;
let workspace;
let browser;

async function post(url, data, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  assert.ok(response.ok, `${data.action ?? url} ${result.error?.code ?? response.status}`);
  return result;
}

try {
  friends = await openFriendsService({
    dataDir: join(directory, 'friends'), staticDir: resolve(AGENTROOM_AGENT_CARD_STATIC_DIR),
    clock: () => clock, sendCode: async (email, code) => { codes.set(email, code); },
  });
  const endpoint = friends.origin + '/api/friends';
  const friendAction = (action, data, bearer) => post(endpoint, { action, ...data },
    { Origin: friends.origin, Authorization: 'Bearer ' + bearer });
  const identity = token();
  const { challengeId } = await friendAction('auth-start', { email: ownerEmail }, identity);
  const owner = await friendAction('auth-verify', { challengeId, code: codes.get(ownerEmail), name: '工作区主人' }, identity);
  clock += 61_000;

  workspace = await createPersonalServer({
    dataDir: join(directory, 'desktop'), port: 0, friendsOrigin: friends.origin,
    ...(!model && {
      discoverLocalAgents: async () => ({ agents: [{
        id: engine, name: 'Pi', installed: true, auth: { status: 'configured' }, execution: { supported: true },
      }] }),
      executeLocalAgent: async () => ({ markdown: 'Isolated Agent reply' }),
    }),
    mobileCompanion: {
      port: 0, publicOrigin: sourceOrigin, ownerCode: owner.profile.code, pairingCodeHash: digest(token()),
      sourceName: '我的 Mac mini', agentIds: [agentId], allowWebChats: true,
    },
  });
  const macAddress = await workspace.listen();
  const desktop = (path, data) => post(`http://127.0.0.1:${macAddress.port}/api${path}`, data);
  const macStart = await desktop('/friends', { action: 'auth-start', email: ownerEmail });
  const mac = await desktop('/friends', { action: 'auth-verify', challengeId: macStart.challengeId, code: codes.get(ownerEmail) });
  assert.equal(mac.profile.code, owner.profile.code);
  const { contacts: [agent] } = await desktop('/contacts/local', { agentIds: [engine], clientId: randomUUID() });

  const readCatalog = () => friendAction('owned-agent-sources', { actorCode: owner.profile.code }, owner.sessionToken);
  await expect.poll(async () => (await readCatalog()).sources[0]?.agents.map(agent => agent.id)).toEqual([agentId]);
  const { sources: [source] } = await readCatalog();
  assert.deepEqual(Object.keys(source).filter(key => key !== 'webChat').sort(), ['agents', 'id', 'name', 'updatedAt']);

  clock += 61_000;
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const sourceRequests = [];
  const pageErrors = [];
  page.on('request', request => { if (new URL(request.url()).origin === sourceOrigin) sourceRequests.push(request.url()); });
  page.on('pageerror', error => pageErrors.push(error.message));
  async function signIn(email) {
    await page.getByTestId('friends-account-email').fill(email);
    await page.getByTestId('friends-account-start').click();
    await expect(page.getByTestId('friends-account-code')).toBeVisible();
    await page.getByTestId('friends-account-code').fill(codes.get(email));
    await page.getByTestId('friends-account-verify').click();
    await expect(page.getByTestId('web-workspace')).toBeVisible();
    await page.getByTestId('web-nav-agents').click();
  }

  await page.goto(friends.origin + '/app');
  await signIn(ownerEmail);
  const catalog = page.getByTestId('web-owned-agent-sources');
  const sourceRow = catalog.getByTestId('web-owned-agent-source');
  await expect(sourceRow).toHaveAttribute('data-source-id', source.id);
  await expect(sourceRow).toContainText('我的 Mac mini');
  await expect(sourceRow.getByTestId('web-owned-agent')).toHaveAttribute('data-agent-id', agentId);
  await expect(sourceRow.getByTestId('web-owned-agent')).toContainText(source.agents[0].name);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await desktop('/contacts/' + agent.id, { version: agent.version, name: '研究 Agent', clientId: randomUUID(),
    ...(model && { configuration: { modelMode: 'fixed', provider: 'openai', model, thinking: 'low' } }),
  });
  await expect(sourceRow.getByTestId('web-owned-agent')).toContainText('研究 Agent', { timeout: 17_000 });
  const original = await desktop('/chats', { kind: 'direct', memberIds: [agentId], clientId: randomUUID() });
  await desktop('/threads/' + original.id + '/messages', { clientId: randomUUID(), text: question(macMarker) });
  await sourceRow.getByTestId('web-owned-agent-open').click();
  await expect(page).toHaveURL(/workspace=/);
  const conversationUrl = page.url();
  const chat = page.getByTestId('web-owned-workspace-chat');
  await expect(chat).toHaveAttribute('data-thread-id', original.id, { timeout: 25_000 });
  const replies = chat.getByTestId('web-owned-chat-message').and(page.locator('[data-author="assistant"]'));
  if (model) await expect(replies.first()).toContainText(macMarker, { timeout: 120_000 });
  await expect(chat.getByTestId('web-owned-chat-message').filter({ hasText: question(macMarker) })).toHaveCount(1);
  await chat.getByTestId('web-owned-chat-input').fill(question(webMarker));
  await chat.getByTestId('web-owned-chat-send').click();
  await expect(replies).toHaveCount(2, { timeout: 120_000 });
  if (model) await expect(replies.last()).toContainText(webMarker);
  const snapshot = await (await fetch(`http://127.0.0.1:${macAddress.port}/api/threads/${original.id}`)).json();
  assert.equal(snapshot.messages.filter(item => item.role === 'user' && item.text === question(webMarker)).length, 1);
  await page.reload();
  await expect(chat).toHaveAttribute('data-thread-id', original.id, { timeout: 25_000 });
  await expect(replies).toHaveCount(2);
  await page.screenshot({ path: join(AGENTROOM_EVIDENCE_DIR, 'owned-workspace-chat-390.png') });
  await page.getByTestId('web-nav-agents').click();
  await expect(sourceRow).toHaveAttribute('data-source-id', source.id);
  console.log(model ? 'PASS real Codex replies on Mac and Web in the original thread after reload' :
    'PASS Mac and Web send and read the original private conversation after reload');

  await page.getByTestId('web-nav-settings').click();
  await page.getByTestId('friends-account-logout').click();
  await expect(page.getByTestId('web-sign-in')).toBeVisible();
  await expect(catalog).toHaveCount(0);
  await signIn(strangerEmail);
  await expect(catalog).toContainText('当前账号没有已发布的工作区');
  await expect(sourceRow).toHaveCount(0);
  await page.goto(conversationUrl);
  await expect(chat.getByTestId('web-owned-chat-message')).toHaveCount(0);
  await expect(chat).toContainText('这个工作区或 Agent 当前不可用');

  await page.getByTestId('web-nav-settings').click();
  await page.getByTestId('friends-account-logout').click();
  clock += 61_000;
  await signIn(ownerEmail);
  await expect(sourceRow).toHaveAttribute('data-source-id', source.id);
  await Promise.all([
    page.waitForResponse(response => response.url() === endpoint && response.ok() &&
      response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'owned-agent-sources'),
    catalog.getByTestId('web-owned-agent-sources-refresh').click(),
  ]);
  await expect(sourceRow).toHaveAttribute('data-source-id', source.id);
  await workspace.close();
  workspace = undefined;
  await friendAction('mobile-source-remove', { sourceId: source.id }, owner.sessionToken);
  await expect(catalog).toContainText('当前账号没有已发布的工作区', { timeout: 15_000 });
  await expect(sourceRow).toHaveCount(0);
  assert.deepEqual(sourceRequests, []);
  assert.deepEqual(pageErrors, []);
  console.log('PASS Mac Agent registration and rename, Web account isolation, mobile layout, reload, source removal and no private origin requests');
} finally {
  await browser?.close();
  await workspace?.close();
  await friends?.close();
  await rm(directory, { recursive: true, force: true });
}
