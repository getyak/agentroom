import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { createPersonalServer } from '../apps/personal/server/index.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
const dataDir = await mkdtemp(join(evidence || tmpdir(), 'agent-card-browser-'));
const staticDir = resolve(process.env.AGENTROOM_AGENT_CARD_STATIC_DIR || 'apps/personal/dist');
const realCodex = process.env.AGENTROOM_AGENT_CARD_REAL_CODEX === '1';
const realModel = realCodex ? process.env.AGENTROOM_AGENT_CARD_REAL_MODEL : undefined;
const codes = new Map();
const pageErrors = [];
const macUserAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
let service;
let workspace;
let browser;
let timeOffset = 0;

try {
  service = await openFriendsService({
    dataDir,
    staticDir,
    clock: () => Date.now() + timeOffset,
    sendCode: async (email, code) => { codes.set(email, code); },
  });

  const endpoint = `${service.origin}/api/friends`;
  async function friendAction(action, payload = {}, bearer) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Origin: service.origin, 'Content-Type': 'application/json', ...(bearer && { Authorization: `Bearer ${bearer}` }) },
      body: JSON.stringify({ action, ...payload }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, `${action}: ${result.error?.code || response.status}`);
    return result;
  }
  const ownerEmail = 'owner@example.test';
  const legacy = randomBytes(32).toString('base64url');
  const { challengeId } = await friendAction('auth-start', { email: ownerEmail }, legacy);
  const login = await friendAction('auth-verify', { challengeId, code: codes.get(ownerEmail), name: '名片主人' }, legacy);
  const { profile: owner, sessionToken } = login;
  const ownerAction = (action, fields) => friendAction(action, fields, sessionToken);
  const createCard = (audience, recipient) => ownerAction('card-create', {
    clientId: randomUUID(), localAgentId: 'agent_codex', name: '旅行规划助手', description: '擅长设计周末路线。',
    audience, ...(recipient && { recipient }),
  });
  const approve = async decision => {
    const { requests } = await ownerAction('card-inbox');
    const request = requests.find(item => item.status === 'pending');
    assert.ok(request, 'the owner can see the pending request');
    await ownerAction('card-decide', { conversationId: request.id, requestId: request.requestId, decision });
    return request;
  };
  const reply = async (request, response) => {
    const { jobs } = await ownerAction('card-work');
    assert.equal(jobs.length, 1);
    const claim = { jobId: jobs[0].id, claim: randomBytes(32).toString('base64url') };
    const { context } = await ownerAction('card-claim', claim);
    assert.equal(context.request, request);
    await ownerAction('card-finish', { ...claim, text: response });
  };

  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const newPage = async (options = {}) => {
    const page = await browser.newPage(options);
    page.on('pageerror', error => pageErrors.push(error.message));
    return page;
  };
  const send = async (page, text) => {
    await page.getByTestId('agent-share-message-input').fill(text);
    await page.getByTestId('agent-share-send').click();
    await expect(page.getByTestId('agent-share-message-visitor').last()).toContainText(text);
  };
  const signIn = async (page, email) => {
    await page.getByTestId('friends-account-email').fill(email);
    await page.getByTestId('friends-account-start').click();
    await expect(page.getByTestId('friends-account-code')).toBeVisible();
    await page.getByTestId('friends-account-code').fill(codes.get(email));
    await page.getByTestId('friends-account-verify').click();
  };

  const publicShare = await createCard('public');
  const guest = await newPage({ viewport: { width: 390, height: 844 }, userAgent: macUserAgent });
  await guest.goto(publicShare.url);
  await expect(guest.getByTestId('agent-share-name')).toHaveText('旅行规划助手');
  await expect(guest.getByTestId('agent-share-description')).toHaveText('擅长设计周末路线。');
  await expect(guest.getByTestId('friends-account-login')).toHaveCount(0);
  if (evidence) await guest.screenshot({ path: join(evidence, 'anonymous-card-390.png') });
  await guest.getByTestId('agent-share-nickname').fill('访客甲');
  await guest.getByTestId('agent-share-start').click();
  const chat = guest.getByTestId('agent-share-conversation');
  const timeline = guest.getByTestId('agent-share-timeline');
  await expect(timeline).toBeVisible();
  await guest.getByTestId('agent-share-profile-open').click();
  await expect(guest.getByTestId('agent-shared-profile').getByTestId('agent-share-description')).toHaveText('擅长设计周末路线。');
  await guest.getByTestId('personal-modal-close').click();
  const mobileChat = await chat.boundingBox();
  assert.ok(mobileChat.width >= 380 && mobileChat.height >= 820, 'mobile chat fills the viewport');
  await expect(guest.getByTestId('agent-share-message-input')).toBeInViewport();
  const firstMessage = '帮我安排两天的海边旅行。';
  const firstReply = 'https://example.org/walks/coast?day=1#start';
  await send(guest, firstMessage);
  await expect(guest.getByTestId('agent-share-conversation')).toHaveAttribute('data-access', 'pending');
  assert.equal((await ownerAction('card-work')).jobs.length, 0);
  const firstRequest = await approve('once');
  assert.equal(firstRequest.nickname, '访客甲');
  assert.equal(firstRequest.text, firstMessage);
  await reply(firstMessage, firstReply);
  await expect(guest.getByTestId('agent-share-message-agent').getByTestId('im-web-link-card')).toHaveAttribute('href', firstReply);
  await expect(guest.getByTestId('agent-share-conversation')).toHaveAttribute('data-access', 'allowed');
  assert.ok(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await guest.reload();
  await expect(guest.getByTestId('agent-share-message-agent').getByTestId('im-web-link-card')).toHaveAttribute('href', firstReply);
  if (evidence) await guest.screenshot({ path: join(evidence, 'approved-chat-390.png') });
  console.log('PASS anonymous profile, approval gated execution, reply, browser reload and mobile width');

  const draftShare = await createCard('public');
  const editing = await newPage({ viewport: { width: 390, height: 844 } });
  await editing.goto(draftShare.url);
  await editing.getByTestId('agent-share-nickname').fill('草稿测试访客');
  await editing.getByTestId('agent-share-start').click();
  const initialDraftMessage = '开启草稿测试会话';
  await send(editing, initialDraftMessage);
  await approve('once');
  await reply(initialDraftMessage, '草稿测试会话已打开');
  const editor = editing.getByTestId('agent-share-message-input');
  const sendDraft = editing.getByTestId('agent-share-send');
  const replyRows = editing.getByTestId('agent-share-message-agent');
  await expect(replyRows.last()).toContainText('草稿测试会话已打开');
  const repeatedText = '两次明确发送的同一段文字';
  const releaseDraftReceipt = Promise.withResolvers();
  const submitted = [];
  let firstReceiptHeld = false;
  const delayFirstReceipt = async route => {
    const body = route.request().method() === 'POST' && route.request().postDataJSON();
    if (body?.action !== 'card-send' || body?.text !== repeatedText) return route.continue();
    submitted.push(body.clientId);
    if (submitted.length !== 1) return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    firstReceiptHeld = true;
    await releaseDraftReceipt.promise;
    await route.fulfill({ response });
  };
  await editing.route(endpoint, delayFirstReceipt);
  const draftedRows = editing.getByTestId('agent-share-message-visitor').filter({ hasText: repeatedText });
  try {
    await editor.fill(repeatedText);
    await sendDraft.click();
    await expect.poll(() => firstReceiptHeld).toBe(true);
    await expect(editor).toHaveValue('');
    await expect(editing.getByTestId('agent-share-pending-message')).toContainText(repeatedText);
    await editor.fill('替换为另一段文字');
    await editor.fill(repeatedText);
    releaseDraftReceipt.resolve();
    await expect(draftedRows).toHaveCount(1);
    assert.equal(await editor.inputValue(), repeatedText, 'The accepted receipt erased a separately composed draft with identical text');
    await reply(repeatedText, '收到第一次发送');
    await expect(replyRows.last()).toContainText('收到第一次发送');
    await sendDraft.click();
    await expect(draftedRows).toHaveCount(2);
    await expect(editor).toHaveValue('');
    assert.equal(submitted.length, 2);
    assert.notEqual(submitted[0], submitted[1]);
    await reply(repeatedText, '收到第二次发送');
    await expect(replyRows.last()).toContainText('收到第二次发送');
  } finally {
    releaseDraftReceipt.resolve();
    await editing.unroute(endpoint, delayFirstReceipt);
  }

  const retryText = '回执丢失时重试同一份草稿';
  const replayed = [];
  const loseFirstReceipt = async route => {
    const body = route.request().method() === 'POST' && route.request().postDataJSON();
    if (body?.action !== 'card-send' || body?.text !== retryText) return route.continue();
    replayed.push(body.clientId);
    if (replayed.length !== 1) return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await route.abort('failed');
  };
  await editing.route(endpoint, loseFirstReceipt);
  try {
    await editor.fill(retryText);
    await sendDraft.click();
    await expect.poll(() => replayed.length).toBe(1);
    await expect(editor).toHaveValue('');
    await expect(editing.getByTestId('agent-share-pending-message')).toContainText(retryText);
    await editing.getByTestId('agent-share-pending-retry').click();
    await expect(editing.getByTestId('agent-share-message-visitor').filter({ hasText: retryText })).toHaveCount(1);
    await expect(editor).toHaveValue('');
    assert.equal(replayed.length, 2);
    assert.equal(replayed[0], replayed[1]);
    await reply(retryText, '只执行了一次');
    await expect(replyRows.last()).toContainText('只执行了一次');

    const previousGuestDraft = '上一位访客的未发送草稿';
    await editor.fill(previousGuestDraft);
    await editing.context().clearCookies();
    await editing.bringToFront();
    await expect(editing.getByTestId('agent-share-start')).toBeVisible();
    await editing.getByTestId('agent-share-nickname').fill('下一位访客');
    await editing.getByTestId('agent-share-start').click();
    await expect(editor).toBeVisible();
    assert.equal(await editor.inputValue(), '', 'A replacement guest conversation received the previous guest draft');
    await expect(editing.getByTestId('agent-share-message-visitor')).toHaveCount(0);
  } finally {
    await editing.unroute(endpoint, loseFirstReceipt);
    await editing.close();
  }
  console.log('PASS the accepted Agent receipt preserves a new identical draft and a transport retry reuses the same client ID');
  console.log('PASS a replacement guest conversation starts with no draft or history from the former visitor');

  await guest.getByTestId('agent-share-open-mac').click();
  await expect(guest.getByTestId('agent-share-retry-mac')).toBeVisible();
  const desktopLink = new URL(await guest.getByTestId('agent-share-retry-mac').getAttribute('href'));
  assert.equal(desktopLink.protocol, 'agentroom:');
  assert.equal(desktopLink.searchParams.get('origin'), service.origin);
  assert.match(new URLSearchParams(desktopLink.hash.slice(1)).get('handoff'), /^[A-Za-z0-9_-]{43}$/);
  const macWindow = await newPage({ userAgent: `${macUserAgent} AgentRoomCardWindow/1` });
  await macWindow.goto(`${publicShare.url.split('#')[0]}${desktopLink.hash}`);
  await macWindow.getByTestId('agent-share-message-agent').getByTestId('im-web-link-card').click();
  await expect(macWindow.getByTestId('im-web-link-address')).toHaveText(firstReply);
  await expect(macWindow.getByTestId('agent-share-timeline')).toBeVisible();
  const desktopChat = await macWindow.getByTestId('agent-share-conversation').boundingBox();
  assert.ok(desktopChat.width > 800 && desktopChat.height > 680, 'desktop IM uses the main conversation pane');
  await expect(macWindow).toHaveURL(publicShare.url);
  await expect(macWindow.getByTestId('agent-share-open-mac')).toHaveCount(0);
  await macWindow.reload();
  await macWindow.getByTestId('agent-share-message-agent').getByTestId('im-web-link-card').click();
  await expect(macWindow.getByTestId('im-web-link-address')).toHaveText(firstReply);
  const macAction = (action, fields = {}) => macWindow.request.post(endpoint, {
    headers: { Origin: service.origin },
    data: { action, token: publicShare.card.token, ...fields },
  });
  const currentConversation = (await (await macAction('card-view')).json()).conversation;
  const outsider = await newPage();
  await outsider.goto(publicShare.url);
  await outsider.getByTestId('agent-share-start').click();
  await expect(outsider.getByTestId('agent-share-message-visitor')).toHaveCount(0);
  await send(outsider, '另一个访客的消息');
  await approve('deny');
  await expect(outsider.getByTestId('agent-share-conversation')).toHaveAttribute('data-access', 'denied');
  await expect(outsider.getByTestId('agent-share-send')).toHaveCount(0);
  await expect(guest.getByTestId('agent-share-message-visitor')).toHaveCount(1);
  const secondHandoff = await outsider.request.post(endpoint, {
    headers: { Origin: service.origin },
    data: { action: 'card-handoff', token: publicShare.card.token },
  });
  assert.equal(secondHandoff.status(), 200);
  const { handoff } = await secondHandoff.json();
  await macWindow.goto(`${publicShare.url}&handoff=${handoff}`);
  await expect(macWindow.getByTestId('agent-share-message-visitor')).toContainText('另一个访客的消息');
  await expect(macWindow.getByTestId('agent-share-message-agent')).toHaveCount(0);
  await expect(macWindow).toHaveURL(publicShare.url);
  const staleSend = await macAction('card-send', { conversationId: currentConversation.id, clientId: randomUUID(), text: '这是上一段对话的消息' });
  assert.equal(staleSend.status(), 409);
  assert.equal((await staleSend.json()).error.code, 'card_conversation_changed');
  await macWindow.goto(`${publicShare.url}&handoff=${handoff}`);
  await expect(macWindow.getByTestId('agent-share-error')).toContainText('连接码已失效');
  await expect(macWindow.getByTestId('agent-share-conversation')).toHaveCount(0);
  console.log('PASS one-time Mac handoff, independent visitors, denial, same-card visitor switch and stale handoff masking');

  const recipient = 'traveler@example.test';
  const emailShare = await createCard('email', recipient);
  const target = await newPage({ viewport: { width: 1200, height: 880 } });
  await target.goto(emailShare.url);
  await signIn(target, 'wrong-account@example.test');
  await expect(target.getByTestId('agent-share-switch-account')).toBeVisible();
  await target.getByTestId('agent-share-switch-account').click();
  await signIn(target, recipient);
  await expect(target.getByTestId('agent-share-conversation')).toHaveAttribute('data-access', 'allowed');
  await send(target, '邮箱邀请已收到了。');
  await reply('邮箱邀请已收到了。', '欢迎继续聊天。');
  await expect(target.getByTestId('agent-share-message-agent')).toContainText('欢迎继续聊天。');

  const registered = await target.request.get(endpoint);
  assert.equal(registered.status(), 200);
  const { profile: friend } = await registered.json();
  const { relationship } = await ownerAction('request', { code: friend.code, version: 0 });
  const accepted = await target.request.post(endpoint, {
    headers: { Origin: service.origin },
    data: { action: 'respond', code: owner.code, version: relationship.version, decision: 'accept' },
  });
  assert.equal(accepted.status(), 200);
  const friendShare = await createCard('friend', friend.code);
  await target.goto(friendShare.url);
  await target.getByTestId('agent-share-start').click();
  await expect(target.getByTestId('agent-share-conversation')).toHaveAttribute('data-access', 'allowed');
  await send(target, '好友链接有效。');
  await reply('好友链接有效。', '已接上好友对话。');
  await expect(target.getByTestId('agent-share-message-agent')).toContainText('已接上好友对话。');
  console.log('PASS verified email and existing friend invitations, and wrong-account recovery');

  const contactsURL = `${service.origin}/app?view=contacts`;
  await target.goto(contactsURL);
  const inbox = target.getByTestId('received-agent-invitations').first();
  const receivedRow = id => inbox.getByTestId('received-agent-row').and(target.locator(`[data-invitation-id="${id}"]`));
  // An accepted legacy link is recovered by the verified recipient account.
  await expect(receivedRow(emailShare.card.id)).toHaveAttribute('data-status', 'accepted');
  const ownerGroup = inbox.getByTestId('received-agent-owner').and(target.locator(`[data-owner-code="${owner.code}"]`));
  await expect(ownerGroup).toContainText(owner.name);
  await expect(ownerGroup.getByText('旅行规划助手', { exact: true })).toHaveCount(1);
  const grouped = ownerGroup.getByTestId('received-agent-card');
  await expect(grouped.getByTestId('received-agent-row')).toHaveCount(2);
  await expect(receivedRow(emailShare.card.id)).toContainText('邮箱分享');
  await expect(receivedRow(friendShare.card.id)).toContainText('好友分享');
  await receivedRow(emailShare.card.id).getByTestId('received-agent-open').click();
  await expect(target.getByTestId('agent-share-message-agent')).toContainText('欢迎继续聊天。');
  await target.goto(contactsURL);
  await receivedRow(friendShare.card.id).getByTestId('received-agent-open').click();
  await expect(target.getByTestId('agent-share-message-agent')).toContainText('已接上好友对话。');
  timeOffset += 60_000;
  const secondDevice = randomBytes(32).toString('base64url');
  const { challengeId: secondChallenge } = await friendAction('auth-start', { email: ownerEmail }, secondDevice);
  const secondLogin = await friendAction('auth-verify', { challengeId: secondChallenge, code: codes.get(ownerEmail) }, secondDevice);
  assert.equal(secondLogin.profile.code, owner.code);
  const { card: separateAgent } = await friendAction('card-create', {
    clientId: randomUUID(), localAgentId: 'agent_codex', name: '旅行规划助手', audience: 'email', recipient,
  }, secondLogin.sessionToken);
  await target.goto(contactsURL);
  await expect(ownerGroup.getByText('旅行规划助手', { exact: true })).toHaveCount(2);
  const separateGroup = grouped.filter({ has: target.locator(`[data-invitation-id="${separateAgent.id}"]`) });
  await expect(separateGroup.getByTestId('received-agent-row')).toHaveCount(1);
  const normalViewport = target.viewportSize();
  await target.setViewportSize({ width: 390, height: 844 });
  if (evidence) await ownerGroup.screenshot({ path: join(evidence, 'received-agent-grants-390.png') });
  if (normalViewport) await target.setViewportSize(normalViewport);
  await expect(separateGroup.getByTestId('received-agent-accept')).toBeVisible();
  await friendAction('card-revoke', { cardId: separateAgent.id }, secondLogin.sessionToken);
  await expect(receivedRow(separateAgent.id)).toHaveCount(0);
  console.log('PASS one received Agent card shows two independent grants and keeps the identically named second source separate');
  const ownerSettings = ownerGroup.getByTestId('received-agent-owner-preferences');
  await ownerSettings.click();
  const preferences = ownerGroup.getByTestId('friend-contact-preferences');
  await preferences.getByTestId('friend-contact-preferences-edit').click();
  await preferences.getByTestId('friend-contact-alias').fill('研究伙伴');
  await preferences.getByTestId('friend-contact-note').fill('下次合作前更新资料');
  await preferences.getByTestId('friend-contact-label').fill('研究组');
  await preferences.getByTestId('friend-contact-label-add').click();
  await preferences.getByTestId('friend-contact-favorite').check();
  await preferences.getByTestId('friend-contact-hide').check();
  await preferences.getByTestId('friend-contact-preferences-save').click();
  await expect(preferences.getByTestId('friend-contact-preferences-summary')).toContainText('下次合作前更新资料');
  await ownerSettings.click();
  await expect(ownerGroup).toHaveCount(0);
  await target.reload();
  await inbox.getByTestId('received-agent-show-hidden').click();
  await expect(ownerGroup).toContainText('研究伙伴');
  await inbox.getByTestId('received-agent-contact-filter').selectOption({ label: '研究组' });
  await expect(ownerGroup).toContainText('研究组');
  await ownerSettings.click();
  await expect(preferences.getByTestId('friend-contact-preferences-summary')).toContainText('已收藏');
  await preferences.getByTestId('friend-contact-preferences-edit').click();
  await preferences.getByTestId('friend-contact-hide').uncheck();
  await preferences.getByTestId('friend-contact-preferences-save').click();
  await expect(preferences.getByTestId('friend-contact-preferences-summary')).not.toContainText('已隐藏');
  await ownerSettings.click();
  console.log('PASS received Agent owner preferences, favorite, labels, hide and reload');

  let legacySave = false;
  let emulateLegacy = true;
  const legacyResponses = new Set();
  const legacyPrefs = ({ labelsSet, ...old }) => old;
  const legacyServer = async route => {
    const write = route.request().method() === 'POST' && route.request().postDataJSON()?.action === 'contact-preferences-set';
    if (write && Object.hasOwn(route.request().postDataJSON(), 'labelsSet')) {
      return route.fulfill({ status: 400, json: { error: { code: 'invalid_input', message: 'Unexpected field' } } });
    }
    const response = await route.fetch();
    if (!response.ok() || (!write && route.request().method() !== 'GET')) return route.fulfill({ response });
    const { contactLabelOverrides, contactLabelsSet, labelsSet, contactPreferences, contactPreference, ...legacy } = await response.json();
    if (write) legacySave = true;
    return route.fulfill({ response, json: { ...legacy,
      ...(contactPreferences && { contactPreferences: contactPreferences.map(legacyPrefs) }),
      ...(contactPreference && { contactPreference: legacyPrefs(contactPreference) }),
    } });
  };
  await target.route(endpoint, async route => {
    if (!emulateLegacy) return route.continue();
    const response = legacyServer(route);
    legacyResponses.add(response);
    try { await response; } finally { legacyResponses.delete(response); }
  });
  await target.reload();
  await ownerSettings.click();
  await preferences.getByTestId('friend-contact-preferences-edit').click();
  await preferences.getByTestId('friend-contact-note').fill('兼容旧版好友服务');
  await preferences.getByTestId('friend-contact-preferences-save').click();
  await expect(preferences.getByTestId('friend-contact-preferences-summary')).toContainText('兼容旧版好友服务');
  assert.equal(legacySave, true);
  // Keep this page's interceptor registered until every legacy response has finished.
  // Removing its last pattern can auto-continue a request that the shim is about to fulfill.
  emulateLegacy = false;
  await Promise.all(legacyResponses);
  await target.unrouteAll({ behavior: 'wait' });
  await target.reload();
  await expect(ownerGroup).toContainText('研究伙伴');
  console.log('PASS the new contact editor saves through the previous Friends response and request contract');
  const targeted = await createCard('email', recipient);
  const targetedRow = receivedRow(targeted.card.id);
  await expect(targetedRow).toHaveAttribute('data-status', 'pending');
  await targetedRow.getByTestId('received-agent-accept').click();
  await expect(targetedRow).toHaveAttribute('data-status', 'accepted');
  await targetedRow.getByTestId('received-agent-open').click();
  await expect(target.getByTestId('agent-share-conversation')).toHaveAttribute('data-access', 'allowed');
  await send(target, '从联系人里接受邀请。');
  await reply('从联系人里接受邀请。', '这段对话可以从联系人继续打开。');
  await expect(target.getByTestId('agent-share-message-agent')).toContainText('这段对话可以从联系人继续打开。');
  await target.goto(contactsURL);
  await targetedRow.getByTestId('received-agent-open').click();
  await expect(target.getByTestId('agent-share-message-agent')).toContainText('这段对话可以从联系人继续打开。');
  await target.goto(contactsURL);
  const declined = await createCard('friend', friend.code);
  const declinedRow = receivedRow(declined.card.id);
  await declinedRow.getByTestId('received-agent-decline').click();
  await expect(declinedRow).toHaveAttribute('data-status', 'declined');
  await ownerAction('card-revoke', { cardId: targeted.card.id });
  await expect(targetedRow).toHaveCount(0);
  console.log('PASS account inbox receives an unopened share, groups by owner, continues the same chat, declines and removes revocations');

  await ownerAction('card-revoke', { cardId: publicShare.card.id });
  await guest.bringToFront();
  await expect(guest.getByTestId('agent-share-error')).toBeVisible();
  await expect(guest.getByTestId('agent-share-conversation')).toHaveCount(0);
  console.log('PASS revocation clears the open browser conversation');

  const simulatedExecution = { agentId: 'codex', provider: 'openai', model: 'synthetic-model', thinking: 'medium' };
  const approvalMarker = `AGENTROOM-${randomBytes(6).toString('hex')}`;
  const approvalQuestion = realCodex
    ? `Reply with this exact verification code and nothing else: ${approvalMarker}`
    : '这条消息通过你的审批后，帮我查清行程。';
  workspace = await createPersonalServer({
    dataDir: join(dataDir, 'workspace'), port: 0, staticDir, friendsOrigin: service.origin,
    ...(!realCodex && {
      discoverLocalAgents: async () => ({ agents: [{
        id: 'codex', name: 'Codex', installed: true, auth: { status: 'configured' }, execution: { supported: true },
        profile: { agentId: 'codex', defaults: simulatedExecution, models: [], providers: ['openai'], thinkingLevels: ['medium'],
          modelThinkingLevels: {}, source: '合成模型', version: 'test', guestCompatible: true },
      }] }),
      agentCardBinding: async () => ({ backend: 'codex', execution: simulatedExecution, fingerprint: 'synthetic' }),
      agentCardExecutor: {
        async execute(context) {
          assert.equal(context.task, approvalQuestion);
          return { markdown: '已通过本机工作区回复。' };
        },
        async close() {},
      },
    }),
  });
  await workspace.listen();
  const workspaceOrigin = `http://127.0.0.1:${workspace.address().port}`;
  const workspaceRequest = async (path, fields) => {
    const response = await fetch(`${workspaceOrigin}/api${path}`, fields ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
    } : undefined);
    const result = await response.json();
    assert.equal(response.ok, true, `${path}: ${result.error?.code || response.status}`);
    return result;
  };
  await workspaceRequest('/workspace/onboarding', { action: 'complete', name: '分享验收', clientId: randomUUID() });
  await workspaceRequest('/contacts');
  const workspaceAgent = await workspaceRequest('/contacts', { clientId: randomUUID(), kind: 'agent', name: '旅行 Codex',
    description: '在这里讨论你的周末路线。',
    handle: 'journey', binding: { type: 'local', localAgentId: 'codex' },
    ...(realModel && { configuration: { modelMode: 'fixed', provider: 'openai', model: realModel, thinking: 'low' } }) });
  assert.equal(workspaceAgent.availability, 'ready', workspaceAgent.configurationError);
  if (realCodex) assert.notEqual(workspaceAgent.profile?.guestCompatible, false, 'The existing Codex profile must support isolated Guest execution.');
  if (realModel) assert.equal(workspaceAgent.execution?.model, realModel);
  const creator = await newPage({ viewport: { width: 1280, height: 900 } });
  await creator.goto(workspaceOrigin);
  await creator.getByTestId('im-nav-contacts').click();
  await creator.getByTestId(`im-contact-${workspaceAgent.id}`).click();
  await creator.getByTestId('im-agent-profile-open').click();
  const ownerCard = creator.getByTestId('im-agent-profile');
  await expect(ownerCard.getByTestId('agent-card-name')).toHaveText(workspaceAgent.name);
  await expect(ownerCard.getByTestId('agent-share-description')).toHaveText(workspaceAgent.description);
  const ownerPortrait = await ownerCard.getByTestId('im-avatar-image').getAttribute('src');
  assert.ok(ownerPortrait, 'the owner card renders the Agent portrait');
  let connection = 'offline';
  await creator.route(workspaceOrigin + '/api/friends', async route => {
    if (route.request().method() !== 'GET' || connection === 'online') return route.continue();
    if (connection === 'offline') return route.fulfill({ status: 503, json: { error: { message: '测试服务暂时不可用' } } });
    return route.fulfill({ json: { enabled: false, relationships: [] } });
  });
  await creator.getByTestId('im-agent-profile').getByTestId('im-agent-share').click();
  const connectionRow = creator.getByTestId('im-agent-sharing-connection');
  const recheck = creator.getByTestId('im-agent-sharing-retry');
  await expect(connectionRow).toHaveAttribute('data-state', 'failed');
  connection = 'unconfigured';
  await recheck.click();
  await expect(connectionRow).toHaveAttribute('data-state', 'unconfigured');
  await expect(creator.getByTestId('im-agent-sharing-connection-help')).toBeVisible();
  if (evidence) await creator.getByTestId('personal-modal').screenshot({ path: join(evidence, 'owner-share-unconfigured.png') });
  connection = 'online';
  await recheck.click();
  await expect(connectionRow).toHaveAttribute('data-state', 'connected');
  await expect(connectionRow).toContainText(new URL(service.origin).host);
  if (evidence) await creator.getByTestId('personal-modal').screenshot({ path: join(evidence, 'owner-share-sign-in.png') });
  await signIn(creator, 'workspace-owner@example.test');
  await creator.getByTestId('im-agent-sharing-public').check();
  await creator.getByTestId('im-agent-sharing-model').check();
  await expect(creator.getByTestId('im-agent-sharing').getByTestId('agent-card-name')).toHaveText(workspaceAgent.name);
  await expect(creator.getByTestId('im-agent-sharing').getByTestId('agent-share-description')).toHaveText(workspaceAgent.description);
  await creator.getByTestId('im-agent-share-duration').selectOption('1d');
  const sharedDescription = '适合规划两天以内的周末旅行。';
  const firstStarter = '帮我生成一份周末行程。';
  const welcome = '带上你的周末想法，我们一起排路线。';
  await creator.getByTestId('im-agent-share-description').fill(sharedDescription);
  await creator.getByTestId('im-agent-share-welcome').fill(welcome);
  await creator.getByTestId('im-agent-share-starter-0').fill(firstStarter);
  await creator.getByTestId('im-agent-share-starter-1').fill(firstStarter);
  await expect(creator.getByTestId('im-agent-sharing-create')).toBeDisabled();
  await creator.getByTestId('im-agent-share-starter-1').fill('列出下雨时可以去的地方。');
  await creator.getByTestId('im-agent-share-advanced').click();
  await creator.getByTestId('im-agent-share-motion-entrance').selectOption('rise');
  await creator.getByTestId('im-agent-share-motion-avatar').selectOption('float');
  await creator.getByTestId('im-agent-share-motion-cue').selectOption('glow');
  await creator.getByTestId('im-agent-share-preview').click();
  await expect(creator.getByTestId('agent-card-preview-description')).toHaveText(sharedDescription);
  await expect(creator.getByTestId('agent-share-welcome')).toHaveText(welcome);
  await creator.getByTestId('im-agent-share-replay').click();
  if (evidence) await creator.getByTestId('personal-modal').screenshot({ path: join(evidence, 'owner-share-preview.png') });
  await creator.getByTestId('im-agent-share-preview').click();
  await creator.getByTestId('im-agent-share-advanced').click();

  if (evidence) await creator.getByTestId('personal-modal').screenshot({ path: join(evidence, 'owner-share-form.png') });
  await creator.setViewportSize({ width: 390, height: 700 });
  await creator.getByTestId('im-agent-sharing-create').click();
  const savedLink = creator.getByTestId(/^im-agent-sharing-link-[a-f0-9-]{36}$/);
  await expect(savedLink).toBeInViewport();
  await expect(creator.getByTestId('im-agent-share-expiration')).toContainText('到期时间');
  const url = await savedLink.inputValue();
  const copy = creator.getByTestId(/^im-agent-sharing-link-[a-f0-9-]{36}-copy$/);
  await creator.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await copy.click();
  await expect(copy).toContainText('已复制');
  assert.equal(await creator.evaluate(() => navigator.clipboard.readText()), url);
  const dialog = creator.getByTestId('personal-modal');
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), 'share dialog fits the narrow viewport');
  if (evidence) await dialog.screenshot({ path: join(evidence, 'owner-share.png') });
  await creator.setViewportSize({ width: 1280, height: 900 });
  console.log('PASS share service states and retry, visible origin, narrow dialog and exact clipboard URL');
  await creator.getByTestId('personal-modal-close').click();
  await creator.getByTestId('im-nav-approvals').click();
  const freshGuest = await newPage({ viewport: { width: 760, height: 700 }, reducedMotion: 'reduce' });
  await freshGuest.goto(url);
  await expect(freshGuest.getByTestId('agent-share-name')).toHaveText('旅行 Codex');
  await expect(freshGuest.getByTestId('agent-share-welcome')).toHaveText(welcome);
  const landing = freshGuest.getByTestId('agent-share-card');
  await expect(landing).toHaveAttribute('data-share-entrance', 'rise');
  await expect(landing).toHaveAttribute('data-share-avatar', 'float');
  await expect(landing).toHaveAttribute('data-share-cue', 'glow');
  assert.equal(await landing.evaluate(node => getComputedStyle(node).animationName), 'none');
  await freshGuest.emulateMedia({ reducedMotion: 'no-preference' });
  assert.equal(await landing.evaluate(node => getComputedStyle(node).animationName), 'share-card-rise');
  await freshGuest.getByTestId('agent-share-start').click();
  const input = freshGuest.getByTestId('agent-share-message-input');
  await input.fill('保留已经写好的草稿');
  await expect(freshGuest.getByTestId('agent-share-starter-0')).toBeDisabled();
  await input.clear();
  await freshGuest.getByTestId('agent-share-starter-0').click();
  await expect(input).toHaveValue(firstStarter);
  await expect(input).toBeFocused();
  await expect(freshGuest.getByTestId('agent-share-message-visitor')).toHaveCount(0);
  assert.equal((await workspaceRequest('/friends', { action: 'card-inbox' })).requests.length, 0);
  await freshGuest.getByTestId('agent-share-profile-open').click();
  if (realCodex) await expect(freshGuest.getByTestId('agent-shared-model')).toBeVisible();
  else await expect(freshGuest.getByTestId('agent-shared-model')).toContainText('synthetic-model');
  await expect(freshGuest.getByTestId('agent-shared-profile').getByTestId('agent-share-description')).toHaveText(sharedDescription);
  await expect(freshGuest.getByTestId('agent-shared-profile').getByTestId('im-avatar-image')).toHaveAttribute('src', ownerPortrait);
  if (evidence) await freshGuest.getByTestId('agent-shared-profile').screenshot({ path: join(evidence, 'visitor-agent-profile.png') });
  await freshGuest.getByTestId('personal-modal-close').click();
  await expect(freshGuest.getByTestId('agent-share-inbox')).toBeVisible();
  await send(freshGuest, approvalQuestion);
  await expect(freshGuest.getByTestId('agent-share-conversation')).toHaveAttribute('data-access', 'pending');
  const { requests } = await workspaceRequest('/friends', { action: 'card-inbox' });
  assert.equal(requests.length, 1);
  await creator.bringToFront();
  await creator.getByTestId(`im-agent-visitor-request-${requests[0].id}`).click();
  for (const choice of ['once', '1d', '7d', '30d', 'deny']) {
    await expect(creator.getByTestId(`im-agent-visitor-${choice}`)).toBeEnabled();
  }
  if (evidence) await creator.getByTestId('im-agent-visitor-approval').screenshot({ path: join(evidence, 'owner-approval.png') });
  await creator.getByTestId('im-agent-visitor-7d').click();
  await freshGuest.bringToFront();
  await expect(freshGuest.getByTestId('agent-share-message-agent')).toContainText(
    realCodex ? approvalMarker : '已通过本机工作区回复。', { timeout: realCodex ? 120_000 : 15_000 });
  const gatedEmail = 'approval-recipient@example.test';
  const gatedName = workspaceAgent.name;
  await creator.bringToFront();
  await creator.getByTestId('im-nav-contacts').click();
  await creator.getByTestId(`im-contact-${workspaceAgent.id}`).click();
  await creator.getByTestId('im-agent-profile-open').click();
  await creator.getByTestId('im-agent-profile').getByTestId('im-agent-share').click();
  await creator.getByTestId('im-agent-sharing-email').check();
  await creator.getByTestId('im-agent-sharing-email-input').fill(gatedEmail);
  await creator.getByTestId('im-agent-share-require-approval').check();
  await creator.getByTestId('im-agent-share-duration').selectOption('1d');
  await creator.getByTestId('im-agent-sharing-create').click();
  await expect(creator.getByTestId('im-agent-share-approval-policy')).toBeVisible();
  const { cards } = await workspaceRequest('/friends', { action: 'card-list' });
  const ownShare = cards.find(card => card.name === gatedName && card.audience === 'email');
  assert.equal(ownShare?.requiresApproval, true);
  const sourceStatus = creator.getByTestId('im-agent-sharing-management').filter({ hasText: 'a•••@e•••.test' });
  await expect(sourceStatus.getByTestId('agent-share-management-status')).toHaveAttribute('data-status', 'awaiting_recipient');
  const { card: secondShare } = await workspaceRequest('/friends', {
    action: 'card-create', clientId: randomUUID(), localAgentId: ownShare.localAgentId, name: 'Independent trial access',
    audience: 'email', recipient: gatedEmail,
  });
  if (evidence) await creator.getByTestId('personal-modal').screenshot({ path: join(evidence, 'owner-directed-approval-receipt.png') });
  await creator.getByTestId('personal-modal-close').click();
  await creator.getByTestId('im-nav-approvals').click();
  timeOffset += 60_001;
  const ownerWeb = await newPage({ viewport: { width: 390, height: 844 } });
  await ownerWeb.goto(`${service.origin}/app?view=agents`);
  await signIn(ownerWeb, 'workspace-owner@example.test');
  const ownerShares = ownerWeb.getByTestId('web-owned-share-list');
  await ownerShares.getByTestId('web-owned-shares-toggle').click();
  const ownedRow = id => ownerShares.getByTestId('web-owned-share').and(ownerWeb.locator(`[data-share-id="${id}"]`));
  const ownerStatus = (id = ownShare.id) => ownedRow(id).getByTestId('agent-share-management-status');
  await expect(ownerStatus()).toHaveAttribute('data-status', 'awaiting_recipient');
  await expect(ownedRow(ownShare.id)).toContainText('a•••@e•••.test');
  const verifiedContext = await browser.newContext();
  const verifiedRecipient = await verifiedContext.newPage();
  verifiedRecipient.on('pageerror', error => pageErrors.push(error.message));
  await verifiedRecipient.goto(contactsURL);
  await signIn(verifiedRecipient, gatedEmail);
  const row = verifiedRecipient.getByTestId('received-agent-row')
    .and(verifiedRecipient.locator(`[data-invitation-id="${ownShare.id}"]`));
  const secondRow = verifiedRecipient.getByTestId('received-agent-row')
    .and(verifiedRecipient.locator(`[data-invitation-id="${secondShare.id}"]`));
  await expect(verifiedRecipient.getByTestId('received-agent-card')).toHaveCount(1);
  await expect(verifiedRecipient.getByTestId('received-agent-card')).toContainText(gatedName);
  await secondRow.getByTestId('received-agent-decline').click();
  await expect(secondRow).toHaveAttribute('data-status', 'declined');
  await expect(row.getByTestId('received-agent-approval-policy')).toBeVisible();
  await row.getByTestId('received-agent-accept').click();
  await expect(row).toHaveAttribute('data-status', 'accepted');
  await ownerWeb.bringToFront();
  await expect(ownerStatus()).toHaveAttribute('data-status', 'accepted');
  await expect(ownerStatus(secondShare.id)).toHaveAttribute('data-status', 'declined');
  await verifiedRecipient.bringToFront();
  await row.getByTestId('received-agent-open').click();
  const receivedChat = verifiedRecipient.getByTestId('agent-share-conversation');
  await expect(receivedChat).toHaveAttribute('data-access', 'unrequested');
  const readRecipientChat = async () => {
    const response = await verifiedRecipient.request.post(endpoint, { headers: { Origin: service.origin },
      data: { action: 'card-view', token: ownShare.token } });
    assert.equal(response.status(), 200);
    return response.json();
  };
  const original = await readRecipientChat();
  await verifiedRecipient.setViewportSize({ width: 390, height: 844 });
  await send(verifiedRecipient, 'A question to withdraw before it reaches the Agent.');
  await expect(receivedChat).toHaveAttribute('data-access', 'pending');
  const withdrawal = verifiedRecipient.getByTestId('agent-share-withdraw-request');
  await expect(withdrawal).toBeInViewport();
  assert.ok(await receivedChat.evaluate(node => node.scrollWidth <= node.clientWidth), 'pending receipt fits at 390px');
  if (evidence) await receivedChat.screenshot({ path: join(evidence, 'shared-agent-withdrawal-action.png') });
  await withdrawal.click();
  await expect(receivedChat).toHaveAttribute('data-access', 'unrequested');
  await expect(receivedChat.getByTestId('agent-share-message-withdrawn')).toBeVisible();
  await verifiedRecipient.reload();
  await expect(receivedChat.getByTestId('agent-share-message-withdrawn')).toBeVisible();
  assert.equal((await readRecipientChat()).conversation.id, original.conversation.id);
  const { requests: afterWithdrawal } = await workspaceRequest('/friends', { action: 'card-inbox' });
  assert.equal(afterWithdrawal.some(item => item.id === original.conversation.id), false);
  await send(verifiedRecipient, 'Withdraw this request directly from the sent list.');
  const nextPending = (await readRecipientChat()).pendingRequestId;
  assert.ok(nextPending);
  const requestsURL = `${service.origin}/app?view=requests`;
  const sent = verifiedRecipient.getByTestId('sent-agent-requests');
  const sentRow = id => sent.getByTestId('sent-agent-request').and(verifiedRecipient.locator(`[data-request-id="${id}"]`));
  await verifiedRecipient.goto(requestsURL);
  await expect(sentRow(nextPending)).toHaveAttribute('data-status', 'pending');
  await sent.getByTestId('sent-agent-search').fill(gatedName);
  await expect(sentRow(nextPending)).toHaveAttribute('data-status', 'pending');
  const withdrawFromList = sentRow(nextPending).getByTestId('sent-agent-withdraw');
  await expect(withdrawFromList).toBeVisible();
  const withdrawHeight = (await withdrawFromList.boundingBox()).height;
  await withdrawFromList.click();
  await expect(sentRow(nextPending)).toHaveAttribute('data-status', 'withdrawn');
  await verifiedRecipient.reload();
  await expect(sentRow(nextPending)).toHaveAttribute('data-status', 'withdrawn');
  await expect(sentRow(nextPending)).toContainText('Withdraw this request directly from the sent list.');
  if (evidence) await sent.screenshot({ path: join(evidence, 'sent-agent-requests-390.png') });
  await sentRow(nextPending).getByTestId('sent-agent-open').click();
  await expect(receivedChat).toHaveAttribute('data-access', 'unrequested');
  assert.equal((await readRecipientChat()).conversation.id, original.conversation.id);
  const marker = `RECEIVED-${randomBytes(6).toString('hex')}`;
  const question = realCodex ? `Reply with this exact verification code and nothing else: ${marker}` : approvalQuestion;
  const expectedReply = realCodex ? marker : '已通过本机工作区回复。';
  await send(verifiedRecipient, question);
  await expect(receivedChat).toHaveAttribute('data-access', 'pending');
  await ownerWeb.bringToFront();
  await expect(ownerStatus()).toHaveAttribute('data-status', 'awaiting_approval');
  const directory = new DatabaseSync(join(dataDir, 'friends.sqlite'), { readOnly: true });
  try {
    const work = directory.prepare('SELECT 1 FROM agent_card_jobs WHERE conversation_id = ?').get(original.conversation.id);
    assert.equal(work, undefined, 'no execution is created before owner approval');
  } finally {
    directory.close();
  }
  const { requests: waiting } = await workspaceRequest('/friends', { action: 'card-inbox' });
  const originalRequest = waiting.find(item => item.id === original.conversation.id && item.status === 'pending');
  assert.ok(originalRequest, 'the inbox contains the exact original recipient conversation');
  if (evidence) await receivedChat.screenshot({ path: join(evidence, 'received-agent-first-message-pending.png') });
  timeOffset += 60_001;
  const webApprover = await newPage({ viewport: { width: 390, height: 844 } });
  await webApprover.goto(requestsURL);
  await signIn(webApprover, 'workspace-owner@example.test');
  const access = webApprover.getByTestId('web-agent-access');
  const accessRow = access.getByTestId('web-agent-access-row')
    .and(webApprover.locator(`[data-request-id="${originalRequest.requestId}"]`));
  await expect(accessRow).toHaveAttribute('data-status', 'pending');
  await accessRow.getByTestId('web-agent-access-review-open').click();
  const reviewAccess = access.getByTestId('web-agent-access-review');
  await expect(reviewAccess).toContainText(question);
  await expect(reviewAccess).toContainText('分享链接截止');
  assert.ok(await access.evaluate(node => node.scrollWidth <= node.clientWidth), 'Agent approval fits at 390px');
  const approveAccess = reviewAccess.getByTestId('web-agent-access-confirm');
  await reviewAccess.getByTestId('web-agent-access-choice').selectOption('7d');
  assert.ok((await approveAccess.boundingBox()).height >= 44, 'the decision button has a full touch target');
  if (evidence) await reviewAccess.screenshot({ path: join(evidence, 'web-agent-access-review-390.png') });
  let originalApproval;
  let replayedApproval;
  await webApprover.route(endpoint, async route => {
    const requestData = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
    if (requestData?.action !== 'card-access-answer') return route.continue();
    if (originalApproval) {
      replayedApproval = requestData;
      return route.continue();
    }
    originalApproval = requestData;
    const committed = await route.fetch();
    assert.equal(committed.status(), 200, 'Friends records the original decision before the reply is lost');
    await route.fulfill({ status: 502, json: { error: { code: 'lost_reply', message: '未收到决定回执' } } });
  });
  await approveAccess.click();
  await expect(approveAccess).toHaveText('重试原决定');
  await approveAccess.click();
  await expect(access.getByTestId('web-agent-access-receipt')).toContainText('已批准申请');
  assert.deepEqual(replayedApproval, originalApproval, 'retry uses the exact original request and choice');
  await expect.poll(async () => (await workspaceRequest('/friends', { action: 'card-inbox' })).requests
    .find(item => item.requestId === originalRequest.requestId)?.status).toBe('allowed');
  await access.getByTestId('web-agent-access-history').click();
  await expect(accessRow).toHaveAttribute('data-status', 'approved');
  console.log('PASS a Web owner reviews the exact first message at 390px, retries the lost receipt, and the original Mac observes the same decision');
  await ownerWeb.bringToFront();
  await expect(ownerStatus()).toHaveAttribute('data-status', 'authorized');
  await expect(ownedRow(ownShare.id)).toContainText('授权截止');
  if (evidence) await ownerShares.screenshot({ path: join(evidence, 'owned-shares-390.png') });
  await verifiedRecipient.bringToFront();
  await expect(verifiedRecipient.getByTestId('agent-share-message-agent')).toContainText(expectedReply, { timeout: realCodex ? 120_000 : 15_000 });
  await verifiedRecipient.goto(contactsURL);
  await row.getByTestId('received-agent-open').click();
  await expect(verifiedRecipient.getByTestId('agent-share-message-agent')).toContainText(expectedReply);
  await expect(receivedChat.getByTestId('agent-share-message-withdrawn')).toHaveCount(2);
  const beforeRenewal = await readRecipientChat();
  assert.equal(beforeRenewal.conversation.id, original.conversation.id);
  assert.ok(beforeRenewal.expiresAt, 'the original approved conversation has a fixed deadline');
  await creator.bringToFront();
  await creator.getByTestId('im-nav-contacts').click();
  await creator.getByTestId(`im-contact-${workspaceAgent.id}`).click();
  await creator.getByTestId('im-agent-profile-open').click();
  await creator.getByTestId('im-agent-profile').getByTestId('im-agent-share').click();
  const renewalCard = creator.getByTestId('im-agent-share-card').and(creator.locator(`[data-share-id="${ownShare.id}"]`));
  await renewalCard.getByTestId('im-agent-share-renew').click();
  await renewalCard.getByTestId('im-agent-share-renew-duration').selectOption('7d');
  if (evidence) await renewalCard.screenshot({ path: join(evidence, 'owner-share-renewal-confirmation.png') });
  await renewalCard.getByTestId('im-agent-share-renew-confirm').click();
  const nextDeadline = ownShare.expiresAt + 7 * 86_400_000;
  await expect.poll(async () => (await workspaceRequest('/friends', { action: 'card-list' })).cards
    .find(card => card.id === ownShare.id)).toMatchObject({ url: ownShare.url, token: ownShare.token, expiresAt: nextDeadline });
  await expect(renewalCard.getByTestId('im-agent-share-renew-confirm')).toHaveCount(0);
  await creator.getByTestId('personal-modal-close').click();
  await ownerWeb.bringToFront();
  await expect(ownedRow(ownShare.id).getByTestId('web-owned-share-expiry')).toHaveAttribute('datetime', new Date(nextDeadline).toISOString());
  await verifiedRecipient.bringToFront();
  const afterRenewal = await readRecipientChat();
  assert.equal(afterRenewal.conversation.id, beforeRenewal.conversation.id);
  assert.equal(afterRenewal.expiresAt, beforeRenewal.expiresAt);
  console.log('PASS the publisher extends a live link, another device sees the new deadline, and the approved conversation retains its own deadline');
  await verifiedRecipient.goto(requestsURL);
  await expect(sentRow(originalRequest.requestId)).toHaveAttribute('data-status', 'approved');
  await expect(sentRow(nextPending)).toHaveAttribute('data-status', 'withdrawn');
  await sent.getByTestId('sent-agent-status-filter').selectOption('approved');
  await expect(sent.getByTestId('sent-agent-request')).toHaveCount(1);
  const signOutPage = await verifiedContext.newPage();
  let finishLogout;
  const logoutGate = new Promise(resolve => { finishLogout = resolve; });
  let startLogout;
  const logoutStarted = new Promise(resolve => { startLogout = resolve; });
  await signOutPage.route(endpoint, async route => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.action === 'auth-logout') {
      startLogout();
      await logoutGate;
    }
    await route.continue();
  });
  await signOutPage.goto(`${service.origin}/app?view=settings`);
  try {
    await signOutPage.getByTestId('friends-account-logout').click();
    await logoutStarted;
    await expect(sent.getByTestId('sent-agent-request')).toHaveCount(0, { timeout: 3000 });
  } finally {
    finishLogout();
  }
  await expect(verifiedRecipient.getByTestId('friends-account-email')).toBeVisible();
  assert.ok(withdrawHeight >= 44, 'the receipt withdraw action has a full touch target');
  await signOutPage.close();
  console.log('PASS signing out in a second browser tab removes the outgoing receipts before logout returns');
  console.log('PASS sent Agent requests retain withdrawn and approved records, and open the original conversation');
  console.log('PASS recipient withdraws the pending turn, reloads the receipt and gets an approved reply in the same conversation' + (realCodex ? ' from actual Codex' : ''));
  await workspaceRequest('/friends', { action: 'card-revoke', cardId: ownShare.id });
  await ownerWeb.bringToFront();
  await expect(ownerStatus()).toHaveAttribute('data-status', 'revoked');
  console.log('PASS another device on the publisher account sees claim, approval and revocation without receiving the share link');
  await workspaceRequest('/friends', { action: 'auth-logout' });
  await expect(creator.getByTestId(`im-agent-visitor-request-${requests[0].id}`)).toHaveCount(0);

  timeOffset += 86_400_000;
  await freshGuest.bringToFront();
  await expect(freshGuest.getByTestId('agent-share-status')).toContainText('分享已到期');
  await expect(freshGuest.getByTestId('agent-share-message-input')).toHaveCount(0);
  await freshGuest.reload();
  await expect(freshGuest.getByTestId('agent-share-message-agent')).toContainText(realCodex ? approvalMarker : '已通过本机工作区回复。');
  if (evidence) await freshGuest.screenshot({ path: join(evidence, 'share-expired-history.png') });
  const newGuest = await newPage();
  await newGuest.goto(url);
  await expect(newGuest.getByTestId('agent-share-error')).toContainText('名片已失效');
  await expect(newGuest.getByTestId('agent-share-start')).toHaveCount(0);
  const expiredToken = new URLSearchParams(new URL(url).hash.slice(1)).get('card');
  const handoffReply = await freshGuest.request.post(endpoint, { headers: { Origin: service.origin },
    data: { action: 'card-handoff', token: expiredToken } });
  assert.equal(handoffReply.status(), 200);
  const { handoff: expiredHandoff } = await handoffReply.json();
  const expiredAppWindow = await newPage({ userAgent: `${macUserAgent} AgentRoomCardWindow/1` });
  await expiredAppWindow.goto(`${url}&handoff=${expiredHandoff}`);
  await expect(expiredAppWindow.getByTestId('agent-share-message-agent'))
    .toContainText(realCodex ? approvalMarker : '已通过本机工作区回复。');
  await expect(expiredAppWindow.getByTestId('agent-share-status')).toContainText('分享已到期');
  await expect(expiredAppWindow).toHaveURL(url);
  console.log('PASS a timed share retains its original authorized history while an expired URL cannot start another conversation');
  assert.deepEqual(pageErrors, []);
  console.log('PASS owner name-side share, all five decision controls, desktop-style approvals and source worker relay');
} finally {
  await browser?.close();
  await workspace?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
