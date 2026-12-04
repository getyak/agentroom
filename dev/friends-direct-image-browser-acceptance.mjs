import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to an isolated evidence directory');
const staticDir = resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist');
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
await mkdir(evidence, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(evidence, 'friends-direct-image-'));
const codes = new Map();
const errors = [];
const imagePath = '/api/friends/direct-image';
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAQABAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsATX9//9k=', 'base64');
const file = { name: 'private-camera-name.jpg', mimeType: 'image/jpeg', buffer: jpeg };
let service, browser;

const imageRequest = request => request.method() === 'POST' && new URL(request.url()).pathname === imagePath;
const imageAction = (request, action) => imageRequest(request) && request.postDataJSON()?.action === action;
const imageReads = requests => requests.filter(body => body.action === 'read-direct-image');
const row = (page, id) => page.getByTestId('friends-message').and(page.locator(`[data-friend-message-id="${id}"]`));
const paint = page => page.evaluate(() => new Promise(resolve => {
  requestAnimationFrame(() => requestAnimationFrame(resolve));
}));

try {
  const start = options => openFriendsService({
    dataDir,
    staticDir,
    sendCode: async (email, code) => { codes.set(email, code); },
    ...options,
  });
  service = await start({ directImageWrites: true });
  browser = await chromium.launch({
    headless: true,
    downloadsPath: dataDir,
    ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
  });
  const act = async (context, action, fields) => {
    const response = await context.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin },
      data: { ...fields, action },
    });
    assert.equal(response.status(), 200, 'Friends fixture action ' + action);
    return response.json();
  };
  const signIn = async (tag, name) => {
    const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1220, height: 840 } });
    const email = tag + '@example.test';
    const { challengeId } = await act(context, 'auth-start', { email });
    const signed = await act(context, 'auth-verify', { challengeId, code: codes.get(email), name });
    assert.equal(signed.auth.signedIn, true);
    assert.equal(signed.directImageWrites, true);
    return { context, code: signed.profile.code, name };
  };
  const [sender, recipient] = await Promise.all([
    signIn('direct-image-sender', 'Image Sender'),
    signIn('direct-image-recipient', 'Image Recipient'),
  ]);
  assert.notEqual(sender.code, recipient.code);
  const { relationship } = await act(recipient.context, 'request', {
    code: sender.code, actorCode: recipient.code, version: 0,
  });
  await act(sender.context, 'respond', {
    code: recipient.code, actorCode: sender.code, version: relationship.version, decision: 'accept',
  });
  const { message: original } = await act(recipient.context, 'send', {
    code: sender.code, actorCode: recipient.code, text: 'The message quoted by the image', clientId: randomUUID(),
  });
  const transcript = async (account, peer) => (await act(account.context, 'messages', {
    code: peer.code, actorCode: account.code,
  })).messages;
  const openChat = async (account, peer, preparePage) => {
    const page = await account.context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    const imageRequests = [];
    page.on('request', request => {
      if (imageRequest(request)) imageRequests.push(request.postDataJSON());
    });
    await preparePage?.(page);
    await page.goto(service.origin + '/app');
    await expect(page.getByTestId('web-workspace')).toBeVisible();
    await page.getByTestId('web-friend-conversation').filter({ hasText: peer.name }).click();
    await expect(page.getByTestId('friends-chat')).toBeVisible();
    return { page, imageRequests };
  };
  const sending = await openChat(sender, recipient);
  const receiving = await openChat(recipient, sender);
  const { page } = sending;
  await page.bringToFront();
  const input = page.getByTestId('friends-image-input');
  const draft = page.getByTestId('friends-image-draft');
  const composer = page.getByTestId('friends-message-input');
  const send = page.getByTestId('friends-send');
  await expect(input).toBeAttached();
  // Header only: a 5000×5000 PNG must fail the pixel limit before a decoder sees it.
  const oversizedPNG = Buffer.from('89504e470d0a1a0a0000000d494844520000138800001388', 'hex');
  await input.setInputFiles({ name: 'over-limit.png', mimeType: 'image/png', buffer: oversizedPNG });
  await expect(page.getByTestId('friends-chat')).toContainText('图片像素过多');
  await expect(draft).toBeHidden();
  assert.equal(sending.imageRequests.length, 0);
  await input.setInputFiles(file);
  await expect(draft).toBeVisible();
  await page.getByTestId('friends-image-draft-remove').click();
  await expect(draft).toBeHidden();
  await expect(send).toBeDisabled();
  assert.equal(sending.imageRequests.length, 0, 'Selection and removal must never contact the image endpoint');

  const caption = 'A caption sent with the direct image';
  await row(page, original.id).getByTestId('friends-reply-message').click();
  await expect(page.getByTestId('friends-reply-preview')).toContainText(original.text);
  await input.setInputFiles(file);
  await composer.fill(caption);
  await page.route('**' + imagePath, route => route.fulfill({
    status: 503,
    json: { error: { code: 'friends_unavailable', message: 'Fixture upload temporarily unavailable' } },
  }), { times: 1 });
  const [unavailable] = await Promise.all([
    page.waitForResponse(response => imageAction(response.request(), 'send-direct-image')),
    send.click(),
  ]);
  assert.equal(unavailable.status(), 503);
  const pending = page.getByTestId('friends-pending-message');
  await expect(draft).toBeHidden();
  await expect(composer).toHaveValue('');
  await expect(pending).toContainText(caption);
  await expect(pending.getByTestId('friends-pending-image')).toBeVisible();
  await expect(pending.getByTestId('friends-reply-quote')).toContainText(original.text);
  assert.equal((await transcript(recipient, sender)).length, 1);
  const [uploaded] = await Promise.all([
    page.waitForResponse(response => imageAction(response.request(), 'send-direct-image')),
    pending.getByTestId('friends-pending-retry').click(),
  ]);
  assert.equal(uploaded.status(), 200);
  const submitted = uploaded.request().postDataJSON();
  assert.equal(submitted.clientId, unavailable.request().postDataJSON().clientId, 'Retry must reuse the pending receipt');
  assert.equal(submitted.actorCode, sender.code);
  assert.equal(submitted.code, recipient.code);
  assert.equal(submitted.replyTo, original.id);
  assert.equal(submitted.caption, caption);
  assert.equal(Object.hasOwn(submitted, 'filename'), false);
  const { message } = await uploaded.json();
  const peerMessages = await transcript(recipient, sender);
  const images = peerMessages.filter(item => item.image);
  assert.deepEqual(images.map(item => item.id), [message.id]);
  const canonical = images[0];
  assert.equal(canonical.from, sender.code);
  assert.equal(canonical.text, '[图片]\n' + caption);
  assert.equal(canonical.replyTo, original.id);
  assert.equal(canonical.image.contentType, 'image/jpeg');
  assert.ok(canonical.image.width > 0 && canonical.image.height > 0 && canonical.image.bytes > 0);
  assert.equal(Object.hasOwn(canonical, 'base64'), false);
  assert.equal(Object.hasOwn(canonical.image, 'base64'), false);
  await expect(draft).toBeHidden();
  await expect(composer).toHaveValue('');
  await expect(row(page, message.id)).toContainText(caption);
  console.log('PASS local attachment removal, failed upload preserves caption and reply, retry publishes one authenticated image message');

  const peerPage = receiving.page;
  await peerPage.bringToFront();
  await peerPage.setViewportSize({ width: 430, height: 780 });
  const peerRow = row(peerPage, message.id);
  const open = peerPage.getByTestId('friends-image-open-' + message.id);
  const preview = peerPage.getByTestId('friends-image-preview');
  await expect(peerRow).toContainText(caption);
  await expect(peerRow.getByTestId('friends-reply-quote')).toContainText(original.text);
  await expect(open).toBeVisible();
  await expect(preview).toBeHidden();
  await paint(peerPage);
  assert.equal(imageReads(receiving.imageRequests).length, 0, 'Delivery must never preload image bytes');
  assert.equal(imageReads(sending.imageRequests).length, 0, 'Sender timeline must never preload image bytes');

  await open.focus();
  await expect(open).toBeFocused();
  const [opened] = await Promise.all([
    peerPage.waitForResponse(response => imageAction(response.request(), 'read-direct-image')),
    open.press('Enter'),
  ]);
  assert.equal(opened.status(), 200);
  assert.deepEqual(opened.request().postDataJSON(), {
    action: 'read-direct-image', actorCode: recipient.code, code: sender.code, messageId: message.id,
  });
  const openedImage = await opened.json();
  assert.deepEqual(openedImage.image, canonical.image);
  const downloadedBytes = Buffer.from(openedImage.base64, 'base64');
  assert.equal(downloadedBytes.length, canonical.image.bytes);
  assert.equal(downloadedBytes.subarray(0, 3).toString('hex'), 'ffd8ff');
  await expect(preview).toBeVisible();
  await expect.poll(() => preview.evaluate(image => [image.naturalWidth, image.naturalHeight])).toEqual([
    canonical.image.width, canonical.image.height,
  ]);
  const save = peerPage.getByTestId('friends-image-download');
  await save.focus();
  await expect(save).toBeFocused();
  const [download] = await Promise.all([
    peerPage.waitForEvent('download'),
    save.press('Enter'),
  ]);
  assert.equal(await download.failure(), null);
  assert.match(download.suggestedFilename(), /\.jpe?g$/i);
  assert.notEqual(download.suggestedFilename(), file.name);
  assert.deepEqual(await readFile(await download.path()), downloadedBytes);
  console.log('PASS accepting Friend receives metadata only and uses keyboard at 430px to open an authenticated JPEG and download identical bytes');

  await peerPage.close();
  const resumeWatch = Promise.withResolvers();
  const enteredImageRead = Promise.withResolvers();
  const finishImageRead = Promise.withResolvers();
  const { page: delayedPage } = await openChat(recipient, sender, async page => {
    await page.addInitScript(() => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      // Keep parked background requests alive until the assertions finish.
      AbortSignal.timeout = delay => timeout(delay === 15000 ? 60_000 : delay);
    });
    await page.route('**/api/{friends,agent-runner,web-agents}', async route => {
      const request = route.request();
      if (new URL(request.url()).pathname === '/api/friends' &&
          (request.method() !== 'POST' || request.postDataJSON()?.action !== 'watch')) return route.continue();
      // Isolate the preview check from the workspace's independent account observers.
      await resumeWatch.promise;
      await route.abort().catch(() => {});
    });
  });
  const currentCookies = await recipient.context.cookies(service.origin);
  const replacementCookies = await sender.context.cookies(service.origin);
  const accountCookie = replacementCookies.find(cookie => cookie.name === 'agentroom_account');
  assert.ok(accountCookie);
  const imageOpen = delayedPage.getByTestId('friends-image-open-' + message.id);
  const imagePreview = delayedPage.getByTestId('friends-image-preview');
  const focused = () => delayedPage.evaluate(() => !document.hidden && document.hasFocus());
  const isSnapshot = request => request.method() === 'GET' && new URL(request.url()).pathname === '/api/friends';
  await delayedPage.bringToFront();
  await expect.poll(focused).toBe(true);
  await expect(imageOpen).toBeVisible();
  await delayedPage.evaluate(() => {
    const selector = '[data-testid="friends-image-preview"]';
    new MutationObserver(records => {
      if (records.some(({ addedNodes }) => [...addedNodes].some(node =>
        node instanceof Element && (node.matches(selector) || node.querySelector(selector))))) {
        document.documentElement.dataset.sawImagePreview = 'true';
      }
    }).observe(document.body, { subtree: true, childList: true });
  });
  await delayedPage.route('**' + imagePath, async route => {
    try {
      const response = await route.fetch({ timeout: 8000 });
      enteredImageRead.resolve(response);
      await finishImageRead.promise;
      await route.fulfill({ response });
    } catch (error) {
      enteredImageRead.reject(error);
      await route.abort().catch(() => {});
    }
  }, { times: 1 });

  try {
    const [upstream] = await Promise.all([enteredImageRead.promise, imageOpen.click()]);
    assert.equal(upstream.status(), 200, 'Server already authorized the exact read under the original cookie');
    assert.equal((await upstream.json()).image.bytes, canonical.image.bytes);
    await recipient.context.addCookies(replacementCookies);
    assert.equal(await focused(), true);
    const unauthorizedPreview = delayedPage.waitForFunction(() => document.documentElement.dataset.sawImagePreview).then(() => {
      throw new Error('Old image was rendered before fresh account validation');
    });
    const [lateImage, validation] = await Promise.all([
      delayedPage.waitForResponse(response => imageAction(response.request(), 'read-direct-image')),
      Promise.race([delayedPage.waitForResponse(response => isSnapshot(response.request())), unauthorizedPreview]),
      finishImageRead.resolve(),
    ]);
    assert.equal(lateImage.status(), 200);
    assert.equal(validation.status(), 200);
    const { cookie } = await validation.request().allHeaders();
    assert.ok(cookie?.split(/;\s*/).includes(accountCookie.name + '=' + accountCookie.value),
      'Fresh preview validation must use the replacement cookie');
    assert.equal((await validation.json()).profile.code, sender.code);
    await expect(imageOpen).toBeEnabled();
    await expect(imagePreview).toHaveCount(0);
    assert.equal(await delayedPage.evaluate(() => document.documentElement.dataset.sawImagePreview), undefined);
    assert.equal(await focused(), true);

    await recipient.context.addCookies(currentCookies);
    const [reopened, restored] = await Promise.all([
      delayedPage.waitForResponse(response => imageAction(response.request(), 'read-direct-image')),
      delayedPage.waitForResponse(response => isSnapshot(response.request())),
      imageOpen.click(),
    ]);
    assert.equal(reopened.status(), 200);
    assert.equal((await restored.json()).profile.code, recipient.code);
    await expect(imagePreview).toBeVisible();
    console.log('PASS late authorized bytes never render after a focused cookie switch; fresh verification uses the new account and the original account can reopen');
  } finally {
    await recipient.context.addCookies(currentCookies);
    finishImageRead.resolve();
    resumeWatch.resolve();
    await delayedPage.unrouteAll({ behavior: 'wait' });
    await delayedPage.close();
  }

  await page.close();
  const port = service.port;
  await service.close();
  service = undefined;
  service = await start({ port, directImageWrites: false });
  const snapshot = await recipient.context.request.get(service.origin + '/api/friends');
  assert.equal(snapshot.status(), 200);
  const legacyState = await snapshot.json();
  assert.equal(legacyState.auth.signedIn, true);
  assert.equal(legacyState.profile.code, recipient.code);
  assert.notEqual(legacyState.directImageWrites, true);
  const legacy = await openChat(recipient, sender);
  await expect(row(legacy.page, message.id)).toContainText(caption);
  await expect(legacy.page.getByTestId('friends-image-input')).toHaveCount(0);
  assert.equal(legacy.imageRequests.length, 0);

  const plain = 'Plain text with image writes disabled';
  await legacy.page.getByTestId('friends-message-input').fill(plain);
  await legacy.page.getByTestId('friends-send').click();
  await expect(legacy.page.getByTestId('friends-message').filter({ hasText: plain })).toBeVisible();
  const delivered = (await transcript(sender, recipient)).filter(item => item.text === plain);
  assert.deepEqual(delivered.map(item => ({ from: item.from, image: item.image })), [
    { from: recipient.code, image: undefined },
  ]);
  assert.equal(legacy.imageRequests.length, 0, 'Plain text must use the ordinary Friends endpoint');
  const [historical] = await Promise.all([
    legacy.page.waitForResponse(response => imageAction(response.request(), 'read-direct-image')),
    legacy.page.getByTestId('friends-image-open-' + message.id).click(),
  ]);
  assert.equal(historical.status(), 200);
  assert.equal((await historical.json()).base64, openedImage.base64);
  await expect(legacy.page.getByTestId('friends-image-preview')).toBeVisible();
  assert.deepEqual(errors, []);
  console.log('PASS writes-disabled service keeps historical image reads and ordinary text with no image chooser');
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
