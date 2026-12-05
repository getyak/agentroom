import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { createPersonalServer } from '../apps/personal/server/index.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to an isolated evidence directory');
const staticDir = resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist');
await mkdir(evidence, { recursive: true, mode: 0o700 });
const fixture = await mkdtemp(join(evidence, 'friends-main-chat-'));
const { chromium, expect } = createRequire(new URL('../apps/desktop/package.json', import.meta.url))('@playwright/test');
const codes = new Map();
let clock = Date.now();
let service, personal, browser;

try {
  service = await openFriendsService({ dataDir: join(fixture, 'service'), staticDir, clock: () => clock,
    sendCode: async (email, code) => { codes.set(email, code); } });
  personal = await createPersonalServer({ dataDir: join(fixture, 'personal'), port: 0,
    staticDir, friendsOrigin: service.origin, codexCommand: '/agentroom-acceptance-no-codex' });
  personal.store.put('contact', { ...personal.store.require('contact', 'self'), name: 'Codex' });
  personal.store.put('setting', { id: 'workspace-onboarding', completed: false });
  await personal.listen();
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const workspace = `http://127.0.0.1:${personal.address().port}`;
  const ownerEmail = 'main-chat-owner@example.test';
  // A fresh desktop can open Contacts before its first workspace snapshot.
  const bootstrap = Promise.withResolvers();
  await page.route('**/api/bootstrap', async route => {
    await bootstrap.promise;
    await route.continue();
  });
  try {
    await page.goto(workspace);
    await page.getByTestId('im-nav-contacts').click();
  } finally {
    bootstrap.resolve();
  }
  await expect.poll(() => page.getByTestId('im-profile').ariaSnapshot()).toContain('Codex');
  await page.unroute('**/api/bootstrap');
  await page.getByTestId('im-friends-open').click();
  await page.getByTestId('friends-account-email').fill(ownerEmail);
  await page.getByTestId('friends-account-start').click();
  const nickname = page.getByTestId('friends-account-name');
  await expect(nickname).toHaveValue('');
  await page.getByTestId('friends-account-code').fill(codes.get(ownerEmail));
  await page.getByTestId('friends-account-verify').click();
  await expect(page.getByTestId('friends-my-code')).toBeVisible();
  const { profile: owner } = await (await page.request.get(workspace + '/api/friends')).json();
  assert.equal(owner.name, 'Pile In 用户');
  const ownerCode = owner.code;

  const peerContext = await browser.newContext();
  const act = async (action, fields) => {
    const response = await peerContext.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin }, data: { action, ...fields },
    });
    assert.equal(response.status(), 200, action);
    return response.json();
  };
  const peerEmail = 'main-chat-peer@example.test';
  const { challengeId } = await act('auth-start', { email: peerEmail });
  const { profile: peer } = await act('auth-verify', { challengeId, code: codes.get(peerEmail), name: '小林' });
  const { relationship } = await act('request', { code: ownerCode, version: 0 });
  clock += 60_000;
  await page.getByTestId('friends-refresh').click();
  const delayedSnapshot = Promise.withResolvers();
  const holdSnapshot = async route => {
    if (route.request().method() === 'GET') await delayedSnapshot.promise;
    await route.continue();
  };
  await expect(page.getByTestId(`friends-accept-${peer.code}`)).toBeVisible();
  await page.route('**/api/friends', holdSnapshot);
  try {
    await page.getByTestId(`friends-accept-${peer.code}`).click();
    await expect(page.getByTestId('friends-notice')).toHaveText('已添加好友');
    await expect(page.getByTestId(`friends-incoming-${peer.code}`)).toHaveCount(0);
    await expect(page.getByTestId(`friends-open-${peer.code}`)).toBeVisible();
  } finally {
    delayedSnapshot.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
  const main = page.getByTestId('im-main');
  const chat = main.getByTestId('friends-chat');
  const welcome = chat.getByTestId('friends-friendship-notice');
  const row = page.getByTestId(`friends-social-chat-${peer.code}`);
  await expect(page.getByTestId('friends-notice')).toHaveText('已添加好友');
  assert.equal((await act('messages', { code: ownerCode })).messages.length, 0);
  const accepted = (await (await peerContext.request.get(service.origin + '/api/friends')).json())
    .relationships.find(item => item.person.code === ownerCode);
  assert.equal(accepted.updatedAt, new Date(clock).toISOString());
  assert.equal(accepted.version, relationship.version + 1);

  await page.getByTestId(`friends-open-${peer.code}`).click();
  await expect(chat).toBeVisible();
  await expect(page.getByTestId('friends-chat')).toHaveCount(1);
  await expect(page.getByTestId('im-nav-chats')).toHaveAttribute('aria-current', 'page');
  await expect(row).toContainText('已成为好友');
  await expect(welcome).toContainText('打个招呼');
  await expect(welcome.locator('time')).toHaveAttribute('datetime', accepted.updatedAt);
  await expect(chat.getByTestId('friends-message')).toHaveCount(0);
  await page.setViewportSize({ width: 430, height: 800 });
  await expect(chat.getByTestId('friends-message-input')).toBeInViewport();
  await main.getByTestId('im-back').click();
  await expect(row).toBeVisible();
  await row.click();
  await expect(chat).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 800 });

  await chat.getByTestId('friends-chat-contact').click();
  await expect(main.getByTestId('friends-peer-more')).toBeVisible();
  await expect(main.getByTestId('friends-peer-identity')).toBeHidden();
  await main.getByTestId('friend-contact-preferences-edit').click();
  await main.getByTestId('friend-contact-alias').fill('林同学');
  await main.getByTestId('friend-contact-preferences-save').click();
  await expect(main.getByTestId('friend-contact-preferences-summary')).toHaveText('林同学');
  await main.getByTestId('friends-peer-profile-back').click();
  await expect(chat.getByTestId('friends-chat-contact')).toBeFocused();
  await expect(chat).toContainText('林同学');
  await expect(row).toContainText('林同学');
  const greeting = '你好，小林！';
  const releaseSend = Promise.withResolvers();
  const holdSend = async route => {
    const input = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (input?.action !== 'send' || (input.content?.parts?.[0]?.text ?? input.text) !== greeting) return route.fallback();
    await releaseSend.promise;
    await route.continue();
  };
  await page.route(workspace + '/api/friends', holdSend);
  try {
    const composer = chat.getByTestId('friends-message-input');
    await composer.fill(greeting);
    await chat.getByTestId('friends-send').click();
    await expect(composer).toHaveValue('');
    await expect(chat.getByTestId('friends-pending-message')).toContainText(greeting);
    await expect(welcome).toHaveCount(1);
    assert.deepEqual((await act('messages', { code: ownerCode })).messages, []);
    releaseSend.resolve();
    await expect(chat.getByTestId('friends-message')).toContainText(greeting);
    await expect(chat.getByTestId('friends-message').getByTestId('im-avatar')).toBeVisible();
    await expect(chat.getByTestId('friends-pending-message')).toHaveCount(0);
    assert.deepEqual((await act('messages', { code: ownerCode })).messages.map(message => message.text), [greeting]);
  } finally {
    releaseSend.resolve();
    await page.unroute(workspace + '/api/friends', holdSend);
  }

  await page.getByTestId('im-nav-contacts').click();
  await page.getByTestId('im-search').fill('小林');
  await page.getByTestId(`im-tagged-friend-${peer.code}`).click();
  await page.getByTestId('friends-peer-profile').getByTestId('friends-social-message').click();
  await expect(chat.getByTestId('friends-message')).toContainText('你好，小林！');
  await page.getByTestId('im-nav-chats').click();
  await row.click();
  await expect(welcome).toHaveCount(1);
  await expect(chat).toBeVisible();

  await page.goto(workspace + '/?thread=new');
  const releaseCreation = Promise.withResolvers();
  const holdCreation = async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    await releaseCreation.promise;
    await route.continue();
  };
  const threadEndpoint = workspace + '/api/threads';
  await page.route(threadEndpoint, holdCreation);
  try {
    await page.getByTestId('im-message-input').fill('在其他会话确认时保留当前好友聊天。');
    await page.getByTestId('im-send').click();
    const pendingCreation = () => page.evaluate(() => Boolean(JSON.parse(localStorage.getItem('agentstudio.messenger.draft.new') || 'null')?.pending));
    await expect.poll(pendingCreation).toBe(true);
    await row.click();
    await expect(chat).toBeVisible();
    const activeView = page.url();
    const created = page.waitForResponse(response => response.url() === threadEndpoint && response.status() === 201);
    releaseCreation.resolve();
    await created;
    await expect.poll(pendingCreation).toBe(false);
    await expect(page).toHaveURL(activeView);
    await expect(chat).toBeVisible();
  } finally {
    releaseCreation.resolve();
    await page.unroute(threadEndpoint, holdCreation);
  }

  const peerPage = await peerContext.newPage();
  await peerPage.goto(service.origin + `/app?person=${ownerCode}`);
  const peerWelcome = peerPage.getByTestId('friends-friendship-notice');
  await expect(peerWelcome.locator('time')).toHaveAttribute('datetime', accepted.updatedAt);
  await expect(peerPage.getByTestId('friends-message')).toContainText('你好，小林！');

  await page.bringToFront();
  clock += 24 * 60 * 60 * 1000;
  const incomingText = '你好，收到你的消息了。';
  const { message: received } = await act('send', { code: ownerCode, text: incomingText, clientId: crypto.randomUUID() });
  const incoming = chat.getByTestId('friends-message').filter({ hasText: incomingText });
  const messageContact = incoming.getByTestId('friends-message-contact');
  await expect(messageContact.getByTestId('im-avatar')).toBeVisible();
  await expect(chat.getByTestId('friends-message-date')).toBeVisible();
  await messageContact.click();
  const profile = main.getByTestId('friends-peer-profile');
  await expect(profile).toBeVisible();
  await expect(chat).toBeHidden();
  await main.getByTestId('friends-peer-profile-back').click();
  await expect(profile).toBeHidden();
  await expect(messageContact).toBeFocused();
  await incoming.hover();
  await incoming.getByTestId('friends-reply-message').click();
  await expect(chat.getByTestId('friends-reply-preview')).toContainText(incomingText);
  await chat.getByTestId('friends-cancel-reply').click();
  await expect(chat.getByTestId('friends-reply-preview')).toBeHidden();
  await expect(profile).toBeHidden();
  await incoming.getByTestId(`friends-react-${received.id}`).press('Enter');
  const choice = page.getByTestId(`friends-react-choice-${received.id}-👍`);
  await expect(choice).toBeVisible();
  await choice.press('Enter');
  await expect(incoming.getByTestId(`friends-reaction-${received.id}-👍`)).toHaveAttribute('aria-pressed', 'true');
  await chat.getByTestId('friends-message-input').focus();
  await chat.getByTestId('friends-chat-contact').hover();
  await page.screenshot({ path: join(evidence, 'friends-main-chat.png') });

  assert.deepEqual(errors, []);
  console.log('PASS Friends nickname, acceptance timestamp on both sides, main chat routes, contact card and message delivery');
} finally {
  await browser?.close();
  await personal?.close();
  await service?.close();
  await rm(fixture, { recursive: true, force: true });
}
