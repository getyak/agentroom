import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
const startService = directory => openFriendsService({
  dataDir: directory,
  staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
  clock: () => clock,
  sendCode: async (email, code) => { codes.set(email, code); },
});
const startBrowser = () => chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
const restartFixture = async name => {
  await browser.close();
  await service.close();
  const directory = join(dataDir, name);
  service = await startService(directory);
  browser = await startBrowser();
  return directory;
};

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
  service = await startService(dataDir);
  browser = await startBrowser();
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
  await act(owner.context, 'profile-agent-visibility', { agentId: 'a'.repeat(64), name: 'My planning Agent', visible: true });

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

  const inboxPage = async ({ context }) => {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      // Keep background fallback polls from masking a missing live update.
      const deferPolling = schedule => (callback, delay, ...args) =>
        schedule(callback, delay >= 5000 ? 60_000 : delay, ...args);
      window.setTimeout = deferPolling(window.setTimeout.bind(window));
      window.setInterval = deferPolling(window.setInterval.bind(window));
    });
    return page;
  };
  const readerPage = await inboxPage(reader);
  const page = await inboxPage(owner);
  const focus = async page => {
    await page.bringToFront();
    await expect.poll(() => page.evaluate(() => !document.hidden && document.hasFocus())).toBe(true);
  };
  const direct = page => page.getByTestId('web-friend-conversation').and(page.locator(`[href="/app?person=${peer.code}"]`));
  const group = page => page.getByTestId('web-group-conversation').and(page.locator(`[data-group-id="${room.id}"]`));
  const unread = async (row, name, expected) => {
    await expect(row).toBeVisible();
    const dot = row.getByTestId('web-friends-unread');
    if (expected) {
      await expect(dot).toBeVisible();
      await expect(dot).toHaveAttribute('aria-hidden', 'true');
      await expect(row).toHaveAccessibleName(name + '，未读消息');
    } else {
      await expect(dot).toHaveCount(0);
      await expect(row).not.toHaveAttribute('aria-label', /未读消息/);
    }
  };
  const directUnread = (page, expected) => unread(direct(page), 'Read Peer', expected);
  const groupUnread = (page, expected) => unread(group(page), 'Read position group', expected);
  const assertBareInbox = async page => {
    await expect(page).toHaveURL(service.origin + '/app');
    await expect(page.getByTestId('friends-chat')).toHaveCount(0);
    await expect(page.getByTestId('friends-group-chat')).toHaveCount(0);
  };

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
  await readerPage.goto(service.origin + '/app');
  await page.goto(service.origin + '/app');
  for (const inbox of [page, readerPage]) {
    await assertBareInbox(inbox);
    await directUnread(inbox, true);
    await groupUnread(inbox, true);
  }
  assert.equal(await read({ code: peer.code }), null);
  assert.equal(await read({ groupId: room.id }), null);
  console.log('PASS exact direct and group inbox rows show accessible unread dots before either session opens a chat');

  const rowOptions = (target, anchor) => target.getByTestId('web-conversation-row').filter({ has: anchor });
  const organize = async (target, anchor, field) => {
    const row = rowOptions(target, anchor);
    await row.getByTestId('web-chat-organization-menu').click();
    await row.getByTestId(`web-chat-organization-${field}`).click();
  };
  await focus(page);
  await organize(page, direct(page), 'muted');
  await organize(page, group(page), 'muted');
  await focus(readerPage);
  for (const chat of [direct(readerPage), group(readerPage)]) {
    await expect(chat.getByTestId('web-chat-muted')).toBeVisible();
    await expect(chat.getByTestId('web-friends-unread')).toBeVisible();
    await expect(chat).toHaveAccessibleName(/未读消息，已静音$/);
  }
  await readerPage.setViewportSize({ width: 390, height: 844 });
  await readerPage.screenshot({ path: join(evidence, 'muted-inbox-390.png') });
  await readerPage.setViewportSize({ width: 1180, height: 680 });
  await organize(readerPage, direct(readerPage), 'muted');
  await organize(readerPage, group(readerPage), 'muted');
  await focus(page);
  await expect(page.getByTestId('web-chat-muted')).toHaveCount(0);
  await directUnread(page, true);
  await groupUnread(page, true);
  console.log('PASS two signed-in browser sessions sync chat mute and unmute while preserving unread state');

  await focus(page);
  await organize(page, direct(page), 'pinned');
  await expect(page.getByTestId('web-chat-pinned-section').getByTestId('web-friend-conversation')).toBeVisible();
  await expect(rowOptions(page, direct(page)).getByTestId('web-chat-pinned')).toBeVisible();
  await organize(page, group(page), 'archived');
  await expect(group(page)).toHaveCount(0);
  await focus(readerPage);
  await expect(rowOptions(readerPage, direct(readerPage)).getByTestId('web-chat-pinned')).toBeVisible();
  await expect(group(readerPage)).toHaveCount(0);
  await readerPage.getByTestId('web-chat-archive').click();
  await groupUnread(readerPage, true);
  await readerPage.setViewportSize({ width: 390, height: 844 });
  await readerPage.screenshot({ path: join(evidence, 'archived-group-390.png') });
  await readerPage.setViewportSize({ width: 1180, height: 680 });
  await organize(readerPage, group(readerPage), 'archived');
  await expect(group(readerPage)).toHaveCount(0);
  await readerPage.getByTestId('web-chat-archive').click();
  await groupUnread(readerPage, true);
  await focus(page);
  await groupUnread(page, true);
  console.log('PASS separate same-account browser sessions sync pin, archive and restore while preserving unread state');

  const peerEmail = 'friends-read-peer@example.test';
  let nativePeerToken = randomBytes(32).toString('base64url');
  const native = async (token, action, fields) => {
    const response = await fetch(service.origin + '/api/friends', { method: 'POST', headers: {
      Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Origin: service.origin,
    }, body: JSON.stringify({ action, ...fields }) });
    assert.equal(response.status, 200, action);
    return response.json();
  };
  const nativePeer = (action, fields) => native(nativePeerToken, action, fields);
  clock += 61_000;
  const startPeer = await nativePeer('auth-start', { email: peerEmail });
  const verifiedPeer = await nativePeer('auth-verify', { challengeId: startPeer.challengeId, code: codes.get(peerEmail) });
  assert.equal(verifiedPeer.profile.code, peer.code);
  nativePeerToken = verifiedPeer.sessionToken;
  const { card } = await nativePeer('card-create', { clientId: randomUUID(), localAgentId: 'fixture-agent',
    name: 'Shared research Agent', audience: 'friend', recipient: owner.code });
  const { invitation } = await act(owner.context, 'card-received-answer', { actorCode: owner.code, cardId: card.id, decision: 'accept' });
  let nativeOwnerToken = randomBytes(32).toString('base64url');
  const nativeOwner = (action, fields) => native(nativeOwnerToken, action, fields);
  const startOwner = await nativeOwner('auth-start', { email: ownerEmail });
  const verifiedOwner = await nativeOwner('auth-verify', { challengeId: startOwner.challengeId, code: codes.get(ownerEmail) });
  assert.equal(verifiedOwner.profile.code, owner.code);
  nativeOwnerToken = verifiedOwner.sessionToken;
  const { card: directShare } = await nativeOwner('card-create', { clientId: randomUUID(), localAgentId: 'fixture-direct-agent',
    name: 'My Agent shared directly', audience: 'friend', recipient: peer.code });
  await nativeOwner('card-create', { clientId: randomUUID(), localAgentId: 'fixture-public-agent',
    name: 'My Agent with a public link', audience: 'public' });
  const shared = tab => tab.getByTestId('web-shared-conversation');
  await expect(shared(page)).toContainText('Read Peer');
  await organize(page, shared(page), 'archived');
  await expect(shared(page)).toHaveCount(0);
  const archivedTab = await inboxPage(reader);
  await archivedTab.goto(service.origin + '/app');
  await focus(archivedTab);
  await archivedTab.getByTestId('web-chat-archive').click();
  await expect(shared(archivedTab)).toHaveAttribute('href', invitation.url);
  const reopening = archivedTab.waitForResponse(response => response.ok() && actionBody(response.request())?.action === 'card-open');
  await shared(archivedTab).click();
  assert.equal((await (await reopening).json()).conversation.id, invitation.conversationId);
  await expect(archivedTab.getByTestId('agent-share-conversation')).toBeVisible();
  await archivedTab.close();
  await focus(page);
  await assertBareInbox(page);
  console.log('PASS an archived received Agent reopens the original authorized conversation in a second browser session');

  await focus(page);
  await direct(page).click();
  await expect(page.getByTestId('friends-chat')).toBeVisible();
  await dmRow(initial.id).scrollIntoViewIfNeeded();
  await expect(dmRow(initial.id)).toBeInViewport();
  await expect.poll(() => read({ code: peer.code }), { message: 'Visible DM must advance the shared read position' }).toBe(initial.id);
  assert.ok(writes.some(body => body.actorCode === owner.code && body.code === peer.code && body.messageId === initial.id));
  await directUnread(page, false);
  await groupUnread(page, true);
  await focus(readerPage);
  await assertBareInbox(readerPage);
  await directUnread(readerPage, false);
  await groupUnread(readerPage, true);
  console.log('PASS visible DM clears its exact row in both verified sessions while the group stays unread');

  await focus(page);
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
  await directUnread(page, true);
  await groupUnread(page, true);
  const stale = await act(reader.context, 'read-position', {
    actorCode: reader.code, code: peer.code, messageId: history[0].id,
  });
  assert.equal(stale.messageId, initial.id);
  await directUnread(page, true);
  await focus(readerPage);
  await assertBareInbox(readerPage);
  await directUnread(readerPage, true);
  await groupUnread(readerPage, true);
  await focus(page);
  await expect(addedRow).not.toBeInViewport();
  assert.equal(await read({ code: peer.code }), initial.id);

  await addedRow.scrollIntoViewIfNeeded();
  await expect(addedRow).toBeInViewport();
  await expect.poll(() => read({ code: peer.code })).toBe(added.id);
  assert.ok(writes.some(body => body.actorCode === owner.code && body.code === peer.code && body.messageId === added.id));
  await directUnread(page, false);
  await focus(readerPage);
  await directUnread(readerPage, false);
  await groupUnread(readerPage, true);
  console.log('PASS offscreen watch delivery sets unread in both sessions; stale read retains it and visible read clears it');

  await focus(page);
  const composer = page.getByTestId('friends-message-input');
  await composer.fill('A draft to keep while checking the contact');
  const contact = page.getByTestId('friends-chat-contact');
  await expect(contact.getByTestId('im-avatar')).toBeVisible();
  await contact.focus();
  await contact.press('Enter');
  await expect(page.getByTestId('friends-chat')).toBeHidden();
  const profile = page.getByTestId('friends-peer-profile');
  const identity = profile.getByTestId('friends-peer-identity');
  const more = profile.getByTestId('friends-peer-more');
  const backToChat = profile.getByTestId('friends-peer-profile-back');
  await expect(backToChat).toBeFocused();
  await expect(identity).toBeHidden();
  await expect(profile.getByTestId('friends-social-profile')).toContainText('Read Peer');
  await expect(profile.getByTestId('friends-social-message')).toBeVisible();
  await more.press('Enter');
  await expect(identity).toBeVisible();
  await expect(identity.getByTestId('friends-peer-code')).toHaveValue(peer.code);
  await expect(identity).toContainText(new URL(service.origin).hostname);
  await expect(identity.getByTestId('friends-peer-code-copy')).toBeVisible();
  await more.press('Enter');
  await expect(identity).toBeHidden();
  const peerInvitations = profile.getByTestId('received-agent-invitations');
  const incomingRoster = profile.getByTestId('friends-profile-agents-received');
  const outgoingRoster = profile.getByTestId('friends-profile-agents-shared');
  await expect(incomingRoster).toContainText('对方共享给我');
  await expect(incomingRoster).toContainText('Shared research Agent');
  await expect(outgoingRoster).toContainText('我共享给对方');
  await expect(outgoingRoster.getByTestId('friends-profile-shared-agent')).toHaveText('My planning Agent');
  await expect(outgoingRoster.getByTestId('friends-profile-targeted-shared-agent')).toHaveText('My Agent shared directly');
  await expect(outgoingRoster).not.toContainText('My Agent with a public link');
  await expect(peerInvitations.getByTestId('received-agent-open')).toHaveAttribute('href', invitation.url);
  await expect(peerInvitations.getByTestId('received-agent-owner-code')).toHaveCount(0);
  await expect(peerInvitations).not.toContainText('分享给我的 Agent');
  await nativeOwner('card-revoke', { cardId: directShare.id });
  await expect(outgoingRoster.getByTestId('friends-profile-targeted-shared-agent')).toHaveCount(0);
  const duringCard = await sendDM('A message arriving while the contact card is visible');
  await directUnread(page, true);
  assert.equal(await read({ code: peer.code }), added.id);
  assert.equal(writes.some(body => body.messageId === duringCard.id), false);
  await backToChat.press('Enter');
  await expect(contact).toBeFocused();
  await expect(composer).toHaveValue('A draft to keep while checking the contact');
  await dmRow(duringCard.id).scrollIntoViewIfNeeded();
  await expect.poll(() => read({ code: peer.code })).toBe(duringCard.id);
  await composer.clear();
  console.log('PASS compact keyboard contact details preserve access, drafts and unread messages while hiding account identity until expanded');

  await focus(page);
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
  assert.equal(await read({ code: peer.code }), duringCard.id);
  await directUnread(page, false);
  await groupUnread(page, true);
  await focus(readerPage);
  await directUnread(readerPage, false);
  await groupUnread(readerPage, true);
  await focus(page);

  await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    dialog.id = 'read-position-test-dialog';
    dialog.textContent = 'A modal covering the timeline';
    document.body.append(dialog);
    dialog.showModal();
  });
  await otherDeviceRow.scrollIntoViewIfNeeded();
  await paint(page);
  assert.equal(await read({ code: peer.code }), duringCard.id);
  await page.evaluate(() => document.querySelector('#read-position-test-dialog').close());
  await expect.poll(() => read({ code: peer.code })).toBe(otherDevice.id);
  console.log('PASS own remote-session send does not set unread or pull the viewport; closing a modal triggers read observation');

  await group(page).click();
  await expect(page.getByTestId('friends-group-chat')).toBeVisible();
  const visibleGroupMessage = messageRow('friends-group-message', groupMessage.id);
  await visibleGroupMessage.scrollIntoViewIfNeeded();
  await expect(visibleGroupMessage).toBeInViewport();
  await expect.poll(() => read({ groupId: room.id })).toBe(groupMessage.id);
  assert.ok(writes.some(body => body.actorCode === owner.code && body.groupId === room.id &&
    body.messageId === groupMessage.id && body.code === undefined));
  assert.equal(await read({ code: peer.code }), otherDevice.id);
  await groupUnread(page, false);
  await directUnread(page, false);
  await focus(readerPage);
  await assertBareInbox(readerPage);
  await groupUnread(readerPage, false);
  await directUnread(readerPage, false);
  console.log('PASS joined group clears its own unread dot in both sessions without changing the DM cursor');

  // Pause the two browser mounts while seeding through the real actor rate limits.
  await Promise.all([page.goto('about:blank'), readerPage.goto('about:blank')]);
  const currentWindow = [];
  for (let index = 0; index < 105; index++) {
    const text = `Durable history ${index + 1}\nA second line for viewport anchoring`;
    const input = { clientId: randomUUID(), text };
    // Use the verified native peer's request quota for its side of the history seed.
    const sent = index % 2 ? await act(owner.context, 'send', { ...input, code: peer.code })
      : await nativePeer('send', { ...input, code: owner.code });
    currentWindow.push(sent.message);
  }
  await page.goto(service.origin + '/app');
  await focus(page);
  await direct(page).click();
  const directRows = page.getByTestId('friends-message');
  const newest = currentWindow.at(-1);
  const firstInWindow = currentWindow.at(-100);
  await expect(directRows).toHaveCount(100);
  await expect(dmRow(newest.id)).toBeInViewport();
  await expect.poll(() => read({ code: peer.code })).toBe(newest.id);
  await expect(dmRow(history[0].id)).toHaveCount(0);
  const older = page.getByTestId('friends-older-messages');
  await older.scrollIntoViewIfNeeded();
  await older.focus();
  await expect(dmRow(firstInWindow.id)).toBeInViewport();
  const anchorBefore = await dmRow(firstInWindow.id).boundingBox();
  const pageLoad = page.waitForResponse(response => {
    const input = actionBody(response.request());
    return response.ok() && input?.action === 'message-history' && input.actorCode === owner.code &&
      input.code === peer.code && input.beforeMessageId === firstInWindow.id;
  });
  await older.press('Enter');
  await pageLoad;
  await expect(dmRow(history[0].id)).toBeAttached();
  await expect(older).toHaveCount(0);
  await expect(dmRow(firstInWindow.id)).toBeFocused();
  await paint(page);
  const anchorAfter = await dmRow(firstInWindow.id).boundingBox();
  assert.ok(Math.abs(anchorAfter.y - anchorBefore.y) < 2, 'Loading older messages preserves the previous on-screen row position');
  const next = await sendDM('A live message while earlier history is open');
  await expect(dmRow(next.id)).toBeAttached();
  await expect(dmRow(next.id)).not.toBeInViewport();
  await expect(dmRow(history[0].id)).toBeAttached();
  assert.equal(await read({ code: peer.code }), newest.id);
  console.log('PASS explicit older history preserves keyboard focus, scroll anchor, live updates and the exact private read boundary');

  // Each independent journey gets the same deployment rate limits and a fresh budget.
  const groupHistoryDirectory = await restartFixture('group-history');
  const groupOwner = await signIn('group-history-owner@example.test', 'History Owner');
  const groupReader = await signIn('group-history-reader@example.test', 'History Reader');
  const friendship = await act(groupOwner.context, 'request', { code: groupReader.code, version: 0 });
  await act(groupReader.context, 'respond', { code: groupOwner.code, version: friendship.relationship.version, decision: 'accept' });
  const { room: longGroup } = await act(groupOwner.context, 'group-create', {
    title: 'History scope group', people: [groupReader.code], clientId: randomUUID(),
  });
  const say = async (actor, text) => (await act(actor.context, 'group-send', { groupId: longGroup.id, text, clientId: randomUUID() })).message;
  const priorEntry = await say(groupOwner, 'This message predates the reader');
  await act(groupReader.context, 'group-answer', { groupId: longGroup.id, decision: 'join' });
  const seed = new DatabaseSync(join(groupHistoryDirectory, 'friends.sqlite'));
  const joinedMessages = Array.from({ length: 104 }, () => randomUUID());
  try {
    const add = seed.prepare('INSERT INTO friend_group_messages(id,group_id,sender,text,created_at) VALUES (?,?,?,?,?)');
    seed.exec('BEGIN');
    for (const [index, id] of joinedMessages.entries()) {
      add.run(id, longGroup.id, index % 2 ? groupReader.code : groupOwner.code, `Joined group message ${index + 1}`, clock);
    }
    seed.exec('COMMIT');
  } finally {
    seed.close();
  }
  const mobileWeb = await inboxPage(groupReader);
  await mobileWeb.setViewportSize({ width: 430, height: 780 });
  await mobileWeb.goto(`${service.origin}/app?group=${longGroup.id}`);
  const groupRows = mobileWeb.getByTestId('friends-group-message');
  const groupRow = id => groupRows.and(mobileWeb.locator(`[data-friend-message-id="${id}"]`));
  await expect(groupRows).toHaveCount(100);
  const fetchGroup = mobileWeb.waitForResponse(response => {
    const input = actionBody(response.request());
    return input?.action === 'message-history' && input.actorCode === groupReader.code &&
      input.groupId === longGroup.id && input.beforeMessageId === joinedMessages[4];
  });
  await mobileWeb.getByTestId('friends-older-messages').click();
  assert.ok((await fetchGroup).ok(), 'The authorized older group page must load successfully');
  await expect(groupRows).toHaveCount(104);
  await expect(groupRow(joinedMessages[0])).toBeAttached();
  await expect(groupRow(priorEntry.id)).toHaveCount(0);
  await expect(mobileWeb.getByTestId('friends-group-input')).toBeVisible();
  await mobileWeb.screenshot({ path: join(evidence, 'friends-group-history-430.png') });
  console.log('PASS narrow group history uses the exact joined scope and keeps the composer accessible');

  await mobileWeb.reload();
  const olderHeld = Promise.withResolvers(), releaseOlder = Promise.withResolvers();
  const releaseRefresh = Promise.withResolvers();
  let committedLeave = false, refreshHeld = false;
  await mobileWeb.route('**/api/friends', async route => {
    const input = actionBody(route.request());
    if (input?.action === 'message-history' && input.groupId === longGroup.id) {
      const response = await route.fetch();
      assert.ok(response.ok());
      olderHeld.resolve();
      await releaseOlder.promise;
      await route.fulfill({ response }).catch(() => {});
    } else if (input?.action === 'group-answer' && input.groupId === longGroup.id && input.decision === 'leave') {
      const response = await route.fetch();
      assert.ok(response.ok());
      committedLeave = true;
      await route.fulfill({ response });
    } else if (committedLeave && route.request().method() === 'GET') {
      refreshHeld = true;
      await releaseRefresh.promise;
      await route.continue().catch(() => {});
    } else await route.continue();
  });
  try {
    await mobileWeb.getByTestId('friends-older-messages').click();
    await olderHeld.promise;
    await mobileWeb.getByTestId('friends-group-roster-toggle').click();
    await mobileWeb.getByTestId('friends-group-leave').click();
    await mobileWeb.getByTestId('friends-group-leave-confirm').click();
    await expect.poll(() => refreshHeld).toBe(true);
    releaseOlder.resolve();
    await expect(mobileWeb.getByTestId('friends-group-chat')).toHaveCount(0);
    await expect(groupRows).toHaveCount(0);
  } finally {
    releaseOlder.resolve();
    releaseRefresh.resolve();
  }
  assert.deepEqual(errors, []);
  console.log('PASS confirmed group leave immediately clears in-flight older history while account refresh waits');

  await restartFixture('contact-scope');
  const cardViewer = await signIn('card-viewer@example.test', 'Card Viewer');
  const cardOwner = await signIn('card-owner@example.test', 'Card Owner');
  const contactRequest = await act(cardOwner.context, 'request', { code: cardViewer.code, version: 0 });
  await act(cardViewer.context, 'respond', { code: cardOwner.code, version: contactRequest.relationship.version, decision: 'accept' });
  await act(cardOwner.context, 'profile-agent-visibility', { agentId: 'd'.repeat(64), name: 'Friend-only fixture Agent', visible: true });
  const cardPage = await inboxPage(cardViewer);
  const cardWatches = new Map();
  cardPage.on('request', request => {
    const body = actionBody(request);
    if (body?.action === 'watch') cardWatches.set(request, body.revision);
  });
  for (const event of ['requestfinished', 'requestfailed']) cardPage.on(event, request => cardWatches.delete(request));
  await cardPage.setViewportSize({ width: 430, height: 780 });
  await cardPage.goto(`${service.origin}/app?person=${cardOwner.code}`);
  await cardPage.getByTestId('friends-chat-contact').getByTestId('im-avatar').click();
  await expect(cardPage.getByTestId('friends-peer-profile-agent')).toHaveText('Friend-only fixture Agent');
  await expect(cardPage.getByTestId('friends-social-profile')).not.toContainText('好友可见的 Agent');
  await expect(cardPage.getByTestId('received-agent-invitations')).toHaveCount(0);
  await cardPage.screenshot({ path: join(evidence, 'friends-contact-card-430.png') });
  await cardPage.getByTestId('web-nav-contacts').click();
  await cardPage.getByTestId(`friends-profile-open-${cardOwner.code}`).click();
  await expect(cardPage.getByTestId('friends-peer-profile-agent')).toHaveText('Friend-only fixture Agent');
  const reread = Promise.withResolvers();
  let heldCard = false;
  await cardPage.route('**/api/friends', async route => {
    const input = actionBody(route.request());
    if (input?.action === 'profile-view' && input.code === cardOwner.code) {
      heldCard = true;
      await reread.promise;
    }
    await route.continue().catch(() => {});
  });
  try {
    const { relationships, revision } = await (await cardViewer.context.request.get(service.origin + '/api/friends')).json();
    const accepted = relationships.find(item => item.person.code === cardOwner.code);
    assert.equal(accepted?.state, 'accepted');
    await expect.poll(() => [...cardWatches.values()].includes(revision)).toBe(true);
    await act(cardViewer.context, 'respond', { code: cardOwner.code, version: accepted.version, decision: 'remove' });
    await expect.poll(() => heldCard).toBe(true);
    await expect(cardPage.getByTestId('friends-peer-profile-agent')).toHaveCount(0);
    await expect(cardPage.getByTestId('friends-peer-identity')).toBeHidden();
    await cardPage.getByTestId('friends-peer-more').click();
    await expect(cardPage.getByTestId('friends-peer-identity')).toBeVisible();
    await expect(cardPage.getByTestId('friends-peer-code')).toHaveValue(cardOwner.code);
    await expect(cardPage.getByTestId('friends-social-message')).toHaveCount(0);
  } finally { reread.resolve(); }
  assert.deepEqual(errors, []);
  console.log('PASS removing a friend immediately hides friend-only card fields while the profile refresh is held');
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
