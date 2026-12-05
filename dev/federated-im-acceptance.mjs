import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, openSync, closeSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { launchDesktopTest } from './desktop-test-env.mjs';

const root = resolve(import.meta.dirname, '..');
const remoteClient = process.env.AGENTROOM_EVAL_CLIENT === '1';
const requireDesktop = createRequire(join(root, 'apps/desktop/package.json'));
const requirePlaywright = remoteClient ? requireDesktop : createRequire(requireDesktop.resolve('@playwright/test'));
const { _electron } = requirePlaywright('playwright');
const artifact = process.env.AGENTROOM_EVIDENCE_DIR;
const python = process.env.AGENTROOM_SYNAPSE_PYTHON;
assert(artifact, 'Set AGENTROOM_EVIDENCE_DIR');
const appRoot = resolve(process.env.AGENTROOM_MATRIX_APP_ROOT || join(root, 'apps/desktop'));
const runtimePath = process.env.AGENTROOM_ELECTRON_EXECUTABLE;
let testComposer = process.env.AGENTROOM_EVAL_COMPOSER === '1';
let testGroupComposer = process.env.AGENTROOM_EVAL_COMPOSER_GROUP === '1';
const testAgentComposer = process.env.AGENTROOM_EVAL_COMPOSER_AGENT === '1';
const testAgentLifecycle = process.env.AGENTROOM_EVAL_AGENT_LIFECYCLE === '1';
let testQuotes = process.env.AGENTROOM_EVAL_QUOTES === '1';
const testQuoteUnavailable = process.env.AGENTROOM_EVAL_QUOTE_UNAVAILABLE === '1';
const testDrafts = process.env.AGENTROOM_EVAL_DRAFTS === '1';
const testCards = process.env.AGENTROOM_EVAL_CONTACT_CARDS === '1';
const draftOriginal = '回执中断后只发送一次 👍🏽\n确认草稿保留';
const draftNewer = '下一封消息仍在草稿里 🇨🇳';
let draftEventId;
const quoteSeedText = '有两位不同发送者的同文引用样例';
const quoteReplyText = '> 这是我写的第一行。\n这条回复引用另一位发送者的同文消息。';
let quoteOriginalId;
let testReactions = process.env.AGENTROOM_EVAL_REACTIONS === '1';
const reactionSeed = 'Federated encrypted reply from Bob';
const requestedAgentModel = process.env.AGENTROOM_EVAL_CODEX_MODEL;
const composerGroupTitle = '跨服表情验收群';
const rejectedGroupTitle = '拒绝跨服群邀请';
const composerText = '确认👍🏽表情\n下一行🇨🇳👨‍👩‍👧‍👦';
const testOwnAgent = process.env.AGENTROOM_EVAL_OWN_AGENT === '1';
const testAgentCardMention = process.env.AGENTROOM_EVAL_AGENT_CARD_MENTION === '1';
const mentionedCardName = 'Travel Researcher';
const mentionedCardCaption = '你可能会喜欢这个伙伴。';
let testFriendOnboarding = process.env.AGENTROOM_EVAL_FRIEND_ONBOARDING === '1';
const friendAgentName = 'Arrival Storyteller';
const passiveAgentName = 'Claude Profile Only';
const ownAgentQuestion = "Repeat Bob's first message in this chat exactly";
const ownAgentAnswer = 'Federated encrypted reply from Bob';
const children = [];

async function port() {
  const socket = createServer();
  await new Promise((accept, reject) => socket.once('error', reject).listen(0, '127.0.0.1', accept));
  const address = socket.address().port;
  await new Promise((accept, reject) => socket.close(error => error ? reject(error) : accept()));
  return address;
}

async function waitForServer(endpoint, process) {
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) {
    assert.equal(process.exitCode, null, 'Synapse exited before serving requests');
    try {
      const response = await fetch(`${endpoint}/_matrix/client/versions`, { signal: AbortSignal.timeout(750) });
      if (response.ok) return;
    } catch { /* Startup may still be binding the socket. */ }
    await delay(200);
  }
  throw new Error('Synapse did not become ready');
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(accept => { child.once('exit', accept); child.kill('SIGTERM'); });
}

async function homeserver(label, managedSecret) {
  const dir = join(artifact, label);
  mkdirSync(dir, { mode: 0o700 });
  const clientPort = await port(), federationPort = await port();
  const serverName = `127.0.0.1:${federationPort}`;
  const endpoint = `http://127.0.0.1:${clientPort}`;
  const config = join(dir, 'homeserver.yaml');
  const cert = join(dir, 'tls.crt'), key = join(dir, 'tls.key');
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  writeFileSync(config, JSON.stringify({
    server_name: serverName, public_baseurl: `${endpoint}/`, report_stats: false,
    pid_file: join(dir, 'synapse.pid'), signing_key_path: join(dir, 'signing.key'), media_store_path: join(dir, 'media'),
    tls_certificate_path: cert, tls_private_key_path: key,
    suppress_key_server_warning: true, trusted_key_servers: [], presence: { enabled: true },
    enable_registration: true, enable_registration_without_verification: true,
    federation_verify_certificates: false, ip_range_blacklist: [],
    ...(managedSecret && { jwt_config: { enabled: true, algorithm: 'HS256', secret: managedSecret,
      issuer: 'agentroom-friends', audiences: ['agentroom-matrix'] } }),
    database: { name: 'sqlite3', args: { database: join(dir, 'synapse.sqlite') } },
    listeners: [
      { type: 'http', port: clientPort, bind_addresses: ['127.0.0.1'], tls: false, resources: [{ names: ['client'] }] },
      { type: 'http', port: federationPort, bind_addresses: ['127.0.0.1'], tls: true, resources: [{ names: ['federation'] }] },
    ],
  }), { mode: 0o600 });
  execFileSync(python, ['-m', 'synapse.app.homeserver', '--config-path', config, '--generate-keys'], { cwd: dir, stdio: 'ignore' });
  const logs = openSync(join(dir, 'synapse.log'), 'w', 0o600);
  const child = spawn(python, ['-m', 'synapse.app.homeserver', '--config-path', config], {
    cwd: dir, stdio: ['ignore', logs, logs],
  });
  closeSync(logs);
  children.push(child);
  await waitForServer(endpoint, child);
  return { endpoint, serverName, stop: () => stopServer(child),
    account: username => ({ endpoint, username, password: randomBytes(24).toString('base64url'), mxid: `@${username}:${serverName}` }) };
}

async function desktop(label, callback, evaluationId = '', extraEnv = {}, lockPath) {
  const profile = join(artifact, `profile-${label}${evaluationId ? `-${evaluationId}` : ''}`);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const app = await launchDesktopTest(_electron, {
    args: [appRoot],
    timeout: 60_000,
    env: { ...process.env, ...extraEnv, AGENTSTUDIO_USER_DATA_DIR: profile, AGENTSTUDIO_MOCK_KEYCHAIN: '1' },
  }, { runtimePath, lockPath });
  try {
    let page;
    for (let attempts = 0; attempts < 80 && !page; attempts++) {
      page = app.windows().find(window => window.url().endsWith('/personal/index.html'));
      if (!page) await delay(250);
    }
    if (!page) {
      const details = await app.evaluate(({ app, BrowserWindow }) => ({ ready: app.isReady(), appPath: app.getAppPath(),
        windows: BrowserWindow.getAllWindows().map(window => ({ loading: window.webContents.isLoading(), url: window.webContents.getURL() })),
      })).catch(() => null);
      console.error('Native desktop startup', label, JSON.stringify(details));
    }
    assert(page, 'The personal desktop window was not available');
    await page.getByTestId('im-app').waitFor({ timeout: 20_000 });
    try { await callback(page); }
    catch (error) {
      const status = await page.evaluate(() => window.agentStudioPersonal?.matrix({ action: 'status' })).catch(() => null);
      console.error('Matrix desktop fixture', label, JSON.stringify({
        state: status?.state,
        rooms: status?.rooms.map(({ kind, membership, accepted, peerMembership }) => ({ kind, membership, accepted, peerMembership })),
        accountVisible: await page.getByTestId('matrix-account').isVisible().catch(() => false),
        friendRows: await page.getByTestId('matrix-room-row').count().catch(() => 0),
        chatVisible: await page.getByTestId('matrix-timeline').isVisible().catch(() => false),
      }));
      throw error;
    }
  } finally { await app.close(); }
}

async function matrixAccount(page, expectedMxid, credentials) {
  if (credentials) {
    await page.getByTestId('im-settings').click();
    await page.getByTestId('personal-tab-account').click();
    await page.getByTestId('matrix-advanced').click();
    await page.getByTestId('matrix-register-toggle').click();
    await page.getByTestId('matrix-homeserver').fill(credentials.endpoint);
    await page.getByTestId('matrix-username').fill(credentials.username);
    await page.getByTestId('matrix-password').fill(credentials.password).catch(() => { throw new Error('The Matrix password field is unavailable'); });
    await page.getByTestId('matrix-login-submit').click();
    await page.getByTestId('matrix-connection').waitFor({ timeout: 25_000 });
    await page.getByTestId('personal-modal-close').click();
  }
  await page.getByTestId('im-nav-contacts').click();
  await page.getByTestId('im-friends-open').click();
  await page.getByTestId('friends-matrix-invite-open').waitFor({ timeout: 25_000 });
  const status = await page.evaluate(() => window.agentStudioPersonal.matrix({ action: 'status' }));
  assert.equal(status.account?.mxid, expectedMxid, 'Unexpected Matrix account in the isolated desktop profile');
  if (testFriendOnboarding) await page.waitForFunction(async () =>
    (await window.agentStudioPersonal.matrix({ action: 'status' })).account?.identityReady === true,
  undefined, { timeout: 30_000 });
}

async function assertMessage(page, text) {
  await page.getByTestId('matrix-message-text').filter({ hasText: text }).waitFor({ timeout: 30_000 });
}

async function requestMatrixFriend(page, address, peer) {
  await page.getByTestId('friends-search').fill(address);
  await page.getByTestId('friends-find').click();
  const preview = page.getByTestId('friends-matrix-result').filter({ hasText: peer });
  await preview.waitFor({ timeout: 20_000 });
  assert.equal(await page.getByTestId('matrix-outgoing').count(), 0, 'Preview must not send a request');
  await preview.getByTestId('friends-matrix-request').click();
  await page.getByTestId('matrix-outgoing').waitFor({ timeout: 20_000 });
}

async function readSyncedContactManagement(account, peer, expected) {
  const login = await fetch(`${account.endpoint}/_matrix/client/v3/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'm.login.password', identifier: { type: 'm.id.user', user: account.mxid }, password: account.password }),
  });
  assert.equal(login.status, 200, 'The separate owner device must authenticate');
  const { access_token: token } = await login.json();
  const headers = { Authorization: `Bearer ${token}` };
  try {
    const key = createHash('sha256').update(peer).digest('hex');
    for (const [field, value] of Object.entries(expected)) {
      const type = `com.agentstudio.contact.preferences.v1.${key}.${field}`;
      const url = `${account.endpoint}/_matrix/client/v3/user/${encodeURIComponent(account.mxid)}/account_data/${type}`;
      const response = await fetch(url, { headers });
      assert.equal(response.status, 200, `${field} must be saved in the owner's account`);
      assert.deepEqual(await response.json(), { value });
    }
  } finally {
    await fetch(`${account.endpoint}/_matrix/client/v3/logout`, { method: 'POST', headers });
  }
}

async function verifyFriendshipParity(a, b) {
  const evaluationId = randomBytes(12).toString('hex');
  const message = '好友关系验收消息';
  const alias = '好友关系验收备注';
  const note = '这条笔记只保存在我自己的联系人资料里。';
  const label = '验收标签';
  await desktop('parity-recipient', async page => {
    await matrixAccount(page, b.mxid, b);
    const status = await page.evaluate(() => window.agentStudioPersonal.matrix({ action: 'status' }));
    assert.equal(status.account.sharePresence, false);
  }, evaluationId);
  await desktop('parity-sender', async page => {
    await matrixAccount(page, a.mxid, a);
    await requestMatrixFriend(page, `https://matrix.to/#/${encodeURIComponent(b.mxid)}`, b.mxid);
  }, evaluationId);
  await desktop('parity-recipient', async page => {
    await matrixAccount(page, b.mxid);
    const invitation = page.getByTestId('matrix-invitation').filter({ hasText: a.mxid });
    await invitation.getByTestId('matrix-accept').click({ timeout: 30_000 });
    await page.getByTestId('matrix-composer').fill(message, { timeout: 40_000 });
    await page.getByTestId('matrix-send').click();
    await assertMessage(page, message);
  }, evaluationId);
  await verifyFriendPresence(a, b, { clientName: 'parity-sender', evaluationId, name: 'bob' });
  await desktop('parity-sender', async page => {
    await matrixAccount(page, a.mxid);
    const friends = page.getByTestId('matrix-account');
    await friends.getByTestId('matrix-room-row').click({ timeout: 30_000 });
    await assertMessage(page, message);
    await page.getByTestId('matrix-message-contact').first().click();
    const card = page.getByTestId('matrix-contact-card');
    assert.equal(await card.getByTestId('matrix-contact-server').isVisible(), false);
    await card.getByTestId('matrix-contact-agents-received').waitFor();
    await card.getByTestId('matrix-contact-agents-shared').waitFor();
    await card.getByTestId('matrix-contact-account-toggle').click();
    assert.equal(await card.getByTestId('matrix-contact-mxid').innerText(), b.mxid);
    assert.equal(await card.getByTestId('matrix-contact-server').innerText(), b.mxid.slice(b.mxid.indexOf(':') + 1));
    await card.getByTestId('matrix-contact-alias').click();
    await card.getByTestId('matrix-contact-alias-input').fill(alias);
    await card.getByTestId('matrix-contact-alias-save').click();
    await card.getByTestId('matrix-contact-alias-form').waitFor({ state: 'hidden' });
    await assertContactCard(page, alias);
    await card.getByTestId('matrix-contact-note').click();
    await card.getByTestId('matrix-contact-note-input').fill(note);
    await card.getByTestId('matrix-contact-note-save').click();
    await card.getByTestId('matrix-contact-private-note').filter({ hasText: note }).waitFor();
    await card.getByTestId('contact-label-edit').click();
    await card.getByTestId('contact-label-input').fill(label);
    await card.getByTestId('contact-label-add').click();
    await card.getByTestId('contact-label-edit').click();
    const pin = card.getByTestId('matrix-contact-pin');
    const archive = card.getByTestId('matrix-contact-archive');
    await pin.click();
    await page.waitForFunction(async peer => (await window.agentStudioPersonal.matrix({ action: 'status' }))
      .rooms.find(room => room.peerMxid === peer)?.contactPreferences?.pinned === true, b.mxid);
    await archive.click();
    await page.waitForFunction(async peer => (await window.agentStudioPersonal.matrix({ action: 'status' }))
      .rooms.find(room => room.peerMxid === peer)?.contactPreferences?.archived === true, b.mxid);
    await readSyncedContactManagement(a, b.mxid, { alias, note, labels: [label], pinned: true, archived: true });
    await archive.click();
    await page.waitForFunction(async peer => (await window.agentStudioPersonal.matrix({ action: 'status' }))
      .rooms.find(room => room.peerMxid === peer)?.contactPreferences?.archived === false, b.mxid);
    await card.getByTestId('matrix-contact-account-toggle').click();
    await page.getByTestId('personal-modal-close').click();

    await openFriendsPanel(page);
    const remove = friends.getByTestId('matrix-friend-remove');
    await remove.click();
    await friends.getByTestId('matrix-friend-remove-confirm').click();
    await remove.waitFor({ state: 'hidden' });
    await page.getByTestId('friends-search').fill(b.mxid);
    await page.getByTestId('friends-find').click();
    await page.getByTestId('friends-matrix-request').waitFor();
    console.log('PASS friend preview, confirmation, encrypted message, cross-device preferences, removal and new invitation');
  }, evaluationId);
}

async function verifyFriendPresence(a, b, {
  clientName = 'alice', evaluationId, name = testFriendOnboarding ? 'Bob River' : 'bob',
} = {}) {
  const login = await fetch(`${b.endpoint}/_matrix/client/v3/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'm.login.password', identifier: { type: 'm.id.user', user: b.mxid }, password: b.password }),
  });
  assert.equal(login.status, 200);
  const fixture = await login.json();
  assert.equal(fixture.user_id, b.mxid);
  const headers = { Authorization: `Bearer ${fixture.access_token}`, 'Content-Type': 'application/json' };
  const statusURL = mxid => `${b.endpoint}/_matrix/client/v3/presence/${encodeURIComponent(mxid)}/status`;
  const setPeerState = async presence => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const response = await fetch(statusURL(b.mxid), { method: 'PUT', headers, body: JSON.stringify({ presence }) });
      if (response.status === 200) return;
      assert.equal(response.status, 429, 'Synthetic Matrix presence update failed');
      const { retry_after_ms: retryAfter } = await response.json();
      assert(Number.isFinite(retryAfter) && retryAfter >= 0 && Date.now() + retryAfter < deadline);
      await delay(retryAfter + 100);
    }
    assert.fail('Synthetic Matrix presence update stayed rate limited');
  };
  try {
    await desktop(clientName, async page => {
      await matrixAccount(page, a.mxid);
      await page.getByTestId('personal-modal').getByTestId('matrix-room-row').filter({ hasText: name }).click({ timeout: 30_000 });
      const header = page.getByTestId('matrix-chat-contact');
      const row = page.getByTestId('im-list-scroll').getByTestId('matrix-room-row').filter({ hasText: name });
      const dot = row.getByTestId('im-presence-dot');
      await setPeerState('online');
      await header.getByTestId('im-header-status').filter({ hasText: '在线' }).waitFor({ timeout: 30_000 });
      assert.equal(await dot.getAttribute('data-state'), 'online');
      await header.click();
      const card = page.getByTestId('matrix-contact-card');
      await card.getByTestId('matrix-contact-presence').filter({ hasText: '在线' }).waitFor();
      await setPeerState('unavailable');
      await card.getByTestId('matrix-contact-presence').filter({ hasText: '暂离' }).waitFor({ timeout: 30_000 });
      await page.getByTestId('personal-modal-close').click();
      await setPeerState('offline');
      await header.getByTestId('im-header-status').filter({ hasText: '离线' }).waitFor({ timeout: 30_000 });
      assert.equal(await dot.getAttribute('data-state'), 'offline');
      await page.getByTestId('im-nav-contacts').click();
      await page.getByTestId('matrix-contact-row').getByTestId('matrix-contact-presence').filter({ hasText: '离线' }).waitFor();

      await page.getByTestId('im-settings').click();
      await page.getByTestId('personal-tab-account').click();
      const setting = page.getByTestId('matrix-share-presence');
      assert.equal(await setting.isChecked(), false);
      await setting.click();
      await page.waitForFunction(async () => (await window.agentStudioPersonal.matrix({ action: 'status' })).account?.sharePresence === true);
      const deadline = Date.now() + 55_000;
      let published;
      while (Date.now() < deadline && published !== 'online') {
        const response = await fetch(statusURL(a.mxid), { headers });
        assert.equal(response.status, 200);
        published = (await response.json()).presence;
        if (published !== 'online') await delay(500);
      }
      assert.equal(published, 'online');
      await setting.click();
      await page.waitForFunction(async () => (await window.agentStudioPersonal.matrix({ action: 'status' })).account?.sharePresence === false);
      console.log('PASS friend presence in chat, avatar, contact directory and contact card');
    }, evaluationId);
  } finally {
    await fetch(`${b.endpoint}/_matrix/client/v3/logout`, { method: 'POST', headers });
  }
}

async function assertContactCard(page, nickname) {
  const card = page.getByTestId('matrix-contact-card').filter({ hasText: new RegExp(nickname, 'i') });
  await card.getByTestId('matrix-contact-send').waitFor();
  assert.match(await card.innerText(), new RegExp(nickname, 'i'));
  const avatarLabel = (await card.getByTestId('im-avatar').getAttribute('aria-label'))?.toLowerCase();
  assert([nickname, `${nickname}：在线`, `${nickname}：离线`].includes(avatarLabel), 'The avatar must announce the contact name');
}

async function verifyContactServer(page, mxid, name, screenshot, copy = false) {
  await assertContactCard(page, name);
  const card = page.getByTestId('matrix-contact-card');
  const server = card.getByTestId('matrix-contact-server');
  assert.equal(await server.isVisible(), false);
  assert.equal(await card.getByTestId('matrix-contact-mxid').isVisible(), false);
  await card.getByTestId('matrix-contact-account-toggle').click();
  await server.waitFor();
  assert.equal(await server.innerText(), mxid.slice(mxid.indexOf(':') + 1));
  assert.equal(await card.getByTestId('matrix-contact-mxid').innerText(), mxid);
  if (copy) {
    await card.getByTestId('matrix-contact-copy').click();
    await card.getByTestId('matrix-contact-copy-status').filter({ hasText: '已复制 Matrix 账号' }).waitFor();
    await page.screenshot({ path: join(artifact, 'contact-entry-account-copied.png') });
  }
  await card.getByTestId('matrix-contact-account-toggle').click();
  await page.screenshot({ path: join(artifact, `contact-entry-${screenshot}.png`) });
}

async function expectVisibility(locator, checked) {
  await locator.waitFor();
  await locator.page().waitForFunction(({ id, checked }) => Array.from(document.querySelectorAll('[data-testid]'))
    .some(element => element.getAttribute('data-testid') === id && element.getAttribute('aria-checked') === checked),
  { id: await locator.getAttribute('data-testid'), checked });
}

async function assertRestoredFocus(locator) {
  assert.equal(await locator.evaluate(button => button === document.activeElement), true);
}

async function checkInvitationSelection(page, invitation) {
  const registered = await page.evaluate(async () => {
    const bridge = window.agentStudioPersonal;
    if (!bridge) throw new Error('Personal desktop bridge unavailable');
    const found = await bridge.request({ method: 'GET', path: '/api/contacts' });
    if (found.status !== 200) throw new Error('Could not discover local Agents');
    const names = [];
    for (const [backend, name] of [['codex', 'B1 Invite Eval'], ['pi', 'B2 Invite Eval']]) {
      const base = found.body.contacts?.find(item => item.id === `agent_${backend}`);
      if (base?.availability !== 'ready') throw new Error(`${backend} is unavailable on the source host`);
      const reply = await bridge.request({ method: 'POST', path: '/api/contacts', body: {
        clientId: crypto.randomUUID(), kind: 'agent', name, handle: `eval-invite-${backend}`, binding: { type: 'local', localAgentId: backend },
      } });
      if (reply.status !== 201) throw new Error(`Could not register ${backend} role`);
      names.push(reply.body.name);
    }
    return names;
  });
  const selector = invitation.getByTestId('federated-agent-selector');
  for (const name of registered) await selector.filter({ hasText: name }).waitFor({ timeout: 25_000 });
  const choices = selector.getByTestId('federated-agent-select');
  const count = await choices.count();
  assert(count >= registered.length);
  for (let index = 0; index < count; index++) assert(await choices.nth(index).isChecked(), 'An eligible Agent was not selected by default');
  await choices.first().uncheck();
  assert(!await choices.first().isChecked() && await choices.nth(1).isChecked(), 'Per-Agent choices were not independent');
  console.log(`Owner invitation defaulted to ${count} selected Agents and allowed deselecting one`);
}

async function verifyEmojiComposer(page, prefix = 'composer') {
  const input = page.getByTestId('matrix-composer');
  const picker = page.getByTestId('im-composer-emoji');
  const idle = await input.evaluate(field => {
    field.blur();
    const box = field.closest('.chat-composer');
    return { x: box.offsetLeft, y: box.offsetTop, height: box.offsetHeight };
  });
  await input.focus();
  assert.deepEqual(await input.evaluate(field => {
    const box = field.closest('.chat-composer');
    return { x: box.offsetLeft, y: box.offsetTop, height: box.offsetHeight };
  }), idle, 'Focusing the composer must not shift its layout');
  assert.equal(await input.evaluate(field => field.closest('.chat-composer').matches(':focus-within')), true);
  const editor = await input.boundingBox();
  for (const id of ['matrix-attach', 'matrix-record', 'im-composer-emoji', 'matrix-send']) {
    const tool = await page.getByTestId(id).boundingBox();
    assert.ok(tool && tool.y >= editor.y + editor.height, `${id} must be below the editor`);
  }
  await input.fill('确认表情');
  await input.evaluate(field => field.setSelectionRange(2, 2));
  await picker.click({ timeout: 5_000 });
  await page.screenshot({ path: join(artifact, `${prefix}-picker.png`) });
  await page.getByTestId('im-composer-emoji-👍🏽').click();
  await page.waitForFunction(() => {
    const field = document.activeElement;
    return field?.getAttribute('data-testid') === 'matrix-composer' && field.selectionStart === 6;
  });
  assert.equal(await input.inputValue(), '确认👍🏽表情');
  await input.evaluate(field => field.setSelectionRange(field.value.length, field.value.length));
  await input.press('Shift+Enter');
  await page.keyboard.insertText('下一行');
  for (const emoji of ['🇨🇳', '👨‍👩‍👧‍👦']) {
    await picker.click();
    await page.getByTestId(`im-composer-emoji-${emoji}`).click();
  }
  assert.equal(await input.inputValue(), composerText);
  const compositionHandledByInput = await input.evaluate(field => field.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
  ));
  assert.equal(compositionHandledByInput, true, 'The composer must leave the IME Enter event uncancelled');
  assert.equal(await page.getByTestId('matrix-send').isEnabled(), true, 'IME Enter must not start sending');
  assert.equal(await page.getByTestId('matrix-message').filter({ hasText: '下一行' }).count(), 0);
  assert.equal(await input.inputValue(), composerText);
  await input.evaluate(field => field.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }),
  ));
  assert.equal(await page.getByTestId('matrix-send').isEnabled(), true, 'Repeated Enter must not start sending');
  await input.press('Enter');
  await assertMessage(page, '下一行🇨🇳👨‍👩‍👧‍👦');
  await page.screenshot({ path: join(artifact, `${prefix}-sent.png`) });
}

async function readEmojiMessage(page, prefix = 'composer') {
  const received = page.getByTestId('matrix-message').filter({ hasText: '下一行🇨🇳👨‍👩‍👧‍👦' });
  await received.waitFor({ timeout: 30_000 });
  assert.equal(await received.count(), 1);
  assert.equal(await received.getByTestId('matrix-message-text').textContent(), composerText);
  await page.screenshot({ path: join(artifact, `${prefix}-received.png`) });
}

async function openFriendsPanel(page) {
  await page.getByTestId('im-nav-contacts').click();
  await page.getByTestId('im-friends-open').click();
  return page.getByTestId('personal-modal');
}

async function reactionMessage(page) {
  const row = page.getByTestId('matrix-message').filter({ has: page.getByTestId('matrix-message-text').filter({ hasText: reactionSeed }) });
  await row.waitFor({ timeout: 30_000 });
  const id = await row.getAttribute('data-message-id');
  assert(id?.startsWith('$'));
  return {
    row,
    trigger: row.getByTestId(`matrix-react-${id}`),
    chip: emoji => row.getByTestId(`matrix-reaction-${id}-${emoji}`),
    picker: page.getByTestId(`matrix-react-picker-${id}`),
    choice: emoji => page.getByTestId(`matrix-react-choice-${id}-${emoji}`),
  };
}

async function verifyDirectMessageLayout(row, outgoing) {
  const avatar = await row.getByTestId('im-avatar').boundingBox();
  const bubble = await row.getByTestId('matrix-message-text').boundingBox();
  const reply = await row.getByTestId('matrix-reply').boundingBox();
  const reaction = await row.getByTestId(`matrix-react-${await row.getAttribute('data-message-id')}`).boundingBox();
  const quoteNode = row.getByTestId('matrix-message-quote');
  const quote = await quoteNode.count() ? await quoteNode.boundingBox() : null;
  assert(avatar && bubble && reply && reaction, 'The portrait, bubble and controls have layout boxes');
  if (quote) {
    assert(avatar.y <= quote.y && quote.y < bubble.y, 'The portrait starts at the top of the quoted reply');
  } else {
    assert(Math.abs(avatar.y - bubble.y) <= 1, 'The portrait starts at the top of the bubble');
  }
  assert(reply.y >= bubble.y && reply.y + reply.height <= bubble.y + bubble.height,
    'The desktop reply button fits beside the bubble');
  assert(outgoing ? reply.x + reply.width <= bubble.x : reply.x >= bubble.x + bubble.width,
    'The reply button sits on the side facing the center of the chat');
  assert(Math.abs(reaction.x - reply.x - reply.width) <= 6, 'The reply and reaction buttons stay together');
}

async function setReaction(page, message, emoji, keyboard = false) {
  if (keyboard) {
    await message.trigger.focus();
    await message.trigger.press('Enter');
    await message.picker.waitFor();
    const box = await message.picker.boundingBox();
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    assert(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height,
      'The picker fits inside the viewport when anchored near the top of the timeline');
    assert.deepEqual(await message.picker.evaluate(el => Promise.all([...el.querySelectorAll('img')].map(async image => {
      await image.decode();
      return image.naturalWidth > 0 && ['file:', 'data:'].includes(new URL(image.src).protocol);
    }))), Array(7).fill(true), 'All seven icons render from the bundle');
    await message.choice('👍').press('ArrowRight');
    assert(await message.choice('❤️').evaluate(el => el === document.activeElement), 'Arrow keys move between reactions');
    await page.keyboard.press('Escape');
    await message.picker.waitFor({ state: 'hidden' });
    await page.waitForFunction(testId => document.activeElement?.getAttribute('data-testid') === testId,
      await message.trigger.getAttribute('data-testid'));
    await message.trigger.press('Enter');
    await message.choice(emoji).focus();
    await page.screenshot({ path: join(artifact, 'reaction-picker-keyboard.png') });
    await message.choice(emoji).press('Enter');
  } else {
    await message.row.hover();
    await message.trigger.click();
    await message.choice(emoji).click();
  }
}

async function verifyQuoteSend(page) {
  const source = page.getByTestId('matrix-message').filter({ hasText: quoteSeedText });
  const targetId = await source.getAttribute('data-message-id');
  assert(targetId?.startsWith('$'));
  const input = page.getByTestId('matrix-composer');
  await input.fill('保留现有草稿');
  await source.hover();
  await source.getByTestId('matrix-reply').click();
  await page.getByTestId('matrix-composer-quote').waitFor();
  await page.getByTestId('matrix-cancel-reply').click();
  assert.equal(await input.inputValue(), '保留现有草稿');

  await input.fill(quoteSeedText);
  await page.getByTestId('matrix-send').click();
  await page.waitForFunction(seed => Array.from(document.querySelectorAll('[data-testid="matrix-message-text"]'))
    .filter(element => element.textContent === seed).length === 2, quoteSeedText);
  const original = source.first();
  assert.equal(await original.getAttribute('data-message-id'), targetId);
  await original.hover();
  await original.getByTestId('matrix-reply').click();
  const draft = page.getByTestId('matrix-composer-quote');
  assert.equal(await draft.getAttribute('data-reply-to'), targetId);
  assert((await draft.innerText()).includes(quoteSeedText));
  await input.fill(quoteReplyText);
  await page.screenshot({ path: join(artifact, 'quote-draft.png') });
  await page.getByTestId('matrix-send').click();
  const sent = page.getByTestId('matrix-message').filter({ hasText: quoteReplyText }).getByTestId('matrix-message-quote');
  await sent.waitFor();
  assert.equal(await sent.getAttribute('data-reply-to'), targetId);
}

async function verifyQuoteReceived(page, account, senderMxid) {
  const duplicate = page.getByTestId('matrix-message-text').filter({ hasText: quoteSeedText });
  const quotedRow = page.getByTestId('matrix-message').filter({ hasText: quoteReplyText });
  const quote = quotedRow.getByTestId('matrix-message-quote');
  await assertMessage(page, '这是我写的第一行。');
  const replyBody = page.getByTestId('matrix-message-text').filter({ hasText: quoteReplyText });
  assert.equal(await replyBody.textContent(), quoteReplyText);
  await quote.waitFor();
  await verifyDirectMessageLayout(quotedRow, false);
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: async text => { document.documentElement.dataset.acceptanceClipboard = text; },
    });
  });
  try {
    await quotedRow.hover();
    await quotedRow.getByTestId('im-message-copy').click();
    await page.getByTestId('matrix-copy-status').getByText('已复制消息', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.acceptanceClipboard), quoteReplyText);
  } finally {
    await page.evaluate(() => {
      delete navigator.clipboard.writeText;
      delete document.documentElement.dataset.acceptanceClipboard;
    });
  }
  assert.equal(await duplicate.count(), 2);
  const targetId = await quote.getAttribute('data-reply-to');
  assert.equal(targetId, quoteOriginalId, 'The reply quotes the original event, even when another event has the same text');
  assert((await quote.innerText()).includes(quoteSeedText));
  await quote.click();
  const selected = await page.getByTestId('matrix-timeline').evaluate(timeline => {
    const active = document.activeElement;
    const item = active?.getBoundingClientRect();
    const viewport = timeline.getBoundingClientRect();
    return { id: active?.getAttribute('data-message-id'), visible: Boolean(item && item.top >= viewport.top && item.bottom <= viewport.bottom) };
  });
  assert.equal(selected.id, targetId);
  assert.equal(selected.visible, true);
  await page.waitForFunction(id => document.activeElement?.getAttribute('data-message-id') === id && document.activeElement.hasAttribute('data-reply-focus'), targetId);
  await page.screenshot({ path: join(artifact, 'quote-received-and-located.png') });
  if (testQuoteUnavailable) {
    const roomId = await page.evaluate(async mxid => {
      const snapshot = await window.agentStudioPersonal.matrix({ action: 'status' });
      return snapshot.rooms.find(room => room.peerMxid === mxid && room.encrypted && room.accepted)?.id;
    }, senderMxid);
    assert(roomId);
    await redactOwnFixtureEvent(account, roomId, targetId);
    await verifyUnavailableQuote(page, 'quote-original-redacted.png');
    console.log('A server-redacted encrypted quote target becomes unavailable without exposing the original text');
  }
}

async function verifyUnavailableQuote(page, screenshot) {
  const text = page.getByTestId('matrix-message-text').filter({ hasText: quoteReplyText });
  const reply = page.getByTestId('matrix-message').filter({ has: text });
  await reply.getByTestId('matrix-message-quote-unavailable').waitFor({ timeout: 30_000 });
  assert.equal(await reply.getByTestId('matrix-message-quote').count(), 0);
  assert.equal(await text.textContent(), quoteReplyText);
  await page.waitForFunction(seed => [...document.querySelectorAll('[data-testid="matrix-message-text"]')]
    .filter(element => element.textContent === seed).length === 1, quoteSeedText);
  assert(!(await reply.innerText()).includes(quoteSeedText));
  await reply.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(artifact, screenshot) });
}

async function redactOwnFixtureEvent(account, roomId, eventId) {
  const client = `${account.endpoint}/_matrix/client/v3`;
  const send = (url, method, body, token) => fetch(url, {
    method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const login = await send(`${client}/login`, 'POST', { type: 'm.login.password',
    identifier: { type: 'm.id.user', user: account.username }, password: account.password,
    initial_device_display_name: 'Isolated quote redaction eval',
  });
  assert(login.ok, `Could not authenticate the isolated fixture: ${login.status}`);
  const credentials = await login.json();
  assert.equal(credentials.user_id, account.mxid);
  const token = credentials.access_token;
  assert(typeof token === 'string' && token.length > 0, 'Missing isolated Matrix session');
  try {
    const endpoint = `${client}/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${randomBytes(12).toString('hex')}`;
    const redacted = await send(endpoint, 'PUT', {}, token);
    assert(redacted.ok, `Homeserver did not accept the redaction: ${redacted.status}`);
  } finally {
    const logout = await send(`${client}/logout`, 'POST', {}, token);
    assert(logout.ok, `Could not close the isolated fixture session: ${logout.status}`);
  }
}

function synapseLookup(server, column, id) {
  return execFileSync(python, ['-c', `
import sqlite3, sys
from pathlib import Path
db = Path(sys.argv[1]).resolve().as_uri() + '?mode=ro'
query = 'select event_id from event_txn_id_device_id where txn_id = ?' if sys.argv[2] == 'transaction' else 'select event_id from events where event_id = ?'
with sqlite3.connect(db, uri=True, timeout=2) as conn:
    row = conn.execute(query, (sys.argv[3],)).fetchone()
    if row:
        print(row[0])
`, join(artifact, `server-${server}`, 'synapse.sqlite'), column, id], { encoding: 'utf8' }).trim();
}

async function waitForCommittedDraft(transactionId) {
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    const originEvent = synapseLookup('a', 'transaction', transactionId);
    if (originEvent && synapseLookup('b', 'event', originEvent) === originEvent) return originEvent;
    await delay(200);
  }
  throw new Error('The original transaction must reach both homeservers before retry');
}

async function verifyDraftRecovery(page, otherChat, peerChat, account) {
  const input = page.getByTestId('matrix-composer');
  const source = page.getByTestId('matrix-message').filter({ hasText: 'Federated encrypted reply after Alice restart' });
  await input.fill(draftOriginal);
  await source.hover();
  await source.getByTestId('matrix-reply').click();
  const replyTo = await source.getAttribute('data-message-id');
  await otherChat.click();
  assert.equal(await page.getByTestId('im-message-input').inputValue(), '');
  await peerChat.click();
  assert.equal(await input.inputValue(), draftOriginal, 'Draft survives switching conversations');
  const quote = page.getByTestId('matrix-composer-quote');
  assert.equal(await quote.getAttribute('data-reply-to'), replyTo);
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="matrix-send"]');
    return button && !button.disabled && getComputedStyle(button).opacity === '1';
  });
  await page.screenshot({ path: join(artifact, 'draft-room-restored.png') });
  await page.reload();
  await peerChat.click();
  assert.equal(await input.inputValue(), draftOriginal, 'Draft survives renderer restart');
  assert.equal(await quote.getAttribute('data-reply-to'), replyTo);

  // Reload immediately after normal form submission to interrupt the renderer's receipt.
  await Promise.all([
    page.waitForEvent('domcontentloaded'),
    page.getByTestId('matrix-send').evaluate(button => { button.click(); location.reload(); }),
  ]);
  await peerChat.click();
  const retry = page.getByTestId('matrix-retry-send');
  await page.getByTestId('matrix-send-recovery').waitFor({ timeout: 10000 });
  assert.equal(await input.inputValue(), draftOriginal);
  const originalTx = await page.evaluate(mxid => {
    const key = Object.keys(localStorage).find(key => key.startsWith(`agentstudio.messenger.matrix-draft.["${mxid}",`));
    return key ? JSON.parse(localStorage.getItem(key)).attempt?.transactionId : null;
  }, account);
  assert(originalTx, 'A durable retry must keep the original transaction ID');
  draftEventId = await waitForCommittedDraft(originalTx);
  await input.fill(draftNewer);
  await input.press('Enter');
  await page.getByTestId('matrix-send-recovery').waitFor();
  assert.equal(await input.inputValue(), draftNewer, 'Enter in the editor does not replay the previous message');
  await page.getByTestId('matrix-discard-retry').dblclick();
  const confirm = page.getByTestId('matrix-discard-confirm');
  if (!await confirm.isVisible()) await page.getByTestId('matrix-discard-retry').click();
  await confirm.waitFor();
  await page.screenshot({ path: join(artifact, 'draft-discard-confirmation.png') });
  await page.getByTestId('matrix-discard-back').click();
  await page.getByTestId('matrix-send-recovery').waitFor();

  await page.screenshot({ path: join(artifact, 'draft-send-recovery.png') });
  await retry.click();
  await page.getByTestId('matrix-send-recovery').waitFor({ state: 'hidden' });
  await page.getByTestId('matrix-recovery-success').filter({ hasText: '草稿已保留' }).waitFor();
  await page.screenshot({ path: join(artifact, 'draft-send-confirmed.png') });
  assert.equal(await input.inputValue(), draftNewer, 'A resumed send cannot erase later edits');
  const sent = page.getByTestId('matrix-message-text').filter({ hasText: '回执中断后只发送一次' });
  await sent.waitFor();
  assert.equal(await page.getByTestId('matrix-message').filter({ has: sent }).getAttribute('data-message-id'), draftEventId);
  await page.reload();
  await peerChat.click();
  await sent.waitFor();
  assert.equal(await sent.count(), 1);
  assert.equal(await input.inputValue(), draftNewer);
  await page.screenshot({ path: join(artifact, 'draft-send-recovered.png') });
}

async function exercise(stage, { a, b, evaluationId }) {
  const bobDisplayName = testFriendOnboarding ? 'Bob River' : 'bob';
  const label = stage.startsWith('alice-') ? 'alice' : 'bob';
  if (stage === 'alice-register') await desktop(label, async page => {
    await matrixAccount(page, a.mxid, a);
    if (testFriendOnboarding) {
      const agents = await page.evaluate(async ({ friendAgentName, passiveAgentName, model }) => {
        const bridge = window.agentStudioPersonal;
        await bridge.request({ method: 'GET', path: '/api/contacts' });
        const create = (name, handle, localAgentId, configuration) => bridge.request({ method: 'POST', path: '/api/contacts', body: {
          clientId: crypto.randomUUID(), kind: 'agent', name, handle, binding: { type: 'local', localAgentId }, configuration,
        } });
        return [
          (await create(friendAgentName, 'eval-arrival-storyteller', 'codex',
            model ? { modelMode: 'fixed', model, provider: 'openai', thinking: 'low' } : undefined)).status,
          (await create(passiveAgentName, 'eval-profile-only', 'claude')).status,
        ];
      }, { friendAgentName, passiveAgentName, model: requestedAgentModel });
      assert.deepEqual(agents, [201, 201]);
    }
    await requestMatrixFriend(page, b.mxid, b.mxid);
  }, evaluationId);
  else if (stage === 'bob-register') await desktop(label, async page => {
    await matrixAccount(page, b.mxid, b);
    if (testFriendOnboarding) {
      await page.getByTestId('matrix-display-name').click();
      await page.getByTestId('matrix-display-name-input').fill(bobDisplayName);
      await page.getByTestId('matrix-display-name-save').click();
      await page.getByTestId('matrix-account').filter({ hasText: bobDisplayName }).waitFor();
    }
    const invitation = page.getByTestId('matrix-invitation').filter({ hasText: a.mxid });
    if (process.env.AGENTROOM_EVAL_NATIVE_SELECTION === '1') await checkInvitationSelection(page, invitation);
    await invitation.getByTestId('matrix-accept').click({ timeout: 30_000 });
    await page.getByTestId('matrix-composer').fill('Federated encrypted reply from Bob', { timeout: 40_000 });
    await page.getByTestId('matrix-send').click();
    await assertMessage(page, 'Federated encrypted reply from Bob');
    if (testReactions) {
      const message = await reactionMessage(page);
      await verifyDirectMessageLayout(message.row, true);
      await page.getByTestId('matrix-composer').hover();
      await page.getByTestId('matrix-composer').focus();
      assert.equal(await message.trigger.evaluate(el => getComputedStyle(el).opacity), '0', 'Reaction picker should be concealed before hover');
      await message.row.hover();
      assert.equal(await message.trigger.evaluate(el => getComputedStyle(el).opacity), '1', 'Hover should reveal the reaction picker');
      await setReaction(page, message, '👍');
      await message.chip('👍').waitFor();
      assert.equal(await message.chip('👍').getAttribute('aria-pressed'), 'true');
    }
    if (testComposer) await verifyEmojiComposer(page);
    if (testQuotes) {
      await page.getByTestId('matrix-composer').fill(quoteSeedText);
      await page.getByTestId('matrix-send').click();
      await assertMessage(page, quoteSeedText);
      quoteOriginalId = await page.getByTestId('matrix-message')
        .filter({ has: page.getByTestId('matrix-message-text').filter({ hasText: quoteSeedText }) }).getAttribute('data-message-id');
      assert(quoteOriginalId?.startsWith('$'));
    }
    if (testGroupComposer) {
      await page.evaluate(async ({ title, peer }) => {
        await window.agentStudioPersonal.matrix({ action: 'group-create', title, members: [peer] });
      }, { title: rejectedGroupTitle, peer: a.mxid });
      const panel = await openFriendsPanel(page);
      await panel.getByTestId('matrix-group-open').click();
      await panel.getByTestId('matrix-group-title').fill(composerGroupTitle);
      await panel.getByTestId('matrix-group-member').check();
      await panel.getByTestId('matrix-group-create').click();
      await page.getByTestId('matrix-group-agent-open').waitFor({ timeout: 40_000 });
    }
  }, evaluationId);
  else if (stage === 'alice-restart') await desktop(label, async page => {
    await matrixAccount(page, a.mxid);
    if (testAgentCardMention) await page.evaluate(async name => {
      const bridge = window.agentStudioPersonal;
      await bridge.request({ method: 'GET', path: '/api/contacts' });
      const created = await bridge.request({ method: 'POST', path: '/api/contacts', body: {
        clientId: crypto.randomUUID(), kind: 'agent', name, handle: 'travel-researcher', description: 'Helps plan trips',
        binding: { type: 'local', localAgentId: 'codex' },
      } });
      if (created.status !== 201) throw new Error('Unable to create the synthetic recommendation card');
    }, mentionedCardName);
    if (testOwnAgent) await page.evaluate(async () => {
      const bridge = window.agentStudioPersonal;
      await bridge.request({ method: 'GET', path: '/api/contacts' });
      const saved = await bridge.request({ method: 'POST', path: '/api/contacts/local', body: { agentIds: ['codex'], clientId: crypto.randomUUID() } });
      if (saved.status >= 300) throw new Error('Unable to enroll the synthetic Codex contact');
    });
    await page.getByTestId('personal-modal').getByTestId('matrix-room-row').filter({ hasText: bobDisplayName }).click({ timeout: 30_000 });
    await assertMessage(page, 'Federated encrypted reply from Bob');
    if (testComposer) await readEmojiMessage(page);
    if (testReactions) {
      const message = await reactionMessage(page);
      await verifyDirectMessageLayout(message.row, false);
      await message.chip('👍').waitFor();
      assert.equal(await message.chip('👍').getAttribute('aria-pressed'), 'false');
      await setReaction(page, message, '👍', true);
      await message.chip('👍').filter({ hasText: '2' }).waitFor();
      await page.screenshot({ path: join(artifact, 'reaction-aggregated.png') });
      await setReaction(page, message, '❤️', true);
      await message.chip('❤️').waitFor();
      assert.equal(await message.chip('❤️').getAttribute('aria-pressed'), 'true');
      assert.equal(await message.chip('👍').getAttribute('aria-pressed'), 'false');
      assert.equal((await message.chip('👍').innerText()).trim(), '', 'A single reaction has no count');
      await page.screenshot({ path: join(artifact, 'reaction-replaced.png') });
    }
    await page.getByTestId('matrix-composer').fill('Federated encrypted reply after Alice restart');
    await page.getByTestId('matrix-send').click();
    await assertMessage(page, 'Federated encrypted reply after Alice restart');
    assert(!((await page.getByTestId('matrix-timeline').innerText()).includes(b.mxid)));
    const headerIdentity = page.getByTestId('matrix-chat-contact');
    const profileDraft = '打开联系人时保留的草稿';
    if (testCards) await page.getByTestId('matrix-composer').fill(profileDraft);
    await headerIdentity.click();
    await assertContactCard(page, bobDisplayName.toLowerCase());
    if (testCards) await verifyContactServer(page, b.mxid, bobDisplayName.toLowerCase(), 'chat-header', true);
    if (testFriendOnboarding) {
      const card = page.getByTestId('matrix-contact-card');
      await card.getByTestId('matrix-contact-account-toggle').click();
      await card.getByTestId('matrix-contact-alias').click();
      await card.getByTestId('matrix-contact-alias-input').fill('小河');
      await card.getByTestId('matrix-contact-alias-save').click();
      await assertContactCard(page, '小河');
      await card.getByTestId('matrix-contact-account-toggle').click();
    }
    if (testCards) {
      await page.keyboard.press('Escape');
      await page.getByTestId('matrix-contact-card').waitFor({ state: 'hidden' });
      await assertRestoredFocus(headerIdentity);
      assert.equal(await page.getByTestId('matrix-composer').inputValue(), profileDraft);
      await page.screenshot({ path: join(artifact, 'contact-entry-draft-preserved.png') });
    } else await page.getByTestId('personal-modal-close').click();
    const contactAvatar = page.getByTestId('matrix-message').filter({ hasText: 'Federated encrypted reply from Bob' })
      .getByTestId('matrix-message-contact');
    await contactAvatar.click();
    const contactName = testFriendOnboarding ? '小河' : 'bob';
    await assertContactCard(page, contactName);
    if (testCards) {
      await verifyContactServer(page, b.mxid, contactName, 'message-avatar');
      await page.getByTestId('matrix-contact-send').click();
      await page.getByTestId('matrix-contact-card').waitFor({ state: 'hidden' });
      assert.equal(await page.getByTestId('matrix-composer').inputValue(), profileDraft);
      await page.getByTestId('matrix-composer').fill('');
    } else await page.getByTestId('personal-modal-close').click();
    assert.equal(await page.getByTestId('matrix-verification').isVisible(), false);
    await page.getByTestId('matrix-chat-details').click();
    await page.getByTestId('matrix-chat-details-panel').getByTestId('matrix-verify-open').waitFor();
    await page.getByTestId('personal-modal-close').click();
    const remark = '设计搭档';
    const card = page.getByTestId('matrix-contact-card');
    const heading = page.getByTestId('matrix-chat-contact');
    const friendRow = page.getByTestId('im-list-scroll').getByTestId('matrix-room-row');
    await heading.click();
    await card.getByTestId('matrix-contact-account-toggle').click();
    await card.getByTestId('matrix-contact-alias').click();
    await card.getByTestId('matrix-contact-alias-input').fill(`  ${remark}  `);
    await card.getByTestId('matrix-contact-alias-save').click();
    await card.getByTestId('matrix-contact-alias-form').waitFor({ state: 'hidden' });
    await assertContactCard(page, remark.toLowerCase());
    assert.equal(await card.getByTestId('matrix-contact-mxid').innerText(), b.mxid);
    await card.getByTestId('matrix-contact-account-toggle').click();
    if (!remoteClient) await page.screenshot({ path: join(artifact, 'contact-remark-profile.png') });
    await page.getByTestId('personal-modal-close').click();
    await heading.filter({ hasText: remark }).waitFor();
    await friendRow.filter({ hasText: remark }).waitFor();
    const localThread = await page.evaluate(async () => {
      const response = await window.agentStudioPersonal.request({ method: 'POST', path: '/api/threads', body: {
        mode: 'local', text: 'Local conversation for sidebar ordering', clientId: crypto.randomUUID(),
      } });
      if (response.status >= 300) throw new Error('Could not prepare a local conversation');
      return response.body.id;
    });
    await page.getByTestId('im-refresh').click();
    const localRow = page.getByTestId(`im-chat-${localThread}`);
    await localRow.waitFor();
    assert((await localRow.boundingBox()).y < (await friendRow.boundingBox()).y, 'A newer local chat appears before the friend DM');
    await friendRow.click({ button: 'right' });
    await page.getByTestId('im-menu-pin').click();
    await page.getByTestId('im-pinned').getByTestId('matrix-room-row').waitFor();
    assert.equal(await friendRow.count(), 1, 'The pinned friend DM appears once');
    assert((await friendRow.boundingBox()).y < (await localRow.boundingBox()).y, 'The pinned friend DM moves before recent chats');
    const original = await page.evaluate(async mxid => {
      const status = await window.agentStudioPersonal.matrix({ action: 'status' });
      return status.rooms.find(room => room.peerMxid === mxid)?.title;
    }, b.mxid);
    assert(original.includes(bobDisplayName), 'The local remark preserves the Matrix title');
    assert(!original.includes(remark));
    if (!remoteClient) await page.screenshot({ path: join(artifact, 'contact-remark-chat.png') });
    await page.reload();
    await page.getByTestId('im-pinned').getByTestId('matrix-room-row').filter({ hasText: remark }).waitFor();
    const search = page.getByTestId('im-search');
    for (const term of [remark, bobDisplayName, b.mxid]) {
      await search.fill(term);
      await friendRow.filter({ hasText: remark }).waitFor();
    }
    await search.fill('');
    await page.getByTestId('im-nav-contacts').click();
    await page.getByTestId('matrix-contact-row').filter({ hasText: remark }).click();
    await assertContactCard(page, remark.toLowerCase());
    if (testCards) await verifyContactServer(page, b.mxid, remark.toLowerCase(), 'directory');
    await card.getByTestId('matrix-contact-account-toggle').click();
    await card.getByTestId('matrix-contact-alias').click();
    await card.getByTestId('matrix-contact-alias-input').fill('');
    await card.getByTestId('matrix-contact-alias-save').click();
    await card.getByTestId('matrix-contact-alias-form').waitFor({ state: 'hidden' });
    await assertContactCard(page, bobDisplayName.toLowerCase());
    if (testFriendOnboarding) {
      await card.getByTestId('matrix-contact-alias').click();
      await card.getByTestId('matrix-contact-alias-input').fill('小河');
      await card.getByTestId('matrix-contact-alias-save').click();
      await card.getByTestId('matrix-contact-alias-form').waitFor({ state: 'hidden' });
      await assertContactCard(page, '小河');
    }
    await card.getByTestId('matrix-contact-send').click();
    await assertMessage(page, 'Federated encrypted reply from Bob');
    console.log('Friend remark saves locally, survives reload, matches both names and Matrix ID, and clears');
    if (testAgentCardMention) {
      await page.getByTestId('im-refresh').click();
      const composer = page.getByTestId('matrix-composer');
      await composer.fill(`${mentionedCardCaption} @Travel Research`);
      const choice = page.getByTestId('matrix-mention-option').filter({ hasText: mentionedCardName });
      await choice.waitFor();
      await composer.press('Enter');
      await page.getByTestId('matrix-agent-card-draft').filter({ hasText: mentionedCardName }).waitFor();
      assert.equal((await composer.inputValue()).trim(), mentionedCardCaption);
      await page.getByTestId('matrix-send').click();
      const sentCards = page.getByTestId('matrix-agent-card').filter({ hasText: mentionedCardName });
      await sentCards.waitFor();
      await assertMessage(page, mentionedCardCaption);
      await composer.fill('@Travel Research');
      await choice.waitFor();
      await composer.press('Enter');
      await sentCards.nth(1).waitFor();
      assert.equal(await composer.inputValue(), '', 'Returning from a standalone Agent result sends the card without a caption');
    }
    if (testOwnAgent) {
      const composer = page.getByTestId('matrix-composer');
      await page.getByTestId('matrix-ask-agent').click();
      await composer.fill('@Co');
      await page.getByTestId('matrix-mention-list').waitFor();
      await page.getByTestId('matrix-mention-option').filter({ hasText: 'Codex' }).click();
      await page.getByTestId('matrix-mention-selected').waitFor();
      await composer.fill(ownAgentQuestion);
      await page.getByTestId('matrix-send').click();
      await assertMessage(page, '@Codex ' + ownAgentQuestion);
      await page.getByTestId('matrix-agent-message').filter({ hasText: ownAgentAnswer }).waitFor({ timeout: 65_000 });
    }
    if (testQuotes) await verifyQuoteSend(page);
    if (testDrafts) await verifyDraftRecovery(page, localRow, friendRow, a.mxid);
    if (testGroupComposer) {
      const panel = await openFriendsPanel(page);
      const rejected = panel.getByTestId('matrix-invitation').filter({ hasText: rejectedGroupTitle });
      await rejected.getByTestId('matrix-reject').click({ timeout: 40_000 });
      await rejected.waitFor({ state: 'hidden', timeout: 15_000 });
      const invitation = panel.getByTestId('matrix-invitation').filter({ hasText: composerGroupTitle });
      await invitation.getByTestId('matrix-accept').click({ timeout: 40_000 });
      await page.getByTestId('matrix-group-agent-open').waitFor({ timeout: 40_000 });
      await verifyEmojiComposer(page, 'group-composer');
    }
  }, evaluationId);
  else if (stage === 'bob-restart') await desktop(label, async page => {
    await matrixAccount(page, b.mxid);
    await page.getByTestId('personal-modal').getByTestId('matrix-room-row').filter({ hasText: 'alice' }).click({ timeout: 30_000 });
    await assertMessage(page, 'Federated encrypted reply after Alice restart');
    if (testAgentCardMention) {
      const shared = page.getByTestId('matrix-agent-card').filter({ hasText: mentionedCardName });
      await shared.nth(1).waitFor();
      assert.equal(await shared.count(), 2);
      await shared.last().click();
      const details = page.getByTestId('matrix-agent-card-details');
      await details.waitFor();
      assert.equal(await details.getByTestId('matrix-agent-card-open').count(), 0);
      await page.getByTestId('personal-modal-close').click();
      await assertMessage(page, mentionedCardCaption);
      console.log('Both standalone and captioned Agent cards are discoverable without grant changes');
    }
    await page.getByTestId('im-nav-contacts').click();
    await page.getByTestId('matrix-contact-row').filter({ hasText: 'alice' }).click();
    await assertContactCard(page, 'alice');
    await page.getByTestId('matrix-contact-send').click();
    await assertMessage(page, 'Federated encrypted reply after Alice restart');
    if (testOwnAgent) {
      await assertMessage(page, '@Codex ' + ownAgentQuestion);
      const reply = page.getByTestId('matrix-agent-message').filter({ hasText: ownAgentAnswer });
      await reply.waitFor({ timeout: 65_000 });
      assert.equal(await reply.count(), 1, 'A private Agent reply should appear once');
      await page.getByTestId('im-main').screenshot({ path: join(artifact, 'private-chat-agent-reply.png') });
    }
    if (testQuotes) await verifyQuoteReceived(page, b, a.mxid);
    if (testDrafts) {
      const received = page.getByTestId('matrix-message-text').filter({ hasText: '回执中断后只发送一次' });
      await received.waitFor({ timeout: 30000 });
      assert.equal(await received.count(), 1);
      assert.equal(await received.textContent(), draftOriginal);
      const row = page.getByTestId('matrix-message').filter({ has: received });
      assert.equal(await row.getAttribute('data-message-id'), draftEventId);
      await row.getByTestId('matrix-message-quote').waitFor();
      assert.equal(await page.getByTestId('matrix-message-text').filter({ hasText: draftNewer }).count(), 0);
      await row.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(artifact, 'draft-send-once-received.png') });
      console.log('The same committed draft event reached both homeservers before retry and appeared once after reload');
    }
    if (testGroupComposer) {
      await page.getByTestId('im-nav-chats').click();
      await page.getByTestId('im-list-scroll').getByTestId('matrix-room-row')
        .filter({ hasText: composerGroupTitle }).click({ timeout: 40_000 });
      await page.getByTestId('matrix-group-agent-open').waitFor({ timeout: 40_000 });
      await readEmojiMessage(page, 'group-composer');
      if (testCards) {
        const groupMessage = page.getByTestId('matrix-message').filter({ has: page.getByTestId('matrix-message-text').filter({ hasText: '确认👍🏽表情' }) });
        const avatar = groupMessage.getByTestId('matrix-message-contact');
        await avatar.click();
        await verifyContactServer(page, a.mxid, 'alice', 'group-avatar');
        await page.keyboard.press('Escape');
        await page.getByTestId('matrix-contact-card').waitFor({ state: 'hidden' });
        await assertRestoredFocus(avatar);
        await page.getByTestId('matrix-composer').fill('留在原群的草稿');
        await avatar.click();
        await page.getByTestId('matrix-contact-send').click();
        await page.getByTestId('matrix-chat-contact').filter({ hasText: 'alice' }).waitFor();
        await assertMessage(page, 'Federated encrypted reply after Alice restart');
        await page.screenshot({ path: join(artifact, 'contact-entry-group-to-private.png') });
        await page.getByTestId('im-list-scroll').getByTestId('matrix-room-row').filter({ hasText: composerGroupTitle }).click();
        assert.equal(await page.getByTestId('matrix-composer').inputValue(), '留在原群的草稿');
      }
    }
    if (testReactions) {
      const message = await reactionMessage(page);
      await message.chip('❤️').waitFor();
      assert.equal(await message.chip('👍').getAttribute('aria-pressed'), 'true');
      await message.chip('👍').click();
      await message.chip('👍').waitFor({ state: 'hidden' });
      assert.equal(await message.chip('❤️').getAttribute('aria-pressed'), 'false');
      await page.screenshot({ path: join(artifact, 'reaction-withdrawn.png') });
    }
    const friendRow = page.getByTestId('im-list-scroll').getByTestId('matrix-room-row').filter({ hasText: 'alice' });
    await page.getByTestId('im-filter-toggle').click();
    await page.getByTestId('im-filter-agent').click();
    await friendRow.waitFor({ state: 'hidden' });
    await page.getByTestId('im-filter-toggle').click();
    await page.getByTestId('im-filter-human').click();
    await friendRow.waitFor({ state: 'visible' });
  }, evaluationId);
  else if (stage === 'alice-quote-redacted') await desktop(label, async page => {
    await matrixAccount(page, a.mxid);
    await page.getByTestId('personal-modal').getByTestId('matrix-room-row')
      .filter({ hasText: testFriendOnboarding ? '小河' : bobDisplayName }).click();
    await verifyUnavailableQuote(page, 'quote-original-redacted-author.png');
    console.log('The replying device also hides the withdrawn original and keeps the reply visible after reconnecting');
  }, evaluationId);
  else if (stage === 'alice-reactions') await desktop(label, async page => {
    await matrixAccount(page, a.mxid);
    await page.getByTestId('personal-modal').getByTestId('matrix-room-row').filter({ hasText: testFriendOnboarding ? '小河' : bobDisplayName }).click();
    const message = await reactionMessage(page);
    await message.chip('❤️').waitFor();
    assert.equal(await message.chip('👍').count(), 0);
    assert.equal(await message.chip('❤️').getAttribute('aria-pressed'), 'true');
    await page.screenshot({ path: join(artifact, 'reaction-after-restart.png') });
  }, evaluationId);
  else throw new Error('Unknown desktop Eval step');
  console.log(`${stage} passed on ${hostname()}`);
}

async function verifyAgentRequest(a, b) {
  const marker = `EMOJI_${randomBytes(4).toString('hex')}`;
  const question = testAgentComposer ? `Reply with exactly ${marker}, with no tools.` : 'A story prompt for the shared Agent';
  const purpose = testAgentComposer ? '🇨🇳' + question : question;
  await desktop('alice', async alice => {
    await matrixAccount(alice, a.mxid);
    await alice.getByTestId('personal-modal').getByTestId('matrix-room-row').filter({ hasText: '小河' }).click({ timeout: 30_000 });
    await desktop('bob', async bob => {
      await matrixAccount(bob, b.mxid);
      await bob.getByTestId('personal-modal').getByTestId('matrix-room-row').filter({ hasText: 'alice' }).click({ timeout: 30_000 });
      await bob.getByTestId('matrix-chat-contact').click();
      const profile = bob.getByTestId('matrix-contact-card');
      const passive = profile.getByTestId('federated-agent-card').filter({ hasText: passiveAgentName });
      await passive.getByText('仅展示', { exact: true }).waitFor({ timeout: 45_000 });
      assert.equal(await passive.getByTestId('federated-agent-status').count(), 0);
      assert.equal(await passive.getByTestId('federated-agent-call-open').count(), 0);
      const remoteProfile = profile.getByTestId('federated-agent-card').filter({ hasText: friendAgentName });
      await remoteProfile.getByTestId('federated-agent-status').waitFor();
      await remoteProfile.getByTestId('federated-agent-call-open').waitFor();
      assert.equal(await bob.getByTestId('matrix-verify-match').count(), 0);
      await profile.screenshot({ path: join(artifact, 'accepted-friend-agent-roster.png') });
      await bob.getByTestId('personal-modal-close').click();
      await bob.getByTestId('matrix-contact-agents-open').click();
      await alice.getByTestId('matrix-contact-agents-open').click();

      const defaultAgentName = 'First-light Researcher';
      const defaultAgentId = await bob.evaluate(async ({name, model}) => {
        const bridge = window.agentStudioPersonal;
        await bridge.request({ method: 'GET', path: '/api/contacts' });
        const created = await bridge.request({ method: 'POST', path: '/api/contacts', body: {
          clientId: crypto.randomUUID(), kind: 'agent', name, handle: 'eval-first-light', binding: { type: 'local', localAgentId: 'codex' },
          ...(model ? { configuration: { modelMode: 'fixed', model, provider: 'openai', thinking: 'low' } } : {}),
        } });
        if (created.status !== 201) throw new Error('Could not create synthetic contact');
        return created.body.id;
      }, { name: defaultAgentName, model: requestedAgentModel });
      const defaultCard = alice.getByTestId('federated-agent-card').filter({ hasText: defaultAgentName });
      await defaultCard.getByTestId('federated-agent-call-open').waitFor({ timeout: 45_000 });
      await defaultCard.getByTestId('federated-agent-status').waitFor();
      assert.equal(await defaultCard.getByTestId('federated-agent-call-open').innerText(), '申请对话');
      await alice.screenshot({ path: join(artifact, 'verified-contact-agents.png') });

      const card = bob.getByTestId('personal-modal').getByTestId('federated-agent-card').filter({ hasText: friendAgentName });
      const openCall = card.getByTestId('federated-agent-call-open');
      await openCall.waitFor({ timeout: 40_000 });
      if (testAgentLifecycle) await bob.screenshot({ path: join(artifact, 'same-owner-agent-verified.png') });
      if (testAgentCardMention) {
        await alice.getByTestId('personal-modal-close').click();
        const composer = alice.getByTestId('matrix-composer');
        await composer.fill('@Arrival');
        await alice.getByTestId('matrix-mention-option').filter({ hasText: friendAgentName }).click();
        await composer.press('Enter');
        await bob.getByTestId('personal-modal-close').click();
        const shared = bob.getByTestId('matrix-agent-card').filter({ hasText: friendAgentName });
        await shared.click({ timeout: 30_000 });
        await bob.getByTestId('matrix-agent-card-details').getByTestId('matrix-agent-card-open').click();
        await alice.getByTestId('matrix-contact-agents-open').click();
        console.log('Agent card opened the already published Agent from the encrypted friend chat');
      } else await openCall.click();
      const field = bob.getByTestId('matrix-agent-call-purpose');
      await field.fill(question);
      const consent = bob.getByTestId('matrix-agent-owner-consent');
      await bob.getByTestId('matrix-agent-owner-disclosure').waitFor();
      assert.equal(await bob.getByTestId('matrix-agent-call-submit').isDisabled(), true);
      await consent.check();
      if (testAgentComposer) {
        await field.evaluate(el => el.setSelectionRange(0, 0));
        await bob.getByTestId('im-composer-emoji').click();
        await bob.screenshot({ path: join(artifact, 'friend-agent-composer-picker.png') });
        await bob.getByTestId('im-composer-emoji-🇨🇳').click();
        assert.equal(await field.inputValue(), purpose);
        await field.press('Enter');
      } else await bob.getByTestId('matrix-agent-call-submit').click();
      const approval = alice.getByTestId('matrix-agent-approval').filter({ hasText: purpose });
      await bob.getByTestId('matrix-agent-call-result').filter({ hasText: '等待对方审批' }).waitFor({ timeout: 40_000 });
      if (testAgentComposer) {
        await approval.waitFor({ timeout: 40_000 });
        let ownerDecision = approval;
        if (testAgentLifecycle) {
          await alice.getByTestId('personal-modal-close').click();
          await alice.getByTestId('im-nav-approvals').click();
          await alice.getByTestId('im-approval-relationship-agents').filter({ hasText: friendAgentName }).click();
          const detail = alice.getByTestId('im-approval-relationship-detail');
          ownerDecision = detail.getByTestId('matrix-agent-approval').filter({ hasText: purpose });
          await ownerDecision.waitFor();
          const identity = await detail.innerText();
          assert(identity.includes(b.mxid) && identity.includes(friendAgentName));
          const conversationShortcut = alice.getByTestId('im-approval-open-chat');
          assert.equal(await conversationShortcut.innerText(), '查看 Agent 对话');
          await conversationShortcut.click();
          const sharedConversation = alice.getByTestId('owner-agent-activity-history');
          await sharedConversation.getByTestId('im-message').filter({ hasText: purpose }).waitFor();
          assert.equal(await alice.getByTestId('im-message-input').count(), 0);
          const approvalsNav = alice.getByTestId('im-rail').getByTestId('im-nav-approvals');
          assert.match(await approvalsNav.getAttribute('aria-label'), /[1-9]\d* 项待决定/u);
          await approvalsNav.click();
          await alice.getByTestId('im-approval-relationship-agents').filter({ hasText: friendAgentName }).click();
          await ownerDecision.waitFor();
        }
        const pendingTurn = bob.getByTestId('matrix-agent-call-result').filter({ hasText: marker });
        await pendingTurn.filter({ hasText: '等待对方审批' }).waitFor();
        assert.equal(await pendingTurn.getByTestId('matrix-agent-result-text').count(), 0);
        await bob.screenshot({ path: join(artifact, 'friend-agent-awaiting-approval.png') });
        await alice.screenshot({ path: join(artifact, 'friend-agent-composer-approval.png') });
        await ownerDecision.getByTestId('matrix-agent-duration').selectOption('once');
        await ownerDecision.getByTestId('matrix-agent-allow').click();
        const reply = pendingTurn.getByTestId('matrix-agent-result-text');
        await reply.waitFor({ timeout: 120_000 });
        assert.equal(await reply.count(), 1);
        const deliveredReply = (await reply.innerText()).trim();
        assert(deliveredReply, 'The approved call returned an empty reply');
        await bob.screenshot({ path: join(artifact, 'friend-agent-composer-reply.png') });
        console.log('The friend Agent composer delivered the emoji-bearing request and one real approved reply');
        if (testAgentLifecycle) {
          const second = `If approved, reply only with SECOND_${marker}.`;
          const header = bob.getByTestId('matrix-agent-profile-open');
          await header.click();
          const profile = bob.getByTestId('matrix-agent-profile');
          assert((await profile.getByTestId('matrix-agent-profile-owner').innerText()).includes('alice'));
          assert.equal(await profile.getByTestId('matrix-agent-profile-owner-id').innerText(), a.mxid);
          await bob.screenshot({ path: join(artifact, 'friend-agent-chat-profile.png') });
          await bob.keyboard.press('Escape');
          await profile.waitFor({ state: 'hidden' });
          await assertRestoredFocus(header);
          const turn = pendingTurn;
          assert.equal(await turn.getByTestId('matrix-agent-result-author').innerText(), friendAgentName);
          await field.fill(second);
          await turn.getByTestId('matrix-agent-message-profile').click();
          assert.equal(await profile.getByTestId('matrix-agent-profile-owner-id').innerText(), a.mxid);
          await bob.screenshot({ path: join(artifact, 'friend-agent-message-profile.png') });
          await profile.getByTestId('matrix-agent-profile-back').click();
          assert.equal(await field.inputValue(), second);
          await bob.getByTestId('matrix-agent-call-submit').click();
          const secondTurn = bob.getByTestId('matrix-agent-call-result').filter({ hasText: second });
          await secondTurn.filter({ hasText: '等待对方审批' }).waitFor({ timeout: 45_000 });
          await bob.screenshot({ path: join(artifact, 'friend-agent-repeat-request.png') });

          await alice.getByTestId('im-approval-relationship-agents').filter({ hasText: friendAgentName }).click();
          const secondApproval = alice.getByTestId('im-approval-relationship-detail').getByTestId('matrix-agent-approval').filter({ hasText: second });
          await secondApproval.waitFor();
          const detailText = await alice.getByTestId('im-approval-relationship-detail').innerText();
          assert(detailText.includes(b.mxid) && detailText.includes(friendAgentName));
          await alice.screenshot({ path: join(artifact, 'friend-agent-repeat-global-approval.png') });
          await secondApproval.getByTestId('matrix-agent-deny').click();
          await secondTurn.filter({ hasText: '已拒绝' }).waitFor({ timeout: 45_000 });
          assert.equal(await secondTurn.getByTestId('matrix-agent-result-text').count(), 0);
          assert.equal(await bob.getByTestId('matrix-agent-result-text').count(), 1);
          await bob.screenshot({ path: join(artifact, 'friend-agent-repeat-denied.png') });
          await alice.getByTestId('im-nav-chats').click();
          assert.equal(await alice.getByTestId('im-list-scroll').getByTestId('matrix-agent-chat-row').count(), 0);
          assert.equal(await alice.getByTestId('im-rail').getByTestId('im-nav-agent-activity').count(), 0);
          await alice.getByTestId('im-profile').click();
          await alice.getByTestId('im-me-agent-sharing').click();
          const sharingTab = alice.getByTestId('owner-agent-activity-sharing');
          await sharingTab.waitFor();
          assert.equal(await sharingTab.getAttribute('aria-pressed'), 'true');
          await alice.getByTestId('owner-agent-activity-conversations').click();
          await alice.getByTestId('owner-agent-activity-row').filter({ hasText: friendAgentName }).click();
          const ownerHistory = alice.getByTestId('owner-agent-activity-history');
          await ownerHistory.getByTestId('im-message').filter({ hasText: purpose }).waitFor();
          const ownerReply = ownerHistory.getByTestId('im-message-content')
            .filter({ hasText: friendAgentName }).filter({ hasText: deliveredReply });
          await ownerReply.waitFor();
          const ownerText = await ownerReply.innerText();
          const renderedText = text => text.replace(/\s+/gu, ' ').trim();
          assert(ownerText.startsWith(friendAgentName) &&
            renderedText(ownerText.slice(friendAgentName.length)) === renderedText(deliveredReply),
          'The read-only owner view must show the same reply as the requester');
          assert.equal(await alice.getByTestId('im-message-input').count(), 0);
          await alice.screenshot({ path: join(artifact, 'owner-agent-activity-history.png') });
          await alice.getByTestId('owner-agent-activity-back').click();
          await alice.getByTestId('owner-agent-activity-sharing').click();
          await alice.getByTestId('owner-agent-activity-agent').selectOption({ label: friendAgentName });
          await alice.getByTestId('owner-agent-activity-conversations').click();
          assert.equal(await alice.getByTestId('owner-agent-activity-agent').inputValue(), '');
          await alice.getByTestId('owner-agent-activity-sharing').click();
          const sharingAgent = alice.getByTestId('owner-agent-activity-agent');
          assert.equal(await sharingAgent.evaluate(select => select.selectedOptions[0]?.label), friendAgentName);
          const exhausted = alice.getByTestId('owner-agent-activity-grant').getByText('额度用完', { exact: true });
          const sharingFriend = alice.getByTestId('owner-agent-activity-friend').filter({ has: exhausted });
          await sharingFriend.getByTestId('owner-agent-activity-grant-history').click();
          await exhausted.waitFor();
          await alice.getByTestId('owner-agent-activity-back').click();
          await alice.getByTestId('im-me-agent-sharing').waitFor();
          await alice.keyboard.press('Escape');
          await alice.getByTestId('im-me').waitFor({ state: 'hidden' });
          await alice.getByTestId('im-list-scroll').getByTestId('matrix-room-row').filter({ hasText: '小河' }).click();
          await alice.getByTestId('matrix-contact-agents-open').click();
          await defaultCard.waitFor();
          console.log('One-time access required a new approval; the denied second request produced no reply');
        }
      } else {
        await approval.getByTestId('matrix-agent-deny').click({ timeout: 40_000 });
        await bob.getByTestId('matrix-agent-call-result').filter({ hasText: '已拒绝' }).waitFor({ timeout: 30_000 });
      }
      await bob.getByTestId('im-profile').click();
      const visibility = bob.getByTestId(`im-me-agent-visibility-${defaultAgentId}`);
      await visibility.waitFor();
      assert.equal(await visibility.getAttribute('aria-checked'), 'true');
      await visibility.click();
      await defaultCard.waitFor({ state: 'hidden', timeout: 45_000 });
      if (testAgentLifecycle) {
        await alice.screenshot({ path: join(artifact, 'contact-agent-directory-after-opt-out.png') });
        const sourceId = await alice.evaluate(async name => {
          const response = await window.agentStudioPersonal.request({ method: 'GET', path: '/api/contacts' });
          return response.body.contacts.find(contact => contact.name === name)?.id;
        }, friendAgentName);
        assert(sourceId);
        await bob.getByTestId('personal-modal-close').click();
        await alice.getByTestId('personal-modal-close').click();
        await alice.getByTestId('im-profile').click();
        const sourceVisibility = alice.getByTestId(`im-me-agent-visibility-${sourceId}`);
        await expectVisibility(sourceVisibility, 'true');
        await sourceVisibility.click();
        await expectVisibility(sourceVisibility, 'false');
        await alice.screenshot({ path: join(artifact, 'same-owner-agent-toggle-off.png') });
        await bob.getByTestId('matrix-agent-call-submit').waitFor({ state: 'hidden', timeout: 45_000 });
        await bob.getByTestId('matrix-agent-profile-open').click();
        const unavailable = bob.getByTestId('matrix-agent-profile').filter({ hasText: '当前不可用' });
        await unavailable.waitFor({ timeout: 30_000 });
        assert.equal(await unavailable.getByTestId('matrix-agent-profile-owner-id').innerText(), a.mxid);
        await bob.screenshot({ path: join(artifact, 'same-owner-agent-unavailable.png') });
      }
    // Alice's launch already owns the host-wide lock for this isolated pair.
    }, '', {}, join(artifact, 'paired-desktop.lock'));
  });
  console.log(`Accepted friend directory without SAS, default Agent discovery, ${testAgentComposer ? 'one-time owner approval' : 'owner denial'} and profile opt-out passed`);
}

async function remoteExercise(host, runner, stage, { a, b, evaluationId }) {
  assert(/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/.test(host) && /^\/[a-zA-Z0-9/_.-]+$/.test(runner), 'Use an SSH host alias and an absolute remote runner path');
  const endpoint = new URL(a.endpoint);
  const binding = `127.0.0.1:${endpoint.port}:127.0.0.1:${endpoint.port}`;
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=5',
      '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes', '-R', binding, host, runner], {
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Remote desktop ${stage} failed`)));
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify({ stage, evaluationId, testFriendOnboarding, testComposer, testGroupComposer, testReactions, testQuotes, a: stage === 'alice-register' ? a : { mxid: a.mxid }, b: { mxid: b.mxid } }));
  });
}

async function managedFriends() {
  const { openFriendsService } = await import('../apps/personal/server/friends-service.mjs');
  const secret = randomBytes(32).toString('base64url');
  const home = await homeserver('managed-server', secret);
  const codes = new Map();
  let clockOffset = -120_000;
  const service = await openFriendsService({
    dataDir: join(artifact, 'friends-service'),
    clock: () => Date.now() + clockOffset,
    sendCode: async (email, code) => { codes.set(email, code); },
    managedMatrix: { homeserver: home.endpoint, serverName: home.serverName, secret },
  });
  const environment = { AGENTROOM_FRIENDS_URL: service.origin };
  const aliceEmail = 'alice@test.example';
  const bobEmail = 'bob@test.example';
  const oldEmail = 'old-friend@test.example';
  let aliceMxid;
  let bobMxid;
  async function act(token, action, fields) {
    const reply = await fetch(`${service.origin}/api/friends`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action, ...fields }),
    });
    assert.equal(reply.status, 200, `Synthetic Friends action ${action} failed`);
    return reply.json();
  }
  async function account(email, name) {
    const proof = randomBytes(32).toString('base64url');
    const { challengeId } = await act(proof, 'auth-start', { email });
    return act(proof, 'auth-verify', { challengeId, code: codes.get(email), name });
  }
  async function openFriends(page) {
    await page.getByTestId('im-nav-contacts').click();
    assert.equal(await page.getByTestId('matrix-open').count(), 0);
    await page.getByTestId('im-friends-open').click();
  }
  async function signIn(page, email, { name, hosted = true } = {}) {
    await openFriends(page);
    await page.getByTestId('friends-account-email').fill(email);
    await page.getByTestId('friends-account-start').click();
    const input = page.getByTestId('friends-account-code');
    await input.waitFor();
    await input.fill(codes.get(email));
    if (name) await page.getByTestId('friends-account-name').fill(name);
    await page.getByTestId('friends-account-verify').click();
    if (!hosted) {
      await page.getByTestId('matrix-managed-retry').waitFor({ timeout: 30_000 });
      return;
    }
    await page.getByTestId('friends-matrix-invite-open').waitFor({ timeout: 30_000 });
    assert.equal(await page.getByTestId('matrix-homeserver').count(), 0);
    const status = await page.evaluate(() => window.agentStudioPersonal.matrix({ action: 'status' }));
    assert.equal(status.account?.managed, true);
    return status.account.mxid;
  }
  try {
    const alice = await account(aliceEmail, 'Alice');
    const old = await account(oldEmail, '旧好友');
    const relationship = await act(alice.sessionToken, 'request', { code: old.profile.code, version: 0 });
    await act(old.sessionToken, 'respond', { code: alice.profile.code, version: relationship.relationship.version, decision: 'accept' });
    await act(old.sessionToken, 'send', { code: alice.profile.code, clientId: randomBytes(24).toString('base64url'), text: '旧版历史测试' });

    // Keep fixture sessions valid while allowing the desktop to request a new code.
    clockOffset = 0;
    await desktop('managed-alice', async page => {
      aliceMxid = await signIn(page, aliceEmail);
      const oldRow = page.getByTestId(`friends-open-${old.profile.code}`);
      await oldRow.click();
      await page.getByTestId('friends-message').filter({ hasText: '旧版历史测试' }).waitFor();
      await page.getByTestId('friends-message-input').fill('旧版仍可发送');
      await page.getByTestId('friends-send').click();
      await page.getByTestId('friends-message').filter({ hasText: '旧版仍可发送' }).waitFor();
    }, '', environment);
    await desktop('managed-bob', async page => {
      bobMxid = await signIn(page, bobEmail, { name: 'Bob' });
      assert.notEqual(bobMxid, aliceMxid);
      await page.getByTestId('friends-search').fill(alice.profile.code);
      await page.getByTestId('friends-find').click();
      await page.getByTestId('friends-request').click();
      await page.getByTestId('matrix-outgoing').waitFor();
      console.log('Hosted signup and friend-code routing passed');
    }, '', environment);
    await desktop('managed-alice', async page => {
      await openFriends(page);
      const invitation = page.getByTestId('matrix-invitation').filter({ hasText: bobMxid });
      await invitation.waitFor({ timeout: 30_000 });
      assert.match(await invitation.innerText(), /Bob/);
      await page.getByTestId(`friends-open-${old.profile.code}`).waitFor();
      await page.getByTestId('personal-modal').screenshot({ path: join(artifact, 'unified-friends.png') });
      await invitation.getByTestId('matrix-accept').click({ timeout: 30_000 });
      await page.getByTestId('matrix-composer').fill('托管加密消息');
      await page.getByTestId('matrix-send').click();
      await assertMessage(page, '托管加密消息');
      const status = await page.evaluate(() => window.agentStudioPersonal.matrix({ action: 'status' }));
      assert.equal(status.account?.mxid, aliceMxid);
      await page.getByTestId('im-settings').click();
      await page.getByTestId('personal-tab-account').click();
      assert.equal(await page.getByTestId('matrix-connection').isVisible(), false);
      await page.getByTestId('matrix-advanced').click();
      await page.getByTestId('matrix-connection').waitFor();
      await page.getByTestId('friends-account-logout').click();
      await page.getByTestId('friends-account-email').waitFor();
      const signedOut = await page.evaluate(() => window.agentStudioPersonal.matrix({ action: 'status' }));
      assert.equal(signedOut.account, undefined);
      await page.getByTestId('personal-modal-close').click();
      assert.equal(await page.getByTestId('matrix-timeline').count(), 0);
      clockOffset += 120_000;
      assert.equal(await signIn(page, aliceEmail), aliceMxid);
      await page.getByTestId('personal-modal').getByTestId('matrix-room-row').filter({ hasText: 'Bob' }).click({ timeout: 30_000 });
      await assertMessage(page, '托管加密消息');
      console.log('Hosted restart, encrypted messaging, sign-out isolation and same-Mac key recovery passed');
    }, '', environment);
    await home.stop();
    await desktop('managed-outage', async page => {
      await signIn(page, oldEmail, { hosted: false });
      await page.getByTestId(`friends-open-${alice.profile.code}`).click();
      await page.getByTestId('friends-message').filter({ hasText: '旧版仍可发送' }).waitFor();
      console.log('Legacy chat remains available during managed homeserver outage');
    }, '', environment);
  } finally {
    await service.close();
  }
}

if (remoteClient) {
  let body = '';
  for await (const chunk of process.stdin) body += chunk;
  const { stage, a, b, evaluationId, testFriendOnboarding: extended, testComposer: checkComposer, testGroupComposer: checkGroupComposer, testReactions: checkReactions, testQuotes: checkQuotes } = JSON.parse(body);
  testQuotes = checkQuotes === true;
  testReactions = checkReactions === true;
  testGroupComposer = checkGroupComposer === true;
  testComposer = checkComposer === true;
  testFriendOnboarding = extended === true;
  assert(stage === 'alice-register' || stage === 'alice-restart', 'Unknown remote desktop Eval step');
  assert(typeof evaluationId === 'string' && /^[a-f0-9]{24}$/.test(evaluationId), 'Use a distinct Eval profile identifier');
  await exercise(stage, { a, b, evaluationId });
} else {
  assert(python, 'Set AGENTROOM_SYNAPSE_PYTHON');
  const remote = process.env.AGENTROOM_EVAL_REMOTE_HOST;
  const runner = process.env.AGENTROOM_EVAL_REMOTE_RUNNER;
  assert(Boolean(remote) === Boolean(runner), 'Set both the remote host and runner for a two-device Eval');
  try {
    if (process.argv.includes('--managed-friends')) {
      await managedFriends();
    } else {
      const parity = process.argv.includes('--friendship-parity');
      const sameServer = parity && process.argv.includes('--same-homeserver');
      const aHome = await homeserver('server-a'), bHome = sameServer ? aHome : await homeserver('server-b');
      const a = aHome.account('alice'), b = bHome.account('bob');
      assert.equal(aHome.serverName === bHome.serverName, sameServer);
      if (parity) {
        assert(!remote, 'Friendship parity uses isolated local homeservers');
        await verifyFriendshipParity(a, b);
      } else {
        const evaluationId = randomBytes(12).toString('hex');
        const presence = process.argv.includes('--presence');
        assert(!presence || !remote, 'The presence fixture runs both clients on one host');
        const stages = presence ? ['alice-register', 'bob-register'] :
          ['alice-register', 'bob-register', 'alice-restart', 'bob-restart', ...(testQuoteUnavailable && !remote ? ['alice-quote-redacted'] : []), ...(testReactions ? ['alice-reactions'] : [])];
        for (const stage of stages) {
          if (remote && stage.startsWith('alice-')) await remoteExercise(remote, runner, stage, { a, b, evaluationId });
          else await exercise(stage, { a, b });
        }
        if (presence) await verifyFriendPresence(a, b);
        else {
          if (testFriendOnboarding && !remote) await verifyAgentRequest(a, b);
          console.log(`Cross-homeserver encrypted friend request, approval, messages and restart verified ${remote ? 'across two desktop hosts' : 'on one host'}`);
        }
      }
    }
  } finally {
    await Promise.all(children.map(stopServer));
  }
}
