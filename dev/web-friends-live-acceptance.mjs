import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to an isolated evidence directory');
await mkdir(evidence, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(evidence, 'web-live-'));
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
const codes = new Map();
const ownerEmail = 'web-owner@example.test';
const peerEmail = 'web-peer@example.test';
const isFriends = request => new URL(request.url()).pathname === '/api/friends';
const isWatch = request => isFriends(request) &&
  request.method() === 'POST' && request.postDataJSON()?.action === 'watch';
const isSnapshot = request => isFriends(request) && request.method() === 'GET';
let service, browser;
let clock = Date.now();

try {
  service = await openFriendsService({
    dataDir,
    staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    clock: () => clock,
    sendCode: async (email, code) => { codes.set(email, code); },
    webAgents: [{ id: 'test-remote', name: 'Fixture Agent', url: 'http://127.0.0.1:1', emails: [ownerEmail] }],
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const owner = await browser.newContext();
  const peer = await browser.newContext();
  const act = async (client, action, fields = {}) => {
    const response = await client.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin },
      data: { ...fields, action },
    });
    assert.equal(response.status(), 200, 'Friends fixture action ' + action);
    return response.json();
  };
  const signIn = async (client, email, name) => {
    const { challengeId } = await act(client, 'auth-start', { email });
    const { profile } = await act(client, 'auth-verify', { challengeId, code: codes.get(email), name });
    return profile.code;
  };
  const [ownerCode, peerCode] = await Promise.all([
    signIn(owner, ownerEmail, 'Owner'),
    signIn(peer, peerEmail, 'Peer'),
  ]);
  const { relationship } = await act(peer, 'request', { code: ownerCode, version: 0 });
  await act(owner, 'respond', { code: peerCode, version: relationship.version, decision: 'accept' });

  const page = await owner.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    // Defer background polling without freezing React's suspense and input timers.
    const deferPolling = schedule => (callback, delay, ...args) =>
      schedule(callback, delay >= 5000 ? 60_000 : delay, ...args);
    window.setTimeout = deferPolling(window.setTimeout.bind(window));
    window.setInterval = deferPolling(window.setInterval.bind(window));
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    document.addEventListener('fixture-visibility', event => {
      hidden = event.detail;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  });
  const visibility = hidden => page.evaluate(value => {
    document.dispatchEvent(new CustomEvent('fixture-visibility', { detail: value }));
  }, hidden);
  const pendingWatches = new Set();
  let maxPending = 0;
  page.on('request', request => {
    if (!isWatch(request)) return;
    pendingWatches.add(request);
    maxPending = Math.max(maxPending, pendingWatches.size);
  });
  for (const event of ['requestfinished', 'requestfailed']) {
    page.on(event, request => pendingWatches.delete(request));
  }
  const watch = () => page.waitForRequest(isWatch, { timeout: 3500 });
  await Promise.all([watch(), page.goto(service.origin + '/app')]);
  await expect(page.getByTestId('web-workspace')).toBeVisible();

  const invite = async title => {
    const { room } = await act(peer, 'group-create', { title, people: [ownerCode], clientId: randomUUID() });
    await expect(page.getByTestId('web-group-conversation').filter({ hasText: title })).toHaveAttribute('data-group-id', room.id, { timeout: 3500 });
  };
  await Promise.all([watch(), invite('Visible from the inbox')]);
  await page.getByTestId('web-agent-conversation').click();
  await expect(page.getByTestId('web-agent-conversation')).toHaveAttribute('aria-current', 'page');
  await Promise.all([watch(), invite('Visible with an Agent open')]);

  await page.getByTestId('web-nav-contacts').click();
  await expect(page.getByTestId('web-contacts')).toBeVisible();
  await expect(page.getByTestId('friends-refresh')).toBeVisible();
  await page.getByTestId('web-nav-chats').click();
  await page.getByTestId('web-friend-conversation').click();
  await expect(page.getByTestId('friends-message-input')).toBeVisible();
  const text = 'One delivery through the shared watch';
  await Promise.all([watch(), (async () => {
    await act(peer, 'send', { code: ownerCode, text, clientId: randomUUID() });
    await expect(page.getByTestId('friends-message').filter({ hasText: text })).toBeVisible({ timeout: 3500 });
  })()]);
  await page.getByTestId('web-nav-chats').click();
  assert.equal(maxPending, 1, 'The embedded Friends panel must share the account watch');

  await Promise.all([
    page.waitForEvent('requestfailed', { predicate: isWatch, timeout: 3500 }),
    visibility(true),
  ]);
  assert.equal(pendingWatches.size, 0);
  await Promise.all([watch(), visibility(false)]);
  await Promise.all([watch(), invite('Visible after returning to the tab')]);
  assert.equal(maxPending, 1);

  await page.getByTestId('web-nav-settings').click();
  await Promise.all([
    page.waitForEvent('requestfailed', { predicate: isWatch, timeout: 3500 }),
    page.getByTestId('friends-account-logout').click(),
  ]);
  await expect(page.getByTestId('web-sign-in')).toBeVisible();
  assert.equal(pendingWatches.size, 0);
  await owner.addCookies(await peer.cookies());
  await Promise.all([watch(), page.evaluate(() => window.dispatchEvent(new Event('focus')))]);
  await expect(page.getByTestId('friends-account-signed-in')).toContainText('Peer');
  await page.getByTestId('web-nav-chats').click();
  await page.getByTestId('web-friend-conversation').click();
  const privateMessage = page.getByTestId('friends-message').filter({ hasText: text });
  await expect(privateMessage).toBeVisible();

  const replacement = await browser.newContext();
  clock += 61_000;
  assert.equal(await signIn(replacement, peerEmail, 'Peer'), peerCode);
  let releaseRecovery;
  const recoveryHeld = new Promise(resolve => { releaseRecovery = resolve; });
  await page.route('**/api/friends', async route => {
    if (!isSnapshot(route.request())) return route.continue();
    await recoveryHeld;
    return route.abort();
  });
  try {
    const response = page.waitForResponse(reply => isWatch(reply.request()) && reply.status() === 401, { timeout: 3500 });
    const recoveryStarted = page.waitForRequest(isSnapshot, { timeout: 3500 });
    await act(peer, 'auth-logout', { actorCode: peerCode });
    await act(replacement, 'send', { code: ownerCode, text: 'Wake the revoked watch', clientId: randomUUID() });
    const [rejected] = await Promise.all([response, recoveryStarted]);
    assert.equal((await rejected.json()).error.code, 'friend_login_required');
    await expect(page.getByTestId('web-sign-in')).toBeVisible({ timeout: 2500 });
    await expect(privateMessage).toHaveCount(0);
    await Promise.all([
      page.waitForEvent('requestfailed', { predicate: isSnapshot, timeout: 3500 }),
      releaseRecovery(),
    ]);
    await expect(privateMessage).toHaveCount(0);
  } finally {
    releaseRecovery();
    await page.unrouteAll({ behavior: 'wait' });
  }
  await owner.addCookies(await replacement.cookies());
  await Promise.all([watch(), page.evaluate(() => window.dispatchEvent(new Event('focus')))]);
  await expect(privateMessage).toBeVisible();
  await page.close();

  for (const proxyRejectsWatch of [false, true]) {
    const legacy = await owner.newPage();
    let legacyWatches = 0;
    await legacy.route('**/api/friends', async route => {
      if (isWatch(route.request())) {
        legacyWatches++;
        if (proxyRejectsWatch) return route.fulfill({ status: 405, contentType: 'text/html', body: '<p>Method not allowed</p>' });
      }
      if (proxyRejectsWatch || !isSnapshot(route.request())) return route.continue();
      const response = await route.fetch();
      const state = await response.json();
      delete state.revision;
      return route.fulfill({ response, json: state });
    });
    const reread = proxyRejectsWatch && legacy.waitForResponse(reply =>
      isSnapshot(reply.request()) && legacyWatches === 1, { timeout: 3500 });
    await legacy.goto(service.origin + '/app');
    await expect(legacy.getByTestId('web-workspace')).toBeVisible();
    if (reread) await reread;
    const title = proxyRejectsWatch ? 'HTML proxy fallback' : 'Legacy revision fallback';
    const { room } = await act(replacement, 'group-create', { title, people: [ownerCode], clientId: randomUUID() });
    const fallback = legacy.getByTestId('web-group-conversation').filter({ hasText: title });
    await expect(fallback).toHaveCount(0);
    await expect(fallback).toHaveAttribute('data-group-id', room.id, { timeout: 8000 });
    assert.equal(legacyWatches, proxyRejectsWatch ? 1 : 0, 'Unsupported watch must fall back to snapshot reads');
    await legacy.close();
  }
  assert.deepEqual(errors, []);
  console.log('PASS Web Friends watch shares one foreground subscription, clears a revoked workspace before readback, rebinds, and supports older services');
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
