// Two isolated AgentRoom installations, real HTTP and browser interactions.
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createPersonalServer } from '../apps/personal/server/index.mjs';
import { LocalAgentError } from '../apps/personal/server/local-agents.mjs';
const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium } = createRequire(require.resolve('@playwright/test'))('playwright');
const { expect } = require('@playwright/test');
const output = process.env.AGENTROOM_EVIDENCE_DIR || resolve('output/playwright/peer-devices');
await mkdir(output, { recursive: true });
const state = await mkdtemp(join(output, 'isolated-data-')), checks = [], errors = [];
const discovered = async () => ({ agents: [{ id: 'pi', name: 'Pi', installed: true, auth: { status: 'configured' }, execution: { supported: true } }] });
const sourceFailure = Promise.withResolvers();
const host = await createPersonalServer({ dataDir: join(state, 'host'), port: 0, staticDir: resolve(process.env.AGENTROOM_PEER_STATIC_DIR || 'apps/personal/dist'),
  codexCommand: '/missing-peer-device-codex', discoverLocalAgents: discovered, sharingAddresses: () => ['127.0.0.1'], sharingPort: 0, nodePollMs: 0,
  executeLocalAgent: async ({ toolSession, prompt }) => {
    if (prompt.includes('设备故障验收')) {
      await sourceFailure.promise;
      throw new LocalAgentError('mcp_inventory_timeout');
    }
    return { markdown: toolSession ? '我在工作室 Mac mini 上，可以使用工具。' : '我在工作室 Mac mini 上，已收到你的消息。' };
  } });
const peer = await createPersonalServer({ dataDir: join(state, 'peer'), port: 0, staticDir: resolve(process.env.AGENTROOM_PEER_STATIC_DIR || 'apps/personal/dist'),
  codexCommand: '/missing-peer-device-codex', discoverLocalAgents: async () => ({ agents: [] }), nodePollMs: 0, remotePollMs: 10 });
let browser;
const api = async (app, path, body) => {
  const response = await fetch(`http://127.0.0.1:${app.address().port}/api${path}`, { method: body ? 'POST' : 'GET', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const value = await response.json(); if (!response.ok) throw new Error(value.error?.message); return value;
};
const settings = async page => { await page.getByTestId('im-settings').click(); await page.getByTestId('personal-tab-connections').click(); };
try {
  await host.listen(); await peer.listen();
  await api(host, '/contacts');
  const contact = await api(host, '/contacts', { kind: 'agent', name: '研究伙伴', handle: 'researcher', binding: { type: 'local', localAgentId: 'pi' }, clientId: 'acceptance-role-first' });
  for (const app of [host, peer]) await api(app, '/workspace/onboarding', { action: 'complete', name: '设备测试', clientId: 'acceptance-onboarding-first' });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const source = await browser.newPage({ viewport: { width: 1280, height: 900 } }), target = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  for (const page of [source, target]) page.on('pageerror', error => errors.push(error.message));
  await source.goto(`http://127.0.0.1:${host.address().port}`); await settings(source);
  await expect(source.getByTestId('device-sharing-state')).toHaveText('未开启');
  await source.getByTestId('device-sharing-name').fill('工作室 Mac mini');
  await source.getByTestId('device-sharing-recipient').fill('127.0.0.1');
  await source.getByTestId(`device-share-${contact.id}`).check();
  await source.getByTestId('device-sharing-save').click();
  await expect(source.getByTestId('device-sharing-state')).toHaveText('共享中');
  const invitation = { url: await source.getByTestId('device-sharing-url').inputValue(), token: await source.getByTestId('device-sharing-token').inputValue() };
  await source.getByTestId('device-sharing-hide-invite').click();
  await source.getByTestId('device-sharing').screenshot({ path: join(output, 'sharing-desktop.png') });
  checks.push('sharing is opt-in and selected contacts have an explicit private invitation');
  await target.goto(`http://127.0.0.1:${peer.address().port}`); await settings(target);
  await target.getByTestId('personal-node-add').click(); await target.getByTestId('personal-node-paste').click();
  await target.getByTestId('personal-node-invitation').fill(JSON.stringify(invitation));
  await expect(target.getByTestId('personal-node-url')).toHaveValue(invitation.url);
  await target.getByTestId('personal-node-save').click(); await expect(target.getByTestId('personal-node-row')).toHaveCount(1);
  await target.getByTestId('personal-modal-close').click(); await target.getByTestId('im-nav-contacts').click();
  const imported = (await api(peer, '/contacts')).contacts.find(person => person.binding?.type === 'connection');
  const row = target.getByTestId(`im-contact-${imported.id}`);
  await expect(row).toContainText('研究伙伴'); await expect(row).toHaveAttribute('title', /工作室 Mac mini/);
  await expect(row.getByTestId('im-avatar')).toHaveAttribute('data-avatar-source', 'bottts');
  const sourceAvatar = await row.getByTestId('im-avatar-image').getAttribute('src');
  expect(imported.avatar).toEqual(contact.avatar);
  await expect(row.getByTestId('im-presence-dot')).toHaveAttribute('data-state', 'online');
  await expect(row.getByTestId('im-presence-dot')).toHaveAttribute('data-status', 'online');
  await row.click();
  await expect(target.getByTestId('im-agent-card-access')).toHaveText('可聊天和使用工具');
  await target.getByTestId('im-start-chat').click();
  await target.getByTestId('im-message-input').fill('你好，介绍一下你所在的设备。'); await target.getByTestId('im-send').click();
  await expect(target.getByTestId('im-message-content').last()).toContainText('可以使用工具', { timeout: 15_000 });
  checks.push('pasted invitation imports the selected contact and preserves device provenance and chat replies');
  await target.screenshot({ path: join(output, 'peer-chat-desktop.png') });
  await target.getByTestId('im-message-input').fill('设备故障验收'); await target.getByTestId('im-send').click();
  const runState = target.getByTestId('im-run-status').last();
  await expect(runState).toContainText('远端已接收，等待回复');
  sourceFailure.resolve();
  await expect(runState).toContainText('远端执行失败');
  await expect(runState).toContainText('读取 Codex 的 MCP 清单超时');
  await expect(runState).toContainText('本次未调用模型');
  const action = runState.getByTestId('im-run-recovery');
  await expect(action).toHaveText('查看执行记录');
  await action.click();
  await expect(target.getByTestId('im-conversation-details').getByTestId('im-execution-record').last()).toContainText('远端执行失败');
  await target.getByTestId('personal-modal-close').click();
  checks.push('delivered turns show remote wait and confirmed failures open the execution record');
  const node = (await api(peer, '/integrations')).nodes[0];
  await api(host, '/sharing', { enabled: false });
  await api(peer, `/nodes/${node.id}/check`, {}).catch(() => {}); await target.getByTestId('im-refresh').click();
  await expect(target.getByTestId('im-header-status')).toHaveCount(0);
  await expect(target.getByTestId('im-chat-info').getByTestId('im-avatar-image')).toHaveAttribute('src', sourceAvatar);
  const saved = peer.store.require('remote_node', node.id);
  peer.store.put('remote_node', { ...saved, lastSeenAt: new Date(Date.now() - 65_000).toISOString() });
  await target.getByTestId('im-refresh').click(); await expect(target.getByTestId('im-header-status')).toContainText('离线');
  await target.getByTestId('im-chat-info').click();
  const offlinePresence = target.getByTestId('im-agent-profile').getByTestId('im-contact-presence');
  await expect(offlinePresence).toHaveAttribute('data-status', 'offline');
  await expect(offlinePresence).toContainText('来源设备上次在线');
  await target.getByTestId('personal-modal-close').click();
  await target.setViewportSize({ width: 390, height: 844 }); await target.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  expect(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await target.screenshot({ path: join(output, 'peer-offline-narrow-dark.png') });
  await source.getByTestId('personal-modal-close').click(); await settings(source);
  await source.getByTestId('device-sharing-edit-grant').click();
  await expect(source.getByTestId('device-share-agent_pi')).not.toBeChecked();
  await expect(source.getByTestId(`device-share-${contact.id}`)).toBeChecked();
  await source.getByTestId('device-sharing-resume').click(); await expect(source.getByTestId('device-sharing-state')).toHaveText('共享中');
  await target.setViewportSize({ width: 1280, height: 900 });
  await api(peer, `/nodes/${node.id}/check`, {}); await target.getByTestId('im-refresh').click();
  await expect(target.getByTestId('im-header-status')).toContainText('在线');
  await api(host, `/contacts/${contact.id}`, { icon: 'compass', color: 'rose', avatar: null, version: contact.version, clientId: 'acceptance-update-source-avatar' });
  await api(peer, `/nodes/${node.id}/check`, {}); await target.getByTestId('im-refresh').click();
  await expect(target.getByTestId('im-chat-info').getByTestId('im-avatar')).toHaveAttribute('data-avatar-source', 'custom');
  checks.push('source avatar survives a disconnect and a later edit appears in the existing chat');
  checks.push('disconnect transitions through reconnecting to offline and the same enrollment recovers after re-enable');
  await source.getByTestId('device-sharing-revoke').click();
  await expect(source.getByTestId('device-sharing-revoke')).toHaveCount(0);
  await assertDeviceRevoked(invitation);
  checks.push('revoking one device invalidates its original invitation');
  expect(errors).toEqual([]);
} finally {
  sourceFailure.resolve();
  await browser?.close(); await peer.close(); await host.close();
  await writeFile(join(output, 'receipt.json'), JSON.stringify({ checks, errors, synthetic: true, browserFallback: 'Browser plugin not available; existing Playwright used' }, null, 2));
  await rm(state, { recursive: true, force: true });
  console.log(JSON.stringify({ checks, errors, output }));
}

async function assertDeviceRevoked({ url, token }) {
  const result = await fetch(`${url}/.well-known/agentroom-node.json`, { headers: { Authorization: `Bearer ${token}` } });
  expect(result.status).toBe(401);
}
