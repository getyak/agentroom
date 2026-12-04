import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as reservePort } from 'node:net';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openMatrixFixture } from './agentroom-ios-matrix-fixture.mjs';

const artifact = process.env.DEV_ARTIFACT_DIR;
const python = process.env.AGENTROOM_MATRIX_TEST_PYTHON;
const imageSendEnabled = process.env.AGENTROOM_MATRIX_WEB_IMAGE_SEND === '1';
const textFileSendEnabled = process.env.AGENTROOM_MATRIX_WEB_TEXT_FILE_SEND === '1';
assert.ok(artifact && python, 'A managed artifact and isolated Synapse interpreter are required');
await mkdir(artifact, { recursive: true, mode: 0o700 });
const directory = await mkdtemp(join(artifact, 'browser-'));
const desktopRequire = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = desktopRequire('@playwright/test');
const app = fileURLToPath(new URL('../apps/matrix-web/', import.meta.url));
const dist = join(directory, 'dist');
const loopback = '127.0.0.1';
const listen = async server => {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, loopback, resolve));
  return server.address().port;
};
const close = server => new Promise(resolve => server.close(resolve));
const allocatePort = async () => {
  const server = reservePort();
  const port = await listen(server);
  await close(server);
  return port;
};

let appOrigin;
let sessionBinding = 'fixture-browser-session-a';
let admissionFailure = 0;
const friends = createServer(async (request, response) => {
  if (request.url !== '/api/friends/matrix-web/authorize' || request.headers.origin !== appOrigin) return response.writeHead(403).end();
  const cors = { 'Access-Control-Allow-Origin': appOrigin, 'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST', 'Content-Type': 'application/json' };
  if (request.method === 'OPTIONS') return response.writeHead(204, cors).end();
  let body = '';
  for await (const chunk of request) body += chunk;
  if (request.method !== 'POST' || body !== '{}' || !request.headers.cookie?.includes('synthetic=accepted')) {
    return response.writeHead(401, cors).end('{}');
  }
  if (admissionFailure) return response.writeHead(admissionFailure, cors).end('{}');
  return response.writeHead(200, cors).end(JSON.stringify({ actorCode: 'AR-ABCD-0123-ABCD', sessionBinding }));
});

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm' };
let csp;
const frontend = createServer(async (request, response) => {
  const path = request.url === '/' ? '/index.html' : request.url;
  if (request.method !== 'GET' || (path !== '/index.html' && !/^\/assets\/[A-Za-z0-9_.-]+$/.test(path))) return response.writeHead(404).end();
  try {
    const content = await readFile(join(dist, path));
    response.writeHead(200, { 'Content-Type': types[extname(path)], 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': csp }).end(content);
  } catch { response.writeHead(404).end(); }
});

let fixture, browser;
try {
  const friendsOrigin = `http://${loopback}:${await listen(friends)}`;
  appOrigin = `http://${loopback}:${await listen(frontend)}`;
  fixture = await openMatrixFixture(directory, python, allocatePort, { federated: true, historyBurst: true, prepareVerification: true });
  const { homeserver, userId, password } = fixture.contract;
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--configLoader', 'native', '--mode', 'test', '--outDir', dist], {
    cwd: app, env: { ...process.env, AGENTROOM_MATRIX_WEB_ORIGIN: appOrigin, AGENTROOM_MATRIX_WEB_FRIENDS_ORIGIN: friendsOrigin,
      AGENTROOM_MATRIX_WEB_HOMESERVERS: homeserver }, stdio: 'inherit', timeout: 45_000,
  });
  const headers = await readFile(join(dist, '_headers'), 'utf8');
  csp = headers.match(/Content-Security-Policy: ([^\n]+)/)?.[1];
  assert.ok(csp?.includes(`connect-src 'self' ${friendsOrigin} ${homeserver}`));
  assert.ok(csp?.includes(`frame-ancestors 'none'`));
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const context = await browser.newContext({ viewport: { width: 1040, height: 780 } });
  await context.addCookies([{ name: 'synthetic', value: 'accepted', url: friendsOrigin }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (imageSendEnabled) await page.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = object => {
      if (object instanceof Blob && /^image\/(png|jpeg)$/.test(object.type)) {
        window.fixtureDraftImageDigest = object.arrayBuffer().then(bytes => crypto.subtle.digest('SHA-256', bytes)).then(hash =>
          Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join(''));
      }
      return create(object);
    };
  });
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (window.agentroomFixtureHoldSync && url.pathname.endsWith('/sync')) {
        await new Promise(resolve => addEventListener('agentroom-fixture-release-sync', resolve, { once: true }));
      }
      return response;
    };
  });
  const wasm = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('.wasm')).catch(() => undefined);
  await page.goto(appOrigin);
  await page.getByLabel('完整 Matrix ID').fill(userId);
  await page.getByLabel('Matrix 密码').fill(password);
  await page.getByTestId('matrix-web-login').press('Enter');
  await expect(page.getByTestId('matrix-web-room')).toHaveCount(1, { timeout: 20_000 });
  assert.equal((await wasm)?.headers()['content-type'], 'application/wasm');
  await page.getByTestId('matrix-web-device-details').click();
  const device = await page.getByTestId('matrix-web-device').textContent();
  assert.match(device, /^ARWEB_[a-f0-9]{32}$/);
  const trust = page.getByTestId('matrix-web-device-trust');
  await expect(trust).toHaveText('设备未核验', { timeout: 15_000 });
  console.log('PASS browser loaded local Rust WASM and joined one authorized standard encrypted room');

  async function compareBrowserVerification(matches) {
    await page.getByTestId('matrix-web-verification-request').press('Enter');
    const otherDevice = await fixture.acceptBrowserVerification(device);
    await expect(page.getByTestId('matrix-web-verification-status')).toContainText('设备 ' + otherDevice.deviceId);
    await page.getByTestId('matrix-web-verification-start').press('Enter');
    const comparison = await otherDevice.comparison();
    const codes = page.getByTestId('matrix-web-verification-sas-code');
    // Compare only in memory. Assertions and artifacts must not contain the SAS.
    await expect.poll(async () => comparison.matches(await codes.allTextContents()), { timeout: 12_000 }).toBe(true);
    if (matches) {
      await Promise.all([page.getByTestId('matrix-web-verification-match').press('Enter'), comparison.confirm()]);
    } else await page.getByTestId('matrix-web-verification-mismatch').press('Enter');
    assert.equal(await comparison.finished(matches), true, 'The isolated SAS verification reached the wrong result.');
    await expect(codes).toHaveCount(0);
  }

  await compareBrowserVerification(false);
  await expect(trust).toHaveText('设备未核验');
  assert.equal(await fixture.browserCrossSigned(device), false);
  console.log('PASS rejecting the compared SAS leaves the exact browser device unsigned');
  await compareBrowserVerification(true);
  await expect(trust).toHaveText('设备已交叉签名核验', { timeout: 16_000 });
  await expect.poll(() => fixture.browserCrossSigned(device), { timeout: 16_000 }).toBe(true);
  console.log('PASS matched SAS cross-signs the exact browser device through its independently trusted Matrix device');

  const second = await context.newPage();
  let otherLogin = false;
  second.on('request', request => { if (request.url().endsWith('/login')) otherLogin = true; });
  await second.goto(appOrigin);
  await expect(second.getByText('另一个标签页正在使用 Matrix。')).toBeVisible();
  assert.equal(otherLogin, false);
  await second.close();
  await page.bringToFront();
  await page.getByTestId('matrix-web-room').press('Enter');
  assert.equal(await fixture.send(device), true);
  const timeline = page.getByTestId('matrix-web-timeline');
  await expect(timeline).toContainText('Encrypted message from desktop.', { timeout: 20_000 });
  await page.setViewportSize({ width: 430, height: 780 });
  const wireWrites = [];
  const sendsToRoom = /\/_matrix\/client\/v3\/rooms\/[^/]+\/send\//;
  page.on('request', request => {
    if (request.method() === 'PUT' && sendsToRoom.test(new URL(request.url()).pathname)) {
      const segments = new URL(request.url()).pathname.split('/');
      const encrypted = request.postDataJSON();
      wireWrites.push({ event: segments.at(-2), transaction: segments.at(-1), fields: Object.keys(encrypted).sort(), relation: encrypted['m.relates_to'] });
    }
  });
  const composerInput = page.getByTestId('matrix-web-message-input');
  const send = page.getByTestId('matrix-web-send');
  const pending = page.getByTestId('matrix-web-pending-message');
  const removePending = pending.getByTestId('matrix-web-pending-remove');
  const retryPending = pending.getByTestId('matrix-web-pending-retry');
  const roomStateEndpoint = /\/_matrix\/client\/v3\/rooms\/[^/]+\/state(?:\?|$)/;
  const cancelBeforeDispatch = async cancel => {
    const dispatchProof = Promise.withResolvers();
    const releaseDispatch = Promise.withResolvers();
    const holdOutboundState = async route => {
      dispatchProof.resolve();
      await releaseDispatch.promise;
      await route.continue().catch(() => {});
    };
    await page.route(roomStateEndpoint, holdOutboundState, { times: 1 });
    try {
      await composerInput.fill('Synthetic outbound draft that must not be dispatched.');
      await send.press('Enter');
      await Promise.race([dispatchProof.promise, new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Final outbound Matrix proof was not received')), 14_000);
        timer.unref();
      })]);
      await expect(composerInput).toHaveValue('');
      await expect(pending).toContainText('Synthetic outbound draft that must not be dispatched.');
      assert.equal(wireWrites.length, 0);
      await cancel();
    } finally {
      releaseDispatch.resolve();
      await page.unroute(roomStateEndpoint, holdOutboundState);
    }
  };
  await cancelBeforeDispatch(() => removePending.click());
  await expect(send).toBeDisabled();
  await cancelBeforeDispatch(() => page.getByTestId('matrix-web-back').press('Enter'));
  await page.getByTestId('matrix-web-room').press('Enter');
  await expect(pending).toContainText('Synthetic outbound draft that must not be dispatched.');
  await removePending.click();
  assert.equal(wireWrites.length, 0);

  const outbound = 'Encrypted message from Web.';
  const limited = 'A synthetic draft the server refused to accept.';
  const throttleWrite = route => route.request().method() !== 'PUT' ? route.continue() : route.fulfill({
    status: 429, headers: { 'Retry-After': '120', 'Access-Control-Allow-Origin': '*' },
    json: { errcode: 'M_LIMIT_EXCEEDED', error: 'Synthetic limit', retry_after_ms: 120_000 },
  });
  await page.route(sendsToRoom, throttleWrite);
  await composerInput.fill(limited);
  await send.press('Enter');
  await expect(retryPending).toBeVisible({ timeout: 3500 });
  await expect(pending).toContainText(limited);
  await expect(composerInput).toHaveValue('');
  await removePending.click();
  assert.equal(wireWrites.length, 1);
  wireWrites.length = 0;
  await page.unroute(sendsToRoom, throttleWrite);

  await composerInput.fill(outbound);
  await expect(send).toHaveCSS('white-space', 'nowrap');
  assert.ok((await send.boundingBox())?.height >= 44);
  await send.press('Enter');
  assert.equal(await fixture.verify(outbound), true);
  await expect(timeline).toContainText(outbound);
  assert.deepEqual(wireWrites.map(write => write.event), ['m.room.encrypted']);
  assert.ok(wireWrites[0].fields.includes('ciphertext') && !wireWrites[0].fields.includes('body'));
  console.log('PASS Web send delegates an exact ciphertext event only after live room and session proof');
  await page.screenshot({ path: join(directory, 'conversation-430.png') });
  console.log('PASS both homeservers stored Megolm ciphertext and the browser exchanged decrypted text with the peer');

  const replyOriginal = 'Original synthetic reply anchor.';
  const replyBody = 'Reply body from the federated peer.';
  const privateFallback = 'Legacy synthetic fallback must stay concealed.';
  const { originalId } = await fixture.sendReply(replyOriginal, replyBody, privateFallback);
  const messageRow = text => timeline.getByTestId('matrix-web-message').filter({
    has: page.getByTestId('matrix-web-message-body').filter({ hasText: text }),
  });
  const originalMessage = messageRow(replyOriginal);
  const replyMessage = messageRow(replyBody);
  const jump = replyMessage.getByTestId('matrix-web-reply-jump');
  await expect(jump).toHaveText(replyOriginal, { timeout: 16_000 });
  await expect(jump).toHaveAccessibleName('定位原消息 ' + replyOriginal);
  await expect(timeline).not.toContainText(privateFallback);
  await jump.press('Enter');
  await expect(originalMessage).toBeFocused();
  await page.screenshot({ path: join(directory, 'matrix-reply-430.png') });
  const startReply = originalMessage.getByTestId('matrix-web-message-reply');
  const replyDraft = page.getByTestId('matrix-web-reply-draft');
  const typedReply = 'Synthetic Web reply with no duplicated quotation.';
  await startReply.press('Enter');
  await expect(composerInput).toBeFocused();
  await expect(replyDraft).toContainText(replyOriginal);
  await composerInput.fill(typedReply);
  const replyStart = wireWrites.length;
  await send.press('Enter');
  assert.equal(await fixture.verify(typedReply, originalId), true);
  await expect(replyDraft).toBeHidden();
  await expect(composerInput).toHaveValue('');
  const sentReply = wireWrites.slice(replyStart);
  assert.equal(sentReply.length, 1);
  assert.equal(sentReply[0].event, 'm.room.encrypted');
  assert.deepEqual(sentReply[0].relation, { 'm.in_reply_to': { event_id: originalId } });
  assert.ok(sentReply[0].fields.includes('ciphertext') && !sentReply[0].fields.includes('body'));
  await expect(messageRow(typedReply).getByTestId('matrix-web-reply-jump')).toHaveText(replyOriginal);
  console.log('PASS Web rich reply encrypts only the typed body and federates the exact public original event reference');

  const retained = 'Synthetic draft retained after the original is redacted.';
  await startReply.press('Enter');
  await composerInput.fill(retained);
  await page.evaluate(() => { window.agentroomFixtureHoldSync = true; });
  const rejectedReplies = wireWrites.length;
  const releaseReplyAdmission = Promise.withResolvers();
  const admissionPattern = url => url.origin === friendsOrigin && url.pathname.endsWith('/matrix-web/authorize');
  let replyRoomProved = false, replyAdmissionHeld = false;
  const trackReplyRoom = async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    replyRoomProved = true;
    await route.fulfill({ response });
  };
  const holdReplyAdmission = async route => {
    if (route.request().method() !== 'POST' || !replyRoomProved || replyAdmissionHeld) return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    replyAdmissionHeld = true;
    await releaseReplyAdmission.promise;
    await route.fulfill({ response });
  };
  await page.route(roomStateEndpoint, trackReplyRoom, { times: 1 });
  await page.route(admissionPattern, holdReplyAdmission);
  try {
    await expect(replyDraft).toContainText(replyOriginal);
    await send.press('Enter');
    await expect.poll(() => replyAdmissionHeld).toBe(true);
    assert.equal(await fixture.redactOriginal(originalId), true);
    const originalProof = page.waitForResponse(response =>
      decodeURIComponent(new URL(response.url()).pathname).endsWith('/event/' + originalId), { timeout: 5_000 });
    const unexpectedDispatch = page.waitForRequest(request =>
      request.method() === 'PUT' && sendsToRoom.test(new URL(request.url()).pathname), { timeout: 5_000 });
    releaseReplyAdmission.resolve();
    const original = await Promise.race([originalProof, unexpectedDispatch.then(() => null)]);
    assert.ok(original, 'The browser dispatched a reply to an already-redacted original');
    await expect(retryPending).toBeVisible();
    const redacted = await original.json();
    assert.ok(redacted.unsigned?.redacted_because, 'The dispatch proof must see the new redaction');
    assert.equal(wireWrites.length, rejectedReplies);
    await expect(composerInput).toHaveValue('');
    await expect(pending).toContainText(retained);
  } finally {
    releaseReplyAdmission.resolve();
    await page.unroute(admissionPattern, holdReplyAdmission);
    await page.unroute(roomStateEndpoint, trackReplyRoom);
    await page.evaluate(() => {
      window.agentroomFixtureHoldSync = false;
      dispatchEvent(new Event('agentroom-fixture-release-sync'));
    });
  }
  await expect(originalMessage).toHaveCount(0);
  await expect(replyMessage.getByTestId('matrix-web-reply-missing')).toBeVisible();
  await expect(jump).not.toBeVisible();
  await expect(timeline).not.toContainText(privateFallback);
  await expect(replyDraft).toBeHidden();
  await expect(send).toBeDisabled();
  await expect(pending).toContainText(retained);
  await removePending.click();
  await composerInput.fill(retained);
  await send.press('Enter');
  assert.equal(await fixture.verify(retained), true);
  assert.equal(wireWrites.at(-1).relation, undefined);
  console.log('PASS redaction during a held successful Friends admission aborts the reply while sync is held and keeps the draft');
  console.log('PASS encrypted reply locates the exact loaded original and hides obsolete fallback after redaction');

  const uncertain = 'Synthetic Matrix send with a lost receipt.';
  const delivered = Promise.withResolvers();
  const releaseReceipt = Promise.withResolvers();
  let heldReceipt = false;
  const loseReceipt = async route => {
    if (route.request().method() !== 'PUT' || heldReceipt) return route.continue();
    heldReceipt = true;
    const response = await route.fetch();
    assert.ok(response.ok());
    delivered.resolve();
    await releaseReceipt.promise;
    await route.fulfill({ response }).catch(() => {});
  };
  await page.route(sendsToRoom, loseReceipt);
  const firstUncertain = wireWrites.length;
  try {
    await composerInput.fill(uncertain);
    await send.press('Enter');
    await Promise.race([delivered.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Synthetic Matrix event was not stored')), 14_000);
      timer.unref();
    })]);
    await expect(composerInput).toHaveValue('');
    assert.equal(await fixture.verify(uncertain), true);
    await expect(timeline.getByTestId('matrix-web-message').filter({ hasText: uncertain })).toHaveCount(1);
    await expect(pending).toHaveCount(0, { timeout: 31_000 });
    const transactions = new Set(wireWrites.slice(firstUncertain).map(write => write.transaction));
    assert.equal(transactions.size, 1);
    await expect(timeline.getByTestId('matrix-web-message').filter({ hasText: uncertain })).toHaveCount(1);
  } finally {
    releaseReceipt.resolve();
    await page.unroute(sendsToRoom, loseReceipt);
  }
  console.log('PASS a lost encrypted send receipt keeps one Matrix transaction and the peer receives one message');

  const freshText = 'Synthetic Matrix text deliberately composed twice.';
  const firstAccepted = Promise.withResolvers();
  const releaseAfterMembership = Promise.withResolvers();
  const holdAfterCommit = async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    const response = await route.fetch();
    assert.ok(response.ok());
    firstAccepted.resolve();
    await releaseAfterMembership.promise;
    await route.fulfill({ response }).catch(() => {});
  };
  await page.route(sendsToRoom, holdAfterCommit);
  const firstFresh = wireWrites.length;
  try {
    await composerInput.fill(freshText);
    await send.press('Enter');
    await Promise.race([firstAccepted.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Synthetic Matrix event was not accepted')), 14_000);
      timer.unref();
    })]);
    assert.equal(await fixture.verify(freshText), true);
    const profileName = 'Synthetic changed Matrix profile';
    const sawCurrentMember = page.waitForResponse(async response => {
      if (!new URL(response.url()).pathname.endsWith('/sync') || !response.ok()) return false;
      try {
        const { rooms } = await response.json();
        return Object.values(rooms?.join ?? {}).some(room =>
          [...(room.timeline?.events ?? []), ...(room.state?.events ?? []), ...(room['org.matrix.msc4222.state_after']?.events ?? [])]
            .some(event => event.type === 'm.room.member' && event.state_key === userId && event.content?.displayname === profileName));
      } catch { return false; }
    });
    await fixture.changePhoneDisplayName(profileName);
    await sawCurrentMember;
    const applied = 'Synthetic member refresh was applied before the held receipt.';
    await fixture.sendTextMarker(applied);
    await expect(timeline).toContainText(applied);
    releaseAfterMembership.resolve();
    await expect(composerInput).toHaveValue('');
    await expect(timeline.getByTestId('matrix-web-message').filter({ hasText: freshText })).toHaveCount(1);
    await expect(pending).toHaveCount(0);
    assert.equal(wireWrites.length, firstFresh + 1);
  } finally {
    releaseAfterMembership.resolve();
    await page.unroute(sendsToRoom, holdAfterCommit);
  }
  await composerInput.fill('');
  await composerInput.fill(freshText);
  await send.press('Enter');
  await expect(composerInput).toHaveValue('');
  assert.equal(new Set(wireWrites.slice(firstFresh).map(write => write.transaction)).size, 2);
  await expect(timeline.getByTestId('matrix-web-message').filter({ hasText: freshText })).toHaveCount(2);
  console.log('PASS a successful receipt held across membership change cannot duplicate the retained draft and a separately composed draft can send');

  const historical = 'Synthetic paged message ';
  await fixture.sendHistory(historical);
  await expect(timeline).toContainText(historical + '44', { timeout: 18_000 });
  await page.reload();
  await expect(page.getByTestId('matrix-web-device')).toHaveText(device, { timeout: 16_000 });
  const roomButton = page.getByTestId('matrix-web-room');
  await roomButton.press('Enter');
  await expect(timeline).toContainText(historical + '44', { timeout: 12_000 });
  await expect(timeline).not.toContainText(historical + '00');
  const loadOlder = page.getByTestId('matrix-web-load-older');
  const historyStatus = page.getByTestId('matrix-web-history-status');
  await expect(loadOlder).toBeVisible();
  const delayedProof = Promise.withResolvers();
  const releaseProof = Promise.withResolvers();
  const messageEndpoint = /\/_matrix\/client\/v3\/rooms\/[^/]+\/messages\?/;
  const stateEndpoint = /\/_matrix\/client\/v3\/rooms\/[^/]+\/state(?:\?|$)/;
  let sentResponse = false;
  let heldFinal = false;
  const holdFinalProof = async route => {
    if (sentResponse && !heldFinal) {
      heldFinal = true;
      delayedProof.resolve();
      await releaseProof.promise;
    }
    await route.continue().catch(() => {});
  };
  await page.route(stateEndpoint, holdFinalProof);
  await page.route(messageEndpoint, async route => {
    const response = await route.fetch();
    assert.ok(response.ok());
    sentResponse = true;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await loadOlder.press('Enter');
    await Promise.race([delayedProof.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Final Matrix room proof was not received')), 14_000);
      timer.unref();
    })]);
    await expect(historyStatus).toContainText('正在加载');
    await page.getByTestId('matrix-web-back').press('Enter');
    await expect(roomButton).toBeFocused();
    await roomButton.press('Enter');
    await expect(timeline).toContainText(historical + '44');
    await expect(timeline).not.toContainText(historical + '00');
  } finally {
    releaseProof.resolve();
    await page.unroute(stateEndpoint, holdFinalProof);
  }
  const anchored = timeline.getByTestId('matrix-web-message').filter({ hasText: historical + '44' });
  const offset = (await anchored.boundingBox()).y;
  await loadOlder.press('Enter');
  await expect(timeline).toContainText(historical + '00', { timeout: 18_000 });
  assert.ok(Math.abs((await anchored.boundingBox()).y - offset) <= 2, 'An older page keeps the current viewport anchor');
  await page.screenshot({ path: join(directory, 'matrix-history-430.png') });
  console.log('PASS explicit federated history preserves the viewport, cancels a stale room operation, and reveals decrypted older text');

  const mediaRequests = [];
  page.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname.startsWith('/_matrix/client/v1/media/download/')) mediaRequests.push(request);
  });
  if (imageSendEnabled) {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEElEQVR4nGMQmLABiBhQKABPBQfhkHwF3wAAAABJRU5ErkJggg==', 'base64');
    const pick = page.getByTestId('matrix-web-pick-image');
    const sendImage = page.getByTestId('matrix-web-send-image');
    const imageStatus = page.getByTestId('matrix-web-image-send-status');
    const draft = page.getByTestId('matrix-web-image-draft');
    const uploadPath = /\/_matrix\/media\/v3\/upload\/[^/]+\/[^/]+$/;
    const eventPath = /\/_matrix\/client\/v3\/rooms\/[^/]+\/send\/m\.room\.encrypted\//;
    const mediaWrites = [];
    const roomWrites = [];
    const captureWrites = request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/media/v1/create') || uploadPath.test(url.pathname)) {
        mediaWrites.push({ url, request, body: request.postDataBuffer() });
      }
      if (eventPath.test(url.pathname)) roomWrites.push({ url: request.url(), body: request.postDataJSON() });
    };
    page.on('request', captureWrites);
    const select = async (contents, mimeType = 'image/png') => {
      const chooser = page.waitForEvent('filechooser');
      await pick.press('Enter');
      await (await chooser).setFiles({ name: mimeType === 'image/png' ? 'private-source-name.png' : 'private-source-name.jpg', mimeType, buffer: contents });
    };
    await select(Buffer.from('mislabelled content'));
    await expect(imageStatus).toContainText('无法打开');
    await expect(sendImage).toBeDisabled();
    await page.getByTestId('matrix-web-image-cancel').press('Enter');
    await expect(pick).toBeFocused();
    assert.equal(mediaWrites.length, 0);
    await select(png);
    await expect(page.getByTestId('matrix-web-image-draft-content')).toBeVisible();
    await expect(sendImage).toBeEnabled();
    const digest = await page.evaluate(() => window.fixtureDraftImageDigest);
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.equal(mediaWrites.length, 0);
    assert.equal(roomWrites.length, 0);
    await page.route(uploadPath, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort('failed');
    }, { times: 1 });
    await sendImage.press('Enter');
    await expect(imageStatus).toContainText('可以重试');
    assert.equal(roomWrites.length, 0);
    let eventId;
    await page.route(eventPath, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      eventId = (await response.json()).event_id;
      await route.abort('failed');
    }, { times: 1 });
    await sendImage.press('Enter');
    await expect(imageStatus).toContainText('尚未确认');
    assert.match(eventId, /^\$/);
    assert.equal(await fixture.verifyWebImage(eventId, digest, 'image/png'), true);
    await sendImage.press('Enter');
    await expect(draft).not.toBeVisible();
    await expect(pick).toBeFocused();
    page.off('request', captureWrites);
    assert.equal(mediaWrites.length, 3);
    assert.equal(mediaWrites[0].body, null);
    const [first, retryUpload] = mediaWrites.slice(1);
    assert.equal(first.url.origin, homeserver);
    assert.equal(first.url.search, '');
    assert.equal(first.url.href, retryUpload.url.href);
    assert.deepEqual(first.body, retryUpload.body);
    const headers = await first.request.allHeaders();
    assert.equal(headers['content-type'], 'application/octet-stream');
    assert.ok(headers.authorization.startsWith('Bearer '));
    assert.equal(headers.cookie, undefined);
    assert.notDeepEqual(first.body.subarray(0, 8), png.subarray(0, 8));
    assert.equal(new Set(roomWrites.map(write => write.url)).size, 1);
    assert.ok(roomWrites.every(({ body }) => typeof body.ciphertext === 'string' && !body.file && !body.info && !body.body));
    console.log('PASS Web PNG selection, independent federated decryption, and same-media/same-transaction recovery after lost replies');

    const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAQABAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsATX9//9k=', 'base64');
    const marker = 'fixture-JPEG-private-APP1';
    const app1 = Buffer.from('Exif\0\0' + marker), header = Buffer.from([0xff, 0xe1, 0, app1.length + 2]);
    await select(Buffer.concat([jpeg.subarray(0, 2), header, app1, jpeg.subarray(2)]), 'image/jpeg');
    await expect(sendImage).toBeEnabled();
    const jpegDigest = await page.evaluate(() => window.fixtureDraftImageDigest);
    const jpegSent = page.waitForResponse(response => eventPath.test(new URL(response.url()).pathname) && response.ok());
    await sendImage.press('Enter');
    const { event_id: jpegId } = await (await jpegSent).json();
    await expect(draft).not.toBeVisible();
    assert.equal(await fixture.verifyWebImage(jpegId, jpegDigest, 'image/jpeg', marker), true);
    console.log('PASS Web JPEG was normalized without private APP1 metadata and decrypted through the second homeserver');
  } else {
    await expect(page.getByTestId('matrix-web-pick-image')).toBeHidden();
  }

  const pickTextFile = page.getByTestId('matrix-web-pick-text-file');
  if (textFileSendEnabled) {
    const draft = page.getByTestId('matrix-web-text-file-draft');
    const draftText = draft.getByTestId('matrix-web-text-file-draft-content');
    const status = draft.getByTestId('matrix-web-text-file-send-status');
    const sendFile = draft.getByTestId('matrix-web-send-text-file');
    const filename = '联邦发送示例.md';
    const contents = '# 联邦文本附件\n<script>literalFixture()</script>\n保留换行';
    const original = Buffer.from(contents);
    const uploadPath = /\/_matrix\/media\/v3\/upload\/[^/]+\/[^/]+$/;
    const mediaWrites = [];
    const eventWrites = [];
    const captureTextFile = request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/media/v1/create') || uploadPath.test(url.pathname)) mediaWrites.push(request);
      if (sendsToRoom.test(url.pathname)) eventWrites.push(request);
    };
    page.on('request', captureTextFile);
    async function chooseFile(buffer, name = filename) {
      const chooser = page.waitForEvent('filechooser');
      await pickTextFile.press('Enter');
      await (await chooser).setFiles({ name, mimeType: 'application/octet-stream', buffer });
    }
    await chooseFile(Buffer.from([0xff]), 'invalid.txt');
    await expect(status).toContainText('UTF-8');
    await expect(sendFile).toBeDisabled();
    await draft.getByTestId('matrix-web-text-file-cancel').press('Escape');
    await expect(pickTextFile).toBeFocused();
    const ordinaryDraft = 'Synthetic ordinary draft remains after the attachment.';
    await composerInput.fill(ordinaryDraft);
    await chooseFile(original);
    await expect(draftText).toBeVisible();
    assert.equal(await draftText.textContent(), contents);
    assert.equal(await draftText.evaluate(node => node.childElementCount), 0);
    await expect(draft).toContainText(filename);
    await expect(draft).toContainText('Encrypted acceptance room');
    await expect(sendFile).toBeEnabled();
    assert.deepEqual([mediaWrites.length, eventWrites.length], [0, 0]);
    await page.screenshot({ path: join(directory, 'matrix-text-file-send-430.png') });

    await page.route(uploadPath, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort('failed');
    }, { times: 1 });
    await sendFile.press('Enter');
    await expect(status).toContainText('可以重试');
    assert.equal(eventWrites.length, 0);
    let eventId;
    await page.route(sendsToRoom, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      eventId = (await response.json()).event_id;
      await route.abort('failed');
    }, { times: 1 });
    await sendFile.press('Enter');
    await expect(status).toContainText('尚未确认');
    assert.match(eventId, /^\$/);
    assert.equal(await fixture.verifyWebTextFile(eventId, filename, original), true);
    await sendFile.press('Enter');
    await expect(draft).not.toBeVisible();
    await expect(draftText).toBeEmpty();
    await expect(pickTextFile).toBeFocused();
    await expect(composerInput).toHaveValue(ordinaryDraft);
    await composerInput.fill('');
    assert.equal(mediaWrites.length, 3);
    assert.equal(mediaWrites[0].postData(), null);
    const [firstUpload, retryUpload] = mediaWrites.slice(1);
    assert.equal(firstUpload.url(), retryUpload.url());
    assert.equal(new URL(firstUpload.url()).origin, homeserver);
    assert.equal(new URL(firstUpload.url()).search, '');
    const headers = await firstUpload.allHeaders();
    assert.equal(headers['content-type'], 'application/octet-stream');
    assert.ok(headers.authorization.startsWith('Bearer '));
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.referer, undefined);
    assert.deepEqual(firstUpload.postDataBuffer(), retryUpload.postDataBuffer());
    assert.notDeepEqual(firstUpload.postDataBuffer(), original);
    assert.equal(new Set(eventWrites.map(request => request.url())).size, 1);
    assert.ok(eventWrites.every(request => {
      const wire = request.postDataJSON();
      return typeof wire.ciphertext === 'string' && !wire.file && !wire.filename && !wire.info && !wire.body;
    }));
    const sentRow = timeline.getByTestId('matrix-web-message').and(timeline.locator(`[data-message-id="${eventId}"]`));
    await expect(sentRow.getByTestId('matrix-web-file-open')).toHaveCount(1);
    console.log('PASS Web literal text file requires confirmation, recovers the same upload and event, and decrypts through the other homeserver');

    await chooseFile(original, 'requires-current-room.txt');
    await expect(sendFile).toBeEnabled();
    const priorCounts = [mediaWrites.length, eventWrites.length];
    const release = Promise.withResolvers();
    let hasReadRoom = false;
    let holdsFriends = false;
    const seeRoom = async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      hasReadRoom = true;
      await route.fulfill({ response });
    };
    const holdFriends = async route => {
      if (route.request().method() !== 'POST' || !hasReadRoom || holdsFriends) return route.continue();
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      holdsFriends = true;
      await release.promise;
      await route.fulfill({ response });
    };
    await page.route(roomStateEndpoint, seeRoom);
    await page.route(admissionPattern, holdFriends);
    await page.evaluate(() => { window.agentroomFixtureHoldSync = true; });
    try {
      await sendFile.press('Enter');
      await expect.poll(() => holdsFriends).toBe(true);
      await fixture.changePhoneDisplayName('Synthetic account membership changed before file send');
      release.resolve();
      await expect(status).toContainText('可以重试');
      assert.deepEqual([mediaWrites.length, eventWrites.length], priorCounts);
      await draft.getByTestId('matrix-web-text-file-cancel').press('Escape');
    } finally {
      release.resolve();
      await page.unroute(roomStateEndpoint, seeRoom);
      await page.unroute(admissionPattern, holdFriends);
      await page.evaluate(() => {
        window.agentroomFixtureHoldSync = false;
        dispatchEvent(new Event('agentroom-fixture-release-sync'));
      });
      page.off('request', captureTextFile);
    }
    await expect(draftText).toBeEmpty();
    console.log('PASS changed Matrix membership after a held Friends decision prevents attachment reservation and message dispatch');
  } else {
    await expect(pickTextFile).toBeHidden();
  }

  const receiveDownloads = mediaRequests.length;
  const { encryptedImageId, clearAttachmentId, plaintextImageId } = await fixture.sendImages();
  const openImage = id => timeline.getByTestId('matrix-web-message').and(timeline.locator(`[data-message-id="${id}"]`))
    .getByTestId('matrix-web-image-open').filter({ visible: true });
  const imageOpen = openImage(encryptedImageId);
  await expect(imageOpen).toHaveCount(1, { timeout: 18_000 });
  assert.equal(mediaRequests.length, receiveDownloads);
  await expect(openImage(clearAttachmentId)).toHaveCount(0);
  await expect(openImage(plaintextImageId)).toHaveCount(0);
  await expect(timeline).not.toContainText('Plaintext outer image fixture');
  await expect(timeline).not.toContainText('Image without encrypted file metadata');
  await imageOpen.press('Enter');
  const preview = page.getByTestId('matrix-web-image-preview');
  const previewImage = preview.getByTestId('matrix-web-image-content');
  await expect(previewImage).toHaveAttribute('src', /^blob:/, { timeout: 18_000 });
  await expect.poll(() => previewImage.evaluate(node => [node.naturalWidth, node.naturalHeight])).toEqual([2, 3]);
  assert.equal(mediaRequests.length, receiveDownloads + 1);
  const mediaRequest = mediaRequests[receiveDownloads];
  assert.equal(new URL(mediaRequest.url()).origin, homeserver);
  const mediaHeaders = await mediaRequest.allHeaders();
  assert.ok(mediaHeaders.authorization?.startsWith('Bearer '));
  assert.equal(mediaHeaders.cookie, undefined);
  assert.equal(mediaHeaders.referer, undefined);
  await page.screenshot({ path: join(directory, 'image-preview-430.png') });
  await page.evaluate(() => { window.agentroomFixtureHoldSync = true; });
  assert.equal(await fixture.redactImage(), true);
  await expect(preview).not.toBeVisible({ timeout: 18_000 });
  await expect(previewImage).not.toHaveAttribute('src');
  await expect(imageOpen).toHaveCount(1);
  await page.evaluate(() => {
    window.agentroomFixtureHoldSync = false;
    dispatchEvent(new Event('agentroom-fixture-release-sync'));
  });
  await expect(imageOpen).toHaveCount(0);
  console.log('PASS encrypted federated image requires a click, downloads from the selected homeserver, and clears on redaction while SDK sync is held');

  const beforeUnsupported = mediaRequests.length;
  const unsupported = await fixture.sendUnsupportedAttachments();
  const attachmentRow = id => timeline.getByTestId('matrix-web-message').and(timeline.locator(`[data-message-id="${id}"]`));
  for (const id of [unsupported.videoId, unsupported.audioId, unsupported.binaryId]) {
    const row = attachmentRow(id);
    await expect(row.getByTestId('matrix-web-unsupported-attachment')).toHaveText('加密附件 · 无法预览');
    await expect(row.getByRole('button')).toHaveCount(0);
  }
  await expect(attachmentRow(unsupported.plaintextId)).toHaveCount(0);
  await expect(attachmentRow(unsupported.clearId)).toHaveCount(0);
  await expect(timeline).not.toContainText(/Private attachment caption|private-attachment/);
  assert.equal(await fixture.redactUnsupportedVideo(), true);
  await expect(attachmentRow(unsupported.videoId)).toHaveCount(0);
  assert.equal(mediaRequests.length, beforeUnsupported);
  console.log('PASS unsupported federated attachments retain a redaction-aware row without names, controls or media requests');

  const beforeAudio = mediaRequests.length;
  const wave = await fixture.sendWaveAudio();
  const openAudio = id => attachmentRow(id).getByTestId('matrix-web-audio-open').filter({ visible: true });
  const audioOpen = openAudio(wave.validId);
  await expect(audioOpen).toHaveAccessibleName('播放加密音频', { timeout: 18_000 });
  assert.equal(mediaRequests.length, beforeAudio);
  await expect(attachmentRow(wave.clearId)).toHaveCount(0);
  await expect(attachmentRow(wave.plaintextId)).toHaveCount(0);
  await expect(timeline).not.toContainText(/Private sound file|Malformed WAV fixture|Plaintext outer WAV fixture|Clear WAV fixture/);
  const audioDialog = page.getByTestId('matrix-web-audio-preview');
  const player = audioDialog.getByTestId('matrix-web-audio-content');
  const audioClose = audioDialog.getByTestId('matrix-web-audio-close');
  await openAudio(wave.malformedId).click();
  await expect(audioDialog.getByTestId('matrix-web-audio-status')).toHaveText('暂时无法播放此加密音频。');
  await expect(player).not.toHaveAttribute('src');
  await audioClose.press('Escape');
  await expect(audioDialog).not.toBeVisible();
  await audioOpen.press('Enter');
  await expect(player).toHaveAttribute('src', /^blob:/, { timeout: 18_000 });
  await expect(player).toHaveAttribute('controlslist', 'nodownload noremoteplayback');
  await expect(player).toHaveAttribute('disableremoteplayback', '');
  await expect(audioClose).toBeFocused();
  await expect.poll(() => player.evaluate(node => node.duration)).toBe(wave.seconds);
  assert.equal(mediaRequests.length, beforeAudio + 2);
  for (const request of mediaRequests.slice(beforeAudio)) {
    assert.equal(new URL(request.url()).origin, homeserver);
    const headers = await request.allHeaders();
    assert.ok(headers.authorization?.startsWith('Bearer '));
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.referer, undefined);
  }
  await page.screenshot({ path: join(directory, 'wav-audio-preview-430.png') });
  await player.evaluate(node => node.play());
  await expect.poll(() => player.evaluate(node => node.currentTime)).toBeGreaterThan(0);
  assert.equal(await player.evaluate(node => node.paused), false);
  await page.evaluate(() => { window.agentroomFixtureHoldSync = true; });
  try {
    await fixture.redactOriginal(wave.validId);
    await expect(audioDialog).not.toBeVisible({ timeout: 18_000 });
    await expect(player).not.toHaveAttribute('src');
    assert.equal(await player.evaluate(node => node.paused), true);
    await expect(audioOpen).toHaveCount(1);
  } finally {
    await page.evaluate(() => {
      window.agentroomFixtureHoldSync = false;
      dispatchEvent(new Event('agentroom-fixture-release-sync'));
    });
  }
  await expect(audioOpen).toHaveCount(0);
  console.log('PASS federated WAV decodes only after a click, rejects incompatible bytes, and disposes playback on original redaction before sync resumes');

  const literalText = '# 联邦文件\n<script>fixture()</script>\n换行保留';
  const { eventId: textFileId, clearAttachmentId: clearTextFileId, plaintextFileId } = await fixture.sendTextFile('联邦示例.md', literalText, true);
  const fileOpen = timeline.getByTestId('matrix-web-message').and(timeline.locator(`[data-message-id="${textFileId}"]`))
    .getByTestId('matrix-web-file-open');
  const beforeFile = mediaRequests.length;
  await expect(fileOpen).toHaveAccessibleName('查看加密文本文件 联邦示例.md', { timeout: 18_000 });
  await expect(timeline.getByTestId('matrix-web-file-open').filter({ visible: true })).toHaveCount(textFileSendEnabled ? 2 : 1);
  assert.equal(mediaRequests.length, beforeFile);
  await expect(timeline).not.toContainText('A separate caption');
  await expect(timeline).not.toContainText('plaintext-envelope.md');
  await expect(timeline).not.toContainText('clear-file.md');
  await expect(timeline.locator(`[data-message-id="${plaintextFileId}"]`)).toHaveCount(0);
  await expect(timeline.locator(`[data-message-id="${clearTextFileId}"]`)).toHaveCount(0);

  const filePreview = page.getByTestId('matrix-web-file-preview');
  const renderedText = filePreview.getByTestId('matrix-web-file-content');
  await fileOpen.press('Enter');
  await expect(renderedText).toBeVisible();
  assert.equal(await renderedText.textContent(), literalText);
  assert.equal(await renderedText.evaluate(node => node.childElementCount), 0);
  assert.equal(mediaRequests.length, beforeFile + 1);
  assert.equal(new URL(mediaRequests[beforeFile].url()).origin, homeserver);
  const fileHeaders = await mediaRequests[beforeFile].allHeaders();
  assert.ok(fileHeaders.authorization?.startsWith('Bearer '));
  assert.equal(fileHeaders.cookie, undefined);
  assert.equal(fileHeaders.referer, undefined);
  await page.screenshot({ path: join(directory, 'matrix-file-430.png') });
  await filePreview.getByTestId('matrix-web-file-close').press('Escape');
  await expect(fileOpen).toBeFocused();
  await expect(renderedText).toBeEmpty();

  await fileOpen.press('Enter');
  await expect(renderedText).toHaveText(literalText);
  await page.evaluate(() => { window.agentroomFixtureHoldSync = true; });
  try {
    assert.equal(await fixture.redactOriginal(textFileId), true);
    await expect(filePreview).not.toBeVisible({ timeout: 18_000 });
    await expect(renderedText).toBeEmpty();
  } finally {
    await page.evaluate(() => {
      window.agentroomFixtureHoldSync = false;
      dispatchEvent(new Event('agentroom-fixture-release-sync'));
    });
  }
  await expect(fileOpen).toHaveCount(0);
  console.log('PASS federated encrypted text file opens explicitly, renders literal content, and clears on remote redaction with sync held');

  async function rejectAttachmentDuringAdmission(waitingName, changeAuthority) {
    const waitingText = 'Synthetic plaintext must never reach the pending viewer.';
    const { eventId: waitingFileId } = await fixture.sendTextFile(waitingName, waitingText);
    const waitingOpen = timeline.getByTestId('matrix-web-message').and(timeline.locator(`[data-message-id="${waitingFileId}"]`))
      .getByTestId('matrix-web-file-open');
    await expect(waitingOpen).toHaveAccessibleName(`查看加密文本文件 ${waitingName}`, { timeout: 18_000 });
    const heldFileAdmission = Promise.withResolvers();
    const waitingEvent = url => decodeURIComponent(url.pathname).endsWith('/event/' + waitingFileId);
    let waitingProofs = 0, waitingAdmissionHeld = false;
    const trackFileProof = async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      waitingProofs++;
      await route.fulfill({ response });
    };
    const holdFileAdmission = async route => {
      if (route.request().method() !== 'POST' || waitingProofs < 2 || waitingAdmissionHeld) return route.continue();
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      waitingAdmissionHeld = true;
      await heldFileAdmission.promise;
      await route.fulfill({ response });
    };
    await page.route(waitingEvent, trackFileProof);
    await page.route(admissionPattern, holdFileAdmission);
    await page.evaluate(() => {
      window.agentroomFixtureHoldSync = true;
      const file = document.querySelector('[data-testid="matrix-web-file-content"]');
      window.agentroomFixtureFilePublished = false;
      window.agentroomFixtureFileObserver = new MutationObserver(() => { window.agentroomFixtureFilePublished ||= Boolean(file.textContent); });
      window.agentroomFixtureFileObserver.observe(file, { childList: true, characterData: true, subtree: true });
    });
    try {
      await waitingOpen.press('Enter');
      await expect.poll(() => waitingAdmissionHeld).toBe(true);
      await expect(renderedText).toBeEmpty();
      await changeAuthority(waitingFileId);
      heldFileAdmission.resolve();
      const outcome = await Promise.race([
        expect(filePreview.getByTestId('matrix-web-file-status')).toContainText('暂时无法查看').then(() => 'rejected'),
        page.waitForFunction(() => window.agentroomFixtureFilePublished).then(() => 'published'),
      ]);
      assert.equal(outcome, 'rejected', `An attachment entered the DOM after its authority changed: ${waitingName}`);
      await expect(renderedText).toBeEmpty();
      await filePreview.getByTestId('matrix-web-file-close').press('Escape');
    } finally {
      heldFileAdmission.resolve();
      await page.unroute(admissionPattern, holdFileAdmission);
      await page.unroute(waitingEvent, trackFileProof);
      await page.evaluate(() => {
        window.agentroomFixtureFileObserver.disconnect();
        window.agentroomFixtureHoldSync = false;
        dispatchEvent(new Event('agentroom-fixture-release-sync'));
      });
    }
    await expect(filePreview).not.toBeVisible();
    return waitingOpen;
  }

  const withdrawnOpen = await rejectAttachmentDuringAdmission('延迟核验.md', async eventId => {
    assert.equal(await fixture.redactOriginal(eventId), true);
  });
  await expect(withdrawnOpen).toHaveCount(0);
  console.log('PASS a file redacted during delayed Friends admission never publishes plaintext');

  const refreshedOpen = await rejectAttachmentDuringAdmission('成员状态更新.md', async () => {
    await fixture.changePhoneDisplayName('Synthetic Matrix membership changes during a file proof');
  });
  await expect(refreshedOpen).toBeVisible();
  console.log('PASS changed live Matrix membership during delayed Friends admission fences a still-readable attachment');

  let repeatedLogin = false;
  page.on('request', request => { if (request.url().endsWith('/login')) repeatedLogin = true; });
  await page.reload();
  await page.getByTestId('matrix-web-device-details').click();
  await expect(page.getByTestId('matrix-web-device')).toHaveText(device, { timeout: 16_000 });
  await expect(trust).toHaveText('设备已交叉签名核验', { timeout: 16_000 });
  await page.getByTestId('matrix-web-room').press('Enter');
  await expect(timeline).toContainText(historical + '44', { timeout: 16_000 });
  assert.equal(repeatedLogin, false);
  console.log('PASS same-tab reload restores the original cross-signed device and decrypts previously received history');

  const longPoll = request => request.url().includes('/_matrix/client/') && new URL(request.url()).pathname.endsWith('/sync') &&
    Number(new URL(request.url()).searchParams.get('timeout')) > 0;
  const pendingSync = page.waitForRequest(longPoll);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const oldSync = await pendingSync;
  const canceledSync = page.waitForEvent('requestfailed', request => request === oldSync);
  await page.evaluate(() => document.dispatchEvent(new Event('freeze')));
  await canceledSync;
  await expect(timeline).not.toContainText(historical + '44');
  assert.equal(await fixture.hasPreviewDevice(device), true);
  assert.equal(await page.evaluate(() => Boolean(sessionStorage.getItem('agentroom-matrix-web-session-v1'))), true);
  const resumedSync = page.waitForRequest(longPoll);
  await page.evaluate(() => document.dispatchEvent(new Event('resume')));
  await resumedSync;
  await expect(timeline).toContainText(historical + '44');
  console.log('PASS freeze cancels authenticated sync, retains the trusted device, and resume reauthorizes before restarting');

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(timeline).not.toContainText(historical + '44');
  const restoredAdmission = page.waitForRequest(request => request.method() === 'POST' &&
    request.url() === `${friendsOrigin}/api/friends/matrix-web/authorize`);
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await restoredAdmission;
  await expect(timeline).toContainText(historical + '44');
  console.log('PASS hiding clears the timeline and showing it requires another Friends admission');

  admissionFailure = 503;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByText('无法确认 Friends 浏览器会话。')).toBeVisible();
  assert.equal(await fixture.hasPreviewDevice(device), true);
  assert.equal(await page.evaluate(() => Boolean(sessionStorage.getItem('agentroom-matrix-web-session-v1'))), true);
  admissionFailure = 0;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(timeline).toContainText(historical + '44');
  console.log('PASS a transient Friends failure stops display and sync while preserving the trusted Matrix device');

  const policyDenied = await page.evaluate(() => new Promise(resolve => {
    const timeout = setTimeout(() => resolve('missing'), 2500);
    addEventListener('securitypolicyviolation', event => { clearTimeout(timeout); resolve(event.effectiveDirective); }, { once: true });
    fetch('http://127.0.0.1:9/not-allowed').catch(() => {});
  }));
  assert.equal(policyDenied, 'connect-src');
  const race = await fixture.sendImages();
  assert.notEqual(encryptedImageId, race.encryptedImageId);
  const raceImageOpen = openImage(race.encryptedImageId);
  await expect(raceImageOpen).toHaveCount(1, { timeout: 18_000 });
  let eventProofs = 0;
  await page.route(url => decodeURIComponent(url.pathname).endsWith('/event/' + race.encryptedImageId), async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    if (++eventProofs === 2) sessionBinding = 'fixture-browser-session-b';
    await route.fulfill({ response });
  });
  await page.evaluate(() => {
    window.agentroomFixtureImagePublished = false;
    const image = document.querySelector('[data-testid="matrix-web-image-content"]');
    new MutationObserver(() => { window.agentroomFixtureImagePublished ||= image.hasAttribute('src'); })
      .observe(image, { attributes: true, attributeFilter: ['src'] });
  });
  await raceImageOpen.press('Enter');
  await expect(page.getByText('Friends 登录已变化，请重新连接 Matrix。')).toBeVisible();
  assert.equal(eventProofs, 2);
  assert.equal(await page.evaluate(() => window.agentroomFixtureImagePublished), false);
  await expect(preview).not.toBeVisible();
  await expect(timeline).not.toContainText(historical + '44');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('agentroom-matrix-web-session-v1')), null);
  await expect.poll(() => fixture.hasPreviewDevice(device)).toBe(false);
  console.log('PASS a Friends rebind during the last Matrix proof cannot publish decrypted pixels');
  const next = await context.newPage();
  await next.goto(appOrigin);
  await expect(next.getByTestId('matrix-web-login')).toBeVisible();
  let staleDevice;
  await next.route(url => url.pathname.endsWith('/login'), async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    const { device_id: id } = await response.json();
    staleDevice = id;
    sessionBinding = 'fixture-browser-session-c';
    await route.fulfill({ response });
  }, { times: 1 });
  await next.getByLabel('完整 Matrix ID').fill(userId);
  await next.getByLabel('Matrix 密码').fill(password);
  await next.getByTestId('matrix-web-login').press('Enter');
  await expect(next.getByText('Friends 登录已变化，请重新连接 Matrix。')).toBeVisible();
  assert.match(staleDevice, /^ARWEB_[a-f0-9]{32}$/);
  await expect.poll(() => fixture.hasPreviewDevice(staleDevice)).toBe(false);
  assert.equal(await next.evaluate(() => sessionStorage.getItem('agentroom-matrix-web-session-v1')), null);
  await expect(next.getByTestId('matrix-web-room')).toHaveCount(0);
  await next.getByRole('button', { name: '重新核对' }).click();
  await expect(next.getByTestId('matrix-web-login')).toBeVisible();
  await next.getByLabel('完整 Matrix ID').fill(userId);
  await next.getByLabel('Matrix 密码').fill(password);
  await next.getByTestId('matrix-web-login').press('Enter');
  await next.getByText('设备与安全').click();
  const nextDevice = await next.getByTestId('matrix-web-device').textContent();
  assert.match(nextDevice, /^ARWEB_[a-f0-9]{32}$/);
  assert.notEqual(nextDevice, device);
  assert.equal(await fixture.revokePreviewDevice(nextDevice), true);
  await next.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(next.getByText(/Matrix 设备已失效|无法确认 Matrix 设备/)).toBeVisible();
  assert.equal(await next.evaluate(() => sessionStorage.getItem('agentroom-matrix-web-session-v1')), null);
  assert.deepEqual(errors, []);
  console.log('PASS off-policy connections are blocked and Friends rebinding retires established and newly issued Matrix devices');

  await next.getByRole('button', { name: '重新核对' }).click();
  await expect(next.getByTestId('matrix-web-login')).toBeVisible();
  await next.getByLabel('完整 Matrix ID').fill(userId);
  await next.getByLabel('Matrix 密码').fill(password);
  await next.getByTestId('matrix-web-login').press('Enter');
  await next.getByText('设备与安全').click();
  const deniedDevice = await next.getByTestId('matrix-web-device').textContent();
  assert.match(deniedDevice, /^ARWEB_[a-f0-9]{32}$/);
  await next.getByTestId('matrix-web-room').press('Enter');
  const writesAfterDenial = [];
  next.on('request', request => {
    if (request.method() === 'PUT' && sendsToRoom.test(new URL(request.url()).pathname)) writesAfterDenial.push(true);
  });
  let finalProofRead = false;
  await next.route(roomStateEndpoint, async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    finalProofRead = true;
    admissionFailure = 403;
    await route.fulfill({ response });
  }, { times: 1 });
  await next.getByTestId('matrix-web-message-input').fill('Synthetic draft after definitive Friends denial.');
  await next.getByTestId('matrix-web-send').press('Enter');
  await expect(next.getByTestId('matrix-web-access-status')).toHaveText('无法确认 Friends 浏览器会话。', { timeout: 3500 });
  assert.equal(finalProofRead, true);
  assert.deepEqual(writesAfterDenial, []);
  await expect(next.getByTestId('matrix-web-room')).toHaveCount(0);
  await expect.poll(() => fixture.hasPreviewDevice(deniedDevice)).toBe(false);
  console.log('PASS final Friends denial hides the workspace and stops the scoped write without waiting for SDK retries');

  admissionFailure = 0;
  await next.getByRole('button', { name: '重新核对' }).click();
  await expect(next.getByTestId('matrix-web-login')).toBeVisible();
  await next.getByLabel('完整 Matrix ID').fill(userId);
  await next.getByLabel('Matrix 密码').fill(password);
  await next.getByTestId('matrix-web-login').press('Enter');
  await next.getByText('设备与安全').click();
  const coldDevice = await next.getByTestId('matrix-web-device').textContent();
  assert.match(coldDevice, /^ARWEB_[a-f0-9]{32}$/);
  assert.equal(await fixture.hasPreviewDevice(coldDevice), true);
  const coldMatrixPaths = [];
  next.on('request', request => {
    const url = new URL(request.url());
    if (request.method() !== 'OPTIONS' && url.origin === homeserver && url.pathname.startsWith('/_matrix/')) coldMatrixPaths.push(url.pathname);
  });
  admissionFailure = 403;
  await next.reload();
  await expect(next.getByText('无法确认 Friends 浏览器会话。')).toBeVisible();
  await expect.poll(() => fixture.hasPreviewDevice(coldDevice)).toBe(false);
  assert.equal(await next.evaluate(() => sessionStorage.getItem('agentroom-matrix-web-session-v1')), null);
  await expect(next.getByTestId('matrix-web-room')).toHaveCount(0);
  assert.deepEqual(coldMatrixPaths, ['/_matrix/client/v3/account/whoami', '/_matrix/client/v3/logout']);
  console.log('PASS a cold definitive denial retires the saved Matrix device without starting SDK traffic');

  admissionFailure = 0;
  await next.close();
  const { device: protectedDevice, token: protectedToken } = fixture.existingDeviceReceipt();
  assert.ok(protectedDevice && protectedToken, 'The independent fixture Matrix device must already be signed in');
  const wrongDevice = await context.newPage();
  const cleanupPaths = [];
  wrongDevice.on('request', request => {
    const url = new URL(request.url());
    if (request.method() !== 'OPTIONS' && url.origin === homeserver) cleanupPaths.push(url.pathname);
  });
  await wrongDevice.route(url => url.pathname === '/_matrix/client/v3/login', route => route.fulfill({
    json: { user_id: userId, device_id: route.request().postDataJSON().device_id, access_token: protectedToken },
    headers: { 'Access-Control-Allow-Origin': appOrigin },
  }), { times: 1 });
  await wrongDevice.goto(appOrigin);
  await wrongDevice.getByLabel('完整 Matrix ID').fill(userId);
  await wrongDevice.getByLabel('Matrix 密码').fill(password);
  await wrongDevice.getByTestId('matrix-web-login').press('Enter');
  await expect(wrongDevice.getByText('Matrix 账号或设备已变化。')).toBeVisible();
  await expect.poll(() => wrongDevice.evaluate(async () =>
    (await navigator.locks.query()).held.every(lock => lock.name !== 'agentroom:matrix-web-device:v1'))).toBe(true);
  assert.deepEqual(cleanupPaths, ['/_matrix/client/v3/login', '/_matrix/client/v3/account/whoami', '/_matrix/client/v3/account/whoami']);
  assert.equal(await wrongDevice.evaluate(() => sessionStorage.getItem('agentroom-matrix-web-session-v1')), null);
  await expect(wrongDevice.getByTestId('matrix-web-room')).toHaveCount(0);
  const protectedIdentity = await fetch(homeserver + '/_matrix/client/v3/account/whoami', {
    headers: { Authorization: 'Bearer ' + protectedToken },
  });
  assert.equal(protectedIdentity.status, 200);
  assert.equal((await protectedIdentity.json()).device_id, protectedDevice);
  console.log('PASS a mismatched login receipt cannot retire the real separately signed-in device');
} finally {
  await browser?.close();
  await fixture?.close();
  await Promise.all([close(frontend), close(friends)]);
}
// The SDK can retain Node-only timers after the synthetic clients and listeners close.
process.exit(0);
