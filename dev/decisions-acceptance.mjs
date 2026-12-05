// Synthetic approvals only: the fixture never invokes a real model or account.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createPersonalServer } from '../apps/personal/server/index.mjs';

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, expect } = requireDesktop('@playwright/test');
const parent = resolve(process.env.AGENTROOM_DECISIONS_EVIDENCE_DIR || 'output/playwright/decisions');
await mkdir(parent, { recursive: true });
const output = await mkdtemp(join(parent, 'browser-'));
const calls = [], checks = [], errors = [];
const remote = http.createServer(async (request, response) => {
  let body = ''; for await (const chunk of request) body += chunk;
  try {
    const rpc = JSON.parse(body); let result;
    if (rpc.method === 'notifications/initialized') { response.writeHead(202).end(); return; }
    if (rpc.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'Synthetic approvals', version: '1' } };
    else if (rpc.method === 'tools/list') result = { tools: [{ name: 'write_note', inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } } }] };
    else if (rpc.method === 'tools/call') { calls.push(rpc); result = { content: [{ type: 'text', text: 'Synthetic result saved by the local fixture.' }] }; }
    else throw new Error('Unsupported fixture request');
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  } catch { response.writeHead(400).end(); }
});
let app, browser;
const action = { toolName: 'write_note', arguments: { text: 'Exact synthetic content' } };
const check = name => { checks.push(name); console.log(`PASS ${name}`); };
try {
  await new Promise(resolveListen => remote.listen(0, '127.0.0.1', resolveListen));
  app = await createPersonalServer({ dataDir: join(output, 'data'), port: 0, staticDir: resolve(process.env.AGENTROOM_DECISIONS_WEB_DIR || 'apps/personal/dist'), discoverLocalAgents: async () => ({ agents: [] }), codexCommand: '/missing-synthetic-approvals-cli' });
  app.store.put('connection', { id: 'synthetic_tools', type: 'mcp', name: '合成笔记工具', url: `http://127.0.0.1:${remote.address().port}/mcp` });
  await app.listen();
  const base = `http://127.0.0.1:${app.address().port}`;
  const api = async (path, body) => {
    const response = await fetch(`${base}/api${path}`, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(response.ok, true, `Synthetic request ${path} returned ${response.status}`); return response.json();
  };
  const first = await api('/threads', { text: '合成验收：保存这一份明确内容。', mode: 'connection', connectionId: 'synthetic_tools', action, clientId: randomUUID() });
  await expect.poll(async () => (await api(`/threads/${first.id}`)).status).toBe('needs_input');
  let current = await api(`/threads/${first.id}`);
  const firstId = current.decisions[0].id;
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
  page.on('pageerror', error => errors.push(error.message));
  const openChat = () => page.goto(`${base}/?thread=${first.id}`);
  const inline = () => page.getByTestId('im-inline-decision').filter({ has: page.getByTestId('personal-decision').filter({ has: page.getByTestId('personal-decision-approve') }) });
  await openChat();
  await expect(inline()).toHaveCount(1);
  await expect(page.getByTestId('personal-decision')).toHaveAttribute('data-decision-id', firstId);
  assert.equal(calls.length, 0);
  await page.getByTestId('im-nav-approvals').click();
  await page.getByTestId(`im-approval-${firstId}`).click();
  await expect(page.getByTestId('personal-decision')).toHaveAttribute('data-decision-id', firstId);
  await page.getByTestId('im-approval-open-chat').click();
  check('chat and inbox expose the same durable request before any dispatch');
  await page.getByTestId('personal-decision-approve-conversation').locator('..').locator('summary').click();
  await page.getByTestId('personal-decision-approve-conversation').click();
  await expect.poll(async () => (await api(`/threads/${first.id}`)).status).toBe('completed');
  await expect(page.getByTestId('personal-decision-grant')).toContainText('剩余 9/10');
  await api(`/threads/${first.id}/messages`, { text: '相同工具和参数，再做一次。', mode: 'connection', connectionId: 'synthetic_tools', action, clientId: randomUUID() });
  await expect.poll(async () => { current = await api(`/threads/${first.id}`); return current.runs.length === 2 && current.status === 'completed'; }).toBe(true);
  assert.equal(calls.length, 2); assert.notEqual(calls[0].id, calls[1].id);
  const reusedDecisionId = current.decisions.find(decision => decision.decision?.basis === 'grant')?.id;
  assert.ok(reusedDecisionId);
  await page.reload();
  await expect(page.getByTestId('personal-decision-grant').first()).toContainText('剩余 8/10');
  await page.getByTestId('personal-decision-revoke').first().click();
  await expect(page.getByTestId('personal-decision-grant').first()).toContainText('后续授权已撤销');
  await api(`/threads/${first.id}/messages`, { text: '撤销后需要重新确认。', mode: 'connection', connectionId: 'synthetic_tools', action, clientId: randomUUID() });
  await expect.poll(async () => (await api(`/threads/${first.id}`)).status).toBe('needs_input');
  await page.reload(); await expect(inline()).toHaveCount(1); assert.equal(calls.length, 2);
  check('explicit exact-operation reuse survives reload and revocation prevents later dispatch');
  current = await api(`/threads/${first.id}`); const pendingId = current.decisions.at(-1).id;
  await page.getByTestId('im-nav-approvals').click(); await page.getByTestId(`im-approval-${pendingId}`).click();
  await page.getByTestId('personal-decision-approve').click();
  await expect.poll(async () => (await api(`/threads/${first.id}`)).status).toBe('completed');
  await page.getByTestId('im-approval-open-chat').click();
  await expect(page.getByTestId('personal-decision-approve')).toHaveCount(0); assert.equal(calls.length, 3);
  check('a once-only choice in the inbox is reflected in the original chat');
  // Seed isolated receipt observations; no provider response is sent.
  app.store.updateThread(first.id, thread => {
    const common = { kind: 'provider_approval', version: 1, requestType: 'choice', preview: '{}', summary: '原应用权限的合成观察', createdAt: new Date().toISOString(), decision: null };
    thread.decisions.push({ ...common, id: 'original_permission', providerConnectionId: 'synthetic_connection', title: '原应用处理权限', state: 'pending', authority: 'original_app_only', choices: [{ key: 'allow', label: 'Allow' }] });
    thread.decisions.push({ ...common, id: 'accepted_choice', title: '选择已由原服务接收', state: 'decided', authority: 'provider', choices: [], choiceLabel: 'Continue', deliveryState: 'delivered', actionState: 'completed', verificationState: 'verified' });
    thread.decisions.push({ id: 'pending_readback', version: 2, title: '正在核对原回执', summary: '合成核查状态', createdAt: common.createdAt,
      authority: 'agentroom', requestType: 'authorization', operationType: 'mcp', preview: '{}', choices: [], state: 'unknown',
      decision: { choice: 'approve', decidedAt: common.createdAt, basis: 'owner' }, deliveryState: 'unknown', actionState: null, verificationState: null });
  });
  await page.reload();
  await expect(page.getByTestId('personal-decision-original')).toBeVisible();
  await expect(page.getByTestId('personal-decision-allow')).toHaveCount(0);
  await expect(page.getByTestId('personal-decision-open-original')).toHaveCount(0);
  const accepted = page.getByTestId('personal-decision').filter({ hasText: '选择已由原服务接收' });
  await expect(accepted).toContainText('选择已送达'); await expect(accepted).not.toContainText('执行：'); await expect(accepted).not.toContainText('核验：');
  await page.screenshot({ path: join(output, 'chat-decisions.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('personal-decision-original')).toBeVisible();
  await page.screenshot({ path: join(output, 'narrow-decisions.png'), fullPage: true });
  assert.deepEqual(errors, []); check('original-app-only and delivered provider choices remain truthful on wide and narrow screens');
  await page.setViewportSize({ width: 1200, height: 850 });
  await page.getByTestId('im-nav-approvals').click();
  await expect(page.getByTestId('im-approval-original_permission')).toHaveCount(0);
  await expect(page.getByTestId('im-approval-pending_readback')).toContainText('回传待核查');
  await expect(page.getByTestId('im-approval-count')).toHaveCount(0);
  await page.getByTestId('im-filter-history').click();
  await expect(page.getByTestId('im-approval-accepted_choice')).toHaveCount(0);
  await expect(page.getByTestId(`im-approval-${reusedDecisionId}`)).toHaveCount(0);
  check('provider choices and automatic grant reuse stay in chat, and readback does not count as an owner decision');
  // Exercise Messenger with the actual native catalog shape (`id`, not instanceId).
  await page.addInitScript(() => {
    window.syntheticOpenedInstances = [];
    window.syntheticMatrixCommands = [];
    const account = { mxid: '@owner:fixture.test', homeserver: 'https://fixture.test' };
    const contact = { id: '!private:fixture.test', title: '合成好友', peerMxid: '@friend:fixture.test', membership: 'join', kind: 'contact', encrypted: true, accepted: true, updatedAt: 100 };
    let rooms = [contact, { id: '!group:fixture.test', title: '合成群聊', membership: 'invite', kind: 'group', encrypted: true, inviterMxid: '@friend:fixture.test', updatedAt: 101 }];
    let agentApprovals = [{ kind: 'call', agentName: '合成 Pi', channelRoomId: contact.id, requesterMxid: '@friend:fixture.test',
      request: { id: 'synthetic-agent-call', version: 3, agentId: 'agent_pi', requesterMxid: '@friend:fixture.test', purpose: '整理本次会议记录', state: 'pending',
        receivedAt: new Date(Date.now() + 60_000).toISOString() } }];
    window.syntheticMatrixStatus = () => ({ state: 'ready', account, rooms, agentApprovals });
    window.syntheticAddLateInvite = () => {
      rooms.push({ ...contact, id: '!late:fixture.test', title: '另一个合成好友', peerMxid: '@late:fixture.test', inviterMxid: '@late:fixture.test', membership: 'invite', accepted: false });
      window.syntheticRefreshMatrix();
    };
    window.agentStudioPersonal = {
      platform: 'synthetic', version: 'synthetic',
      onChanged: () => () => {}, onCommand: () => () => {}, onMatrixChanged: fn => { window.syntheticRefreshMatrix = fn; return () => {}; },
      matrix: async command => {
        window.syntheticMatrixCommands.push(command);
        if (command.action === 'agent-decide') agentApprovals = agentApprovals.map(entry => ({ ...entry,
          request: { ...entry.request, state: 'failed' },
          decision: { action: 'allow', duration: command.decision, decidedAt: '2026-11-30T14:00:00.000Z' } }));
        if (command.action === 'accept') {
          if (command.roomId === '!late:fixture.test') await new Promise(resolve => { window.syntheticReleaseMatrixAccept = resolve; });
          rooms = rooms.map(room => room.id === command.roomId ? { ...room, accepted: true, membership: 'join' } : room);
        }
        return window.syntheticMatrixStatus();
      },
      request: async ({ path, method, body }) => {
        const response = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: response.status, body: await response.json() };
      },
      nativeIntegration: async action => {
        if (action.kind === 'open') { window.syntheticOpenedInstances.push(action.instanceId); return { state: 'ready' }; }
        return { state: 'catalog', instances: [{ id: 'synthetic_grok', name: '合成 Grok', connectionId: 'synthetic_connection', service: 'grokbot', canOpen: localStorage.getItem('synthetic-opener-supported') !== 'false' }] };
      },
    };
  });
  await page.reload(); await expect(page.getByTestId('personal-decision-open-original')).toBeVisible();
  await page.getByTestId('personal-decision-open-original').click();
  assert.deepEqual(await page.evaluate(() => window.syntheticOpenedInstances), ['synthetic_grok']);
  await page.evaluate(() => localStorage.setItem('synthetic-opener-supported', 'false'));await page.reload();
  await expect(page.getByTestId('personal-decision-original')).toBeVisible();await expect(page.getByTestId('personal-decision-open-original')).toHaveCount(0);
  assert.deepEqual(errors, []);check('native opener uses the actual live instance ID and is absent when opening is unsupported');

  const friendWrites = [];
  let friendState = 'pending';
  const friends = () => ({ enabled: true, profile: { code: 'OWNER-CODE', name: '合成账号' }, invitation: null,
    relationships: [{ person: { code: 'FRIEND-CODE', name: '合成好友' }, state: friendState, direction: 'incoming', source: 'invite', version: friendState === 'accepted' ? 4 : 3, updatedAt: new Date().toISOString() },
      { person: { code: 'WAITING-CODE', name: '待接受好友' }, state: 'pending', direction: 'outgoing', source: 'code', version: 1 }] });
  await page.route('**/api/friends', async route => {
    if (route.request().method() === 'POST') {
      friendWrites.push(route.request().postDataJSON());
      friendState = 'accepted';
      return route.fulfill({ json: { relationship: friends().relationships[0] } });
    }
    await route.fulfill({ json: friends() });
  });
  await page.setViewportSize({ width: 1200, height: 850 });
  await page.reload();
  await page.getByTestId('im-nav-approvals').click();
  for (const type of ['people', 'groups', 'agents']) await expect(page.getByTestId(`im-approval-relationship-${type}`)).toHaveCount(1);
  await expect(page.getByTestId('im-approval-count')).toHaveText('3');
  await expect(page.getByTestId('im-list-scroll').getByTestId(/^im-approval-relationship-(people|groups|agents)$/).first()).toHaveAttribute('data-testid', 'im-approval-relationship-agents');
  await page.getByTestId('im-filter-outgoing').click();
  await expect(page.getByTestId('im-approval-relationship-people')).toContainText('待接受好友');
  await expect(page.getByTestId('im-approval-relationship-agents')).toHaveCount(0);
  await page.getByTestId('im-approval-pending').click();
  await page.getByTestId('im-approval-relationship-people').click();
  await page.getByTestId('im-approval-accept').click();
  await expect(page.getByTestId('im-approval-receipt')).toHaveText('已添加好友');
  await expect(page.getByTestId('im-approval-relationship-people')).toHaveCount(0);
  assert.deepEqual(friendWrites, [{ action: 'respond', code: 'FRIEND-CODE', version: 3, decision: 'accept', expectedProfileCode: 'OWNER-CODE' }]);
  await page.getByTestId('im-approval-relationship-agents').click();
  await expect(page.getByTestId('matrix-agent-duration')).toHaveValue('once');
  await page.screenshot({ path: join(output, 'unified-agent-approval.png') });
  await page.getByTestId('matrix-agent-duration').selectOption('week');
  await page.getByTestId('matrix-agent-allow').click();
  await expect(page.getByTestId('im-approval-relationship-agents')).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => window.syntheticMatrixCommands.find(item => item.action === 'agent-decide')), {
    action: 'agent-decide', expectedAccount: '@owner:fixture.test', roomId: '!private:fixture.test',
    requestKey: 'synthetic-agent-call', version: 3, decision: 'week', workspaceFiles: []
  });
  await page.getByTestId('im-approval-receipt-history').click();
  await expect(page.getByTestId('im-filter-history')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('im-main')).toBeFocused();
  const agentHistory = page.getByTestId('im-approval-relationship-agents');
  await expect(agentHistory).toContainText('已同意');
  await expect(agentHistory).toHaveAttribute('aria-current', 'true');
  await expect(page.getByTestId('matrix-agent-approval-history')).toContainText('整理本次会议记录');
  await expect(page.getByTestId('matrix-agent-approval-history')).toContainText('7 天');
  await expect(page.getByTestId('matrix-agent-approval-execution')).toContainText('执行失败');
  await expect(page.getByTestId('im-approval-count')).toHaveText('1');
  await expect(page.getByTestId('matrix-agent-allow')).toHaveCount(0);
  await expect(page.getByTestId('matrix-agent-deny')).toHaveCount(0);
  await page.screenshot({ path: join(output, 'approval-history-desktop.png') });
  await page.getByTestId('im-search').fill('整理本次会议');
  await expect(agentHistory).toBeVisible();
  await expect(page.getByTestId('im-approval-relationship-people')).toHaveCount(0);
  await page.getByTestId('im-search').clear();
  check('the receipt opens the exact sorted history entry, and an allowed request can still have failed execution');
  await page.getByTestId('im-filter-toggle').click();
  await page.getByTestId('im-filter-groups').click();
  await expect(page.getByTestId('im-approval-empty')).toHaveText('没有符合条件的审批');
  await expect(page.getByTestId('matrix-agent-approval-history')).toHaveCount(0);
  await page.getByTestId('im-approval-pending').click();
  await expect(page.getByTestId('im-approval-relationship-groups')).toHaveCount(1);
  await expect(page.getByTestId('im-filter-toggle')).toHaveAttribute('aria-label', /群聊与作品/);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(output, 'approval-inbox-narrow.png') });
  await page.getByTestId('im-approval-relationship-groups').click();
  await expect(page.getByTestId('matrix-accept')).toHaveText('加入群聊');
  await page.getByTestId('matrix-accept').click();
  await expect(page.getByTestId('im-nav-chats')).toHaveAttribute('aria-current', 'page');
  assert.deepEqual(await page.evaluate(() => window.syntheticMatrixCommands.find(item => item.action === 'accept')), {
    action: 'accept', expectedAccount: '@owner:fixture.test', roomId: '!group:fixture.test'
  });
  assert.deepEqual(errors, []);
  check('one inbox accepts friends and group invitations and grants a specified Agent duration using the original commands');
  await page.setViewportSize({ width: 1200, height: 850 });
  await page.evaluate(() => window.syntheticAddLateInvite());
  await page.getByTestId('im-nav-approvals').click();
  await page.getByTestId('im-search').fill('@late:fixture.test');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('im-approval-relationship-people').click();
  await page.getByTestId('im-approval-matrix-id-toggle').click();
  await expect(page.getByTestId('im-approval-matrix-id')).toContainText('@late:fixture.test');
  await page.getByTestId('matrix-accept').click();
  await expect.poll(() => page.evaluate(() => typeof window.syntheticReleaseMatrixAccept)).toBe('function');
  await page.getByTestId('im-back').click();
  const statusReadCount = () => page.evaluate(() => window.syntheticMatrixCommands.filter(command => command.action === 'status').length);
  const beforeLateReply = await statusReadCount();
  await page.evaluate(() => window.syntheticReleaseMatrixAccept());
  await expect.poll(() => page.evaluate(() => window.syntheticMatrixStatus().rooms.find(room => room.id === '!late:fixture.test')?.membership)).toBe('join');
  await expect.poll(statusReadCount).toBeGreaterThan(beforeLateReply);
  await expect(page.getByTestId('im-nav-approvals')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('im-approval-modes')).toBeVisible();
  check('Matrix invitation identities stay searchable and late accept keeps the narrow approval list in view');
} finally {
  await writeFile(join(output, 'receipt.json'), JSON.stringify({ synthetic: true, checks, errors, dispatchedOperations: calls.length }, null, 2));
  await browser?.close(); await app?.close(); remote.closeAllConnections(); await new Promise(resolveClose => remote.close(resolveClose));
}
