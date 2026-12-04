import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { launchDesktopTest } from './desktop-test-env.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { _electron, expect } = requireDesktop('@playwright/test');
const { AGENTROOM_AGENT_CARD_STATIC_DIR, AGENTROOM_NATIVE_ROOT, AGENTROOM_EVIDENCE_DIR } = process.env;
if (![AGENTROOM_AGENT_CARD_STATIC_DIR, AGENTROOM_NATIVE_ROOT, AGENTROOM_EVIDENCE_DIR].every(Boolean)) {
  throw new Error('Set the guarded site, native app root, and evidence directories');
}
const dataDir = await mkdtemp(join(AGENTROOM_EVIDENCE_DIR, 'agent-card-native-'));
let service;
let application;
const token = () => randomBytes(32).toString('base64url');

try {
  const codes = new Map();
  service = await openFriendsService({ dataDir: join(dataDir, 'friends'), staticDir: resolve(AGENTROOM_AGENT_CARD_STATIC_DIR),
    sendCode: async (email, value) => { codes.set(email, value); } });
  let ownerToken = token();
  const endpoint = `${service.origin}/api/friends`;
  async function action(action, input = {}, browser = false) {
    const response = await fetch(endpoint, { method: 'POST', headers: { Origin: service.origin, 'Content-Type': 'application/json',
      ...(browser ? (guestCookie && { Cookie: guestCookie }) : { Authorization: `Bearer ${ownerToken}` }) },
    body: JSON.stringify({ action, ...input }) });
    const result = await response.json();
    assert.equal(response.status, 200, `${action}: ${result.error?.code || response.status}`);
    if (browser && response.headers.has('set-cookie')) guestCookie = response.headers.get('set-cookie').split(';')[0];
    return result;
  }
  let guestCookie;
  const ownerEmail = 'native-card-owner@example.test';
  const { challengeId } = await action('auth-start', { email: ownerEmail });
  const owner = await action('auth-verify', { challengeId, code: codes.get(ownerEmail), name: 'Native card owner' });
  ownerToken = owner.sessionToken;
  const { card } = await action('card-create', { clientId: randomUUID(), localAgentId: 'agent_codex', name: 'Native test Agent',
    description: 'Synthetic native acceptance', audience: 'public',
    onboarding: { welcome: 'Bring a note to try this Agent.', starters: ['Summarize a sample note.'],
      motion: { entrance: 'rise', avatar: 'float', cue: 'glow' } },
    profile: { harness: 'codex', color: 'teal', icon: 'auto', model: { name: 'native-model', provider: 'openai' } } });
  await action('card-open', { token: card.token, nickname: 'Guest' }, true);
  await action('card-send', { token: card.token, clientId: randomUUID(), text: 'Hello from the Web' }, true);
  const { requests } = await action('card-inbox');
  await action('card-decide', { conversationId: requests[0].id, requestId: requests[0].requestId, decision: 'once' });
  const { jobs } = await action('card-work');
  const claim = { jobId: jobs[0].id, claim: token() };
  await action('card-claim', claim);
  await action('card-finish', { ...claim, text: 'Reply for the same conversation' });
  const { handoff } = await action('card-handoff', { token: card.token }, true);

  application = await launchDesktopTest(_electron, {
    args: [resolve(AGENTROOM_NATIVE_ROOT)],
    env: { ...process.env, AGENTSTUDIO_USER_DATA_DIR: join(dataDir, 'profile'), AGENTSTUDIO_MOCK_KEYCHAIN: '1',
      AGENTROOM_FRIENDS_URL: service.origin, AGENTSTUDIO_WORKSPACE: 'personal', TMPDIR: dataDir },
    ...(process.env.AGENTROOM_NATIVE_ELECTRON && { executablePath: process.env.AGENTROOM_NATIVE_ELECTRON }),
  }, { runtimePath: process.env.AGENTROOM_NATIVE_ELECTRON });
  const page = await application.firstWindow();
  const target = `agentroom://friends?origin=${encodeURIComponent(service.origin)}#card=${card.token}&handoff=${handoff}`;
  const windowPromise = application.waitForEvent('window');
  await application.evaluate(({ app }, url) => { app.emit('open-url', { preventDefault() {} }, url); }, target);
  const cardWindow = await windowPromise;
  await expect(cardWindow.getByTestId('agent-share-name')).toHaveText('Native test Agent');
  await expect(cardWindow.getByTestId('agent-share-message-agent')).toContainText('Reply for the same conversation');
  await cardWindow.getByTestId('agent-share-profile-open').click();
  await expect(cardWindow.getByTestId('agent-shared-model')).toContainText('native-model');
  await expect(cardWindow.getByTestId('agent-shared-profile').getByTestId('agent-share-welcome')).toHaveText('Bring a note to try this Agent.');
  await expect(cardWindow.getByTestId('agent-shared-profile').getByTestId('agent-share-description')).toHaveText('Synthetic native acceptance');
  await cardWindow.getByTestId('personal-modal-close').click();
  await expect(cardWindow.getByTestId('agent-share-open-mac')).toHaveCount(0);
  assert.equal(await cardWindow.evaluate(() => typeof window.agentStudioPersonal), 'undefined');
  assert.equal(await cardWindow.evaluate(() => typeof window.require), 'undefined');
  await expect.poll(() => cardWindow.url()).not.toContain('handoff');
  await cardWindow.reload();
  await expect(cardWindow.getByTestId('agent-share-message-agent')).toContainText('Reply for the same conversation');
  console.log('PASS Electron open-url handler, isolated window, same conversation and reload');
  await expect(page.getByTestId('im-app')).toBeVisible({ timeout: 20_000 });
  const request = input => page.evaluate(command => window.agentStudioPersonal.request(command), input);
  await expect.poll(async () => {
    const { status, body } = await request({ path: '/api/bootstrap', method: 'GET' });
    return status === 200 ? { status } : { status, code: body?.error?.code };
  }, { timeout: 30_000 }).toEqual({ status: 200 });
  const prepared = await request({ path: '/api/workspace/onboarding', method: 'POST',
    body: { action: 'complete', name: 'Native share acceptance', clientId: randomUUID() } });
  assert.equal(prepared.status, 200);
  await page.reload();
  await expect(page.getByTestId('im-nav-contacts')).toBeVisible({ timeout: 20_000 });

  const recipient = 'native-card-recipient@example.test';
  const outsider = 'native-card-outsider@example.test';
  async function shareWith(email, name, requireApproval = false) {
    const { card } = await action('card-create', {
      clientId: randomUUID(), localAgentId: 'agent_codex', audience: 'email', recipient: email, name, requireApproval,
    });
    return card;
  }
  const acceptedCard = await shareWith(recipient, 'Targeted Agent');
  const declinedCard = await shareWith(recipient, 'Declined Agent');
  const revokedCard = await shareWith(recipient, 'Revoked Agent');
  const otherCard = await shareWith(outsider, 'Other account Agent');
  const invitations = page.getByTestId('received-agent-invitations');
  const row = card => invitations.getByTestId('received-agent-row').and(page.locator(`[data-invitation-id="${card.id}"]`));
  async function signIntoFriends(email, name) {
    await page.getByTestId('im-nav-contacts').click();
    await page.getByTestId('im-friends-open').click();
    await page.getByTestId('friends-account-email').fill(email);
    await page.getByTestId('friends-account-start').click();
    const input = page.getByTestId('friends-account-code');
    await expect(input).toBeVisible();
    await input.fill(codes.get(email));
    await page.getByTestId('friends-account-name').fill(name);
    await page.getByTestId('friends-account-verify').click();
    await expect(invitations).toBeVisible();
  }
  await signIntoFriends(recipient, 'Native card recipient');
  const ownerGroup = invitations.getByTestId('received-agent-owner');
  await expect(ownerGroup).toHaveAttribute('data-owner-code', owner.profile.code);
  await expect(ownerGroup.getByTestId('received-agent-card')).toHaveCount(1);
  await expect(ownerGroup.getByTestId('received-agent-row')).toHaveCount(3);
  await expect(row(acceptedCard)).toContainText(acceptedCard.name);
  const localAccount = (await request({ path: '/api/friends', method: 'GET' })).body;
  const legacyLabel = await request({ path: '/api/contact-labels', method: 'POST', body: {
    action: 'assign', target: JSON.stringify(['friends', localAccount.origin, localAccount.profile.code, owner.profile.code]), name: 'Legacy',
  } });
  assert.equal(legacyLabel.status, 200);
  await page.reload();
  await page.getByTestId('im-nav-contacts').click();
  await page.getByTestId('im-friends-open').click();
  await expect(ownerGroup).toHaveAttribute('data-owner-code', owner.profile.code);
  await ownerGroup.getByTestId('received-agent-owner-preferences').click();
  const preferences = ownerGroup.getByTestId('friend-contact-preferences');
  await preferences.getByTestId('friend-contact-preferences-edit').click();
  const oldTag = preferences.getByTestId('friend-contact-label-remove-legacy');
  await expect(oldTag).toBeVisible();
  await preferences.getByTestId('friend-contact-alias').fill('Original Mac contact');
  await preferences.getByTestId('friend-contact-preferences-save').click();
  await expect(preferences.getByTestId('friend-contact-preferences-summary')).toContainText('Original Mac contact');
  const classifiedAccount = (await request({ path: '/api/friends', method: 'GET' })).body;
  const aliasOnly = classifiedAccount.contactPreferences.find(item => item.code === owner.profile.code);
  assert.equal(Object.hasOwn(aliasOnly, 'labelsSet'), false);
  assert.equal(classifiedAccount.contactLabelsSet.includes(owner.profile.code), false);
  assert.deepEqual(aliasOnly.labels, []);
  await preferences.getByTestId('friend-contact-preferences-edit').click();
  await oldTag.click();
  await preferences.getByTestId('friend-contact-preferences-save').click();
  await expect(preferences.getByTestId('friend-contact-preferences-edit')).toBeVisible();
  await page.reload();
  await page.getByTestId('im-nav-contacts').click();
  await page.getByTestId('im-friends-open').click();
  await ownerGroup.getByTestId('received-agent-owner-preferences').click();
  await preferences.getByTestId('friend-contact-preferences-edit').click();
  await expect(oldTag).toHaveCount(0);
  await preferences.getByTestId('friend-contact-alias').fill('Native research partner');
  await preferences.getByTestId('friend-contact-note').fill('Confirm the next draft');
  await preferences.getByTestId('friend-contact-label').fill('Research');
  await preferences.getByTestId('friend-contact-label-add').click();
  await preferences.getByTestId('friend-contact-favorite').check();
  await preferences.getByTestId('friend-contact-preferences-save').click();
  await expect(preferences.getByTestId('friend-contact-preferences-summary')).toContainText('Confirm the next draft');
  await ownerGroup.getByTestId('received-agent-owner-preferences').click();
  await expect(ownerGroup).toContainText('Native research partner');
  await invitations.getByTestId('received-agent-contact-filter').selectOption({ label: 'Research' });
  await expect(ownerGroup).toContainText('Research');
  console.log('PASS Electron received Agent owner preferences through the desktop account IPC');
  for (const card of [acceptedCard, declinedCard, revokedCard]) {
    await expect(row(card)).toHaveAttribute('data-invitation-id', card.id);
    await expect(row(card)).toHaveAttribute('data-status', 'pending');
  }
  await expect(row(otherCard)).toHaveCount(0);

  await row(declinedCard).getByTestId('received-agent-decline').click();
  await expect(row(declinedCard)).toHaveAttribute('data-status', 'declined');
  await expect(row(declinedCard).getByTestId('received-agent-open')).toHaveCount(0);
  await action('card-revoke', { cardId: revokedCard.id });
  await page.getByTestId('friends-refresh').click();
  await expect(row(revokedCard)).toHaveCount(0, { timeout: 15_000 });
  await row(acceptedCard).getByTestId('received-agent-accept').click();
  await expect(row(acceptedCard)).toHaveAttribute('data-status', 'accepted');

  async function openReceivedChat() {
    const [chat] = await Promise.all([
      application.waitForEvent('window'),
      row(acceptedCard).getByTestId('received-agent-open').click(),
    ]);
    await expect(chat.getByTestId('agent-share-name')).toHaveText('Targeted Agent');
    await expect(chat.getByTestId('agent-share-conversation')).toHaveAttribute('data-access', 'allowed');
    await expect.poll(() => chat.url()).not.toContain('handoff');
    assert.equal(await chat.evaluate(() => typeof window.agentStudioPersonal), 'undefined');
    return chat;
  }
  const receivedChat = await openReceivedChat();
  const visitorMessage = 'Keep this message in the same received chat';
  await receivedChat.getByTestId('agent-share-message-input').fill(visitorMessage);
  await receivedChat.getByTestId('agent-share-send').click();
  await expect(receivedChat.getByTestId('agent-share-message-visitor')).toContainText(visitorMessage);
  const reopened = await openReceivedChat();
  await expect.poll(() => receivedChat.isClosed()).toBe(true);
  await expect(reopened.getByTestId('agent-share-message-visitor')).toContainText(visitorMessage);

  const gatedCard = await shareWith(recipient, 'Approval required Agent', true);
  await page.getByTestId('friends-refresh').click();
  await row(gatedCard).getByTestId('received-agent-accept').click();
  const [gatedChat] = await Promise.all([
    application.waitForEvent('window'),
    row(gatedCard).getByTestId('received-agent-open').click(),
  ]);
  const question = 'Withdraw this request from the native approvals list';
  await gatedChat.getByTestId('agent-share-message-input').fill(question);
  await gatedChat.getByTestId('agent-share-send').click();
  await expect(gatedChat.getByTestId('agent-share-conversation')).toHaveAttribute('data-access', 'pending');
  await gatedChat.close();
  await page.getByTestId('personal-modal-close').click();
  await page.getByTestId('im-nav-approvals').click();
  await page.getByTestId('im-filter-outgoing').click();
  const receipt = page.getByTestId('sent-agent-request').filter({ hasText: question });
  await expect(receipt).toHaveAttribute('data-status', 'pending');
  await expect(page.getByTestId('im-approval-empty')).toHaveCount(0);
  await receipt.getByTestId('sent-agent-withdraw').click();
  await expect(receipt).toHaveAttribute('data-status', 'withdrawn');
  const [reopenedRequest] = await Promise.all([
    application.waitForEvent('window'),
    receipt.getByTestId('sent-agent-open').click(),
  ]);
  const reopenedMessage = reopenedRequest.getByTestId('agent-share-message-visitor').filter({ hasText: question });
  await expect(reopenedMessage.getByTestId('agent-share-message-withdrawn')).toBeVisible();
  console.log('PASS Electron outgoing list withdraws the request and opens the exact original conversation');

  await page.getByTestId('im-profile').click();
  await page.getByTestId('im-me-account-settings').click();
  await page.getByTestId('friends-account-logout').click();
  await Promise.all([
    reopenedRequest.waitForEvent('close'),
    page.getByTestId('im-me-confirm-sign-out').click(),
  ]);
  await expect(page.getByTestId('im-me-account')).toHaveAttribute('data-status', 'signed-out');
  await page.getByTestId('personal-modal-close').click();
  await signIntoFriends(outsider, 'Different desktop account');
  await expect(row(otherCard)).toHaveAttribute('data-status', 'pending');
  await expect(invitations.getByTestId('received-agent-row')).toHaveCount(1);
  console.log('PASS Electron received invitations, accept, decline, revoke, same chat reopen and account isolation');
  const model = process.env.AGENTROOM_AGENT_CARD_REAL_MODEL;
  if (model) {
    await request({ path: '/api/contacts', method: 'GET' });
    const preparedAgent = await request({ path: '/api/contacts', method: 'POST',
      body: { clientId: randomUUID(), kind: 'agent', name: 'Native publisher', handle: 'publisher',
        binding: { type: 'local', localAgentId: 'codex' },
        configuration: { modelMode: 'fixed', provider: 'openai', model, thinking: 'low' } } });
    assert.equal(preparedAgent.status, 201);
    assert.equal(preparedAgent.body.availability, 'ready', preparedAgent.body.configurationError);
    await page.getByTestId('personal-modal-close').click();
    await page.reload();
    await page.getByTestId('im-nav-contacts').click();
    await page.getByTestId(`im-contact-${preparedAgent.body.id}`).click();
    await page.getByTestId('im-agent-profile-open').click();
    await page.getByTestId('im-agent-profile').getByTestId('im-agent-share').click();
    await page.getByTestId('im-agent-sharing-public').check();
    await page.getByTestId('im-agent-share-duration').selectOption('1d');
    await page.getByTestId('im-agent-sharing-create').click();
    const status = page.getByTestId('agent-share-management-status');
    await expect(status).toHaveAttribute('data-status', 'public_link');
    const { body: { cards } } = await request({ path: '/api/friends', method: 'POST', body: { action: 'card-list' } });
    const share = cards.find(card => card.localAgentId === preparedAgent.body.id);
    assert.ok(share);
    const renewalCard = page.getByTestId('im-agent-share-card').and(page.locator(`[data-share-id="${share.id}"]`));
    await renewalCard.getByTestId('im-agent-share-renew').click();
    await renewalCard.getByTestId('im-agent-share-renew-duration').selectOption('1d');
    await renewalCard.getByTestId('im-agent-share-renew-confirm').click();
    await expect.poll(async () => (await request({ path: '/api/friends', method: 'POST', body: { action: 'card-list' } })).body.cards
      .find(card => card.id === share.id)).toMatchObject({ url: share.url, token: share.token, expiresAt: share.expiresAt + 86_400_000 });
    await expect(renewalCard.getByTestId('im-agent-share-renew-confirm')).toHaveCount(0);
    const { conversation } = await action('card-open', { token: share.token, nickname: 'Share status visitor' }, true);
    await action('card-send', { token: share.token, conversationId: conversation.id, clientId: randomUUID(), text: 'Please review my access request.' }, true);
    await page.getByTestId('im-agent-sharing-refresh').click();
    await expect(page.getByTestId('im-agent-sharing-management')).toContainText('1 条访客申请待处理');
    await page.getByTestId('im-agent-sharing-revoke').click();
    await page.getByTestId('im-agent-sharing-revoke-confirm').click();
    await expect(status).toHaveCount(0);
    console.log('PASS Electron publisher extends the same link, sees the actual visitor request count and revokes the source share');
  }
} finally {
  await application?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
