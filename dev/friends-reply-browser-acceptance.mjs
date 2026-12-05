import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to an isolated evidence directory');
const staticDir = resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist');
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
await mkdir(evidence, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(evidence, 'friends-replies-'));
const codes = new Map();
const errors = [];
let service, browser;

try {
  service = await openFriendsService({
    dataDir,
    staticDir,
    sendCode: async (email, code) => { codes.set(email, code); },
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const viewer = await browser.newContext({ viewport: { width: 1240, height: 900 } });
  const peer = await browser.newContext();
  const act = async (context, action, fields) => {
    const response = await context.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin },
      data: { ...fields, action },
    });
    assert.equal(response.status(), 200, 'Friends fixture action ' + action);
    return response.json();
  };
  const signIn = async (context, email, name) => {
    const { challengeId } = await act(context, 'auth-start', { email });
    const { profile, messageReplies } = await act(context, 'auth-verify', { challengeId, code: codes.get(email), name });
    assert.equal(messageReplies, true, 'Friends service must advertise structured replies');
    return profile.code;
  };
  const [viewerCode, peerCode] = await Promise.all([
    signIn(viewer, 'reply-viewer@example.test', 'Reply Viewer'),
    signIn(peer, 'reply-peer@example.test', 'Reply Peer'),
  ]);
  let workerToken = randomBytes(32).toString('base64url');
  const worker = async (action, fields = {}) => {
    const response = await fetch(service.origin + '/api/friends', {
      method: 'POST', headers: { Authorization: 'Bearer ' + workerToken, Origin: service.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...fields }), signal: AbortSignal.timeout(8000),
    });
    assert.equal(response.status, 200, 'Friends worker action ' + action);
    return response.json();
  };
  const workerEmail = 'reply-worker@example.test';
  const workerLogin = await worker('auth-start', { email: workerEmail });
  const agentOwner = await worker('auth-verify', { challengeId: workerLogin.challengeId, code: codes.get(workerEmail), name: 'Worker Owner' });
  workerToken = agentOwner.sessionToken;
  const { relationship } = await act(peer, 'request', { code: viewerCode, version: 0 });
  await act(viewer, 'respond', { code: peerCode, version: relationship.version, decision: 'accept' });
  const sourceText = async (action, fields, text) =>
    (await act(peer, action, { ...fields, text, clientId: randomUUID() })).message;
  const dm = await sourceText('send', { code: viewerCode }, 'The original direct message');
  const dmCancel = await sourceText('send', { code: viewerCode }, 'The direct quote to cancel');

  const title = 'Structured reply group';
  const workerInvite = await worker('request', { code: peerCode, version: 0 });
  await act(peer, 'respond', { code: agentOwner.profile.code, version: workerInvite.relationship.version, decision: 'accept' });
  const { room } = await act(peer, 'group-create', { title, people: [viewerCode, agentOwner.profile.code], clientId: randomUUID() });
  await act(viewer, 'group-answer', { groupId: room.id, decision: 'join' });
  await worker('group-answer', { groupId: room.id, decision: 'join' });
  const group = await sourceText('group-send', { groupId: room.id }, 'The original group message');
  const groupCancel = await sourceText('group-send', { groupId: room.id }, 'The group quote to cancel');

  const page = await viewer.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(service.origin + '/app');
  await expect(page.getByTestId('web-workspace')).toBeVisible();

  const verify = async ({ rowId, inputId, sendId, original, canceled, label, read }) => {
    const row = text => page.getByTestId(rowId).filter({ hasText: text });
    const preview = page.getByTestId('friends-reply-preview');
    const composer = page.getByTestId(inputId);
    const send = page.getByTestId(sendId);
    const response = 'A structured reply in ' + label;
    await row(original.text).getByTestId('friends-reply-message').click();
    await expect(preview).toContainText(original.text);
    await composer.fill(response);
    await send.click();
    const quote = row(response).getByTestId('friends-reply-quote');
    await expect(quote).toContainText(original.text);
    await quote.click();
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-friend-message-id'))).toBe(original.id);
    await expect(preview).toBeHidden();

    const plain = 'Plain text after canceling in ' + label;
    await row(canceled.text).getByTestId('friends-reply-message').click();
    await expect(preview).toContainText(canceled.text);
    await composer.fill(plain);
    await page.getByTestId('friends-cancel-reply').click();
    await expect(preview).toBeHidden();
    await expect(composer).toHaveValue(plain);
    await send.click();
    await expect(row(plain)).toBeVisible();
    await expect(row(plain).getByTestId('friends-reply-quote')).toHaveCount(0);

    const { messages } = await read();
    assert.deepEqual(messages.filter(message => message.text === response).map(({ from, replyTo }) => ({ from, replyTo })),
      [{ from: viewerCode, replyTo: original.id }]);
    assert.deepEqual(messages.filter(message => message.text === plain).map(({ from, replyTo }) => ({ from, replyTo })),
      [{ from: viewerCode, replyTo: undefined }]);
    console.log('PASS ' + label + ' reply, cancel, and authenticated peer readback');
  };

  await page.getByTestId('web-friend-conversation').filter({ hasText: 'Reply Peer' }).click();
  await expect(page.getByTestId('friends-chat')).toBeVisible();
  await verify({
    rowId: 'friends-message', inputId: 'friends-message-input', sendId: 'friends-send', original: dm, canceled: dmCancel, label: 'direct chat',
    read: () => act(peer, 'messages', { code: viewerCode, actorCode: peerCode }),
  });

  const delayed = 'A message visible before the server receives it';
  const nextMessage = 'A second message queued before the first is confirmed';
  const nextDraft = 'New text typed while two sends are pending';
  const allowSend = Promise.withResolvers();
  const sendSeen = Promise.withResolvers();
  const holdSend = async route => {
    const input = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (input?.action !== 'send' || (input.content?.parts?.[0]?.text ?? input.text) !== delayed) return route.fallback();
    sendSeen.resolve();
    await allowSend.promise;
    await route.continue();
  };
  await page.route(service.origin + '/api/friends', holdSend);
  try {
    const directComposer = page.getByTestId('friends-message-input');
    await directComposer.fill(delayed);
    await page.getByTestId('friends-send').click();
    await sendSeen.promise;
    await expect(directComposer).toHaveValue('');
    await expect(page.getByTestId('friends-pending-message')).toContainText(delayed);
    await directComposer.fill(nextMessage);
    await page.getByTestId('friends-send').click();
    await expect(directComposer).toHaveValue('');
    await expect(page.getByTestId('friends-pending-message').filter({ hasText: nextMessage })).toBeVisible();
    await directComposer.fill(nextDraft);
    allowSend.resolve();
    await expect(page.getByTestId('friends-message').filter({ hasText: delayed })).toHaveCount(1);
    await expect(page.getByTestId('friends-message').filter({ hasText: nextMessage })).toHaveCount(1);
    await expect(page.getByTestId('friends-pending-message')).toHaveCount(0);
    await expect(directComposer).toHaveValue(nextDraft);
    console.log('PASS local message and empty composer precede the network response; confirmation preserves the next draft');
  } finally {
    allowSend.resolve();
    await page.unroute(service.origin + '/api/friends', holdSend);
  }

  const groupRow = page.getByTestId('web-group-conversation').filter({ hasText: title });
  await expect(groupRow).toHaveAttribute('data-group-id', room.id);
  await groupRow.click();
  await expect(page.getByTestId('friends-group-chat')).toBeVisible();
  await verify({
    rowId: 'friends-group-message', inputId: 'friends-group-input', sendId: 'friends-group-send', original: group, canceled: groupCancel, label: 'group chat',
    read: () => act(peer, 'group-view', { groupId: room.id, actorCode: peerCode }),
  });

  const stale = 'A group reply drafted before switching accounts';
  const groupMessage = text => page.getByTestId('friends-group-message').filter({ hasText: text });
  const groupComposer = page.getByTestId('friends-group-input');
  const groupSend = page.getByTestId('friends-group-send');
  const preview = page.getByTestId('friends-reply-preview');
  const peerView = () => act(peer, 'group-view', { groupId: room.id, actorCode: peerCode });
  const browserProfile = async () => {
    const response = await viewer.request.get(service.origin + '/api/friends');
    assert.equal(response.status(), 200);
    return (await response.json()).profile.code;
  };
  const isStaleSend = request => new URL(request.url()).pathname === '/api/friends' &&
    request.method() === 'POST' && request.postDataJSON()?.action === 'group-send' &&
    request.postDataJSON()?.content?.parts?.[0]?.text === stale;

  await groupMessage(groupCancel.text).getByTestId('friends-reply-message').click();
  await groupComposer.fill(stale);
  await expect(preview).toContainText(groupCancel.text);
  const viewerCookies = await viewer.cookies(service.origin);
  let releaseReads;
  const holdReads = new Promise(resolve => { releaseReads = resolve; });
  // Keep the existing composer mounted until its stale send reaches Friends.
  await page.route('**/api/**', async route => {
    if (isStaleSend(route.request())) return route.continue();
    await holdReads;
    return route.abort();
  });
  try {
    await viewer.addCookies(await peer.cookies(service.origin));
    assert.equal(await browserProfile(), peerCode);
    const [rejected] = await Promise.all([
      page.waitForResponse(response => isStaleSend(response.request())),
      groupSend.click(),
    ]);
    const submitted = rejected.request().postDataJSON();
    assert.equal(submitted.actorCode, viewerCode);
    assert.equal(submitted.replyTo, groupCancel.id);
    assert.equal(rejected.status(), 409);
    const { error } = await rejected.json();
    assert.equal(error.code, 'friend_state_changed');
    await expect(page.getByTestId('friends-group-error')).toContainText(error.message);
    await expect(groupComposer).toHaveValue('');
    const queued = page.getByTestId('friends-pending-message');
    await expect(queued).toContainText(stale);
    await expect(queued.getByTestId('friends-reply-quote')).toContainText(groupCancel.text);
    assert.equal((await peerView()).messages.some(message => message.text === stale), false);
  } finally {
    try {
      await viewer.addCookies(viewerCookies);
    } finally {
      releaseReads();
      await page.unrouteAll({ behavior: 'wait' });
    }
  }
  assert.equal(await browserProfile(), viewerCode);
  await page.getByTestId('friends-pending-message').getByTestId('friends-pending-retry').click();
  await expect(groupMessage(stale).getByTestId('friends-reply-quote')).toContainText(groupCancel.text);
  assert.deepEqual((await peerView()).messages.filter(message => message.text === stale).map(({ from, replyTo }) => ({ from, replyTo })),
    [{ from: viewerCode, replyTo: groupCancel.id }]);
  console.log('PASS stale group reply rejected under the replacement account and sent once after restoring its original account');

  const agentId = randomUUID();
  await worker('group-agent-add', { groupId: room.id, agentId, name: 'Link Agent' });
  const target = service.origin + '/privacy?message=group-agent';
  const request = await act(peer, 'group-send', { groupId: room.id, text: 'Share the link', targetAgentId: agentId, clientId: randomUUID() });
  assert.ok(request.message.id);
  const { jobs } = await worker('group-work');
  const jobId = jobs.find(job => job.agentId === agentId).id;
  const claim = randomBytes(32).toString('base64url');
  await worker('group-claim', { jobId, claim });
  const answer = { jobId, claim, failed: false, receiptVersion: 1,
    content: { version: 1, parts: [{ type: 'text', text: target }] } };
  const result = await worker('group-finish', answer);
  assert.deepEqual(await worker('group-finish', answer), result);
  const card = page.getByTestId('friends-group-message').and(page.locator(`[data-agent-id="${agentId}"]`)).getByTestId('im-web-link-card');
  await expect(card).toHaveAttribute('href', target);
  const [opened] = await Promise.all([page.waitForEvent('popup'), card.click()]);
  await opened.waitForURL(target);
  await opened.close();
  console.log('PASS authenticated Agent committed one message and the recipient opened its exact card address');
  const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS5kAAAAASUVORK5CYII=', 'base64');
  const wave = Buffer.alloc(44 + 800, 128);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(8000, 28);
  wave.writeUInt16LE(1, 32);
  wave.writeUInt16LE(8, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(800, 40);
  await page.getByTestId('friends-media-input').setInputFiles([
    { name: 'First photo.png', mimeType: 'image/png', buffer: photo },
    { name: 'Review notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Notes for review') },
    { name: 'Audio note.wav', mimeType: 'audio/wav', buffer: wave },
  ]);
  await groupComposer.fill('');
  await expect(groupSend).toBeEnabled();
  const [mediaResponse] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' &&
      response.request().postDataJSON()?.action === 'group-send' &&
      response.request().postDataJSON()?.content?.parts?.some(part => part.type === 'media')),
    groupComposer.press('Enter'),
  ]);
  assert.equal(mediaResponse.status(), 200, (await mediaResponse.json()).error?.code);
  const album = page.getByTestId('friends-group-message').filter({ has: page.getByTestId('friends-media-open').filter({ hasText: 'First photo.png' }) });
  await expect(album.getByTestId('friends-media-open')).toHaveCount(3);
  const deliveredMedia = (await peerView()).messages.at(-1);
  assert.deepEqual(deliveredMedia.content.parts.map(part => part.name), ['First photo.png', 'Review notes.txt', 'Audio note.wav']);
  await album.getByTestId('friends-media-open').first().click();
  const previewFile = page.getByRole('dialog', { name: 'First photo.png' });
  const renderedImage = previewFile.getByRole('img', { name: 'First photo.png' });
  await expect.poll(() => renderedImage.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
  await previewFile.getByRole('button', { name: '下一个附件' }).click();
  const download = page.getByRole('dialog', { name: 'Review notes.txt' }).getByRole('link', { name: '保存原件' });
  await expect(download).toBeVisible();
  const [saved] = await Promise.all([page.waitForEvent('download'), download.click()]);
  assert.equal(saved.suggestedFilename(), 'Review notes.txt');
  await page.getByRole('dialog', { name: 'Review notes.txt' }).getByRole('button', { name: '下一个附件' }).click();
  const audio = page.getByRole('dialog', { name: 'Audio note.wav' }).locator('audio');
  await expect.poll(() => audio.evaluate(element => element.readyState)).toBeGreaterThan(0);
  await page.getByRole('button', { name: '关闭附件' }).click();
  console.log('PASS Web composer sends ordered media without a caption and opens each original');
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
