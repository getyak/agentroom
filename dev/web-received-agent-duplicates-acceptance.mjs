import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence?.startsWith('/Volumes/DataSSD/BuildArtifacts/managed/'), 'Use a managed evidence directory');
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
const dataDir = await mkdtemp(join(evidence, 'friends-'));
const codes = new Map();
let clock = Math.floor(Date.now() / 60_000) * 60_000 + 1_000;
const fixtureTime = clock;
const name = '同名试验 Agent';
let browser, service;

try {
  service = await openFriendsService({
    dataDir, clock: () => clock, staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    sendCode: async (email, code) => { codes.set(email, code); },
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  async function call(context, action, fields, token) {
    const response = await context.request.post(service.origin + '/api/friends', {
      headers: { Origin: service.origin, ...(token && { Authorization: 'Bearer ' + token }) },
      data: { action, ...fields },
    });
    assert.equal(response.status(), 200, action);
    return response.json();
  }
  async function login(tag, native) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const email = tag + '@example.test';
    const device = native ? randomBytes(32).toString('base64url') : undefined;
    const { challengeId } = await call(context, 'auth-start', { email }, device);
    const signed = await call(context, 'auth-verify', { challengeId, code: codes.get(email), name: tag }, device);
    assert.equal(signed.auth.signedIn, true);
    return { context, email, code: signed.profile.code, token: signed.sessionToken };
  }
  const owner = await login('fixture-owner', true);
  const secondOwner = await login('fixture-second-owner', true);
  const viewer = await login('fixture-recipient', false);
  const localAgentId = randomUUID();
  async function share(source) {
    const { card } = await call(source.context, 'card-create', {
      clientId: randomUUID(), localAgentId, name, audience: 'email', recipient: viewer.email,
    }, source.token);
    return card;
  }
  const twins = [await share(owner), await share(owner)].sort((a, b) => a.id < b.id ? -1 : 1);
  assert.notEqual(twins[0].id, twins[1].id);
  assert.ok(twins.every(card => card.createdAt === fixtureTime));
  const otherOwner = await share(secondOwner);
  clock += 60_000;
  const otherTime = await share(owner);

  const page = await viewer.context.newPage();
  page.setDefaultTimeout(6_000);
  const exceptions = [];
  page.on('pageerror', error => { exceptions.push(error.name); });
  const row = (section, id) => section.getByTestId('received-agent-row').and(section.locator(`[data-invitation-id="${id}"]`));
  const inbox = page.getByTestId('web-agent-requests');
  const history = page.getByTestId('web-contacts').getByTestId('received-agent-invitations');
  const start = view => page.goto(service.origin + '/app?view=' + view);
  const list = () => call(viewer.context, 'card-received', { actorCode: viewer.code }).then(result => result.invitations);
  const snapshotOrdinals = section => Promise.all(twins.map(async (card, index) => {
    const label = row(section, card.id).getByTestId('received-agent-share-number');
    await expect(label).toHaveText(`分享 ${index + 1}`);
    return label.textContent();
  }));
  const assertContext = async (action, cardId, source, ordinal) => {
    const description = await action.evaluate(element => (element.getAttribute('aria-describedby') ?? '').split(/\s+/)
      .filter(Boolean).map(id => {
        const target = document.getElementById(id);
        return { text: target?.textContent, invitationId: target?.closest('[data-invitation-id]')?.getAttribute('data-invitation-id') };
      }));
    assert.ok(description.some(item => item.text?.includes(source.code)), 'The exact owner is announced.');
    assert.ok(description.some(item => item.text?.includes(name)), 'The effective Agent name is announced.');
    assert.ok(description.some(item => item.invitationId === cardId && item.text?.includes(`分享 ${ordinal}`)),
      'The action description points to its own invitation row.');
    assert.ok(description.every(item => !item.invitationId || item.invitationId === cardId));
  };

  await start('requests');
  await expect(inbox.getByTestId('received-agent-row')).toHaveCount(4);
  const accepts = twins.map(card => row(inbox, card.id).getByTestId('received-agent-accept'));
  await accepts[0].focus();
  await expect(accepts[0]).toBeFocused();
  await inbox.screenshot({ path: join(evidence, 'pending-390-keyboard.png'), animations: 'disabled' });
  const records = await list();
  const matching = records.filter(item => twins.some(card => card.id === item.id));
  assert.equal(matching.length, 2);
  assert.equal(matching[0].agent.id, matching[1].agent.id);
  assert.equal(matching[0].createdAt, matching[1].createdAt);
  const originalOrdinals = await snapshotOrdinals(inbox);
  for (const ordinary of [otherOwner, otherTime]) {
    await expect(row(inbox, ordinary.id).getByTestId('received-agent-share-number')).toHaveCount(0);
  }
  for (const [index, action] of accepts.entries()) {
    await expect(action).toHaveAccessibleName(`接受 ${name} 的 Agent 邀请（分享 ${index + 1}）`);
    await assertContext(action, twins[index].id, owner, index + 1);
  }
  const ordinaryAccept = row(inbox, otherOwner.id).getByTestId('received-agent-accept');
  await expect(ordinaryAccept).toHaveAccessibleName(`接受 ${name} 的 Agent 邀请`);
  await expect(ordinaryAccept).toHaveAccessibleDescription(new RegExp(secondOwner.code));
  await page.reload();
  assert.deepEqual(await snapshotOrdinals(inbox), originalOrdinals);
  await accepts[0].focus();
  await page.keyboard.press('Tab');
  await expect(row(inbox, twins[0].id).getByTestId('received-agent-decline')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(accepts[0]).toBeFocused();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await inbox.screenshot({ path: join(evidence, 'pending-390-keyboard.png'), animations: 'disabled' });
  await page.keyboard.press('Enter');
  await expect(row(inbox, twins[0].id)).toHaveCount(0);
  await expect(row(inbox, twins[1].id)).toHaveAttribute('data-status', 'pending');
  await expect(row(inbox, twins[1].id).getByTestId('received-agent-share-number')).toHaveCount(0);
  const afterFirst = await list();
  assert.equal(afterFirst.find(item => item.id === twins[0].id)?.status, 'accepted');
  assert.equal(afterFirst.find(item => item.id === twins[1].id)?.status, 'pending');
  await accepts[1].focus();
  await page.keyboard.press('Enter');
  await expect(row(inbox, twins[1].id)).toHaveCount(0);
  console.log('PASS two same-second pending rows have stable distinct keyboard labels and act on the exact original IDs');

  const accepted = await list();
  const selected = twins.map(card => accepted.find(item => item.id === card.id));
  assert.ok(selected.every(item => item?.status === 'accepted' && item.conversationId && item.url));
  assert.notEqual(selected[0].conversationId, selected[1].conversationId);
  const messages = ['第一份邀请的独立会话', '第二份邀请的独立会话'];
  for (const [index, card] of twins.entries()) {
    await call(viewer.context, 'card-send', { token: card.token, conversationId: selected[index].conversationId,
      text: messages[index], clientId: randomUUID() });
  }
  await start('contacts');
  assert.deepEqual(await snapshotOrdinals(history), originalOrdinals);
  for (const ordinary of [otherOwner, otherTime]) {
    await expect(row(history, ordinary.id).getByTestId('received-agent-share-number')).toHaveCount(0);
  }
  const firstOpen = row(history, twins[0].id).getByTestId('received-agent-open');
  await firstOpen.focus();
  await expect(firstOpen).toBeFocused();
  await history.screenshot({ path: join(evidence, 'contacts-390-keyboard.png'), animations: 'disabled' });
  for (const [index, card] of twins.entries()) {
    const open = row(history, card.id).getByTestId('received-agent-open');
    await expect(open).toHaveAccessibleName(`打开对话（分享 ${index + 1}）`);
    await assertContext(open, card.id, owner, index + 1);
    await expect(open).toHaveAttribute('href', selected[index].url);
    await open.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(selected[index].url);
    await expect(page.getByTestId('agent-share-timeline')).toContainText(messages[index]);
    await expect(page.getByTestId('agent-share-timeline')).not.toContainText(messages[1 - index]);
    await start('contacts');
  }
  assert.deepEqual(exceptions, []);
  console.log('PASS grouped Contacts preserves both labels and opens two distinct authorized conversations at 390 px');
} finally {
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
