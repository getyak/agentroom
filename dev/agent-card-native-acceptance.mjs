import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { launchDesktopTest } from './desktop-test-env.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { _electron, expect } = requireDesktop('@playwright/test');
const { AGENTROOM_AGENT_CARD_STATIC_DIR, AGENTROOM_NATIVE_ROOT, AGENTROOM_EVIDENCE_DIR } = process.env;
if (![AGENTROOM_AGENT_CARD_STATIC_DIR, AGENTROOM_NATIVE_ROOT, AGENTROOM_EVIDENCE_DIR].every(Boolean)) {
  throw new Error('Set the guarded site, native app root, and evidence directories');
}
const dataDir = await mkdtemp(join(AGENTROOM_EVIDENCE_DIR, 'agent-card-native-'));
let service;
let application;
const token = () => randomBytes(32).toString('base64url');

try {
  let code;
  service = await openFriendsService({ dataDir: join(dataDir, 'friends'), staticDir: resolve(AGENTROOM_AGENT_CARD_STATIC_DIR),
    sendCode: async (_email, value) => { code = value; } });
  let ownerToken = token();
  const endpoint = `${service.origin}/api/friends`;
  async function action(action, input = {}, browser = false) {
    const response = await fetch(endpoint, { method: 'POST', headers: { Origin: service.origin, 'Content-Type': 'application/json',
      ...(browser ? (guestCookie && { Cookie: guestCookie }) : { Authorization: `Bearer ${ownerToken}` }) },
    body: JSON.stringify({ action, ...input }) });
    const result = await response.json();
    assert.equal(response.status, 200, `${action}: ${result.error?.code || response.status}`);
    if (browser && response.headers.has('set-cookie')) guestCookie = response.headers.get('set-cookie').split(';')[0];
    return result;
  }
  let guestCookie;
  const { challengeId } = await action('auth-start', { email: 'native-card-owner@example.test' });
  ({ sessionToken: ownerToken } = await action('auth-verify', { challengeId, code, name: 'Native card owner' }));
  const { card } = await action('card-create', { clientId: randomUUID(), localAgentId: 'agent_codex', name: 'Native test Agent',
    description: 'Synthetic native acceptance', audience: 'public',
    profile: { harness: 'codex', color: 'teal', icon: 'auto', model: { name: 'native-model', provider: 'openai' } } });
  await action('card-open', { token: card.token, nickname: 'Guest' }, true);
  await action('card-send', { token: card.token, clientId: randomUUID(), text: 'Hello from the Web' }, true);
  const { requests } = await action('card-inbox');
  await action('card-decide', { conversationId: requests[0].id, requestId: requests[0].requestId, decision: 'once' });
  const { jobs } = await action('card-work');
  const claim = { jobId: jobs[0].id, claim: token() };
  await action('card-claim', claim);
  await action('card-finish', { ...claim, text: 'Reply for the same conversation' });
  const { handoff } = await action('card-handoff', { token: card.token }, true);

  application = await launchDesktopTest(_electron, {
    args: [resolve(AGENTROOM_NATIVE_ROOT)],
    env: { ...process.env, AGENTSTUDIO_USER_DATA_DIR: join(dataDir, 'profile'), AGENTSTUDIO_MOCK_KEYCHAIN: '1',
      AGENTROOM_FRIENDS_URL: service.origin, AGENTSTUDIO_WORKSPACE: 'personal', TMPDIR: dataDir },
    ...(process.env.AGENTROOM_NATIVE_ELECTRON && { executablePath: process.env.AGENTROOM_NATIVE_ELECTRON }),
  }, { runtimePath: process.env.AGENTROOM_NATIVE_ELECTRON });
  await application.firstWindow();
  const target = `agentroom://friends?origin=${encodeURIComponent(service.origin)}#card=${card.token}&handoff=${handoff}`;
  const windowPromise = application.waitForEvent('window');
  await application.evaluate(({ app }, url) => { app.emit('open-url', { preventDefault() {} }, url); }, target);
  const cardWindow = await windowPromise;
  await expect(cardWindow.getByTestId('agent-share-name')).toHaveText('Native test Agent');
  await expect(cardWindow.getByTestId('agent-share-message-agent')).toContainText('Reply for the same conversation');
  await cardWindow.getByTestId('agent-share-profile-open').click();
  await expect(cardWindow.getByTestId('agent-shared-model')).toContainText('native-model');
  await expect(cardWindow.getByTestId('agent-shared-profile').getByTestId('agent-share-description')).toHaveText('Synthetic native acceptance');
  await cardWindow.getByTestId('personal-modal-close').click();
  await expect(cardWindow.getByTestId('agent-share-open-mac')).toHaveCount(0);
  assert.equal(await cardWindow.evaluate(() => typeof window.agentStudioPersonal), 'undefined');
  assert.equal(await cardWindow.evaluate(() => typeof window.require), 'undefined');
  await expect.poll(() => cardWindow.url()).not.toContain('handoff');
  await cardWindow.reload();
  await expect(cardWindow.getByTestId('agent-share-message-agent')).toContainText('Reply for the same conversation');
  console.log('PASS Electron open-url handler, isolated window, same conversation and reload');
} finally {
  await application?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
