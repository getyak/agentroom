import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to an isolated evidence directory');
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
await mkdir(evidence, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(evidence, 'requests-'));
const codes = new Map();
const errors = [];
let clock = Date.now();
let service, browser;

const friendsRequest = request => new URL(request.url()).pathname === '/api/friends';
const snapshotRequest = request => friendsRequest(request) && request.method() === 'GET';
const friendsPost = request => {
  if (!friendsRequest(request) || request.method() !== 'POST') return undefined;
  return request.postDataJSON();
};
const pendingAgentRequest = request => {
  const body = friendsPost(request);
  return body?.action === 'card-received' && body.scope === 'pending';
};
const decisionRequest = (request, action, id) => {
  const body = friendsPost(request);
  return body?.action === action && (body.code ?? body.groupId ?? body.cardId) === id;
};

try {
  service = await openFriendsService({
    dataDir,
    clock: () => clock,
    staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    sendCode: async (email, code) => { codes.set(email, code); },
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const call = async (context, action, fields, bearer) => {
    const response = await context.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin, ...(bearer && { Authorization: 'Bearer ' + bearer }) },
      data: { ...fields, action },
    });
    assert.equal(response.status(), 200, 'Friends fixture action ' + action);
    return response.json();
  };
  const account = async (tag, name) => {
    const context = await browser.newContext({ viewport: { width: 1220, height: 880 } });
    const email = tag + '@example.test';
    const { challengeId } = await call(context, 'auth-start', { email });
    const signed = await call(context, 'auth-verify', { challengeId, code: codes.get(email), name });
    assert.equal(signed.auth.signedIn, true);
    assert.equal(signed.requestActors, true);
    return { context, code: signed.profile.code, email };
  };
  const [viewer, other, inviter, acceptPeer, declinePeer] = await Promise.all([
    account('requests-viewer', 'Inbox Viewer'),
    account('requests-other', 'Different Account'),
    account('requests-inviter', 'Group Inviter'),
    account('requests-accept', 'Accept This Friend'),
    account('requests-decline', 'Decline This Friend'),
  ]);
  const request = async (from, to) =>
    (await call(from.context, 'request', { code: to.code, version: 0, actorCode: from.code })).relationship;
  const snapshot = async context => {
    const response = await context.request.get(service.origin + '/api/friends');
    assert.equal(response.status(), 200);
    return response.json();
  };
  const relationship = (state, peer) => state.relationships.find(item => item.person.code === peer.code);
  const roomState = (state, room) => state.rooms.find(entry => entry.id === room.id)?.membership;

  const recoveryPeer = await account('requests-recovery', 'Readback Friend');
  const sharePath = '/friends#contact=' + recoveryPeer.code;
  const publicContext = await browser.newContext({ colorScheme: 'dark' });
  try {
    const publicPage = await publicContext.newPage();
    await publicPage.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('blocked clipboard'); } } });
    });
    let publicReads = 0;
    let gatewayDown = true;
    await publicPage.route('**/api/friends', route => {
      if (!snapshotRequest(route.request())) return route.continue();
      if (!gatewayDown) return route.continue();
      publicReads++;
      return route.fulfill({ status: 502, contentType: 'text/html', body: '<html>private gateway detail</html>',
        headers: { 'cf-ray': 'a6491311bee99f86-SIN' } });
    });
    await publicPage.goto(service.origin + sharePath);
    await expect(publicPage.getByTestId('friends-error')).toContainText('好友服务暂时不可用');
    assert.equal(publicReads, 2);
    await publicPage.getByTestId('friends-copy-diagnostic').click();
    const report = await publicPage.getByTestId('friends-diagnostic-text').inputValue();
    assert.match(report, /HTTP 502/);
    assert.match(report, /CF-Ray a6491311bee99f86-SIN/);
    assert.doesNotMatch(report, /private gateway detail|#contact=/);
    gatewayDown = false;
    await publicPage.getByTestId('friends-retry').click();
    const login = publicPage.getByTestId('friends-account-login');
    await expect(login).toBeVisible();
    await expect(login).toHaveCSS('background-color', 'rgb(38, 38, 55)');
    await expect(login.getByTestId('friends-account-email')).toHaveCSS('color', 'rgb(240, 239, 248)');
    assert.equal(new URL(publicPage.url()).hash, '#contact=' + recoveryPeer.code);
    const email = 'requests-bootstrap@example.test';
    await publicPage.getByTestId('friends-account-email').fill(email);
    await publicPage.getByTestId('friends-account-start').click();
    const code = publicPage.getByTestId('friends-account-code');
    await expect(code).toBeVisible();
    await code.fill(codes.get(email));
    await publicPage.getByTestId('friends-account-name').fill('Public Entry Friend');
    await publicPage.getByTestId('friends-account-verify').click();
    await expect(publicPage.getByTestId('friends-request')).toBeVisible();
    assert.equal(new URL(publicPage.url()).hash, '#contact=' + recoveryPeer.code);
  } finally {
    await publicContext.close();
  }

  const recoveryPage = await viewer.context.newPage();
  try {
    let lookups = 0;
    let sentRequests = 0;
    await recoveryPage.route('**/api/friends', async route => {
      const body = friendsPost(route.request());
      if (body?.action === 'lookup' && ++lookups === 1) {
        return route.fulfill({ status: 502, contentType: 'text/html', body: '<html>Bad Gateway</html>' });
      }
      if (body?.action === 'request' && body.code === recoveryPeer.code) {
        sentRequests++;
        const saved = await route.fetch();
        assert.equal(saved.status(), 200);
        return route.abort('failed');
      }
      return route.continue();
    });
    await recoveryPage.goto(service.origin + sharePath);
    await recoveryPage.getByTestId('friends-request').click();
    await expect(recoveryPage.getByTestId('friends-notice')).toContainText('已发送好友申请');
    const confirmed = relationship(await snapshot(viewer.context), recoveryPeer);
    assert.equal(confirmed.direction, 'outgoing');
    assert.equal(confirmed.state, 'pending');
    assert.equal(lookups, 2);
    assert.equal(sentRequests, 1);
  } finally {
    await recoveryPage.close();
  }
  const { link: invite } = await call(inviter.context, 'invite', { clientId: randomUUID(), actorCode: inviter.code });
  const staleInvitePage = await viewer.context.newPage();
  const viewerCookies = await viewer.context.cookies(service.origin);
  try {
    await staleInvitePage.goto(invite.url);
    await staleInvitePage.getByTestId('friends-share-continue').click();
    const join = staleInvitePage.getByTestId('friends-request');
    await expect(join).toBeVisible();
    // Model a cookie swap that just preceded delivery of the other tab's auth notification.
    await viewer.context.addCookies(await other.context.cookies(service.origin));
    const [reply] = await Promise.all([
      staleInvitePage.waitForResponse(response => friendsPost(response.request())?.action === 'join'),
      join.click(),
    ]);
    assert.equal(reply.request().postDataJSON().actorCode, viewer.code);
    assert.equal(reply.status(), 409);
    assert.equal((await reply.json()).error.code, 'friend_login_changed');
    assert.equal(relationship(await snapshot(other.context), inviter), undefined);
  } finally {
    await staleInvitePage.close();
    await viewer.context.addCookies(viewerCookies);
  }
  console.log('PASS gateway diagnostics, contact retry, lost friend receipt and stale invitation actor');

  for (const member of [viewer, other]) {
    const pending = await request(inviter, member);
    await call(member.context, 'respond', { code: inviter.code, actorCode: member.code, version: pending.version, decision: 'accept' });
  }
  const accept = await request(acceptPeer, viewer);
  const decline = await request(declinePeer, viewer);
  await request(viewer, other);
  const group = async title => (await call(inviter.context, 'group-create', {
    title, people: [viewer.code, other.code], clientId: randomUUID(),
  })).room;
  const joinGroup = await group('Join This Group');
  const declineGroup = await group('Decline This Group');
  const ownerContext = await browser.newContext();
  const ownerEmail = 'requests-agent-owner@example.test';
  const ownerDevice = randomBytes(32).toString('base64url');
  const { challengeId: ownerChallenge } = await call(ownerContext, 'auth-start', { email: ownerEmail }, ownerDevice);
  const nativeOwner = await call(ownerContext, 'auth-verify', {
    challengeId: ownerChallenge, code: codes.get(ownerEmail), name: 'Agent Card Owner',
  }, ownerDevice);
  assert.equal(nativeOwner.auth.signedIn, true);
  assert.ok(typeof nativeOwner.sessionToken === 'string' && nativeOwner.sessionToken.length > 0);
  const publish = async (name, recipient, shareDuration) => (await call(ownerContext, 'card-create', {
    clientId: randomUUID(), localAgentId: randomUUID(), name, description: 'An isolated addressed Agent invitation.',
    audience: 'email', recipient, ...(shareDuration && { shareDuration }),
  }, nativeOwner.sessionToken)).card;
  const acceptedAgent = await publish('Accept This Agent', viewer.email, '1d');
  const declinedAgent = await publish('Decline This Agent', viewer.email);
  const otherAgent = await publish('Only For The Other Account', other.email);
  const received = (account, fields = {}) => call(account.context, 'card-received', { actorCode: account.code, ...fields });
  const agentRow = (container, card) => container.getByTestId('received-agent-row')
    .and(container.locator(`[data-invitation-id="${card.id}"]`));

  const page = await viewer.context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.bringToFront();
  await page.goto(service.origin + '/app');
  await expect(page.getByTestId('web-workspace')).toBeVisible();
  const nav = page.getByTestId('web-nav-requests');
  const [pendingAgents] = await Promise.all([
    page.waitForResponse(response => pendingAgentRequest(response.request())),
    nav.click(),
  ]);
  assert.equal(pendingAgents.status(), 200);
  assert.deepEqual(pendingAgents.request().postDataJSON(), { action: 'card-received', actorCode: viewer.code, scope: 'pending' });
  const { invitations: initialAgents } = await pendingAgents.json();
  assert.deepEqual(initialAgents.map(item => item.id).sort(), [acceptedAgent.id, declinedAgent.id].sort());
  assert.ok(initialAgents.every(item => item.owner.code === nativeOwner.profile.code && item.status === 'pending' &&
    !item.url && !item.conversationId));
  await expect(page).toHaveURL(/\/app\?view=requests$/);
  await expect(nav).toHaveAttribute('aria-current', 'page');
  const inbox = page.getByTestId('web-requests');
  const agentInbox = inbox.getByTestId('web-agent-requests');
  const friendRow = peer => inbox.getByTestId('web-friend-request-' + peer.code);
  const groupRow = entry => inbox.getByTestId('web-group-invitation-' + entry.id);
  await expect(friendRow(acceptPeer)).toContainText('Accept This Friend');
  await expect(friendRow(declinePeer)).toContainText('Decline This Friend');
  await expect(friendRow(other)).toHaveCount(0);
  await expect(groupRow(joinGroup)).toContainText('Group Inviter');
  await expect(groupRow(declineGroup)).toContainText('Decline This Group');
  await expect(agentInbox.getByTestId('received-agent-row')).toHaveCount(2);
  await expect(agentRow(agentInbox, acceptedAgent)).toContainText('Accept This Agent');
  await expect(agentRow(agentInbox, declinedAgent)).toHaveAttribute('data-status', 'pending');
  await expect(agentRow(agentInbox, otherAgent)).toHaveCount(0);
  await expect(agentInbox.getByTestId('received-agent-open')).toHaveCount(0);

  // Keep the displayed account fixed until the stale action reaches Friends.
  const originalCookies = await viewer.context.cookies(service.origin);
  let releaseReads;
  const holdReads = new Promise(resolve => { releaseReads = resolve; });
  const stale = request => decisionRequest(request, 'group-answer', joinGroup.id);
  await page.route('**/api/**', async route => {
    if (stale(route.request())) return route.continue();
    await holdReads;
    if (snapshotRequest(route.request())) return route.continue();
    return route.abort();
  });
  try {
    await viewer.context.addCookies(await other.context.cookies(service.origin));
    assert.equal((await snapshot(viewer.context)).profile.code, other.code);
    const staleAgent = await viewer.context.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin },
      data: { action: 'card-received-answer', cardId: acceptedAgent.id, decision: 'accept', actorCode: viewer.code },
    });
    assert.equal(staleAgent.status(), 409);
    assert.equal((await staleAgent.json()).error.code, 'friend_login_changed');
    const [rejected] = await Promise.all([
      page.waitForResponse(response => stale(response.request())),
      groupRow(joinGroup).getByTestId('web-group-invitation-join').click(),
    ]);
    assert.deepEqual(rejected.request().postDataJSON(), {
      action: 'group-answer', groupId: joinGroup.id, decision: 'join', actorCode: viewer.code,
    });
    assert.equal(rejected.status(), 409);
    assert.equal((await rejected.json()).error.code, 'friend_login_changed');
    await expect(page.getByTestId('web-sign-in')).toBeVisible();
    await expect(friendRow(acceptPeer)).toHaveCount(0);
    assert.equal(roomState(await snapshot(other.context), joinGroup), 'invited');
  } finally {
    releaseReads();
    await page.unrouteAll({ behavior: 'wait' });
  }
  await expect(friendRow(viewer)).toContainText('Inbox Viewer');
  await expect(friendRow(acceptPeer)).toHaveCount(0);
  await expect(agentRow(agentInbox, otherAgent)).toContainText('Only For The Other Account');
  await expect(agentInbox.getByTestId('received-agent-row')).toHaveCount(1);
  await viewer.context.addCookies(originalCookies);
  await page.getByTestId('web-requests-refresh').click();
  await expect(friendRow(acceptPeer)).toBeVisible();
  await expect(agentRow(agentInbox, acceptedAgent)).toBeVisible();
  await expect(agentRow(agentInbox, otherAgent)).toHaveCount(0);
  assert.equal(roomState(await snapshot(viewer.context), joinGroup), 'invited');
  console.log('PASS stale account action rejected and the request list rebound to the current cookie');

  const decide = async (row, button, choice) => {
    const id = choice.code ?? choice.groupId;
    const control = row.getByTestId(button);
    const [response] = await Promise.all([
      page.waitForResponse(reply => decisionRequest(reply.request(), choice.action, id)),
      control.press('Enter'),
    ]);
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON(), { ...choice, actorCode: viewer.code });
    await expect(row).toHaveCount(0);
    await expect(inbox).toContainText(choice.decision === 'decline' ? '已拒绝请求。' : '已接受请求。');
    await expect.poll(() => page.evaluate(() => ({
      tag: document.activeElement?.tagName, text: document.activeElement?.textContent,
    }))).toEqual({ tag: 'H1', text: '请求' });
  };

  const delayedSnapshot = Promise.withResolvers();
  const holdSnapshot = async route => {
    if (snapshotRequest(route.request())) await delayedSnapshot.promise;
    await route.continue();
  };
  await page.route('**/api/friends', holdSnapshot);
  try {
    await decide(friendRow(acceptPeer), 'web-friend-request-accept',
      { action: 'respond', code: acceptPeer.code, version: accept.version, decision: 'accept' });
    await expect(friendRow(declinePeer).getByTestId('web-friend-request-decline')).toBeEnabled();
  } finally {
    delayedSnapshot.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
  await decide(friendRow(declinePeer), 'web-friend-request-decline',
    { action: 'respond', code: declinePeer.code, version: decline.version, decision: 'decline' });
  await decide(groupRow(joinGroup), 'web-group-invitation-join',
    { action: 'group-answer', groupId: joinGroup.id, decision: 'join' });
  await decide(groupRow(declineGroup), 'web-group-invitation-decline',
    { action: 'group-answer', groupId: declineGroup.id, decision: 'decline' });
  await expect(inbox.getByTestId('web-requests-empty')).toBeVisible();
  const saved = await snapshot(viewer.context);
  assert.equal(saved.profile.code, viewer.code);
  assert.equal(relationship(saved, acceptPeer).state, 'accepted');
  assert.equal(relationship(saved, declinePeer).state, 'declined');
  assert.equal(relationship(saved, other).direction, 'outgoing');
  assert.equal(roomState(saved, joinGroup), 'joined');
  assert.equal(roomState(saved, declineGroup), undefined);
  const untouched = await snapshot(other.context);
  assert.equal(relationship(untouched, viewer).state, 'pending');
  assert.equal(roomState(untouched, joinGroup), 'invited');
  assert.equal(roomState(untouched, declineGroup), 'invited');
  console.log('PASS friend and group accept/decline, keyboard focus, empty state, and authenticated readback');

  const decideAgent = async (card, decision, status, notice) => {
    const row = agentRow(agentInbox, card);
    const control = row.getByTestId('received-agent-' + decision);
    const label = decision === 'accept' ? '接受' : '拒绝';
    await expect(control).toHaveAccessibleName(`${label} ${card.name} 的 Agent 邀请`);
    await control.focus();
    await expect(control).toBeFocused();
    const [response] = await Promise.all([
      page.waitForResponse(reply => decisionRequest(reply.request(), 'card-received-answer', card.id)),
      control.press('Enter'),
    ]);
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON(), {
      action: 'card-received-answer', actorCode: viewer.code, cardId: card.id, decision,
    });
    const { invitation } = await response.json();
    assert.equal(invitation.id, card.id);
    assert.equal(invitation.status, status);
    assert.equal(Boolean(invitation.conversationId), decision === 'accept');
    await expect(row).toHaveCount(0);
    await expect(agentInbox).toContainText(notice);
    await expect.poll(() => page.evaluate(() => ({
      tag: document.activeElement?.tagName, text: document.activeElement?.textContent,
    }))).toEqual({ tag: 'H2', text: 'Agent 邀请' });
  };
  await decideAgent(acceptedAgent, 'accept', 'accepted', '已接受。可从联系人中的 Agent 邀请查看后续状态。');
  await decideAgent(declinedAgent, 'decline', 'declined', '已拒绝 Agent 邀请。');
  await expect(agentInbox).toContainText('没有待处理的 Agent 邀请。');
  await expect(agentInbox.getByTestId('received-agent-row')).toHaveCount(0);
  assert.deepEqual((await received(viewer, { scope: 'pending' })).invitations, []);
  const personalHistory = (await received(viewer)).invitations;
  assert.deepEqual(personalHistory.map(({ id, status }) => [id, status]).sort(), [
    [acceptedAgent.id, 'accepted'], [declinedAgent.id, 'declined'],
  ].sort());
  assert.deepEqual((await received(other, { scope: 'pending' })).invitations.map(({ id }) => id), [otherAgent.id]);

  await page.getByTestId('web-nav-contacts').click();
  const history = page.getByTestId('web-contacts').getByTestId('received-agent-invitations');
  const restoredAccepted = agentRow(history, acceptedAgent);
  const restoredDeclined = agentRow(history, declinedAgent);
  const granted = personalHistory.find(item => item.id === acceptedAgent.id);
  assert.ok(granted?.expiresAt && granted?.shareExpiresAt && granted.url && granted.conversationId);
  assert.ok(granted.expiresAt <= granted.shareExpiresAt);
  await expect(restoredAccepted).toHaveAttribute('data-status', 'accepted');
  await expect(restoredAccepted.getByTestId('received-agent-access-state')).toHaveText('访客聊天已开放');
  await expect(restoredAccepted.getByTestId('received-agent-access-expiry')).toHaveAttribute('datetime', new Date(Math.min(granted.shareExpiresAt, granted.expiresAt)).toISOString());
  await expect(restoredAccepted.getByTestId('received-agent-open')).toHaveAccessibleName('打开对话');
  await expect(history.getByTestId('received-agent-owner-code')).toContainText(nativeOwner.profile.code);
  await expect(restoredDeclined).toHaveAttribute('data-status', 'declined');
  await expect(restoredDeclined).toContainText('已拒绝');
  await expect(restoredDeclined.getByTestId('received-agent-open')).toHaveCount(0);
  await expect(agentRow(history, otherAgent)).toHaveCount(0);
  if (process.env.AGENTROOM_REQUESTS_CAPTURE === '1') {
    await history.screenshot({ path: join(evidence, 'agent-invitation-history.png'), animations: 'disabled' });
  }
  console.log('PASS addressed Agent invitations are actor-scoped, keyboard decisions remove pending rows, and Contacts retains the authorized history');

  await page.close();
  const legacy = await other.context.newPage();
  legacy.setDefaultTimeout(8000);
  await legacy.bringToFront();
  await legacy.route('**/api/friends', async route => {
    if (pendingAgentRequest(route.request())) return route.fulfill({
      status: 400, json: { error: { code: 'invalid_input', message: 'Old service does not support pending scope' } },
    });
    if (!snapshotRequest(route.request())) return route.continue();
    const response = await route.fetch();
    const state = await response.json();
    delete state.requestActors;
    return route.fulfill({ response, json: state });
  });
  const [unsupportedScope] = await Promise.all([
    legacy.waitForResponse(response => pendingAgentRequest(response.request())),
    legacy.goto(service.origin + '/app?view=requests'),
  ]);
  assert.equal(unsupportedScope.status(), 400);
  const oldInbox = legacy.getByTestId('web-requests');
  await expect(oldInbox.getByTestId('web-friend-request-' + viewer.code)).toContainText('在联系人中处理');
  await expect(oldInbox.getByTestId('web-group-invitation-' + joinGroup.id)).toContainText('打开邀请');
  for (const button of ['web-friend-request-accept', 'web-friend-request-decline', 'web-group-invitation-join', 'web-group-invitation-decline']) {
    await expect(oldInbox.getByTestId(button)).toHaveCount(0);
  }
  await expect(oldInbox).toContainText('在联系人中查看');
  await expect(oldInbox.getByTestId('received-agent-row')).toHaveCount(0);
  await legacy.getByTestId('web-nav-contacts').click();
  const legacyHistory = legacy.getByTestId('web-contacts').getByTestId('received-agent-invitations');
  await expect(agentRow(legacyHistory, otherAgent)).toHaveAttribute('data-status', 'pending');
  await expect(legacyHistory.getByTestId('received-agent-row')).toHaveCount(1);
  assert.deepEqual(errors, []);
  console.log('PASS older capability and pending-scope fallback keeps Agent invitations accessible through Contacts');

  // A fake Mac worker uses the real relay, so the browser sees only its owner-scoped projection.
  clock += 61_000;
  const previewOwner = await browser.newContext();
  const bootstrap = randomBytes(32).toString('base64url');
  const challenge = await call(previewOwner, 'auth-start', { email: viewer.email }, bootstrap);
  const { sessionToken } = await call(previewOwner, 'auth-verify', { challengeId: challenge.challengeId, code: codes.get(viewer.email) }, bootstrap);
  const sources = { ready: randomUUID(), offline: randomUUID(), unsupported: randomUUID() };
  const claim = randomBytes(32).toString('base64url');
  const agentId = 'agent_approval_fixture';
  const threadId = 'thread_exact_approval_fixture';
  const work = (name, sourceId, fields = {}) => call(previewOwner, `owned-workspace-${name}`, {
    ...fields, actorCode: viewer.code, sourceId,
  }, sessionToken);
  const tick = (sourceId, approvalPreview = undefined) => work('claim', sourceId, { epoch: 1, claim, approvalPreview });
  for (const [name, id] of Object.entries(sources)) {
    await call(previewOwner, 'mobile-source-publish', { sourceId: id, sourceOrigin: `https://${name}.example.test`,
      sourceName: name, agents: [{ id: agentId, name: 'Fixture Agent', description: '', status: 'ready' }] }, sessionToken);
  }
  await tick(sources.offline, true);
  clock += 31_000;
  await tick(sources.ready, true);
  await tick(sources.unsupported);
  const summaryPage = await viewer.context.newPage();
  const routed = [];
  await summaryPage.bringToFront();
  await summaryPage.route('**/api/friends', async route => {
    const input = friendsPost(route.request());
    if (input?.action !== 'owned-workspace-submit' || input.sourceId !== sources.ready) return route.continue();
    routed.push(input);
    const response = await route.fetch();
    if (response.status() === 404) return route.fulfill({ response });
    assert.equal(response.status(), 200);
    const { requestId } = await response.json();
    const { request } = await tick(sources.ready, true);
    assert.equal(request.id, requestId);
    const result = input.operation === 'approval-preview' ? { approvals: [
      { id: 'dec_original', category: 'provider', originalAppOnly: true, threadId, agentId, preview: 'private fixture path' },
      { id: 'dec_tool', category: 'tool', originalAppOnly: false, threadId, agentId, createdAt: '2026-01-04T00:00:00.000Z' },
    ] } : input.operation === 'read' && input.threadId === threadId
      ? { thread: { id: threadId, agentId, title: 'Exact authorized conversation', messages: [] } } : { unavailable: true };
    await work('finish', sources.ready, { epoch: 1, claim, requestId, result });
    return route.fulfill({ response });
  });
  await summaryPage.goto(service.origin + '/app?view=requests');
  const sourceSummaries = summaryPage.getByTestId('web-owned-approval-preview');
  const sourceSummary = sourceId => sourceSummaries.getByTestId('web-owned-approval-source')
    .and(sourceSummaries.locator(`[data-source-id="${sourceId}"]`));
  await expect(sourceSummary(sources.offline)).toContainText('来源离线');
  await expect(sourceSummary(sources.unsupported)).toContainText('未启用审批预览');
  const pendingApproval = id => sourceSummary(sources.ready).getByTestId('web-owned-approval-row')
    .and(sourceSummaries.locator(`[data-approval-id="${id}"]`));
  await expect(pendingApproval('dec_original')).toContainText('在原应用处理');
  await expect(pendingApproval('dec_original').getByTestId('web-owned-approval-open')).toHaveCount(0);
  await expect(sourceSummaries).not.toContainText('private fixture path');
  const open = pendingApproval('dec_tool').getByTestId('web-owned-approval-open');
  await expect(open).toHaveAccessibleName('查看原会话');
  await expect(open).toHaveAttribute('href', `/app?workspace=${sources.ready}.${agentId}&thread=${threadId}`);
  await summaryPage.setViewportSize({ width: 430, height: 780 });
  await expect(open).toBeVisible();
  assert.ok((await open.boundingBox())?.height >= 44);
  if (process.env.AGENTROOM_REQUESTS_CAPTURE === '1') {
    await sourceSummaries.screenshot({ path: join(evidence, 'owned-approval-preview-430.png'), animations: 'disabled' });
  }
  await open.press('Enter');
  await expect(summaryPage.getByTestId('web-owned-workspace-chat')).toHaveAttribute('data-thread-id', threadId);
  assert.deepEqual(routed.slice(0, 2).map(({ operation, threadId, agentId }) => ({ operation, threadId, agentId })), [
    { operation: 'approval-preview', threadId: undefined, agentId: undefined },
    { operation: 'read', threadId, agentId },
  ]);
  await summaryPage.goto(`${service.origin}/app?workspace=${sources.ready}.${agentId}&thread=thread_rejected`);
  await expect(summaryPage.getByTestId('web-owned-workspace-chat')).toContainText('来源 Mac 未执行此操作。');
  assert.ok(routed.some(input => input.operation === 'read' && input.threadId === 'thread_rejected'));
  assert.ok(!routed.some(input => input.operation === 'open'));
  await call(viewer.context, 'owned-agent-source-remove', { actorCode: viewer.code, sourceId: sources.ready });
  await summaryPage.goto(service.origin + '/app?view=requests');
  await expect(sourceSummary(sources.unsupported)).toContainText('未启用审批预览');
  await expect(sourceSummary(sources.ready)).toHaveCount(0);
  await summaryPage.goto(`${service.origin}/app?workspace=${sources.ready}.${agentId}&thread=${threadId}`);
  await expect(summaryPage.getByTestId('web-owned-workspace-chat')).toContainText('这个工作区或 Agent 当前不可用');
  console.log('PASS Web approval summaries use the owned relay, hide sensitive fields, and open the exact authorized thread');

  clock = granted.shareExpiresAt + 1;
  const afterExpiry = await account('requests-viewer', 'Inbox Viewer');
  assert.equal(afterExpiry.code, viewer.code);
  const expiredPage = await afterExpiry.context.newPage();
  await expiredPage.goto(service.origin + '/app?view=contacts');
  const expired = agentRow(expiredPage.getByTestId('received-agent-invitations'), acceptedAgent);
  await expect(expired).toHaveAttribute('data-status', 'expired');
  await expect(expired.getByTestId('received-agent-access-state')).toHaveText('分享已到期');
  await expect(expired.getByTestId('received-agent-open')).toHaveCount(0);
  await expect(expired.getByTestId('received-agent-access-expiry')).toHaveCount(0);
  const access = expired.getByTestId('received-agent-access');
  await expect(access).toHaveAccessibleName('查看访问权限');
  await expect(access).toHaveAttribute('href', '/friends#received=' + granted.conversationId);
  assert.equal((await received(afterExpiry)).invitations.find(item => item.id === acceptedAgent.id)?.conversationId, granted.conversationId);
  await access.click();
  const originalChat = expiredPage.getByTestId('received-agent-resume');
  await expect(originalChat).toHaveAttribute('data-conversation-id', granted.conversationId);
  await expect(originalChat.getByTestId('agent-share-name')).toContainText(acceptedAgent.name);
  await expect(originalChat.getByTestId('received-agent-resume-access')).toContainText('分享已到期');
  await expect(originalChat.getByTestId('agent-share-message-input')).toHaveCount(0);
  await expect(originalChat.getByTestId('received-agent-resume-empty')).toHaveText('暂无历史消息');
  await expiredPage.screenshot({ path: join(evidence, 'expired-agent-access.png') });
  console.log('PASS a received Agent card identifies its exact owner and expiry, then routes expired access to its original conversation');

  const authSwitcher = await afterExpiry.context.newPage();
  await authSwitcher.goto(service.origin + '/app?view=settings');
  const authReaders = [];
  for (const [path, pageID] of [['/app', 'web-conversations'], ['/app?view=contacts', 'web-contacts'], ['/app?view=requests', 'web-requests']]) {
    const reader = await afterExpiry.context.newPage();
    await reader.addInitScript(() => Object.defineProperty(document, 'hidden', { get: () => false }));
    await reader.goto(service.origin + path);
    await expect(reader.getByTestId('web-account-profile-link')).toContainText('Inbox Viewer');
    await expect(reader.getByTestId(pageID)).toBeVisible();
    authReaders.push(reader);
  }
  const releaseLogout = Promise.withResolvers();
  let logoutHeld = false;
  await authReaders[0].evaluate(() => {
    const legacy = new BroadcastChannel('agentroom-friends-browser-auth-v1');
    legacy.addEventListener('message', event => {
      if (event.data === 'changing') document.body.dataset.legacyAuthStarted = 'received';
      if (event.data === 'changed') document.body.dataset.legacyAuthCompleted = 'received';
    });
  });
  await authSwitcher.route('**/api/friends', async route => {
    if (friendsPost(route.request())?.action !== 'auth-logout') return route.continue();
    logoutHeld = true;
    await releaseLogout.promise;
    await route.continue();
  });
  const logout = authSwitcher.getByTestId('friends-account-logout');
  try {
    await logout.click();
    await expect.poll(() => logoutHeld).toBe(true);
    for (const reader of authReaders) {
      await expect(reader.getByTestId('web-sign-in')).toBeVisible();
      await expect(reader.getByTestId('web-workspace')).toHaveCount(0);
    }
    assert.equal((await snapshot(afterExpiry.context)).profile.code, afterExpiry.code);
  } finally {
    releaseLogout.resolve();
  }
  await expect(logout).toHaveCount(0);
  const signIn = authSwitcher.getByTestId('friends-account-login');
  await expect(signIn).toBeVisible();
  await signIn.getByTestId('friends-account-email').fill(other.email);
  await signIn.getByTestId('friends-account-start').click();
  await expect(signIn.getByTestId('friends-account-code')).toBeVisible();
  const sentCode = codes.get(other.email);
  assert.match(sentCode, /^\d{6}$/);
  const incorrectCode = sentCode === '000000' ? '111111' : '000000';
  await signIn.getByTestId('friends-account-code').fill(incorrectCode);
  await signIn.getByTestId('friends-account-verify').click();
  await expect(signIn.getByTestId('friends-account-error')).toBeVisible();
  await expect(signIn.getByTestId('friends-account-code')).toHaveValue(incorrectCode);
  await expect.poll(() => authReaders[0].evaluate(() =>
    [document.body.dataset.legacyAuthStarted, document.body.dataset.legacyAuthCompleted])).toEqual(['received', 'received']);
  await signIn.getByTestId('friends-account-code').fill(sentCode);
  await signIn.getByTestId('friends-account-verify').click();
  for (const reader of authReaders) {
    await expect(reader.getByTestId('web-account-profile-link')).toContainText('Different Account');
  }
  assert.equal((await snapshot(afterExpiry.context)).profile.code, other.code);
  assert.equal((await snapshot(viewer.context)).profile.code, viewer.code);
  console.log('PASS whole-workspace account switch masks every peer, notifies legacy tabs, and keeps the initiating challenge after an incorrect code');

  // A returning document can miss the first cross-tab signal while the browser keeps its DOM.
  const returning = authReaders[0];
  const checkRestoredMask = async sendSignal => {
    const allowSnapshot = Promise.withResolvers();
    let heldSnapshot = false;
    const holdSnapshot = async route => {
      if (!snapshotRequest(route.request())) return route.continue();
      const response = await route.fetch();
      assert.ok(response.ok());
      heldSnapshot = true;
      await allowSnapshot.promise;
      await route.fulfill({ response }).catch(() => {});
    };
    await returning.route('**/api/friends', holdSnapshot);
    try {
      await sendSignal();
      await expect.poll(() => heldSnapshot).toBe(true);
      await expect(returning.getByTestId('web-workspace')).toHaveCount(0);
    } finally {
      allowSnapshot.resolve();
      await returning.unroute('**/api/friends', holdSnapshot);
    }
    await expect(returning.getByTestId('web-account-profile-link')).toContainText('Different Account');
  };
  await checkRestoredMask(() => authSwitcher.evaluate(() => {
    const sender = new BroadcastChannel('agentroom-friends-browser-auth-v2');
    sender.postMessage({ phase: 'settled', id: crypto.randomUUID() });
    sender.close();
  }));
  await checkRestoredMask(() => returning.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))));
  console.log('PASS an unseen settle and a persisted-page restore mask private state until a fresh authoritative read');
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
