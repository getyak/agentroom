import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
let service, browser;

const friendsRequest = request => new URL(request.url()).pathname === '/api/friends';
const snapshotRequest = request => friendsRequest(request) && request.method() === 'GET';
const decisionRequest = (request, action, id) => {
  if (!friendsRequest(request) || request.method() !== 'POST') return false;
  const body = request.postDataJSON();
  return body?.action === action && (body.code ?? body.groupId) === id;
};

try {
  service = await openFriendsService({
    dataDir,
    staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    sendCode: async (email, code) => { codes.set(email, code); },
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const call = async (context, action, fields) => {
    const response = await context.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin },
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
    return { context, code: signed.profile.code };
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

  const page = await viewer.context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(service.origin + '/app');
  await expect(page.getByTestId('web-workspace')).toBeVisible();
  const nav = page.getByTestId('web-nav-requests');
  await nav.click();
  await expect(page).toHaveURL(/\/app\?view=requests$/);
  await expect(nav).toHaveAttribute('aria-current', 'page');
  const inbox = page.getByTestId('web-requests');
  const friendRow = peer => inbox.getByTestId('web-friend-request-' + peer.code);
  const groupRow = entry => inbox.getByTestId('web-group-invitation-' + entry.id);
  await expect(friendRow(acceptPeer)).toContainText('Accept This Friend');
  await expect(friendRow(declinePeer)).toContainText('Decline This Friend');
  await expect(friendRow(other)).toHaveCount(0);
  await expect(groupRow(joinGroup)).toContainText('Group Inviter');
  await expect(groupRow(declineGroup)).toContainText('Decline This Group');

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
  await viewer.context.addCookies(originalCookies);
  await page.getByTestId('web-requests-refresh').click();
  await expect(friendRow(acceptPeer)).toBeVisible();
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

  await decide(friendRow(acceptPeer), 'web-friend-request-accept',
    { action: 'respond', code: acceptPeer.code, version: accept.version, decision: 'accept' });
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

  await page.close();
  const legacy = await other.context.newPage();
  await legacy.route('**/api/friends', async route => {
    if (!snapshotRequest(route.request())) return route.continue();
    const response = await route.fetch();
    const state = await response.json();
    delete state.requestActors;
    return route.fulfill({ response, json: state });
  });
  await legacy.goto(service.origin + '/app?view=requests');
  const oldInbox = legacy.getByTestId('web-requests');
  await expect(oldInbox.getByTestId('web-friend-request-' + viewer.code)).toContainText('在联系人中处理');
  await expect(oldInbox.getByTestId('web-group-invitation-' + joinGroup.id)).toContainText('打开邀请');
  for (const button of ['web-friend-request-accept', 'web-friend-request-decline', 'web-group-invitation-join', 'web-group-invitation-decline']) {
    await expect(oldInbox.getByTestId(button)).toHaveCount(0);
  }
  assert.deepEqual(errors, []);
  console.log('PASS older capability fallback displays handoff links instead of mutation buttons');
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
