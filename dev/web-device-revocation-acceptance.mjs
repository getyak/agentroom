import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to an isolated evidence directory');
process.umask(0o077);
await mkdir(evidence, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(evidence, 'sessions-'));
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
const codes = new Map();
let clock = Date.now();
let service, browser;

const actionOf = request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/friends'
  ? request.postDataJSON() : undefined;

try {
  service = await openFriendsService({ dataDir, clock: () => clock,
    staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    sendCode: async (email, code) => { codes.set(email, code); } });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const call = (context, action, fields, bearer, device) => context.request.post(service.origin + '/api/friends', {
    headers: { Origin: service.origin, ...(bearer && { Authorization: 'Bearer ' + bearer }), ...(device && { 'X-AgentRoom-Client-Device': device }) }, data: { action, ...fields },
  });

  async function signIn(context, native = false) {
    clock += 60_001;
    const email = 'browser-device-acceptance@example.test';
    const bearer = native ? randomBytes(32).toString('base64url') : undefined;
    const start = await call(context, 'auth-start', { email }, bearer);
    assert.equal(start.status(), 200);
    const { challengeId } = await start.json();
    const finish = await call(context, 'auth-verify', { challengeId, code: codes.get(email), name: 'Device Fixture Owner' }, bearer,
      native ? 'mac:' + encodeURIComponent('工作室 Mac mini') : undefined);
    assert.equal(finish.status(), 200);
    const state = await finish.json();
    assert.equal(state.auth.signedIn, true);
    assert.equal(state.boundSessionRevocation, native ? undefined : true);
    return state;
  }

  const viewer = await browser.newContext({ viewport: { width: 1220, height: 880 } });
  const replacement = await browser.newContext();
  const native = await browser.newContext();
  const owner = await signIn(viewer);
  assert.equal((await signIn(replacement)).profile.code, owner.profile.code);
  const nativeAccount = await signIn(native, true);
  assert.equal(nativeAccount.profile.code, owner.profile.code);
  const actorCode = owner.profile.code;
  async function read(context, bearer) {
    const response = await call(context, 'auth-sessions', { actorCode }, bearer);
    assert.equal(response.status(), 200);
    return (await response.json()).sessions;
  }
  const originalId = (await read(viewer)).find(row => row.current).id;
  const replacementId = (await read(replacement)).find(row => row.current).id;
  const targetId = (await read(native, nativeAccount.sessionToken)).find(row => row.current).id;
  assert.notEqual(originalId, replacementId);

  const page = await viewer.newPage();
  page.setDefaultTimeout(8_000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.name));
  await page.goto(service.origin + '/app?view=settings');
  await expect(page).toHaveTitle(/AgentRoom/);
  await expect(page.getByTestId('web-settings')).toBeVisible();
  const section = page.getByTestId('web-sessions');
  const current = section.getByTestId('web-session').and(section.locator('[data-current="true"]'));
  const target = section.getByTestId('web-session').filter({ hasText: '工作室 Mac mini' });
  await expect(current).toContainText('当前浏览器');
  await expect(current).toContainText('Chrome');
  await expect(target).toContainText('会话 ' + targetId.slice(0, 6).toUpperCase());
  await expect(current.getByTestId('web-session-revoke')).toHaveCount(0);
  await expect(target).toHaveCount(1);
  await expect(page.getByTestId('web-account-profile-link')).toContainText('Device Fixture Owner');

  await target.getByTestId('web-session-revoke').click();
  const confirmation = target.getByTestId('web-session-revoke-confirm');
  await expect(confirmation).toBeVisible();
  // Replace the real HttpOnly cookie without a browser logout/login broadcast.
  await viewer.addCookies(await replacement.cookies(service.origin));
  assert.equal((await read(viewer)).find(row => row.current).id, replacementId);
  const [rejected] = await Promise.all([
    page.waitForResponse(response => actionOf(response.request())?.action === 'auth-revoke-session'),
    confirmation.click(),
  ]);
  assert.equal(rejected.status(), 409);
  assert.equal((await rejected.json()).error.code, 'friend_login_changed');
  assert.deepEqual(actionOf(rejected.request()), {
    action: 'auth-revoke-session', actorCode, sessionId: targetId, expectedCurrentSessionId: originalId,
  });
  assert((await read(replacement)).some(row => row.id === targetId));
  assert((await read(native, nativeAccount.sessionToken)).some(row => row.current && row.id === targetId));
  await expect(section.getByTestId('web-session-revoke-confirm')).toHaveCount(0);
  await expect(target.getByTestId('web-session-revoke')).toBeVisible();
  console.log('PASS an unannounced same-account Cookie replacement rejects the old confirmation and preserves its target');

  await page.setViewportSize({ width: 390, height: 844 });
  const revoke = target.getByTestId('web-session-revoke');
  await revoke.focus();
  await revoke.press('Enter');
  await expect(confirmation).toBeVisible();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'web-session-revoke-cancel');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const button = await confirmation.boundingBox();
  assert(button && button.width > 0 && button.x >= 0 && button.x + button.width <= 391);
  const cancel = target.getByTestId('web-session-revoke-cancel');
  await expect(cancel).toBeFocused();
  await cancel.press('Enter');
  await expect(revoke).toBeFocused();
  await revoke.press('Enter');
  await expect(cancel).toBeFocused();
  await cancel.press('Tab');
  await expect(confirmation).toBeFocused();
  console.log('PASS 390px settings, current identity protection, and exact keyboard confirmation and cancellation focus');

  const writes = [], reads = [];
  let committed = false;
  await page.route('**/api/friends', async route => {
    const body = actionOf(route.request());
    if (body?.action === 'auth-revoke-session') {
      writes.push(body);
      const result = await route.fetch({ maxRetries: 0 });
      assert.equal(result.status(), 200);
      assert(!(await result.json()).sessions.some(row => row.id === targetId));
      committed = true;
      return route.abort('failed');
    }
    if (body?.action === 'auth-sessions' && body.expectedCurrentSessionId) reads.push(body);
    return route.continue();
  });
  try {
    await confirmation.press('Enter');
    const status = section.getByTestId('web-session-revoke-status');
    await expect(status).toHaveText('所选设备已退出 Friends。');
    await expect(status).toBeFocused();
    await expect(section.getByTestId('web-session-revoke-confirm')).toHaveCount(0);
    await expect(target).toHaveCount(0);
    assert.equal(committed, true);
    assert.deepEqual(writes, [{ action: 'auth-revoke-session', actorCode, sessionId: targetId, expectedCurrentSessionId: replacementId }]);
    assert.deepEqual(reads, [{ action: 'auth-sessions', actorCode, expectedCurrentSessionId: replacementId }]);
    assert.equal((await call(native, 'auth-sessions', { actorCode }, nativeAccount.sessionToken)).status(), 401);
    assert((await read(viewer)).some(row => row.current && row.id === replacementId));
    await expect(current.getByTestId('web-session-revoke')).toHaveCount(0);
    assert.deepEqual(pageErrors, []);
    await section.screenshot({ path: join(evidence, 'mobile-sessions.png'), animations: 'disabled' });
    console.log('PASS an upstream-committed sign-out with a lost response performs one same-Cookie readback and no write retry');
    console.log('PASS the revoked native sign-in fails its next authorization and focus moves to the result');
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
  }

  const otherBrowser = section.getByTestId('web-session').filter({ hasNotText: '当前浏览器' });
  await expect(otherBrowser).toHaveCount(1);
  await otherBrowser.getByTestId('web-session-revoke').click();
  await page.route('**/api/friends', route => actionOf(route.request())?.action === 'auth-revoke-session' ? route.abort('failed') : route.continue());
  try {
    await otherBrowser.getByTestId('web-session-revoke-confirm').click();
    const status = section.getByTestId('web-session-revoke-status');
    await expect(status).toContainText('无法确认');
    await expect(status).toBeFocused();
    await expect(otherBrowser.getByTestId('web-session-revoke-confirm')).toHaveCount(0);
    await expect(otherBrowser.getByTestId('web-session-revoke')).toBeDisabled();
    await section.getByTestId('web-sessions-refresh').click();
    await expect(otherBrowser.getByTestId('web-session-revoke')).toBeEnabled();
    assert((await read(viewer)).some(row => row.id === originalId));
    console.log('PASS an unknown outcome focuses its message and requires a fresh selection after refresh');
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
  }

  await otherBrowser.getByTestId('web-session-revoke').click();
  const next = await browser.newContext();
  assert.equal((await signIn(next)).profile.code, actorCode);
  const nextId = (await read(next)).find(row => row.current).id;
  await page.route('**/api/friends', async route => {
    const body = actionOf(route.request());
    if (body?.action !== 'auth-revoke-session') return route.continue();
    assert.equal(body.sessionId, originalId);
    assert.equal(body.expectedCurrentSessionId, replacementId);
    const approved = await route.fetch({ maxRetries: 0 });
    assert.equal(approved.status(), 200);
    await viewer.addCookies(await next.cookies(service.origin));
    return route.fulfill({ response: approved });
  });
  try {
    const [oldReadback] = await Promise.all([
      page.waitForResponse(response => actionOf(response.request())?.action === 'auth-sessions' &&
        actionOf(response.request()).expectedCurrentSessionId === replacementId),
      otherBrowser.getByTestId('web-session-revoke-confirm').click(),
    ]);
    assert.equal(oldReadback.status(), 409);
    await expect(section.getByTestId('web-session-revoke-status')).toHaveCount(0);
    await expect(current).toContainText('当前浏览器');
  await expect(current).toContainText('Chrome');
  await expect(target).toContainText('会话 ' + targetId.slice(0, 6).toUpperCase());
    const final = await read(viewer);
    assert(final.some(row => row.current && row.id === nextId));
    assert(!final.some(row => row.id === originalId));
    assert.deepEqual(pageErrors, []);
    console.log('PASS an old successful response cannot display its device list after a same-account Cookie replacement');
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
  }
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
