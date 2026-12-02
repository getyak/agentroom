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
const dataDir = await mkdtemp(join(evidence, 'friends-reads-'));
const codes = new Map();
const errors = [];
let service, browser;
let clock = Date.now();

function actionBody(request) {
  if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/api/friends') return undefined;
  return request.postDataJSON();
}

const paint = page => page.evaluate(() => new Promise(resolve => {
  requestAnimationFrame(() => requestAnimationFrame(resolve));
}));

function scrollState(row, toTop = false) {
  return row.evaluate((element, toTop) => {
    for (let viewport = element.parentElement; viewport; viewport = viewport.parentElement) {
      const scrollable = ['auto', 'scroll', 'overlay'].includes(getComputedStyle(viewport).overflowY);
      if (!scrollable || viewport.scrollHeight - viewport.clientHeight < 10) continue;
      if (toTop) viewport.scrollTop = 0;
      return { top: viewport.scrollTop, extent: viewport.scrollHeight - viewport.clientHeight };
    }
    throw new Error('The seeded history must overflow its actual scroll viewport');
  }, toTop);
}

try {
  service = await openFriendsService({
    dataDir,
    staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    clock: () => clock,
    sendCode: async (email, code) => { codes.set(email, code); },
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const act = async (context, action, fields) => {
    const response = await context.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin },
      data: { ...fields, action },
    });
    assert.equal(response.status(), 200, 'Friends fixture action ' + action);
    return response.json();
  };
  const signIn = async (email, name) => {
    const context = await browser.newContext({ viewport: { width: 1180, height: 680 } });
    const { challengeId } = await act(context, 'auth-start', { email });
    const { profile, auth, readPositions } = await act(context, 'auth-verify', { challengeId, code: codes.get(email), name });
    assert.equal(auth.signedIn, true);
    assert.equal(readPositions, true);
    return { context, code: profile.code };
  };
  const ownerEmail = 'friends-read-owner@example.test';
  const owner = await signIn(ownerEmail, 'Read Owner');
  clock += 61_000;
  const reader = await signIn(ownerEmail, 'Read Owner');
  const peer = await signIn('friends-read-peer@example.test', 'Read Peer');
  assert.equal(reader.code, owner.code);
  const session = async account => (await account.context.cookies(service.origin)).find(cookie => cookie.name === 'agentroom_account')?.value;
  const [ownerSession, readerSession] = await Promise.all([session(owner), session(reader)]);
  assert.ok(ownerSession && readerSession && ownerSession !== readerSession, 'Readback uses a separate verified session');
  const pending = await act(peer.context, 'request', { code: owner.code, version: 0 });
  await act(owner.context, 'respond', { code: peer.code, version: pending.relationship.version, decision: 'accept' });

  const sendDM = async text => (await act(peer.context, 'send', { code: owner.code, clientId: randomUUID(), text })).message;
  const history = [];
  for (let index = 0; index < 16; index++) {
    clock += 1000;
    history.push(await sendDM(`History message ${index + 1}\nFirst line of older context\nSecond line of older context\nThird line of older context`));
  }
  const initial = await sendDM('The latest message at chat open has a wide first line.\nEnd');
  const { room } = await act(peer.context, 'group-create', { title: 'Read position group', people: [owner.code], clientId: randomUUID() });
  await act(owner.context, 'group-answer', { groupId: room.id, decision: 'join' });
  const { message: groupMessage } = await act(peer.context, 'group-send', {
    groupId: room.id, text: 'A visible joined group message', clientId: randomUUID(),
  });
  const read = async fields => (await act(reader.context, 'read-position', { actorCode: reader.code, ...fields })).messageId;
  assert.equal(await read({ code: peer.code }), null);
  assert.equal(await read({ groupId: room.id }), null);

  const page = await owner.context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    // Keep background fallback polls from masking a missing live update.
    const deferPolling = schedule => (callback, delay, ...args) =>
      schedule(callback, delay >= 5000 ? 60_000 : delay, ...args);
    window.setTimeout = deferPolling(window.setTimeout.bind(window));
    window.setInterval = deferPolling(window.setInterval.bind(window));
  });
  const pendingWatches = new Map();
  const writes = [];
  page.on('request', request => {
    const body = actionBody(request);
    if (body?.action === 'watch') pendingWatches.set(request, body.revision);
    if (body?.action === 'read-position' && body.messageId) writes.push(body);
  });
  for (const event of ['requestfinished', 'requestfailed']) page.on(event, request => pendingWatches.delete(request));

  const messageRow = (testId, id) => page.getByTestId(testId).and(page.locator(`[data-friend-message-id="${id}"]`));
  const dmRow = id => messageRow('friends-message', id);
  await page.goto(service.origin + '/app');
  await page.bringToFront();
  await expect.poll(() => page.evaluate(() => !document.hidden && document.hasFocus())).toBe(true);
  await page.getByTestId('web-friend-conversation').filter({ hasText: 'Read Peer' }).click();
  await expect(page.getByTestId('friends-chat')).toBeVisible();
  await dmRow(initial.id).scrollIntoViewIfNeeded();
  await expect(dmRow(initial.id)).toBeInViewport();
  await expect.poll(() => read({ code: peer.code }), { message: 'Visible DM must advance the shared read position' }).toBe(initial.id);
  assert.ok(writes.some(body => body.actorCode === owner.code && body.code === peer.code && body.messageId === initial.id));
  console.log('PASS visible DM read position is visible to a separate session for the same account');

  const top = await scrollState(dmRow(history[0].id), true);
  await paint(page);
  assert.equal(top.top, 0);
  await expect(dmRow(initial.id)).not.toBeInViewport();
  const snapshot = await reader.context.request.get(service.origin + '/api/friends');
  assert.equal(snapshot.status(), 200);
  const { revision } = await snapshot.json();
  await expect.poll(() => [...pendingWatches.values()].includes(revision), { message: 'Friends watch must be armed before the peer sends' }).toBe(true);
  const refreshed = page.waitForResponse(response => {
    const body = actionBody(response.request());
    return response.ok() && body?.action === 'watch' && body.revision === revision;
  });
  const added = await sendDM('A peer message arriving while the viewer reads history');
  assert.equal((await (await refreshed).json()).revision, revision + 1);
  const addedRow = dmRow(added.id);
  await addedRow.waitFor({ state: 'attached' });
  await paint(page);
  await expect(addedRow).not.toBeInViewport();
  assert.equal((await scrollState(dmRow(history[0].id))).top, top.top);
  assert.equal(await read({ code: peer.code }), initial.id);
  assert.equal(writes.some(body => body.messageId === added.id), false);

  await addedRow.scrollIntoViewIfNeeded();
  await expect(addedRow).toBeInViewport();
  await expect.poll(() => read({ code: peer.code })).toBe(added.id);
  assert.ok(writes.some(body => body.actorCode === owner.code && body.code === peer.code && body.messageId === added.id));
  console.log('PASS watch delivers while scrolled up without marking or moving the viewport, then the actual row advances the cursor');

  await scrollState(dmRow(history[0].id), true);
  await paint(page);
  const otherDevice = (await act(reader.context, 'send', {
    code: peer.code, text: 'Sent from a second session for the same account', clientId: randomUUID(),
  })).message;
  const otherDeviceRow = dmRow(otherDevice.id);
  await otherDeviceRow.waitFor({ state: 'attached' });
  await paint(page);
  await expect(otherDeviceRow).not.toBeInViewport();
  assert.equal((await scrollState(dmRow(history[0].id))).top, 0);
  assert.equal(await read({ code: peer.code }), added.id);

  await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    dialog.id = 'read-position-test-dialog';
    dialog.textContent = 'A modal covering the timeline';
    document.body.append(dialog);
    dialog.showModal();
  });
  await otherDeviceRow.scrollIntoViewIfNeeded();
  await paint(page);
  assert.equal(await read({ code: peer.code }), added.id);
  await page.evaluate(() => document.querySelector('#read-position-test-dialog').close());
  await expect.poll(() => read({ code: peer.code })).toBe(otherDevice.id);
  console.log('PASS another session does not pull the viewport, and closing a modal triggers the visibility check');

  const groupRow = page.getByTestId('web-group-conversation').filter({ hasText: 'Read position group' });
  await expect(groupRow).toHaveAttribute('data-group-id', room.id);
  await groupRow.click();
  await expect(page.getByTestId('friends-group-chat')).toBeVisible();
  const visibleGroupMessage = messageRow('friends-group-message', groupMessage.id);
  await visibleGroupMessage.scrollIntoViewIfNeeded();
  await expect(visibleGroupMessage).toBeInViewport();
  await expect.poll(() => read({ groupId: room.id })).toBe(groupMessage.id);
  assert.ok(writes.some(body => body.actorCode === owner.code && body.groupId === room.id &&
    body.messageId === groupMessage.id && body.code === undefined));
  assert.equal(await read({ code: peer.code }), otherDevice.id);
  assert.deepEqual(errors, []);
  console.log('PASS joined group marks its own visible message without changing the DM cursor');
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
