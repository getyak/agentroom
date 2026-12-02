import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to a managed isolated artifact');
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
await mkdir(evidence, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(evidence, 'received-agent-resume-'));
const codes = new Map();
let clock = Date.now();
let service, browser;
try {
  service = await openFriendsService({
    dataDir, clock: () => clock, staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    sendCode: async (email, code) => { codes.set(email, code); },
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const call = async (context, action, fields, token) => {
    const response = await context.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin, ...(token && { Authorization: 'Bearer ' + token }) },
      data: { action, ...fields },
    });
    assert.equal(response.status(), 200, action);
    return response.json();
  };
  async function login(tag, native = false) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const email = tag + '@example.test';
    const device = native ? randomBytes(32).toString('base64url') : undefined;
    const { challengeId } = await call(context, 'auth-start', { email }, device);
    const signed = await call(context, 'auth-verify', { challengeId, code: codes.get(email), name: tag }, device);
    assert.equal(signed.auth.signedIn, true);
    return { context, email, code: signed.profile.code, token: signed.sessionToken };
  }
  const owner = await login('agent-owner', true);
  const viewer = await login('agent-recipient');
  const outsider = await login('other-account');
  const accountCookies = async context => (await context.cookies()).filter(cookie => /^(?:__Host-)?agentroom_account$/.test(cookie.name));
  const viewerCookie = await accountCookies(viewer.context);
  assert.equal(viewerCookie.length, 1);
  async function share(shareDuration, requireApproval) {
    const { card } = await call(owner.context, 'card-create', {
      clientId: randomUUID(), localAgentId: randomUUID(), name: 'Same Agent name',
      audience: 'email', recipient: viewer.email, ...(shareDuration && { shareDuration }), ...(requireApproval && { requireApproval }),
    }, owner.token);
    const { invitation } = await call(viewer.context, 'card-received-answer', {
      actorCode: viewer.code, cardId: card.id, decision: 'accept',
    });
    return { card, invitation };
  }
  const expired = await share('1d');
  const active = await share();
  const firstApproval = await share(undefined, true);
  const historyText = 'Keep only the original addressed conversation';
  await call(viewer.context, 'card-send', {
    token: expired.card.token, conversationId: expired.invitation.conversationId,
    text: historyText, clientId: randomUUID(),
  });
  clock = expired.card.expiresAt + 1;
  const exactPath = '/friends#received=' + expired.invitation.conversationId;
  const exactUrl = service.origin + exactPath;
  const page = await viewer.context.newPage();
  await page.goto(service.origin + '/app?view=contacts');
  const cardRow = id => page.getByTestId('received-agent-row').and(page.locator(`[data-invitation-id="${id}"]`));
  await expect(cardRow(active.card.id).getByTestId('received-agent-open')).toHaveAttribute('href', active.invitation.url);
  const firstApprovalRow = cardRow(firstApproval.card.id);
  await expect(firstApprovalRow.getByTestId('received-agent-open')).toHaveAttribute('href', firstApproval.invitation.url);
  await expect(firstApprovalRow.getByTestId('received-agent-access')).toHaveCount(0);
  const access = cardRow(expired.card.id).getByTestId('received-agent-access');
  await expect(access).toHaveAccessibleName('查看访问权限');
  await expect(access).toHaveAttribute('href', exactPath);
  await access.focus();
  await access.press('Enter');
  await expect(page).toHaveURL(exactUrl);
  await expect(page.getByTestId('received-agent-resume')).toHaveAttribute('data-conversation-id', expired.invitation.conversationId);
  await expect(page.getByTestId('received-agent-resume-history')).toContainText(historyText);
  await expect(page.getByTestId('received-agent-resume-access')).toContainText('分享已到期');
  await expect(page.getByTestId('agent-share-send')).toHaveCount(0);
  await expect(page.getByTestId('received-agent-resume-back')).toHaveAttribute('href', '/app');
  await page.close();

  const requested = await call(viewer.context, 'card-send', {
    token: firstApproval.card.token, conversationId: firstApproval.invitation.conversationId,
    text: 'First message for owner review', clientId: randomUUID(),
  });
  assert.equal(requested.access, 'pending');
  const pendingPage = await viewer.context.newPage();
  await pendingPage.goto(service.origin + '/app?view=contacts');
  const pendingCard = pendingPage.getByTestId('received-agent-row').and(pendingPage.locator(`[data-invitation-id="${firstApproval.card.id}"]`));
  const pendingAccess = pendingCard.getByTestId('received-agent-access');
  await expect(pendingAccess).toHaveAttribute('href', '/friends#received=' + firstApproval.invitation.conversationId);
  await pendingAccess.press('Enter');
  await expect(pendingPage.getByTestId('received-agent-resume-access')).toContainText('等待所有者批准');
  await expect(pendingPage.getByTestId('received-agent-resume-history')).toContainText('First message for owner review');
  await expect(pendingPage.getByTestId('agent-share-send')).toHaveCount(0);
  const manage = pendingPage.getByTestId('received-agent-resume-manage-request');
  await expect(manage).toHaveAttribute('href', new URL(firstApproval.invitation.url).hash.replace(/^#/, '/friends#'));
  await manage.press('Enter');
  await expect(pendingPage.getByTestId('agent-share-timeline')).toContainText('First message for owner review');
  await pendingPage.getByTestId('agent-share-withdraw-request').press('Enter');
  await expect(pendingPage.getByTestId('agent-share-message-withdrawn')).toBeVisible();
  await expect(pendingPage.getByTestId('agent-share-send')).toBeVisible();
  await pendingPage.close();

  const legacy = await viewer.context.newPage();
  await legacy.route('**/api/friends', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    delete body.receivedAgentResume;
    return route.fulfill({ response, json: body });
  });
  await legacy.goto(service.origin + '/app?view=contacts');
  const legacyCard = legacy.getByTestId('received-agent-row').and(legacy.locator(`[data-invitation-id="${expired.card.id}"]`));
  await expect(legacyCard.locator(`a[href="${expired.invitation.url}"]`)).toBeVisible();
  await legacy.close();

  // Hold an authorized old-session history response across an actual cookie change.
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const racing = await viewer.context.newPage();
  await racing.route('**/api/friends', async route => {
    const request = route.request();
    const input = request.method() === 'POST' ? request.postDataJSON() : null;
    if (input?.action !== 'card-received-resume' || input.sessionBinding) return route.continue();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    waiting.resolve();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  await racing.goto(exactUrl);
  let reached = false;
  void waiting.promise.then(() => { reached = true; });
  await expect.poll(() => reached, { timeout: 8_000 }).toBe(true);
  try {
    const cookies = await accountCookies(outsider.context);
    assert.equal(cookies.length, 1);
    await viewer.context.addCookies(cookies);
  } finally {
    release.resolve();
  }
  await expect(racing.getByTestId('received-agent-resume')).toContainText('当前无法查看这段原对话');
  await expect(racing.getByTestId('received-agent-resume-history')).toHaveCount(0);
  await expect(racing.getByTestId('received-agent-open')).toHaveCount(0);
  await expect(racing).toHaveURL(exactUrl);
  console.log('PASS exact read-only history at narrow width, active composer unchanged, old-cookie response hidden, no fallback');
  await racing.close();
  await viewer.context.addCookies(viewerCookie);

  // Both readers remain logically foreground. Hold the real app logout before it reaches Friends.
  const switcher = await viewer.context.newPage();
  await switcher.goto(service.origin + '/app?view=settings');
  const logout = switcher.getByTestId('friends-account-logout');
  await expect(logout).toBeVisible();
  const openReader = async () => {
    const reader = await viewer.context.newPage();
    await reader.addInitScript(() => Object.defineProperty(document, 'hidden', { get: () => false }));
    return reader;
  };
  const legacyReader = await openReader();
  await legacyReader.goto(exactUrl);
  await expect(legacyReader.getByTestId('received-agent-resume-history')).toContainText(historyText);
  await switcher.evaluate(() => {
    const sender = new BroadcastChannel('agentroom-friends-browser-auth-v1');
    sender.postMessage('changing');
    sender.close();
  });
  await expect(legacyReader.getByTestId('received-agent-resume')).toContainText('当前无法查看这段原对话。');
  await expect(legacyReader.getByTestId('received-agent-resume-history')).toHaveCount(0);
  await legacyReader.close();
  console.log('PASS a legacy one-way account notice still clears the exact original history');
  const visible = await openReader();
  await visible.goto(exactUrl);
  await expect(visible.getByTestId('received-agent-resume-history')).toContainText(historyText);

  const pending = await openReader();
  const proofReady = Promise.withResolvers(), releaseProof = Promise.withResolvers();
  const logoutReady = Promise.withResolvers(), releaseLogout = Promise.withResolvers();
  await pending.route('**/api/friends', async route => {
    const request = route.request();
    const input = request.method() === 'POST' ? request.postDataJSON() : null;
    if (input?.action !== 'card-received-resume' || !input.sessionBinding) return route.continue();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    proofReady.resolve(true);
    await releaseProof.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  await switcher.route('**/api/friends', async route => {
    const request = route.request();
    if (request.method() !== 'POST' || request.postDataJSON()?.action !== 'auth-logout') return route.continue();
    logoutReady.resolve(true);
    await releaseLogout.promise;
    await route.continue();
  });
  try {
    await pending.goto(exactUrl);
    let proofHeld = false, logoutHeld = false;
    void proofReady.promise.then(() => { proofHeld = true; });
    void logoutReady.promise.then(() => { logoutHeld = true; });
    await expect.poll(() => proofHeld).toBe(true);
    await logout.click();
    await expect.poll(() => logoutHeld).toBe(true);
    for (const reader of [visible, pending]) {
      await expect(reader.getByTestId('received-agent-resume')).toContainText('当前无法查看这段原对话。');
      await expect(reader.getByTestId('received-agent-resume-history')).toHaveCount(0);
    }
    releaseProof.resolve();
    const stillSignedIn = await viewer.context.request.get(service.origin + '/api/friends');
    assert.equal((await stillSignedIn.json()).auth.signedIn, true, 'The views must hide before the Friends logout is processed');
    await expect(pending.getByTestId('received-agent-resume-history')).toHaveCount(0);
  } finally {
    releaseProof.resolve();
    releaseLogout.resolve();
  }
  await expect(logout).toHaveCount(0);
  console.log('PASS normal cross-tab logout masks visible history and cancels an already-authorized proof before the server updates the cookie');
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
