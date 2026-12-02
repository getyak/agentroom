import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { ChatTools } from '../apps/personal/server/chat-tools.mjs';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { createPersonalServer } from '../apps/personal/server/index.mjs';
import { Messenger } from '../apps/personal/server/messenger.mjs';
import { digest } from '../apps/personal/server/store.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to an isolated evidence directory');
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
const check = expect.configure({ timeout: 12_000 });
await mkdir(evidence, { recursive: true, mode: 0o700 });
const directory = await mkdtemp(join(evidence, 'web-room-approval-'));
const codes = new Map();
let clock = Date.now();
let friends, source, browser;

async function successful(response, label) {
  assert.equal(response.status(), 200, label);
  return response.json();
}

try {
  friends = await openFriendsService({ dataDir: join(directory, 'friends'), clock: () => clock,
    staticDir: resolve(process.env.AGENTROOM_FRIENDS_STATIC_DIR || 'apps/personal/dist'),
    sendCode: (email, code) => { codes.set(email, code); } });
  const endpoint = friends.origin + '/api/friends';
  const ownerEmail = 'web-local-room-owner@example.test';
  const sourceName = '验收 Mac';
  const sourceId = randomUUID();
  const agentId = 'agent_pi';
  const otherAgentId = 'agent_codex';
  const ownerToken = randomBytes(32).toString('base64url');
  async function bootstrap(action, input) {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json',
      Origin: friends.origin, Authorization: 'Bearer ' + ownerToken }, body: JSON.stringify({ action, ...input }) });
    assert.equal(response.status, 200, action);
    return response.json();
  }
  const enrollment = await bootstrap('auth-start', { email: ownerEmail });
  const enrolled = await bootstrap('auth-verify', { challengeId: enrollment.challengeId, code: codes.get(ownerEmail) });
  const actorCode = enrolled.profile.code;
  clock += 61_000;
  source = await createPersonalServer({ dataDir: join(directory, 'source'), port: 0, friendsOrigin: friends.origin,
    discoverLocalAgents: async () => ({ agents: ['pi', 'codex'].map(id => ({ id, name: id === 'pi' ? 'Pi' : 'Codex', installed: true,
      auth: { status: 'configured' }, execution: { supported: true } })) }),
    executeLocalAgent: async () => ({ markdown: '来自验收工作区的回复' }),
    mobileCompanion: { port: 0, publicOrigin: 'https://local-room-source.example.test', sourceId, ownerCode: actorCode,
      pairingCodeHash: digest(randomBytes(32).toString('base64url')), sourceName, agentIds: [agentId, otherAgentId],
      allowApprovals: true, allowWebChats: true, allowWebApprovalPreview: true, allowWebApprovalDecisions: true } });
  const local = await source.listen();
  async function mac(path, fields) {
    const response = await fetch(`http://127.0.0.1:${local.port}/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fields) });
    assert.ok(response.ok, `${path} returned ${response.status}`);
    return response.json();
  }
  const macChallenge = await mac('/friends', { action: 'auth-start', email: ownerEmail });
  await mac('/friends', { action: 'auth-verify', challengeId: macChallenge.challengeId, code: codes.get(ownerEmail) });
  await mac('/contacts/local', { agentIds: ['pi', 'codex'], clientId: randomUUID() });
  const direct = await mac('/chats', { kind: 'direct', memberIds: [agentId], clientId: randomUUID() });
  const runId = 'run_browser_room_review';
  const inputId = 'message_browser_room_review';
  source.store.updateThread(direct.id, thread => {
    thread.messages.push({ id: inputId, role: 'user', text: '请准备两个本机群聊申请。', contactId: 'self', recipientIds: thread.memberIds, attachments: [] });
    thread.runs.push({ id: runId, mode: 'codex', localAgentId: 'pi', contactId: agentId, status: 'running', messageId: inputId,
      participantMemberships: structuredClone(thread.members) });
  });
  const tools = new ChatTools(source.store, new Messenger(source.store));
  const room = title => tools.call({ threadId: direct.id, runId }, 'create_room', { name: title, memberIds: [otherAgentId] }, randomUUID());
  const acceptedTitle = '本机协作验收计划';
  const changedTitle = '本机先处理的申请';
  const rejectedTitle = '在浏览器拒绝的申请';
  const accepted = room(acceptedTitle), changed = room(changedTitle), rejected = room(rejectedTitle);
  const originalOnlyId = 'dec_browser_original_only';
  const privateText = 'PRIVATE_PREVIEW_NEVER_WEB';
  source.store.updateThread(direct.id, thread => {
    thread.runs.find(run => run.id === runId).status = 'completed';
    thread.decisions.push({ id: originalOnlyId, kind: 'provider_approval', authority: 'original_app_only', state: 'pending',
      title: privateText, preview: privateText, version: 1 });
  });
  await tools.close();
  clock += 61_000;

  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  async function signedBrowser(email) {
    const context = await browser.newContext({ viewport: { width: 430, height: 780 } });
    const post = (action, input) => context.request.post(endpoint, { headers: { Origin: friends.origin }, data: { action, ...input } });
    const { challengeId } = await successful(await post('auth-start', { email }), 'Start browser sign-in');
    const { auth, profile } = await successful(await post('auth-verify', { challengeId, code: codes.get(email) }), 'Verify browser sign-in');
    assert.equal(auth.signedIn, true);
    return { context, post, code: profile.code };
  }
  const owner = await signedBrowser(ownerEmail);
  assert.equal(owner.code, actorCode);
  await check.poll(async () => {
    const catalog = await successful(await owner.post('owned-agent-sources', { actorCode }), 'Read owned source');
    return catalog.sources.find(item => item.id === sourceId)?.webApprovalDecisions?.online;
  }, { timeout: 14_000 }).toBe(true);
  const page = await owner.context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const submissions = [];
  let recordedId, droppedReceipt = false;
  const groups = () => source.store.list('thread').filter(thread => thread.kind === 'group');
  await page.route('**/api/friends', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const input = route.request().postDataJSON();
    if (input.action === 'owned-workspace-submit' && input.operation === 'approval-answer') {
      const response = await route.fetch();
      const { requestId } = await successful(response, 'Submit actual approval');
      submissions.push({ input, requestId });
      recordedId ??= requestId;
      return route.fulfill({ response });
    }
    if (input.action !== 'owned-workspace-result' || input.requestId !== recordedId || droppedReceipt) return route.continue();
    const response = await route.fetch();
    const result = await successful(response, 'Get actual approval receipt');
    if (result.approvalReceipt?.state !== 'recorded') return route.fulfill({ response });
    assert.equal(groups().length, 1, 'The source committed before the response is lost');
    droppedReceipt = true;
    return route.abort('failed');
  });
  await page.goto(friends.origin + '/app?view=requests');
  const inbox = page.getByTestId('web-requests');
  const approvals = inbox.getByTestId('web-owned-approval-preview');
  const card = approvals.getByTestId('web-owned-approval-source').and(approvals.locator(`[data-source-id="${sourceId}"]`));
  const row = id => card.getByTestId('web-owned-approval-row').and(card.locator(`[data-approval-id="${id}"]`));
  const status = approvals.getByTestId('web-owned-approval-answer-status');
  const detail = async (decision, title) => {
    const opener = row(decision.decisionId).getByTestId('web-owned-approval-review-open');
    await check(opener).toHaveAccessibleName('查看详情');
    await opener.press('Enter');
    await check(opener).toHaveAttribute('aria-expanded', 'true');
    const review = approvals.getByTestId('web-owned-approval-review');
    await check(review).toHaveAccessibleName('创建空的本机群聊');
    await check(review.getByTestId('web-owned-approval-room-title')).toHaveText(title);
    await check(review.getByTestId('web-owned-approval-room-member')).toHaveText(['Codex', 'Pi', '本人']);
    return review;
  };
  await check(inbox).toBeVisible();
  await check(card).toContainText(sourceName);
  await check(row(originalOnlyId)).toContainText('在原应用处理');
  await check(row(originalOnlyId).getByTestId('web-owned-approval-review-open')).toHaveCount(0);
  await check(inbox).not.toContainText(privateText);
  const firstReview = await detail(accepted, acceptedTitle);
  await check.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('创建空的本机群聊');
  const approve = firstReview.getByTestId('web-owned-approval-approve');
  await check(approve).toHaveAccessibleName('创建本机群聊');
  await check(firstReview.getByTestId('web-owned-approval-reject')).toHaveAccessibleName('不执行');
  assert.ok((await approve.boundingBox())?.height >= 44);
  if (process.env.AGENTROOM_REQUESTS_CAPTURE === '1') {
    await firstReview.screenshot({ path: join(evidence, 'web-local-room-approval-430.png'), animations: 'disabled' });
  }
  await approve.press('Enter');
  await check(firstReview.getByTestId('web-owned-approval-review-status')).toContainText('来源尚未确认');
  assert.equal(droppedReceipt, true);
  assert.equal(submissions.length, 1);
  await page.getByTestId('web-requests-refresh').press('Enter');
  await check(row(accepted.decisionId)).toHaveCount(0);
  await check(firstReview.getByTestId('web-owned-approval-answer-retry')).toBeVisible();
  await firstReview.getByTestId('web-owned-approval-answer-retry').press('Enter');
  await check(status).toHaveText('来源 Mac 已记录创建群聊的决定。');
  await check(status).toBeFocused();
  await check(row(accepted.decisionId)).toHaveCount(0);
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[1], submissions[0]);
  assert.equal(groups().length, 1);
  assert.equal(groups()[0].title, acceptedTitle);
  assert.deepEqual([...groups()[0].memberIds].sort(), [otherAgentId, agentId, 'self']);
  assert.deepEqual(groups()[0].messages, []);
  assert.deepEqual(groups()[0].runs, []);
  console.log('PASS actual source review shows exact title and members, and retry of a lost committed receipt creates one empty local room');

  const secondReview = await detail(changed, changedTitle);
  await mac('/decisions/' + changed.decisionId, { choice: 'reject', version: 1, clientId: randomUUID() });
  await secondReview.getByTestId('web-owned-approval-approve').press('Enter');
  await check(status).toHaveText('审批已变更，请从来源核对。');
  assert.equal(groups().length, 1);
  assert.deepEqual(errors, []);
  console.log('PASS a competing native decision wins and a stale browser review creates no additional room');

  const rejectedReview = await detail(rejected, rejectedTitle);
  await rejectedReview.getByTestId('web-owned-approval-reject').press('Enter');
  await check(status).toHaveText('来源 Mac 已记录不执行。');
  await check(row(rejected.decisionId)).toHaveCount(0);
  assert.equal(groups().length, 1);
  console.log('PASS a browser decline is recorded at the source and creates no room');

  const outsider = await signedBrowser('web-local-room-outsider@example.test');
  assert.notEqual(outsider.code, actorCode);
  const other = await outsider.context.newPage();
  await other.goto(friends.origin + '/app?view=requests');
  const otherInbox = other.getByTestId('web-owned-approval-preview');
  await check(otherInbox).toContainText('当前账号没有发布的工作区');
  await check(otherInbox.getByTestId('web-owned-approval-review-open')).toHaveCount(0);
  await check(otherInbox).not.toContainText(acceptedTitle);
  assert.equal((await outsider.post('owned-workspace-result', { actorCode: outsider.code, sourceId, requestId: recordedId })).status(), 404);
  console.log('PASS another Friends account cannot display owner approval details or read the exact receipt');
} finally {
  try { await browser?.close(); }
  finally {
    try { await source?.close(); }
    finally {
      try { await friends?.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    }
  }
}
