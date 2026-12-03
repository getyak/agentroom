import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to an isolated evidence directory');
process.umask(0o077);
await mkdir(evidence, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(evidence, 'account-drafts-'));
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
const codes = new Map();
let clock = Date.now(), service, browser;

try {
  service = await openFriendsService({
    dataDir, clock: () => clock,
    staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    sendCode: async (email, code) => { codes.set(email, code); },
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' && { channel: 'chrome' }) });
  const act = async (context, action, fields) => {
    const response = await context.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin }, data: { action, ...fields },
    });
    assert.equal(response.status(), 200, action);
    return response.json();
  };
  async function signIn(name) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const email = name.toLowerCase().replaceAll(' ', '-') + '@example.test';
    clock += 61_000;
    const { challengeId } = await act(context, 'auth-start', { email });
    const state = await act(context, 'auth-verify', { challengeId, code: codes.get(email), name });
    assert.equal(state.conversationDrafts, true);
    return { context, code: state.profile.code };
  }

  const first = await signIn('Draft Owner'), second = await signIn('Draft Owner'), peer = await signIn('Draft Peer');
  assert.equal(first.code, second.code);
  const { relationship } = await act(first.context, 'request', { code: peer.code, version: 0 });
  await act(peer.context, 'respond', { code: first.code, decision: 'accept', version: relationship.version });
  await act(peer.context, 'send', { code: first.code, text: 'Hello from the contact', clientId: randomUUID() });
  const { room } = await act(peer.context, 'group-create', { title: 'Shared planning', people: [first.code], clientId: randomUUID() });
  await act(first.context, 'group-answer', { groupId: room.id, decision: 'join' });

  const errors = [];
  const open = async (identity, key, input) => {
    const page = await identity.context.newPage();
    page.on('pageerror', error => errors.push(error.name));
    await page.goto(service.origin + '/app?' + key);
    await expect(page.getByTestId(input)).toBeVisible();
    return page;
  };
  const direct = 'direct/' + peer.code;
  const draftOf = async (identity, key) =>
    (await act(identity.context, 'conversation-draft', { actorCode: identity.code, key })).draft.text;
  const a = await open(first, 'person=' + peer.code, 'friends-message-input');
  const b = await open(second, 'person=' + peer.code, 'friends-message-input');
  const c = await open(peer, 'person=' + first.code, 'friends-message-input');
  const composer = page => page.getByTestId('friends-message-input');
  await composer(a).fill('Continue this private draft on another device');
  await expect.poll(() => draftOf(first, direct)).toBe('Continue this private draft on another device');
  await expect(composer(b)).toHaveValue('Continue this private draft on another device');
  await expect(composer(c)).toHaveValue('');
  assert.equal(await draftOf(peer, 'direct/' + first.code), '');
  await b.reload();
  await expect(composer(b)).toHaveValue('Continue this private draft on another device');
  console.log('PASS two verified browser sessions restore the same private draft across reload; the contact sees an empty composer');

  await first.context.setOffline(true);
  await composer(a).fill('Offline edit from the first device');
  await composer(b).fill('A different edit from the second device');
  await expect.poll(() => draftOf(second, direct)).toBe('A different edit from the second device');
  await first.context.setOffline(false);
  await expect(a.getByTestId('account-draft-conflict')).toBeVisible();
  await expect(composer(a)).toHaveValue('Offline edit from the first device');
  await a.getByTestId('account-draft-keep-local').click();
  await expect(composer(b)).toHaveValue('Offline edit from the first device');
  await a.getByTestId('friends-send').click();
  await expect(composer(b)).toHaveValue('');
  await expect.poll(() => draftOf(second, direct)).toBe('');
  const inbox = await act(peer.context, 'messages', { code: first.code });
  assert.equal(inbox.messages.filter(item => item.text === 'Offline edit from the first device').length, 1);
  console.log('PASS a competing offline edit survives, the explicit choice syncs, and sending clears exactly one private draft');

  const lateText = 'A verified send can finish after leaving the composer';
  let accepted = false;
  const release = Promise.withResolvers();
  const releaseDraftWrite = Promise.withResolvers();
  const routeSend = async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const data = route.request().postDataJSON();
    if (data?.action === 'conversation-draft-set' && data.text === lateText) {
      const response = await route.fetch();
      await releaseDraftWrite.promise;
      await route.fulfill({ response });
      return;
    }
    if (data?.action !== 'send') return route.fallback();
    const response = await route.fetch();
    accepted = response.ok();
    await release.promise;
    await route.fulfill({ response });
  };
  await a.route(service.origin + '/api/friends', routeSend);
  try {
    await composer(a).fill(lateText);
    // The authoritative store and other device have the edit while the originating composer still awaits its write receipt.
    await expect(composer(b)).toHaveValue(lateText);
    await a.getByTestId('friends-send').click();
    await expect.poll(() => accepted).toBe(true);
    await a.getByTestId('web-nav-contacts').click();
    await expect(composer(a)).toHaveCount(0);
    release.resolve();
    await expect(composer(b)).toHaveValue('');
    const result = await act(peer.context, 'messages', { code: first.code });
    assert.equal(result.messages.filter(item => item.text === lateText).length, 1);
    console.log('PASS a positive receipt after navigation clears the exact edit while its draft write response is still in flight');
  } finally {
    release.resolve();
    releaseDraftWrite.resolve();
    await a.unrouteAll({ behavior: 'wait' });
  }

  const groupA = await open(first, 'group=' + room.id, 'friends-group-input');
  const groupB = await open(second, 'group=' + room.id, 'friends-group-input');
  await groupA.getByTestId('friends-group-input').fill('A private group draft');
  await expect(groupB.getByTestId('friends-group-input')).toHaveValue('A private group draft');
  assert.equal(await draftOf(peer, 'group/' + room.id), '');
  await expect(composer(b)).toHaveValue('');
  assert.deepEqual(errors, []);
  console.log('PASS a joined group restores its account draft without mixing the direct or another member’s composer');
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { force: true, recursive: true });
}
