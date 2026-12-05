import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { launchDesktopTest } from './desktop-test-env.mjs';

const { AGENTROOM_EVIDENCE_DIR, AGENTROOM_NATIVE_ROOT, AGENTROOM_FRIENDS_STATIC_DIR, AGENTROOM_NATIVE_ELECTRON } = process.env;
assert.ok(AGENTROOM_EVIDENCE_DIR && AGENTROOM_NATIVE_ROOT, 'Set isolated evidence and the built Electron app root');
process.umask(0o077);
const evidence = resolve(AGENTROOM_EVIDENCE_DIR);
await mkdir(evidence, { recursive: true, mode: 0o700 });
const scratch = await mkdtemp(join(evidence, 'unread-desktop-web-'));
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { _electron, chromium, expect } = requireDesktop('@playwright/test');
const codes = new Map(), checks = [], pageErrors = [];
let service, app, browser, clock = Date.now();
const email = 'unread-owner@example.test';
const name = 'Unread Owner';
const timeout = { timeout: 25_000 };

const check = description => {
  checks.push(description);
  console.log('PASS ' + description);
};
const advanceLoginClock = () => { clock += 61_000; };

try {
  service = await openFriendsService({
    dataDir: join(scratch, 'friends'), clock: () => clock,
    staticDir: resolve(AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    sendCode: async (address, code) => { codes.set(address, code); },
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' && { channel: 'chrome' }) });
  const webContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const web = await webContext.newPage();
  web.on('pageerror', error => pageErrors.push('Web: ' + error.name));

  const webAction = async (action, fields = {}) => {
    const response = await webContext.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin }, data: { action, ...fields },
    });
    const value = await response.json();
    assert.equal(response.status(), 200, `${action}: ${value.error?.code || response.status()}`);
    return value;
  };
  const readState = async () => {
    const response = await webContext.request.get(service.origin + '/api/friends');
    assert.equal(response.status(), 200);
    return response.json();
  };
  const browserStart = await webAction('auth-start', { email });
  const { profile: owner } = await webAction('auth-verify', { challengeId: browserStart.challengeId, code: codes.get(email), name });
  let peerToken = randomBytes(32).toString('base64url');
  const peerAction = async (action, fields = {}) => {
    const response = await fetch(service.origin + '/api/friends', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + peerToken, Origin: service.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...fields }), signal: AbortSignal.timeout(12_000),
    });
    const value = await response.json();
    assert.equal(response.status, 200, `${action}: ${value.error?.code || response.status}`);
    return value;
  };
  advanceLoginClock();
  const peerEmail = 'unread-peer@example.test';
  const peerStart = await peerAction('auth-start', { email: peerEmail });
  const peerLogin = await peerAction('auth-verify', {
    challengeId: peerStart.challengeId, code: codes.get(peerEmail), name: 'Unread Peer',
  });
  peerToken = peerLogin.sessionToken;
  const peer = peerLogin.profile;
  const { relationship } = await webAction('request', { code: peer.code, version: 0 });
  await peerAction('respond', { code: owner.code, decision: 'accept', version: relationship.version });
  const sendDirect = text => peerAction('send', { code: owner.code, text, clientId: randomUUID() });
  const { message: first } = await sendDirect('First synthetic unread message');

  app = await launchDesktopTest(_electron, {
    args: [resolve(AGENTROOM_NATIVE_ROOT)],
    env: { ...process.env, AGENTSTUDIO_USER_DATA_DIR: join(scratch, 'profile'), AGENTSTUDIO_MOCK_KEYCHAIN: '1',
      AGENTROOM_FRIENDS_URL: service.origin, AGENTSTUDIO_WORKSPACE: 'personal', TMPDIR: scratch },
    ...(AGENTROOM_NATIVE_ELECTRON && { executablePath: AGENTROOM_NATIVE_ELECTRON }),
  }, { runtimePath: AGENTROOM_NATIVE_ELECTRON });
  const mac = await app.firstWindow();
  mac.on('pageerror', error => pageErrors.push('Mac: ' + error.name));
  await expect(mac.getByTestId('im-app')).toBeVisible(timeout);
  const desktopAction = async (path, body) => {
    const result = await mac.evaluate(command => window.agentStudioPersonal.request(command),
      { path: '/api' + path, method: body ? 'POST' : 'GET', ...(body && { body }) });
    assert.equal(result.status, 200, `${path}: ${result.body?.error?.code || result.status}`);
    return result.body;
  };
  await desktopAction('/workspace/onboarding', { action: 'complete', name, clientId: randomUUID() });
  advanceLoginClock();
  const nativeStart = await desktopAction('/friends', { action: 'auth-start', email });
  const native = await desktopAction('/friends', { action: 'auth-verify', challengeId: nativeStart.challengeId, code: codes.get(email) });
  assert.equal(native.profile.code, owner.code);
  assert.equal(native.auth?.signedIn, true);
  await mac.getByTestId('im-refresh').click();

  const macDirect = mac.getByTestId(`friends-social-chat-${peer.code}`);
  const webDirect = web.getByTestId('web-friend-conversation');
  const directKey = `direct/${peer.code}`;
  const marked = async key => Boolean((await readState()).conversationReads.find(item => item.key === key)?.manualUnread);
  const watchMarked = (key, value) => expect.poll(() => marked(key), timeout).toBe(value);
  const cursor = async () => (await webAction('read-position', { actorCode: owner.code, code: peer.code })).messageId;
  const rawUnread = async () => (await readState()).friendInbox.direct.find(item => item.code === peer.code)?.unread;
  const macMenu = async (row, operation) => {
    await row.click({ button: 'right' });
    await mac.getByTestId(`im-menu-mark-${operation}`).click();
  };
  const webMenu = async (row, operation) => {
    await row.click({ button: 'right' });
    await web.getByTestId('web-conversation-row').filter({ has: row }).getByTestId(`web-chat-mark-${operation}`).click();
  };

  await web.goto(`${service.origin}/app?person=${peer.code}`);
  await web.bringToFront();
  await expect(web.getByTestId('friends-message-input')).toBeVisible(timeout);
  await expect.poll(cursor, timeout).toBe(first.id);
  await expect(macDirect.getByTestId('im-friends-unread')).toHaveCount(0, timeout);
  await macMenu(macDirect, 'unread');
  await watchMarked(directKey, true);
  await expect(webDirect.getByTestId('web-manual-unread')).toBeVisible(timeout);
  await web.bringToFront();
  const { message: visible } = await sendDirect('Incoming message while the Web conversation stays open');
  await expect.poll(cursor, timeout).toBe(visible.id);
  await expect(webDirect.getByTestId('web-manual-unread')).toBeVisible(timeout);
  await expect(macDirect.getByTestId('im-manual-unread')).toBeVisible(timeout);
  await expect(web.getByTestId('friends-message-input')).toBeVisible();
  assert.equal(await marked(directKey), true);
  check('Mac right-click marks a Web-open conversation, and a later Web viewport acknowledgment preserves the mark');

  await web.getByTestId('friends-chat-back').click();
  await expect(web.getByTestId('friends-message-input')).toHaveCount(0, timeout);
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  const endpoint = service.origin + '/api/friends';
  let intercept = true;
  await web.route(endpoint, async route => {
    const req = route.request();
    const fields = req.method() === 'POST' ? req.postDataJSON() : undefined;
    if (!intercept || fields?.action !== 'conversation-read' || fields.operation !== 'mark-read') return route.fallback();
    intercept = false;
    pending.resolve(fields);
    await release.promise;
    await route.continue();
  });
  try {
    await webMenu(webDirect, 'read');
    const outgoing = await Promise.race([pending.promise,
      web.waitForEvent('close', { timeout: 10_000 }).then(() => assert.fail('Web closed before mark-read submission'))]);
    assert.equal(outgoing.messageId, visible.id);
    const { message: later } = await sendDirect('Arrives while the explicit mark-read is in flight');
    release.resolve();
    await watchMarked(directKey, false);
    assert.equal(await cursor(), visible.id);
    assert.notEqual(await cursor(), later.id);
    assert.equal(await rawUnread(), true);
    await expect(webDirect.getByTestId('web-friends-unread')).toBeVisible(timeout);
    await expect(macDirect.getByTestId('im-friends-unread')).toBeVisible(timeout);
    await webMenu(webDirect, 'read');
    await expect.poll(cursor, timeout).toBe(later.id);
    await expect(webDirect.getByTestId('web-friends-unread')).toHaveCount(0, timeout);
    await expect(macDirect.getByTestId('im-friends-unread')).toHaveCount(0, timeout);
  } finally {
    release.resolve();
    await web.unroute(endpoint);
  }
  check('Web right-click clears the manual mark across devices and preserves a message arriving beyond the selected read position');

  await webMenu(webDirect, 'unread');
  await expect(macDirect.getByTestId('im-manual-unread')).toBeVisible(timeout);
  await web.getByTestId('web-chat-filter-unread').click();
  await expect(webDirect).toBeVisible(timeout);
  const loaded = Promise.withResolvers(), deliverHistory = Promise.withResolvers();
  await web.route(endpoint, async route => {
    const req = route.request();
    const fields = req.method() === 'POST' ? req.postDataJSON() : undefined;
    if (fields?.action !== 'messages' || fields.code !== peer.code) return route.fallback();
    const response = await route.fetch();
    loaded.resolve(response.ok());
    await deliverHistory.promise;
    await route.fulfill({ response });
  });
  try {
    await webDirect.click();
    assert.equal(await Promise.race([loaded.promise,
      web.waitForEvent('close', { timeout: 10_000 }).then(() => assert.fail('Web closed before the chat loaded'))]), true);
    assert.equal(await marked(directKey), true);
    deliverHistory.resolve();
    await watchMarked(directKey, false);
  } finally {
    deliverHistory.resolve();
    await web.unrouteAll({ behavior: 'wait' });
  }
  await expect(macDirect.getByTestId('im-manual-unread')).toHaveCount(0, timeout);
  await expect(webDirect).toHaveCount(0, timeout);
  await expect(web.getByTestId('friends-message-input')).toBeVisible(timeout);
  await web.getByTestId('web-chat-filter-unread').click();
  check('Web-to-Mac manual unread stays until the intentional Web reopen loads, then clears both clients and the unread filter');

  const { room } = await peerAction('group-create', { title: 'Unread test group', people: [owner.code], clientId: randomUUID() });
  await webAction('group-answer', { groupId: room.id, decision: 'join' });
  const macGroup = mac.getByTestId(`im-friends-group-${room.id}`);
  const webGroup = web.getByTestId('web-group-conversation');
  await expect(macGroup).toBeVisible(timeout);
  await webGroup.click();
  await expect(web.getByTestId('friends-group-input')).toBeVisible(timeout);
  await macMenu(macGroup, 'unread');
  await expect(webGroup.getByTestId('web-manual-unread')).toBeVisible(timeout);
  await webMenu(webGroup, 'read');
  await watchMarked(`group/${room.id}`, false);
  await expect(macGroup.getByTestId('im-manual-unread')).toHaveCount(0, timeout);
  check('Joined group right-click marks synchronize while its Web detail stays open');

  const { card } = await peerAction('card-create', { clientId: randomUUID(), localAgentId: 'fixture-agent',
    name: 'Unread synthetic Agent', audience: 'friend', recipient: owner.code });
  const { invitation } = await webAction('card-received-answer', { actorCode: owner.code, cardId: card.id, decision: 'accept' });
  const macAgent = mac.getByTestId(`im-received-chat-${invitation.conversationId}`);
  const webAgent = web.getByTestId('web-shared-conversation');
  await expect(macAgent).toBeVisible(timeout);
  await webMenu(webAgent, 'unread');
  await expect(macAgent.getByTestId('im-manual-unread')).toBeVisible(timeout);
  await macMenu(macAgent, 'read');
  await watchMarked(`shared/${invitation.conversationId}`, false);
  await expect(webAgent.getByTestId('web-manual-unread')).toHaveCount(0, timeout);
  check('Received Agent right-click marks synchronize in both directions without invoking an Agent');
  await webMenu(webAgent, 'unread');
  await expect(macAgent.getByTestId('im-manual-unread')).toBeVisible(timeout);
  const openedCard = app.waitForEvent('window');
  await macAgent.click();
  await openedCard;
  await watchMarked(`shared/${invitation.conversationId}`, false);
  check('Opening the verified Mac Agent card clears the exact reminder through its isolated window');

  await macDirect.click();
  const composer = mac.getByTestId('friends-message-input');
  const desktopText = 'Confirmed once from the Mac composer';
  await composer.fill(desktopText);
  await composer.press('Enter');
  await expect(mac.getByTestId('friends-message').filter({ hasText: desktopText })).toHaveCount(1, timeout);
  const peerHistory = await peerAction('messages', { code: owner.code, includeOutgoingReceipts: true });
  const directSent = peerHistory.messages.filter(message => message.text === desktopText);
  assert.equal(directSent.length, 1);
  assert.deepEqual(directSent[0].content, { version: 1, parts: [{ type: 'text', text: desktopText }] });
  assert.equal(directSent[0].receipt, undefined);
  const ownHistory = await webAction('messages', { code: peer.code, includeOutgoingReceipts: true });
  const readback = ownHistory.messages.find(message => message.id === directSent[0].id);
  assert.equal(readback.receipt.messageId, directSent[0].id);
  assert.equal(readback.receipt.state, 'committed');
  check('A Mac compose action commits once, and the authenticated Web session can recover the same receipt');

  const destination = service.origin + '/privacy?source=mac-card';
  const { message: address } = await sendDirect(destination);
  const link = mac.locator(`[data-friend-message-id="${address.id}"]`).getByTestId('im-web-link-card');
  await expect(link).toHaveAttribute('href', destination, timeout);
  const senderView = await mac.evaluate(() => window.location.href);
  await app.evaluate(({ BrowserWindow }, url) => {
    const window = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url);
    window.webContents.setWindowOpenHandler(({ url }) => {
      window.__friendCardDestination = url;
      return { action: 'deny' };
    });
  }, senderView);
  await link.focus();
  await link.press('Enter');
  await expect.poll(() => app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()
    .find(window => window.webContents.getURL() === url)?.__friendCardDestination, senderView), timeout).toBe(destination);
  check('The native Mac link card asks Electron to open the exact destination with the keyboard');
  const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS5kAAAAASUVORK5CYII=', 'base64');
  await mac.getByTestId('friends-media-input').setInputFiles([
    { name: 'Mac original.png', mimeType: 'image/png', buffer: photo },
  ]);
  await expect(mac.getByTestId('friends-send')).toBeEnabled(timeout);
  await composer.press('Enter');
  const fileCard = mac.getByTestId('friends-media-open').filter({ hasText: 'Mac original.png' });
  await expect(fileCard).toBeVisible(timeout);
  const desktopAttachment = (await peerAction('messages', { code: owner.code })).messages
    .find(message => message.content?.parts?.some(part => part.name === 'Mac original.png'));
  assert.equal(desktopAttachment.content.parts[0].bytes, photo.length);
  const { id } = desktopAttachment.content.parts[0];
  const original = await peerAction('media-read', { code: owner.code, actorCode: peer.code, messageId: desktopAttachment.id, id });
  assert.deepEqual(Buffer.from(original.base64, 'base64'), photo);
  await fileCard.click();
  const image = mac.getByRole('dialog', { name: 'Mac original.png' }).getByRole('img', { name: 'Mac original.png' });
  await expect.poll(() => image.evaluate(element => element.naturalWidth), timeout).toBeGreaterThan(0);
  check('The Mac composer sends a file, the other account reads its exact bytes, and the Mac viewer decodes it');
  assert.deepEqual(pageErrors, []);
} finally {
  await app?.close();
  await browser?.close();
  await service?.close();
  await rm(scratch, { recursive: true, force: true });
  await writeFile(join(evidence, 'conversation-unread-desktop-web.json'), JSON.stringify({ checks, pageErrors }, null, 2) + '\n');
}
