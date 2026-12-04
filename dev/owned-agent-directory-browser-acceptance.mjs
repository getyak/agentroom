import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { createPersonalServer } from '../apps/personal/server/index.mjs';
import { digest } from '../apps/personal/server/store.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
const { AGENTROOM_EVIDENCE_DIR, AGENTROOM_AGENT_CARD_STATIC_DIR, AGENTROOM_OWNED_WORKSPACE_REAL_MODEL: model } = process.env;
if (!AGENTROOM_EVIDENCE_DIR || !AGENTROOM_AGENT_CARD_STATIC_DIR) {
  throw new Error('Set the guarded evidence and built web directories');
}
const directory = await mkdtemp(join(AGENTROOM_EVIDENCE_DIR, 'owned-agent-directory-'));
const codes = new Map();
const ownerEmail = 'owned-directory-owner@example.test';
const strangerEmail = 'owned-directory-other@example.test';
const sourceOrigin = 'https://owned-directory-source.example.test';
const engine = model ? 'codex' : 'pi';
const agentId = 'agent_' + engine;
const macMarker = 'Mac-' + randomBytes(6).toString('hex');
const webMarker = 'Web-' + randomBytes(6).toString('hex');
const question = marker => 'Reply with this exact code and nothing else: ' + marker;
const token = () => randomBytes(32).toString('base64url');
let clock = Date.now();
let friends;
let workspace;
let browser;

async function post(url, data, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  assert.ok(response.ok, `${data.action ?? url} ${result.error?.code ?? response.status}`);
  return result;
}

try {
  friends = await openFriendsService({
    dataDir: join(directory, 'friends'), staticDir: resolve(AGENTROOM_AGENT_CARD_STATIC_DIR),
    clock: () => clock, sendCode: async (email, code) => { codes.set(email, code); },
  });
  const endpoint = friends.origin + '/api/friends';
  const friendAction = (action, data, bearer) => post(endpoint, { action, ...data },
    { Origin: friends.origin, Authorization: 'Bearer ' + bearer });
  const identity = token();
  const { challengeId } = await friendAction('auth-start', { email: ownerEmail }, identity);
  const owner = await friendAction('auth-verify', { challengeId, code: codes.get(ownerEmail), name: '工作区主人' }, identity);
  clock += 61_000;

  const pairingCode = token();
  const rejectedPublications = new Set();
  let heldThreadIndex;
  let heldWebFinish;
  let localInvocations = 0;
  const workspaceOptions = {
    dataDir: join(directory, 'desktop'), port: 0, friendsOrigin: friends.origin,
    friendsFetch: async (url, init) => {
      const input = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      if (heldThreadIndex && input?.action === 'mobile-source-thread-index') {
        heldThreadIndex.started = true;
        await heldThreadIndex.resume.promise;
      }
      if (heldWebFinish && !heldWebFinish.started && input?.action === 'owned-workspace-finish' &&
          input.result?.thread?.messages.some(message => message.text === question(webMarker))) {
        heldWebFinish.started = true;
        await heldWebFinish.resume.promise;
      }
      const response = await fetch(url, init);
      if (response.status === 403) {
        if (input?.action === 'mobile-source-publish' && (await response.clone().json()).error?.code === 'mobile_source_retired') {
          rejectedPublications.add(input.sourceId);
        }
      }
      return response;
    },
    ...(!model && {
      discoverLocalAgents: async () => ({ agents: [{
        id: engine, name: 'Pi', installed: true, auth: { status: 'configured' }, execution: { supported: true },
      }] }),
      executeLocalAgent: async () => {
        localInvocations++;
        return { markdown: 'Isolated Agent reply' };
      },
    }),
    mobileCompanion: {
      port: 0, publicOrigin: sourceOrigin, ownerCode: owner.profile.code, pairingCodeHash: digest(pairingCode),
      sourceName: '我的 Mac mini', agentIds: [agentId], allowWebChats: true,
    },
  };
  workspace = await createPersonalServer(workspaceOptions);
  await workspace.listen();
  const desktopUrl = path => `http://127.0.0.1:${workspace.address().port}/api${path}`;
  const desktop = (path, data) => post(desktopUrl(path), data);
  const macStart = await desktop('/friends', { action: 'auth-start', email: ownerEmail });
  const mac = await desktop('/friends', { action: 'auth-verify', challengeId: macStart.challengeId, code: codes.get(ownerEmail) });
  assert.equal(mac.profile.code, owner.profile.code);
  const { contacts: [agent] } = await desktop('/contacts/local', { agentIds: [engine], clientId: randomUUID() });

  const readCatalog = () => friendAction('owned-agent-sources', { actorCode: owner.profile.code }, owner.sessionToken);
  await expect.poll(async () => (await readCatalog()).sources[0]?.agents.map(agent => agent.id)).toEqual([agentId]);
  const { sources: [source] } = await readCatalog();
  assert.deepEqual(Object.keys(source).filter(key => key !== 'webChat').sort(), ['agents', 'id', 'name', 'updatedAt']);
  const mobileUrl = path => `http://127.0.0.1:${workspace.mobileCompanion.address().port}/api/mobile/v1${path}`;
  const mobileAuth = async () => ({ Authorization: 'Bearer ' +
    (await friendAction('mobile-proof', { sourceOrigin }, owner.sessionToken)).proof });
  const pair = async code => post(mobileUrl('/pair'), { pairingCode: code, deviceName: 'Acceptance iPhone', clientId: randomUUID() }, await mobileAuth());
  const mobile = async (path, deviceToken) => fetch(mobileUrl(path), { headers: { ...await mobileAuth(), 'X-AgentRoom-Device': deviceToken } });
  const phone = await pair(pairingCode);
  assert.equal(phone.sourceId, source.id);
  assert.equal((await mobile('/state', phone.deviceToken)).status, 200);

  clock += 61_000;
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const sourceRequests = [];
  const pageErrors = [];
  page.on('request', request => { if (new URL(request.url()).origin === sourceOrigin) sourceRequests.push(request.url()); });
  page.on('pageerror', error => pageErrors.push(error.message));
  async function signIn(email, tab = page) {
    await tab.getByTestId('friends-account-email').fill(email);
    await tab.getByTestId('friends-account-start').click();
    await expect(tab.getByTestId('friends-account-code')).toBeVisible();
    await tab.getByTestId('friends-account-code').fill(codes.get(email));
    await tab.getByTestId('friends-account-verify').click();
    await expect(tab.getByTestId('web-workspace')).toBeVisible();
    await tab.getByTestId('web-nav-agents').click();
  }

  await page.goto(friends.origin + '/app');
  await signIn(ownerEmail);
  const catalog = page.getByTestId('web-owned-agent-sources');
  const sourceRow = catalog.getByTestId('web-owned-agent-source');
  await expect(sourceRow).toHaveAttribute('data-source-id', source.id);
  await expect(sourceRow).toContainText('我的 Mac mini');
  await expect(sourceRow.getByTestId('web-owned-agent')).toHaveAttribute('data-agent-id', agentId);
  await expect(sourceRow.getByTestId('web-owned-agent')).toContainText(source.agents[0].name);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await desktop('/contacts/' + agent.id, { version: agent.version, name: '研究 Agent', clientId: randomUUID(),
    ...(model && { configuration: { modelMode: 'fixed', provider: 'openai', model, thinking: 'low' } }),
  });
  await expect(sourceRow.getByTestId('web-owned-agent')).toContainText('研究 Agent', { timeout: 17_000 });
  const original = await desktop('/chats', { kind: 'direct', memberIds: [agentId], clientId: randomUUID() });
  await desktop('/threads/' + original.id + '/messages', { clientId: randomUUID(), text: question(macMarker) });
  await sourceRow.getByTestId('web-owned-agent-open').click();
  await expect(page).toHaveURL(/workspace=/);
  const chat = page.getByTestId('web-owned-workspace-chat');
  await expect(chat).toHaveAttribute('data-thread-id', original.id, { timeout: 25_000 });
  const replies = chat.getByTestId('web-owned-chat-message').and(page.locator('[data-author="assistant"]'));
  if (model) await expect(replies.first()).toContainText(macMarker, { timeout: 120_000 });
  await expect(chat.getByTestId('web-owned-chat-message').filter({ hasText: question(macMarker) })).toHaveCount(1);
  const webSends = [];
  const compactLookups = [];
  const observeReceipt = request => {
    if (request.url() !== endpoint || request.method() !== 'POST') return;
    const input = request.postDataJSON();
    if (input.action === 'owned-workspace-result' && input.clientId) compactLookups.push(input);
  };
  let submitStatus;
  const interceptSend = async route => {
    const input = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
    if (input?.action !== 'owned-workspace-submit' || input.operation !== 'send') return route.fallback();
    webSends.push(input.clientId);
    if (webSends.length !== 1) return route.fallback();
    const response = await route.fetch({ timeout: 10_000 });
    const status = response.status();
    await route.abort('failed');
    submitStatus = status;
  };
  page.on('request', observeReceipt);
  await page.route(endpoint, interceptSend);
  const finish = { started: false, resume: Promise.withResolvers() };
  heldWebFinish = finish;
  try {
    await page.evaluate(() => history.replaceState({ ...history.state, fixtureNeighbor: 'preserved' }, ''));
    const recordedAt = Date.now();
    await chat.getByTestId('web-owned-chat-input').fill(question(webMarker));
    await chat.getByTestId('web-owned-chat-send').click();
    await expect(chat.getByTestId('web-owned-chat-input')).toHaveValue('');
    await expect(chat.getByTestId('web-owned-chat-pending-message')).toContainText(question(webMarker));
    await expect.poll(() => submitStatus, { message: 'The relay accepted the send before the browser lost its response', timeout: 12_000 }).toBe(200);
    const [clientId] = webSends;
    const scope = { actorCode: owner.profile.code, sourceId: source.id, agentId, threadId: original.id, clientId };
    const saved = await page.evaluate(() => history.state);
    assert.equal(saved.fixtureNeighbor, 'preserved');
    const { recordedAt: savedAt, draft: draftMarker, ...savedScope } = saved.agentroomOwnedSendReceipt;
    assert.ok(savedAt >= recordedAt && savedAt <= Date.now());
    assert.deepEqual(savedScope, scope, 'history keeps the exact send identifiers');
    assert.equal(draftMarker?.actorCode, scope.actorCode);
    assert.equal(draftMarker?.key, `workspace/${scope.sourceId}/${scope.threadId}`);
    assert.equal(JSON.stringify(saved).includes(question(webMarker)), false);
    // The browser must make its own first recovery request after the reload.
    compactLookups.length = 0;
    await page.reload();
    await expect(chat.getByTestId('web-owned-chat-send-recovery')).toContainText('正在核对');
    await expect(chat.getByTestId('web-owned-chat-input')).toHaveValue('');
    await expect(chat.getByTestId('web-owned-chat-send')).toBeDisabled();
    await expect.poll(() => compactLookups.at(-1)).toEqual({ action: 'owned-workspace-result', ...scope });
    await expect.poll(() => finish.started, { timeout: 20_000 }).toBe(true);
  } finally {
    heldWebFinish = undefined;
    finish.resume.resolve();
  }
  await expect(chat).toHaveAttribute('data-thread-id', original.id, { timeout: 25_000 });
  await expect(replies).toHaveCount(2, { timeout: 120_000 });
  if (model) await expect(replies.last()).toContainText(webMarker);
  await expect(chat.getByTestId('web-owned-chat-send-recovery')).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => history.state), { fixtureNeighbor: 'preserved' });
  const snapshot = await (await fetch(desktopUrl('/threads/' + original.id))).json();
  assert.equal(snapshot.messages.filter(item => item.role === 'user' && item.text === question(webMarker)).length, 1);
  assert.equal(webSends.length, 1, 'reload must not submit a second send');
  if (!model) assert.equal(localInvocations, 2, 'one Agent invocation each for the original Mac send and the Web send');
  await page.unroute(endpoint, interceptSend);
  page.off('request', observeReceipt);
  console.log('PASS lost successful relay response, opaque browser history, same-thread recovery, and one Web send');

  const expiryScope = { actorCode: owner.profile.code, sourceId: source.id, agentId, threadId: original.id, clientId: webSends[0] };
  const originalRoute = page.url();
  const exactRoute = new URL(originalRoute);
  exactRoute.searchParams.set('thread', original.id);
  await page.evaluate(({ scope, href }) => {
    history.replaceState({ ...history.state, agentroomOwnedSendReceipt: { ...scope, recordedAt: Date.now() } }, '', href);
  }, { scope: expiryScope, href: exactRoute.href });
  const releaseExpiredReceipt = Promise.withResolvers();
  const readBeforeChoice = [];
  let choseNewDraft = false;
  let sampledReceipt = false;
  let heldResult;
  const holdReceipt = async route => {
    const input = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
    if (sampledReceipt && !choseNewDraft && input?.action === 'owned-workspace-submit') readBeforeChoice.push(input.operation);
    if (sampledReceipt || input?.action !== 'owned-workspace-result' || input.clientId !== expiryScope.clientId) return route.fallback();
    sampledReceipt = true;
    const response = await route.fetch({ timeout: 10_000 });
    heldResult = { status: response.status(), body: await response.json() };
    await releaseExpiredReceipt.promise;
    await route.fulfill({ response });
  };
  await page.route(endpoint, holdReceipt);
  try {
    await page.reload();
    await expect(chat.getByTestId('web-owned-chat-send-recovery')).toContainText('正在核对');
    await expect.poll(() => heldResult, { timeout: 12_000 }).toEqual({ status: 200, body: { state: 'complete' } });
    await page.evaluate(() => {
      const realNow = Date.now;
      Date.now = () => realNow() + 120_000;
      window.restoreOwnedSendClock = () => { Date.now = realNow; delete window.restoreOwnedSendClock; };
    });
    releaseExpiredReceipt.resolve();
    const newDraft = chat.getByTestId('web-owned-chat-new-draft');
    await expect(newDraft).toBeVisible();
    await expect(chat.getByTestId('web-owned-chat-send')).toBeDisabled();
    await expect(chat.getByTestId('web-owned-chat-message')).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    assert.deepEqual(readBeforeChoice, []);
    await page.evaluate(() => window.restoreOwnedSendClock());
    choseNewDraft = true;
    await newDraft.click();
    await expect(chat).toHaveAttribute('data-thread-id', original.id, { timeout: 25_000 });
    assert.deepEqual(readBeforeChoice, []);
    assert.equal((await page.evaluate(() => history.state)).agentroomOwnedSendReceipt, undefined);
    await page.evaluate(href => history.replaceState(history.state, '', href), originalRoute);
  } finally {
    releaseExpiredReceipt.resolve();
    await page.evaluate(() => window.restoreOwnedSendClock?.()).catch(() => {});
    await page.unroute(endpoint, holdReceipt);
  }
  console.log('PASS a compact result crossing its local receipt deadline requires a new draft before the exact thread is read');

  await page.reload();
  await expect(chat).toHaveAttribute('data-thread-id', original.id, { timeout: 25_000 });
  await expect(replies).toHaveCount(2);

  if (!model) {
    const peerEmail = 'owned-directory-excerpt-peer@example.test';
    const identity = token();
    const { challengeId } = await friendAction('auth-start', { email: peerEmail }, identity);
    const peer = await friendAction('auth-verify', { challengeId, code: codes.get(peerEmail), name: '摘录接收人' }, identity);
    const peerAction = (action, data) => friendAction(action, data, peer.sessionToken);
    const viewerAction = async (action, data) => {
      const response = await context.request.post(endpoint, { headers: { Origin: friends.origin },
        data: { action, actorCode: owner.profile.code, ...data } });
      assert.equal(response.status(), 200, action);
      return response.json();
    };
    const { relationship } = await peerAction('request', { code: owner.profile.code, version: 0 });
    await viewerAction('respond', { code: peer.profile.code, version: relationship.version, decision: 'accept' });
    const shared = await peerAction('card-create', { clientId: randomUUID(), localAgentId: 'agent_codex', name: '接收摘录的 Agent',
      description: '隔离测试专用', audience: 'friend', recipient: owner.profile.code });
    const invitations = await viewerAction('card-received', {});
    const invitation = invitations.invitations.find(row => row.id === shared.card.id);
    assert.ok(invitation);
    const { invitation: accepted } = await viewerAction('card-received-answer', { cardId: invitation.id, decision: 'accept' });
    assert.ok(accepted.conversationId);
    assert.equal(accepted.url, shared.url);

    const sourceMessage = workspace.store.get('thread', original.id).messages.find(message => message.role === 'assistant');
    assert.ok(sourceMessage);
    const excerpt = '只把这句发给好友 Agent。';
    const fullSource = `来源保留的第一行。\r\n${excerpt}\r\n不能传给好友的最后一行。`;
    const writeSource = text => workspace.store.updateThread(original.id, thread => {
      thread.messages.find(message => message.id === sourceMessage.id).text = text;
    });
    writeSource(fullSource);
    await page.reload();
    const selectExcerpt = async (selection = excerpt, completeSource = fullSource) => {
      const reply = replies.filter({ hasText: selection });
      await expect(reply.getByTestId('web-owned-excerpt-open')).toBeVisible({ timeout: 25_000 });
      await reply.getByTestId('web-owned-excerpt-open').press('Enter');
      const pane = page.getByTestId('web-owned-excerpt');
      const selector = pane.getByTestId('web-owned-excerpt-target');
      const input = pane.getByTestId('web-owned-excerpt-source');
      await expect(input).toHaveValue(completeSource.replaceAll('\r\n', '\n'));
      await input.evaluate((node, selectedText) => {
        const start = node.value.indexOf(selectedText);
        node.focus();
        node.setSelectionRange(start, start + selectedText.length);
      }, selection);
      await input.press('Shift');
      await selector.selectOption(accepted.conversationId);
      await expect(selector).toHaveValue(accepted.conversationId);
      await pane.getByTestId('web-owned-excerpt-review').click();
      await expect(pane.getByTestId('web-owned-excerpt-preview')).toHaveText(selection);
      await expect(pane).toContainText('摘录接收人');
      return pane;
    };
    const quoteSends = [];
    const quoteChecks = [];
    const reopenedSourceCommands = [];
    let reopening = false;
    let heldAcceptedReceipt = false;
    let secondReceiptAccepted = false;
    const releaseSecondReceipt = Promise.withResolvers();
    const loseExcerptReceipt = async route => {
      const input = route.request().method() === 'POST' && route.request().postDataJSON();
      if (reopening && input?.action === 'owned-workspace-submit') reopenedSourceCommands.push(input);
      if (input?.action === 'card-received-excerpt-receipt') quoteChecks.push(input);
      if (input?.action !== 'card-received-send-excerpt') return route.fallback();
      quoteSends.push(input);
      const response = await route.fetch();
      const receipt = await response.json();
      assert.equal(response.status(), 200, JSON.stringify(receipt));
      assert.deepEqual(receipt, { accepted: true });
      if (quoteSends.length === 2) {
        secondReceiptAccepted = true;
        await releaseSecondReceipt.promise;
        return route.fulfill({ response }).catch(() => {});
      }
      heldAcceptedReceipt = true;
      await route.abort('failed');
    };
    await page.route(endpoint, loseExcerptReceipt);
    try {
      const longSelection = Array.from({ length: 48 }, (_, index) => `第 ${index + 1} 行文字应当可以完整滚动。`).join('\n');
      const longSource = `开头保留。\n${longSelection}\n结尾保留。`;
      await page.setViewportSize({ width: 390, height: 516 });
      writeSource(longSource);
      await page.reload();
      const narrow = await selectExcerpt(longSelection, longSource);
      const narrowSend = narrow.getByTestId('web-owned-excerpt-send');
      await narrowSend.scrollIntoViewIfNeeded();
      await expect(narrowSend).toBeInViewport({ ratio: 0.9 });
      await narrow.press('Escape');
      await page.setViewportSize({ width: 390, height: 844 });
      writeSource(fullSource);

      const cancelled = await selectExcerpt();
      await cancelled.press('Escape');
      await expect(cancelled).toHaveCount(0);
      assert.deepEqual(quoteSends, []);
      assert.equal((await peerAction('card-work', {})).jobs.length, 0);

      const changed = await selectExcerpt();
      writeSource(fullSource.replace(excerpt, '来源回复在确认之前已经改变。'));
      await changed.getByTestId('web-owned-excerpt-send').click();
      await expect(changed).toContainText('来源回复已改变');
      assert.deepEqual(quoteSends, []);
      await changed.press('Escape');
      writeSource(fullSource);

      const pane = await selectExcerpt();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.getByTestId('personal-modal').screenshot({ path: join(AGENTROOM_EVIDENCE_DIR, 'owned-agent-excerpt-review-390.png') });
      assert.equal((await peerAction('card-work', {})).jobs.length, 0);
      await pane.getByTestId('web-owned-excerpt-send').press('Enter');
      const result = pane.getByTestId('web-owned-excerpt-result');
      await expect(result).toContainText('暂时无法确认');
      assert.equal(heldAcceptedReceipt, true);
      assert.equal(quoteSends.length, 1);
      assert.equal(quoteSends[0].conversationId, accepted.conversationId);
      assert.equal(quoteSends[0].threadId, original.id);
      assert.equal(quoteSends[0].messageId, sourceMessage.id);
      assert.equal(quoteSends[0].start, fullSource.indexOf(excerpt));
      assert.equal(quoteSends[0].end, fullSource.indexOf(excerpt) + excerpt.length);
      assert.ok(!JSON.stringify(quoteSends).includes(excerpt));
      assert.notEqual(quoteSends[0].reviewedReadId, quoteSends[0].freshReadId);
      assert.equal(await page.evaluate(value => [location.href, JSON.stringify(history.state),
        JSON.stringify(sessionStorage), JSON.stringify(localStorage)].some(entry => entry?.includes(value)), excerpt), false);
      await pane.getByTestId('web-owned-excerpt-receipt').click();
      await expect(result).toHaveText('摘录已加入原会话。');
      assert.equal(quoteSends.length, 1);
      assert.deepEqual(quoteChecks, [{ action: 'card-received-excerpt-receipt', actorCode: owner.profile.code,
        conversationId: accepted.conversationId, clientId: quoteSends[0].clientId }]);

      const { jobs } = await peerAction('card-work', {});
      assert.equal(jobs.length, 1);
      const claim = { jobId: jobs[0].id, claim: token() };
      const { context: work } = await peerAction('card-claim', claim);
      assert.equal(work.request, excerpt);
      await peerAction('card-finish', { ...claim, text: '好友 Agent 已收到选段。' });
      const received = await context.newPage();
      try {
        await received.goto(new URL(await pane.getByTestId('web-owned-excerpt-open-target').getAttribute('href'), friends.origin).href);
        await expect(received.getByTestId('agent-share-message-visitor')).toHaveText(excerpt, { useInnerText: true });
        await expect(received.getByTestId('agent-share-message-agent')).toContainText('好友 Agent 已收到选段。');
      } finally { await received.close(); }
      await pane.press('Escape');

      const closing = await selectExcerpt();
      await closing.getByTestId('web-owned-excerpt-send').click();
      await expect.poll(() => secondReceiptAccepted).toBe(true);
      await closing.press('Escape');
      await expect(closing).toHaveCount(0);
      releaseSecondReceipt.resolve();
      const pending = chat.getByTestId('web-owned-excerpt-pending');
      await expect(pending).toBeVisible();
      await expect(pending).toBeFocused();
      await page.getByTestId('web-nav-agents').click();
      await expect(page).toHaveURL(/view=agents/);
      reopening = true;
      await sourceRow.getByTestId('web-owned-agent-open').click();
      await expect(pending).toBeVisible();
      await page.reload();
      await expect(pending).toBeVisible();
      await expect(replies.first().getByTestId('web-owned-excerpt-open')).toBeHidden();
      await expect.poll(() => reopenedSourceCommands.length).toBeGreaterThan(0);
      assert.ok(reopenedSourceCommands.every(input => input.operation === 'read' && input.threadId === original.id));
      assert.equal(await page.evaluate(value => [JSON.stringify(history.state), JSON.stringify(sessionStorage),
        JSON.stringify(localStorage)].some(entry => entry?.includes(value)), excerpt), false);
      await pending.click();
      await expect(closing.getByTestId('web-owned-excerpt-source')).toHaveCount(0);
      await closing.getByTestId('web-owned-excerpt-receipt').click();
      await expect(closing.getByTestId('web-owned-excerpt-result')).toHaveText('摘录已加入原会话。');
      assert.equal(quoteSends.length, 2);
      assert.equal(quoteChecks.at(-1).clientId, quoteSends[1].clientId);
      assert.notEqual(quoteSends[0].clientId, quoteSends[1].clientId);
      const queued = (await peerAction('card-work', {})).jobs;
      assert.equal(queued.length, 1);
      const claimAfterClosing = { jobId: queued[0].id, claim: token() };
      const { context: confirmedWork } = await peerAction('card-claim', claimAfterClosing);
      assert.equal(confirmedWork.request, excerpt);
      await peerAction('card-finish', { ...claimAfterClosing, text: '收到第二次明确提交的选段。' });
      await closing.press('Escape');
    } finally {
      releaseSecondReceipt.resolve();
      writeSource(sourceMessage.text);
      await page.unroute(endpoint, loseExcerptReceipt);
    }
    console.log('PASS owned Agent excerpt confirms only the selected range and recovers accepted receipts after transport loss, dismissal, navigation and reload');
  }
  await page.screenshot({ path: join(AGENTROOM_EVIDENCE_DIR, 'owned-workspace-chat-390.png') });
  await expect.poll(async () => (await (await mobile('/state', phone.deviceToken)).json()).indexedThreadIds)
    .toContain(original.id);
  const threadLink = tab => tab.getByTestId('web-workspace-conversation').and(tab.locator(`[data-thread-id="${original.id}"]`));
  const rowFor = tab => tab.getByTestId('web-conversation-row').filter({ has: threadLink(tab) });
  async function organize(tab, field) {
    const row = rowFor(tab);
    await row.getByTestId('web-chat-organization-menu').click();
    await row.getByTestId(`web-chat-organization-${field}`).click();
  }
  await page.getByTestId('web-nav-chats').click();
  await expect(threadLink(page)).toBeVisible();
  const exactConversationUrl = new URL(await threadLink(page).getAttribute('href'), friends.origin).href;
  assert.equal(new URL(exactConversationUrl).searchParams.get('thread'), original.id);
  await organize(page, 'pinned');
  await expect(page.getByTestId('web-chat-pinned-section').getByTestId('web-workspace-conversation')).toHaveCount(1);
  await organize(page, 'archived');
  await expect(threadLink(page)).toHaveCount(0);

  await workspace.close();
  const held = { started: false, resume: Promise.withResolvers() };
  heldThreadIndex = held;
  try {
    workspace = await createPersonalServer(workspaceOptions);
    await workspace.listen();
    await expect.poll(() => held.started, { timeout: 12_000 }).toBe(true);
    const archivedKey = `workspace/${source.id}/${original.id}`;
    const localState = await (await fetch(desktopUrl('/bootstrap'))).json();
    const localThread = localState.threads.find(item => item.id === original.id);
    assert.equal(localThread.conversationPreferenceKey, archivedKey);
    assert.equal(localThread.conversationPreferenceReady, false);
    const awaitingIndex = await (await mobile('/state', phone.deviceToken)).json();
    assert.ok(awaitingIndex.threads.some(thread => thread.id === original.id));
    assert.equal(awaitingIndex.indexedThreadIds, undefined);
    const accountState = await (await fetch(endpoint, { headers: { Authorization: 'Bearer ' + owner.sessionToken } })).json();
    assert.ok(accountState.conversationPreferences.some(pref => pref.key === archivedKey && pref.archived && pref.pinned));
  } finally {
    held.resume.resolve();
    heldThreadIndex = undefined;
  }
  await expect.poll(async () => (await (await mobile('/state', phone.deviceToken)).json()).indexedThreadIds).toContain(original.id);
  console.log('PASS a source restart preserves the exact archived preference while its new index is still uploading');

  clock += 61_000;
  const independentContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const independent = await independentContext.newPage();
  independent.on('pageerror', error => pageErrors.push(error.message));
  await independent.goto(friends.origin + '/app');
  await signIn(ownerEmail, independent);
  await independent.getByTestId('web-nav-chats').click();
  await expect(threadLink(independent)).toHaveCount(0);
  await independent.getByTestId('web-chat-archive').click();
  await expect(threadLink(independent)).toBeVisible();
  await independent.screenshot({ path: join(AGENTROOM_EVIDENCE_DIR, 'owned-workspace-archive-390.png') });
  const openedRequest = (tab, threadId) => tab.waitForRequest(request => {
    if (request.url() !== endpoint || request.method() !== 'POST') return false;
    const command = request.postDataJSON();
    return command.action === 'owned-workspace-submit' && command.operation === 'read' && command.threadId === threadId;
  });
  await Promise.all([openedRequest(independent, original.id), threadLink(independent).click()]);
  const independentChat = independent.getByTestId('web-owned-workspace-chat');
  await expect(independentChat).toHaveAttribute('data-thread-id', original.id, { timeout: 25_000 });
  await expect(independentChat.getByTestId('web-owned-chat-message').filter({ hasText: question(webMarker) })).toHaveCount(1);
  await independent.getByTestId('web-owned-chat-back').click();
  await expect(threadLink(independent)).toBeVisible();
  await organize(independent, 'archived');
  await expect(threadLink(independent)).toHaveCount(0);
  await independent.getByTestId('web-chat-archive').click();
  await expect(independent.getByTestId('web-chat-pinned-section').getByTestId('web-workspace-conversation')).toHaveCount(1);

  const nonexistent = randomUUID();
  const forgedLink = new URL(exactConversationUrl);
  forgedLink.searchParams.set('thread', nonexistent);
  await Promise.all([openedRequest(independent, nonexistent), independent.goto(forgedLink.href)]);
  await expect(independentChat).toContainText('来源 Mac 未执行此操作。');
  await expect(independentChat.getByTestId('web-owned-chat-message')).toHaveCount(0);
  await independentContext.close();
  await page.bringToFront();
  console.log('PASS a second independent browser session reopens and restores the exact archived Mac thread; a forged thread stays unavailable');

  await page.getByTestId('web-nav-agents').click();
  await expect(sourceRow).toHaveAttribute('data-source-id', source.id);
  console.log(model ? 'PASS real Codex replies on Mac and Web in the original thread after reload' :
    'PASS Mac and Web send and read the original private conversation after reload');

  await page.getByTestId('web-nav-settings').click();
  await page.getByTestId('friends-account-logout').click();
  await expect(page.getByTestId('web-sign-in')).toBeVisible();
  await expect(catalog).toHaveCount(0);
  await signIn(strangerEmail);
  await expect(catalog).toContainText('当前账号没有已发布的工作区');
  await expect(sourceRow).toHaveCount(0);
  await page.getByTestId('web-nav-chats').click();
  await expect(page.getByTestId('web-workspace-conversation')).toHaveCount(0);
  await page.goto(exactConversationUrl);
  await expect(chat.getByTestId('web-owned-chat-message')).toHaveCount(0);
  await expect(chat).toContainText('这个工作区或 Agent 当前不可用');

  await page.getByTestId('web-nav-settings').click();
  await page.getByTestId('friends-account-logout').click();
  clock += 61_000;
  await signIn(ownerEmail);
  await expect(sourceRow).toHaveAttribute('data-source-id', source.id);
  await Promise.all([
    page.waitForResponse(response => response.url() === endpoint && response.ok() &&
      response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'owned-agent-sources'),
    catalog.getByTestId('web-owned-agent-sources-refresh').click(),
  ]);
  await expect(sourceRow).toHaveAttribute('data-source-id', source.id);
  const openTab = await context.newPage();
  await openTab.goto(exactConversationUrl);
  const openChat = openTab.getByTestId('web-owned-workspace-chat');
  await expect(openChat).toHaveAttribute('data-thread-id', original.id, { timeout: 25_000 });
  await page.bringToFront();
  await sourceRow.getByTestId('web-owned-source-remove').click();
  await sourceRow.getByTestId('web-owned-source-remove-cancel').click();
  await expect(sourceRow).toHaveAttribute('data-source-id', source.id);
  await sourceRow.getByTestId('web-owned-source-remove').click();
  await expect(sourceRow.getByTestId('web-owned-source-confirm')).toBeVisible();
  await page.screenshot({ path: join(AGENTROOM_EVIDENCE_DIR, 'owned-workspace-retirement-390.png') });
  await sourceRow.getByTestId('web-owned-source-remove-confirm').click();
  await expect(catalog).toContainText('当前账号没有已发布的工作区', { timeout: 15_000 });
  await expect(sourceRow).toHaveCount(0);
  await openTab.bringToFront();
  await expect(openChat).toContainText('这个工作区或 Agent 当前不可用');
  await expect(openChat.getByTestId('web-owned-chat-message')).toHaveCount(0);
  await openTab.close();
  const rejected = await mobile('/threads/' + original.id, phone.deviceToken);
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error?.code, 'mobile_source_retired');
  const contact = workspace.store.get('contact', agent.id);
  await desktop('/contacts/' + agent.id, { version: contact.version, name: '重新发布测试', clientId: randomUUID() });
  await expect.poll(() => rejectedPublications.has(source.id), { timeout: 12_000 }).toBe(true);
  assert.deepEqual((await readCatalog()).sources, []);
  await page.goto(exactConversationUrl);
  await expect(chat).toContainText('这个工作区或 Agent 当前不可用');
  await expect(replies).toHaveCount(0);
  assert.equal((await (await fetch(desktopUrl('/threads/' + original.id))).json()).id, original.id);

  await workspace.close();
  const replacementId = randomUUID(), replacementCode = token();
  workspace = await createPersonalServer({ ...workspaceOptions, mobileCompanion: {
    ...workspaceOptions.mobileCompanion, sourceId: replacementId, pairingCodeHash: digest(replacementCode),
  } });
  await workspace.listen();
  await expect.poll(async () => (await readCatalog()).sources.map(entry => entry.id)).toEqual([replacementId]);
  assert.equal((await mobile('/state', phone.deviceToken)).status, 401);
  const pairedAgain = await pair(replacementCode);
  assert.equal(pairedAgain.sourceId, replacementId);
  const restored = await mobile('/threads/' + original.id, pairedAgain.deviceToken);
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).thread.id, original.id);
  await page.getByTestId('web-nav-agents').click();
  await expect(sourceRow).toHaveAttribute('data-source-id', replacementId);
  await sourceRow.getByTestId('web-owned-agent-open').click();
  await expect(chat).toHaveAttribute('data-thread-id', original.id, { timeout: 25_000 });
  await expect(replies).toHaveCount(2);
  assert.deepEqual(sourceRequests, []);
  assert.deepEqual(pageErrors, []);
  console.log('PASS live Mac retirement, blocked iPhone and Web access, no automatic republish, fresh enrollment and original chat history');
  console.log('PASS Mac Agent registration and rename, Web account isolation, mobile layout, and no private origin requests');
} finally {
  await browser?.close();
  await workspace?.close();
  await friends?.close();
  await rm(directory, { recursive: true, force: true });
}
