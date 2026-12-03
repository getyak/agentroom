import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { launchDesktopTest } from './desktop-test-env.mjs';

const { AGENTROOM_EVIDENCE_DIR, AGENTROOM_NATIVE_ROOT } = process.env;
assert.ok(AGENTROOM_EVIDENCE_DIR && AGENTROOM_NATIVE_ROOT, 'Set isolated evidence and the built Electron app root');
const loadDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { expect, _electron, request } = loadDesktop('@playwright/test');
process.umask(0o077);
const profile = await mkdtemp(join(AGENTROOM_EVIDENCE_DIR, 'draft-desktop-'));
const codes = new Map();
let clock = Date.now(), service, app, browser, page, originalChat;
const email = 'native-drafts@example.test';
const name = 'Native Drafts';
const model = process.env.AGENTROOM_OWNED_WORKSPACE_REAL_MODEL || 'gpt-6.1-sol';

async function companionPort() {
  const reservation = createServer();
  await new Promise((done, reject) => reservation.listen(0, '127.0.0.1', done).once('error', reject));
  const { port } = reservation.address();
  await new Promise((done, reject) => reservation.close(error => error ? reject(error) : done()));
  return port;
}

async function openDesktop() {
  app = await launchDesktopTest(_electron, {
    args: [resolve(AGENTROOM_NATIVE_ROOT)],
    env: { ...process.env, AGENTSTUDIO_USER_DATA_DIR: profile, AGENTSTUDIO_MOCK_KEYCHAIN: '1',
      AGENTROOM_FRIENDS_URL: service.origin, AGENTSTUDIO_WORKSPACE: 'personal', TMPDIR: AGENTROOM_EVIDENCE_DIR },
  });
  page = await app.firstWindow();
  await expect(page.getByTestId('im-app')).toBeVisible({ timeout: 20_000 });
}

async function desktop(path, body) {
  const result = await page.evaluate(command => window.agentStudioPersonal.request(command), {
    path: '/api' + path, method: body ? 'POST' : 'GET', ...(body && { body }),
  });
  assert.ok(result.status >= 200 && result.status < 300, `${path}: ${result.body?.error?.code || result.status}`);
  return result.body;
}

try {
  service = await openFriendsService({ dataDir: join(profile, 'friends'), clock: () => clock,
    sendCode: async (address, code) => { codes.set(address, code); } });
  browser = await request.newContext({ baseURL: service.origin, extraHTTPHeaders: { Origin: service.origin } });
  const act = async (action, fields) => {
    const response = await browser.post('/api/friends', { data: { action, ...fields } });
    const value = await response.json();
    assert.equal(response.status(), 200, `${action}: ${value.error?.code || response.status()}`);
    return value;
  };
  const webStart = await act('auth-start', { email });
  const { profile: account } = await act('auth-verify', { challengeId: webStart.challengeId, code: codes.get(email), name });
  const readDraft = async key => (await act('conversation-draft', { actorCode: account.code, key })).draft;

  await openDesktop();
  await expect.poll(async () => (await desktop('/bootstrap')).settings.codexAvailable, { timeout: 30_000 }).toBe(true);
  await desktop('/workspace/onboarding', { action: 'complete', name, clientId: randomUUID() });
  clock += 61_000;
  const macStart = await desktop('/friends', { action: 'auth-start', email });
  const mac = await desktop('/friends', { action: 'auth-verify', challengeId: macStart.challengeId, code: codes.get(email) });
  assert.equal(mac.profile.code, account.code);
  const { contacts: [agent] } = await desktop('/contacts/local', { agentIds: ['codex'], clientId: randomUUID() });
  const configured = await desktop('/contacts/' + agent.id, { version: agent.version, clientId: randomUUID(),
    configuration: { modelMode: 'fixed', provider: 'openai', model, thinking: 'low' } });
  assert.equal(configured.execution?.model, model);
  const second = await desktop('/contacts', { kind: 'agent', name: 'Second workspace Agent', handle: 'second_draft',
    binding: { type: 'local', localAgentId: 'codex' }, clientId: randomUUID() });
  const createChat = contact => desktop('/chats', { kind: 'direct', memberIds: [contact.id], clientId: randomUUID() });
  const [firstChat, secondChat] = [await createChat(agent), await createChat(second)];
  originalChat = firstChat.id;
  await app.close();
  app = undefined;

  const port = await companionPort(), sourceId = randomUUID(), personal = join(profile, 'personal');
  await mkdir(personal, { recursive: true, mode: 0o700 });
  await writeFile(join(personal, 'mobile-companion.json'), JSON.stringify({
    port, publicOrigin: `http://127.0.0.1:${port}`, sourceId, ownerCode: account.code,
    pairingCodeHash: createHash('sha256').update(randomUUID()).digest('hex'),
    sourceName: 'Native Draft Acceptance', agentIds: [agent.id, second.id],
  }), { mode: 0o600 });
  await openDesktop();
  const keyFor = chat => `workspace/${sourceId}/${chat.id}`;
  await expect.poll(async () => (await desktop('/bootstrap')).threads.filter(
    thread => [firstChat.id, secondChat.id].includes(thread.id) && thread.conversationPreferenceReady).length,
  { timeout: 30_000 }).toBe(2);
  const select = chat => page.getByTestId(`im-chat-${chat.id}`).click();
  const composer = page.getByTestId('im-message-input');
  const firstKey = keyFor(firstChat), secondKey = keyFor(secondChat);
  const before = await readDraft(firstKey);
  const seed = 'Join NativeDraft- and 7342 without spaces. Reply only with the joined text';
  await act('conversation-draft-set', { actorCode: account.code, key: firstKey, version: before.version, text: seed });
  await select(firstChat);
  await expect(composer).toHaveValue(seed);
  await select(secondChat);
  await expect(composer).toHaveValue('');
  await app.context().setOffline(true);
  await composer.fill('A different unsent workspace draft');
  await select(firstChat);
  await expect(composer).toHaveValue(seed);
  await select(secondChat);
  await expect(composer).toHaveValue('A different unsent workspace draft');
  await app.context().setOffline(false);
  await expect.poll(async () => (await readDraft(secondKey)).text).toBe('A different unsent workspace draft');
  console.log('PASS macOS returns to the correct unsent draft while switching between indexed Agent conversations');

  await select(firstChat);
  await expect(composer).toHaveValue(seed);
  await composer.fill(seed + '.');
  await expect.poll(async () => (await readDraft(firstKey)).text).toBe(seed + '.');
  await page.getByTestId('im-send').click();
  await select(secondChat);
  await expect.poll(async () => (await readDraft(firstKey)).text, { timeout: 30_000 }).toBe('');
  await expect(composer).toHaveValue('A different unsent workspace draft');
  await expect.poll(async () => (await desktop('/threads/' + firstChat.id)).status, { timeout: 150_000 })
    .toMatch(/^(completed|blocked|failed|unknown)$/);
  const delivered = await desktop('/threads/' + firstChat.id);
  assert.equal(delivered.status, 'completed');
  assert.equal(delivered.messages.filter(message => message.role === 'user' && message.text === seed + '.').length, 1);
  assert.ok(delivered.messages.some(message => message.role === 'assistant' && /NativeDraft-7342/.test(message.text)));
  assert.ok(delivered.runs.some(run => run.status === 'completed' && run.localAgentId === 'codex' && run.executionSnapshot?.model === model));
  console.log('PASS a real Codex send clears only the original draft and preserves the other composer');
} catch (error) {
  if (originalChat && page) {
    const thread = await desktop('/threads/' + originalChat).catch(() => undefined);
    console.error('Original workspace after failure', JSON.stringify({ status: thread?.status,
      userMessages: thread?.messages?.filter(message => message.role === 'user').length }));
  }
  throw error;
} finally {
  await app?.close();
  await browser?.dispose();
  await service?.close();
  await rm(profile, { force: true, recursive: true });
}
