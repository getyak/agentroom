import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchDesktopTest } from './desktop-test-env.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { _electron, expect } = requireDesktop('@playwright/test');
const evidence = process.env.AGENTROOM_EVIDENCE_DIR || process.env.DEV_ARTIFACT_DIR;
assert.ok(evidence && isAbsolute(evidence), 'Set an absolute evidence directory');
await mkdir(evidence, { recursive: true });
const profile = await mkdtemp(join(evidence, 'discovery-native-profile-'));
const desktopRoot = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
let address, application;
let cardReads = 0;
let taskCalls = 0;
const provider = createServer((request, response) => {
  if (request.method !== 'GET' || request.url !== '/.well-known/agent-card.json') {
    taskCalls++;
    response.writeHead(404).end();
    return;
  }
  cardReads++;
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
    name: '桌面合成发现助手', description: '通过桌面 IPC 预览并连接。',
    capabilities: {}, skills: [{ id: 'preview', name: '合成预览', description: '验收当前应用' }],
    supportedInterfaces: [{ url: address + '/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
  }));
});

try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  address = 'http://127.0.0.1:' + provider.address().port;
  application = await launchDesktopTest(_electron, {
    args: [desktopRoot],
    env: {
      ...process.env,
      AGENTSTUDIO_WORKSPACE: 'personal',
      AGENTSTUDIO_USER_DATA_DIR: profile,
      AGENTSTUDIO_MOCK_KEYCHAIN: '1',
      AGENTSTUDIO_CODEX_BIN: join(profile, 'no-codex'),
      AGENTSTUDIO_CLAUDE_BIN: join(profile, 'no-claude'),
      AGENTSTUDIO_PI_BIN: join(profile, 'no-pi'),
      AGENTSTUDIO_GEMINI_BIN: join(profile, 'no-gemini'),
      AGENTSTUDIO_OPENCODE_BIN: join(profile, 'no-opencode'),
    },
    timeout: 30_000,
  });
  const page = await application.firstWindow();
  await expect(page.getByTestId('im-app')).toBeVisible();
  const request = async (path, body) => page.evaluate(({ path, body }) => window.agentStudioPersonal.request({
    path: '/api' + path, method: body ? 'POST' : 'GET', ...(body && { body }),
  }), { path, body });
  assert.match(page.url(), /^file:/);
  const onboarding = await request('/workspace/onboarding', {
    action: 'complete', name: '独立桌面验收', clientId: 'synthetic-native-discovery-onboarding',
  });
  assert.equal(onboarding.status, 200, onboarding.body?.error?.code);
  await page.getByTestId('im-nav-discover').click();
  const search = page.getByTestId('discovery-search');
  await search.fill(address + '/.well-known/agent-card.json');
  await search.press('Enter');
  const preview = page.getByTestId('discovery-preview');
  await expect(preview).toContainText('桌面合成发现助手');
  await expect(preview).toContainText(address + '/rpc');
  assert.equal(cardReads, 1);
  assert.equal((await request('/connections')).body.connections.length, 0);
  await page.screenshot({ path: join(evidence, 'discovery-native-preview.png') });
  await preview.getByTestId('discovery-preview-confirm').click();
  await expect(page.getByTestId('im-chat-info')).toContainText('桌面合成发现助手');
  const thread = new URL(page.url()).searchParams.get('thread');
  assert.ok(thread);
  assert.equal((await request('/connections')).body.connections.length, 1);
  assert.equal(cardReads, 2);
  assert.equal(taskCalls, 0);
  console.log('PASS desktop preload, utility preview and confirmation open one A2A chat without dispatch');
} finally {
  await application?.close();
  provider.closeAllConnections();
  if (provider.listening) await new Promise(resolve => provider.close(resolve));
  await rm(profile, { recursive: true, force: true });
}
