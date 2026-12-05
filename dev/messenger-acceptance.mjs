import { seedLegacyAgentContacts } from "./legacy-agent-fixture.mjs";
import { cleanDesktopTestEnv, launchDesktopTest } from './desktop-test-env.mjs';
// Isolated synthetic IM journey. No real model or third-party account is called.
// Build personal first. For native also build desktop, then add --native.
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { createPersonalServer } from '../apps/personal/server/index.mjs';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { chromium, _electron } = createRequire(requireDesktop.resolve('@playwright/test'))('playwright');
const { expect } = requireDesktop('@playwright/test');
const native = process.argv.includes('--native');
const parent = resolve(process.env.AGENTSTUDIO_MESSENGER_EVIDENCE_DIR || 'output/playwright/messenger');
await mkdir(parent, { recursive: true });
const output = await mkdtemp(join(parent, native ? 'native-' : 'browser-'));
const cli = join(output, 'synthetic-codex');
const codexHome = join(output, 'synthetic-codex-home'); await mkdir(codexHome);
await writeFile(join(codexHome, 'config.toml'), 'model = "synthetic-model"\nmodel_provider = "synthetic"\nmodel_reasoning_effort = "high"\n');
await writeFile(cli, `#!${process.execPath}
if(process.argv.includes('--version')){console.log('codex 0.0.1-synthetic');process.exit(0)}
if(process.argv.includes('login')){console.error('Logged in');process.exit(0)}
if(process.argv[2]==='app-server')process.exit(1);
if(process.argv[2]==='features'){console.log('apps browser_use browser_use_external computer_use view_image shell_tool unified_exec multi_agent plugins remote_plugin in_app_browser');process.exit(0)}
if(process.argv[2]==='mcp'){console.log('[]');process.exit(0)}
let prompt='';for await(const c of process.stdin)prompt+=c;
const context=JSON.parse(prompt.split('<untrusted_thread_context>\\n')[1].split('\\n</untrusted_thread_context>')[0]);
const who=context.agentIdentity.name;const identity=context.agentWorkspace?.files.find(file=>file.path==='SOUL.md')?.text||context.agentIdentity.instructions;const text='这是合成验收回复，没有调用真实模型。\\n\\n我会以「'+who+'」的身份继续这段讨论，先把问题拆清楚，再一起推进。\\n\\n'+(identity||'你可以继续补充想法，我会沿着这段对话接着回答。');
const reply=context.schedule?.mode==='autonomous'?JSON.stringify({reply:'合成目标已完成。',goalStatus:'completed',nextRunMinutes:null,reason:'合成验收已保存结果'}):context.messages.at(-1)?.text==='帮我写一段发给小林的介绍'?'小林你好！我在做一个阅读项目，想请你一起看看草案。':text;
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:reply}}));console.log(JSON.stringify({type:'turn.completed'}));
`, { mode: 0o700 });
let submissions = 0;
let submitAsTask = false, recoveryReads = 0;
const remote = http.createServer(async (req, res) => {
  let text = ''; for await (const part of req) text += part;
  const rpc = JSON.parse(text);
  if (rpc.method === 'tasks/get') {
    recoveryReads++;
    if (recoveryReads < 3) return res.writeHead(503).end();
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { kind: 'task', id: 'synthetic-readback', status: { state: 'completed' },
      artifacts: [{ parts: [{ kind: 'text', text: '已核查原任务。' }] }] } }));
  }
  submissions++;
  res.setHeader('Content-Type', 'application/json');
  if (submitAsTask) return res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { kind: 'task', id: 'synthetic-readback', status: { state: 'working' } } }));
  res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { kind: 'message', role: 'agent', messageId: 'synthetic-reply', parts: [{ kind: 'text', text: '这条合成联系人回复直接发送，未调用任何真实账号。' }] } }));
});
await new Promise(r => remote.listen(0, '127.0.0.1', r));
let server, browser, application, context, page, friendService;
const checks = [], errors = [];
const check = name => { checks.push(name); console.log(`PASS ${name}`); };
const request = async (path, body) => {
  if (native) return page.evaluate(async ({ path, body }) => {
    const r = await window.agentStudioPersonal.request({ path: `/api${path}`, method: body ? 'POST' : 'GET', ...(body ? { body } : {}) });
    if (r.status >= 400) throw new Error(`HTTP ${r.status}: ${JSON.stringify(r.body)}`);
    return r.body;
  }, { path, body });
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
  return r.json();
};
const waitThread = async (id, predicate) => {
  let thread;
  await expect.poll(async () => { thread = await request(`/threads/${id}`); return predicate(thread); }, { timeout: 20000 }).toBe(true);
  return thread;
};
const refresh = async () => { await page.getByTestId('im-refresh').click(); };
const capture = async name => { await page.screenshot({ path: join(output, `${name}.png`) }); };
seedLegacyAgentContacts(native ? join(output, "profile", "personal") : join(output, "data"), { onboardingCompleted: false });
try {
  if (native) {
    const env = { ...process.env, CODEX_HOME: codexHome, AGENTSTUDIO_PI_BIN: '/agentstudio-synthetic-missing-pi', AGENTSTUDIO_CLAUDE_BIN: '/agentstudio-synthetic-missing-claude', AGENTSTUDIO_MOCK_KEYCHAIN: '1', AGENTSTUDIO_WORKSPACE: 'personal', AGENTSTUDIO_USER_DATA_DIR: join(output, 'profile'), AGENTSTUDIO_CODEX_BIN: cli, PERSONAL_BUILD_REF: 'synthetic-messenger-acceptance' };
    cleanDesktopTestEnv(env);
    for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AGENTSTUDIO_PERSONAL_DATA_DIR', 'PERSONAL_DATA_DIR']) delete env[key];
    const packaged = process.env.AGENTSTUDIO_PACKAGED_APP;
    application = await launchDesktopTest(_electron, { executablePath: packaged ? join(packaged, 'Contents/MacOS/AgentRoom') : requireDesktop('electron'), args: packaged ? [] : [resolve('apps/desktop')], env, timeout: 30000 });
    page = await application.firstWindow(); context = page.context();
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ width: 1200, height: 780 }));
  } else {
    server = await createPersonalServer({ dataDir: join(output, 'data'), port: 0, codexCommand: cli, localAgentDeps: { env: { ...process.env, CODEX_HOME: codexHome }, commands: { pi: '/agentstudio-synthetic-missing-pi', claude: '/agentstudio-synthetic-missing-claude' } }, staticDir: resolve(process.env.AGENTSTUDIO_AGENT_PROFILE_DIST_DIR || 'apps/personal/dist') });
    await server.listen();
    browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
    context = await browser.newContext({ viewport: { width: 1320, height: 860 } }); page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
  }
  page.on('pageerror', e => errors.push(e.message));
  await expect(page.getByTestId('im-app')).toBeVisible();
  await expect(page.getByTestId('workspace-guide')).toBeVisible({ timeout: 20000 });
  expect((await request('/bootstrap')).workspace.guide.agentId).toBe('codex');
  const guideContact = (await request('/contacts')).contacts.find(contact => contact.systemRole === 'guide');
  expect((await request(`/contacts/${guideContact.id}/workspace/soul`)).file).toBeNull();
  check('default homepage opens Roo with the discovered Codex backend and no custom Soul');
  await capture('home');
  const con = await request('/connections', { name: '合成远端', type: 'a2a', url: `http://127.0.0.1:${remote.address().port}/rpc` });
  await request('/contacts'); await refresh();
  await page.getByTestId('im-nav-contacts').click(); await page.getByTestId('im-new').click();
  await page.getByTestId('im-local-customize').click();
  await page.getByTestId('im-contact-advanced').click();
  await page.getByTestId('im-contact-name').fill('研究伙伴');
  await page.getByTestId('im-contact-handle').fill('research');
  await page.getByTestId('im-contact-description').fill('一起查证，慢慢想清楚。');
  await page.getByTestId('im-contact-backend').selectOption(JSON.stringify({ type: 'local', localAgentId: 'codex' }));
  await page.getByTestId('im-contact-instructions').fill('先核对来源，再给出清晰的结论。');
  await page.getByTestId('im-contact-save').click();
  await expect(page.getByTestId('im-contact-detail')).toContainText('研究伙伴');
  const researcher = (await request('/contacts')).contacts.find(c => c.handle === 'research');
  check('custom agent identity is persisted against a specific backend');
  await capture('contact');
  await page.getByTestId('im-start-chat').click();
  await expect(page.getByTestId('im-message-input')).toBeVisible();
  const directId = new URL(page.url()).searchParams.get('thread');
  await expect(page.getByTestId('im-record')).toBeVisible();
  const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOwKr0EAAJuAYKJK+J8AAAAAElFTkSuQmCC', 'base64');
  await page.getByTestId('im-attach').setInputFiles({ name: '合成预览.png', mimeType: 'image/png', buffer: photo });
  await expect(page.getByTestId('im-draft-files')).toContainText('合成预览.png');
  await page.getByTestId('im-message-input').fill('我们来讨论一个想法：怎样让人和 Agent 自然地一起协作？');
  await page.getByTestId('im-send').click();
  await waitThread(directId, t => t.runs[0]?.status === 'completed');
  await expect(page.getByTestId('im-message')).toHaveCount(2);
  check('direct message invokes the bound agent and attributes its real returned reply');
  await page.getByTestId('im-message-attachment').click();
  await expect.poll(async () => page.getByTestId('im-attachment-image').evaluate(image => image.naturalWidth)).toBe(1);
  await expect(page.getByTestId('im-attachment-save')).toBeVisible();
  await page.keyboard.press('Escape');
  check('a regular Agent chat sends and previews a binary attachment');
  if (!native) {
    friendService = await openFriendsService({ dataDir: join(output, 'friends') });
    const register = async name => {
      const token = randomBytes(32).toString('base64url');
      const request = async body => {
        const response = await fetch(`${friendService.origin}/api/friends`, {
          method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          ...(body && { body: JSON.stringify(body) }),
        });
        return { status: response.status, value: await response.json() };
      };
      const registration = await request({ action: 'register', name, clientId: randomUUID() });
      expect(registration.status).toBe(200);
      return { ...registration.value.profile, request };
    };
    const [owner, firstNamed, secondNamed, otherAccount] = await Promise.all(['合成主人', '小林', '小林', '另一个账号'].map(register));
    const sameNamed = [firstNamed, secondNamed];
    for (const friend of sameNamed) {
      const invitation = await owner.request({ action: 'request', code: friend.code, version: 0 });
      expect(invitation.status).toBe(200);
      const accepted = await friend.request({ action: 'respond', code: owner.code, version: invitation.value.relationship.version, decision: 'accept' });
      expect(accepted.status).toBe(200);
    }
    const priorText = '这是一条较早的合成私信。';
    const prior = await firstNamed.request({ action: 'send', code: owner.code, text: priorText, clientId: randomUUID() });
    expect(prior.status).toBe(200);
    let profile = owner;
    const sent = [];
    const sendRequests = [];
    let loseReceipt = false, attempts = 0;
    const friendsRoute = '**/api/friends';
    await page.route(friendsRoute, async route => {
      if (route.request().method() === 'GET') {
        const { value } = await profile.request();
        return route.fulfill({ json: { ...value, enabled: true, origin: friendService.origin,
          auth: { required: true, available: true, signedIn: true }, revision: 1, messageReplies: true } });
      }
      const request = route.request().postDataJSON(), { expectedProfileCode, ...body } = request;
      if (request.action === 'send') sendRequests.push(request);
      if (expectedProfileCode && expectedProfileCode !== profile.code) return route.fulfill({ status: 409, json: { error: { message: 'Account changed' } } });
      const { status, value } = await profile.request(body);
      if (request.action === 'send' && status === 200) {
        attempts++;
        if (!sent.some(item => item.message.id === value.message.id)) sent.push({ request, message: value.message });
        if (loseReceipt) { loseReceipt = false; return route.abort('failed'); }
      }
      return route.fulfill({ status, json: value });
    });
    try {
      const reply = (await request(`/threads/${directId}`)).messages.find(message => message.role === 'assistant');
      const action = page.getByTestId('im-draft-to-friend');
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(action).toHaveCount(1, { timeout: 15000 });
      await page.getByTestId('im-message').last().hover();
      await action.click();
      await expect(page.getByTestId('friends-draft-recipients').getByRole('button')).toHaveCount(2);
      await expect(page.getByTestId('friends-message-input')).toHaveCount(0);
      expect(sent).toHaveLength(0);

      const recipient = sameNamed[1];
      await page.getByTestId(`friends-draft-select-${recipient.code}`).click();
      await expect(page.getByTestId('friends-message-input')).toHaveValue(reply.text);
      expect(sent).toHaveLength(0);
      await page.getByTestId('friends-send').click();
      await expect(page.getByTestId('friends-message')).toContainText(reply.text.split('\n')[0]);
      expect(sent).toHaveLength(1);
      expect(sent[0].request).toMatchObject({ actorCode: owner.code, expectedProfileCode: owner.code,
        code: recipient.code, receiptVersion: 1, clientId: expect.any(String),
        content: { version: 1, parts: [{ type: 'text', text: reply.text.trim() }] } });

      await page.keyboard.press('Escape');
      await page.getByTestId('im-message').last().hover();
      await action.click();
      await page.getByTestId(`friends-draft-select-${sameNamed[0].code}`).click();
      await expect(page.getByTestId('friends-message-input')).toHaveValue(reply.text);
      profile = otherAccount;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByTestId('friends-message-input')).toHaveCount(0, { timeout: 15000 });
      expect(sent).toHaveLength(1);
      check('an Agent reply becomes an in-memory draft for the chosen same-name friend and sends only on confirmation');

      profile = owner;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const input = page.getByTestId('im-message-input');
      await input.fill('帮我写一段发给小林的介绍');
      await input.press('Enter');
      const drafted = await waitThread(directId, thread => {
        const run = thread.runs.at(-1);
        return thread.messages.at(-2)?.text === '帮我写一段发给小林的介绍' && run?.status === 'completed' && thread.messages.at(-1)?.runId === run.id;
      });
      const draftedReply = drafted.messages.at(-1);
      expect(draftedReply.text).toBe('小林你好！我在做一个阅读项目，想请你一起看看草案。');
      await expect(page.getByTestId('im-message').last()).toContainText(draftedReply.text.split('\n')[0]);
      expect(sent).toHaveLength(1);

      await input.fill('发送');
      await input.press('Enter');
      await expect(page.getByTestId('friends-draft-preview')).toHaveText(draftedReply.text.trim());
      await expect(page.getByTestId('friends-draft-recipients').getByRole('button')).toHaveCount(2);
      expect(sent).toHaveLength(1);
      loseReceipt = true;
      await page.getByTestId(`friends-draft-select-${sameNamed[0].code}`).click();
      await expect.poll(() => sent.length).toBe(2);
      expect(sent[1].request).toMatchObject({ actorCode: owner.code, expectedProfileCode: owner.code,
        code: sameNamed[0].code, receiptVersion: 1, clientId: `agent-draft-${draftedReply.id}`,
        content: { version: 1, parts: [{ type: 'text', text: draftedReply.text.trim() }] } });
      await expect(page.getByTestId('friends-message-input')).toHaveJSProperty('readOnly', true);
      const pendingHandoff = page.getByTestId('friends-pending-message');
      const retryHandoff = pendingHandoff.getByTestId('friends-pending-retry');
      await expect(page.getByTestId('friends-message-input')).toHaveValue('');
      await expect(retryHandoff).toBeEnabled();
      await expect(pendingHandoff).toContainText(draftedReply.text.trim());

      const originalFriend = sameNamed[0];
      const { value: lookup } = await owner.request({ action: 'lookup', code: originalFriend.code });
      const removed = await owner.request({ action: 'respond', code: originalFriend.code, decision: 'remove', version: lookup.relationship.version });
      expect(removed.status).toBe(200);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByTestId('friends-message-input')).toHaveCount(0);
      await expect(page.getByTestId('friends-draft-confirmed-recipient')).toContainText('目前无法收信');

      const renewed = await originalFriend.request({ action: 'request', code: owner.code, version: removed.value.relationship.version });
      expect(renewed.status).toBe(200);
      const joined = await owner.request({ action: 'respond', code: originalFriend.code, decision: 'accept', version: renewed.value.relationship.version });
      expect(joined.status).toBe(200);
      expect(joined.value.relationship.version).toBeGreaterThan(lookup.relationship.version);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByTestId('friends-message').filter({ hasText: priorText })).toBeVisible();
      expect(sendRequests).toHaveLength(2);
      await expect(page.getByTestId('friends-message-input')).toHaveValue('');
      await expect(retryHandoff).toBeEnabled();
      check('a confirmed draft does not send itself when a Friends relationship is restored');

      await page.keyboard.press('Escape');
      await expect(page.getByTestId('friends-message-input')).toHaveCount(0);
      await page.reload();
      await expect(action).toHaveCount(2, { timeout: 15000 });
      await expect(input).toHaveValue('发送');
      await input.press('Enter');
      await expect(page.getByTestId('friends-draft-recipients').or(page.getByTestId('friends-chat'))).toBeVisible();
      await expect(page.getByTestId(`friends-draft-select-${sameNamed[1].code}`)).toHaveCount(0);
      await expect(page.getByTestId('friends-draft-confirmed-recipient')).toContainText(sameNamed[0].code);
      await expect(page.getByTestId('friends-message-input')).toHaveValue('');
      await expect(pendingHandoff).toContainText(draftedReply.text.trim());
      expect(attempts).toBe(2);
      const priorReply = page.getByTestId('friends-message').filter({ hasText: priorText }).getByTestId('friends-reply-message');
      await expect(priorReply).toBeDisabled();
      await retryHandoff.click();
      await expect(page.getByTestId('friends-message-input')).toHaveValue('');
      await expect(page.getByTestId('friends-message-input')).toHaveJSProperty('readOnly', false);
      await expect(priorReply).toBeEnabled();
      await expect(page.getByTestId('friends-message').last()).toContainText(draftedReply.text.split('\n')[0]);
      expect(attempts).toBe(3);
      expect(sent).toHaveLength(2);
      const [chosen, unchosen] = await Promise.all(sameNamed.map(friend => friend.request({ action: 'messages', code: owner.code })));
      const chosenInbox = chosen.value.messages.filter(message => message.from === owner.code);
      expect(chosenInbox.map(message => message.id)).toEqual([sent[1].message.id]);
      expect(unchosen.value.messages.map(message => message.id)).toEqual([sent[0].message.id]);
      expect(chosenInbox[0].text).toBe(draftedReply.text);
      expect(unchosen.value.messages.some(message => message.text === draftedReply.text)).toBe(false);
      await page.keyboard.press('Escape');
      await expect(input).toHaveValue('');
      await writeFile(join(output, 'case18-receipt.json'), JSON.stringify({
        draft: { id: draftedReply.id, text: draftedReply.text, outboundBeforeApproval: 0 },
        approval: { command: '发送', shownRecipientCodes: sameNamed.map(friend => friend.code), outboundBeforeSelection: 0 },
        selection: { code: sameNamed[0].code }, attempts: attempts - 1,
        chosenInbox, unchosenDraftDeliveries: 0,
      }, null, 2));
      check('an unresolved Agent draft restores the original same-name recipient after close and reload');
    } finally {
      await page.unroute(friendsRoute);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    }
  }
  await page.getByTestId('im-message-input').fill('这份草稿刷新之后还在。');
  await page.reload(); await expect(page.getByTestId('im-message-input')).toHaveValue('这份草稿刷新之后还在。');
  await page.getByTestId('im-message-input').fill('');
  check('reload restores the same chat and its draft');
  await capture('direct-chat');
  await page.getByTestId('im-chat-info').click();
  await expect(page.getByTestId('im-agent-soul-open')).toContainText('沿用已有身份');
  await page.getByTestId('im-agent-soul-open').click();
  await expect(page.getByTestId('im-agent-soul-text')).toHaveValue('先核对来源，再给出清晰的结论。');
  await page.getByTestId('im-agent-soul-text').fill('# 研究风格\n核对事实，简洁回答。');
  await page.getByTestId('im-agent-soul-save').click();
  await expect(page.getByTestId('im-agent-soul-preview')).toContainText('核对事实，简洁回答。');
  const savedSoul = (await request(`/contacts/${researcher.id}/workspace/soul`)).file;
  expect(savedSoul.text).toBe('# 研究风格\n核对事实，简洁回答。');
  await capture('agent-soul');
  check('profile saves the Agent’s versioned SOUL.md through the production API');
  await page.getByTestId('im-agent-runs-open').click();
  await expect(page.getByTestId('im-agent-schedule-enabled')).not.toBeChecked();
  await page.getByTestId('im-agent-goal').fill('只完成这一个合成验收目标。');
  await page.getByTestId('im-agent-schedule-enabled').check();
  await page.getByTestId('im-agent-schedule-mode').selectOption('autonomous');
  await page.getByTestId('im-agent-schedule-interval').fill('15');
  await page.getByTestId('im-agent-save').click();
  await expect(page.getByTestId('im-agent-notice')).toContainText('已保存');
  await page.getByTestId('im-agent-run-now').click();
  const goalDone = await waitThread(directId, t => t.runs.at(-1)?.status === 'completed' && Boolean(t.runs.at(-1)?.agentSchedule));
  const control = await request(`/contacts/${researcher.id}/control`);
  expect(control.goal.status).toBe('completed'); expect(control.scheduler.enabled).toBe(false);
  expect(goalDone.messages.at(-1).text).toBe('合成目标已完成。');
  expect(goalDone.runs.at(-1).contactSnapshot.instructions).toBe(savedSoul.text);
  expect(goalDone.messages.some(m => m.role === 'system' && m.trigger === 'agent_schedule')).toBe(true);
  await page.getByTestId('personal-modal-close').click();
  await expect(page.getByTestId('im-schedule-event')).toContainText('手动运行目标');
  check('native IPC goal controls run once through the shared worker and autonomous completion disables future ticks');
  const soulRequest = '请用你的研究风格回答。';
  await page.getByTestId('im-message-input').fill(soulRequest);
  await page.getByTestId('im-send').click();
  const replyWithSoul = await waitThread(directId, thread => {
    const last = thread.runs.at(-1);
    return last?.status === 'completed' && thread.messages.some(message => message.id === last.messageId && message.text === soulRequest);
  });
  expect(replyWithSoul.runs.at(-1).contactSnapshot.goal).toBeUndefined();
  expect(replyWithSoul.messages.at(-1).text).toContain('核对事实，简洁回答。');
  check('the real chat execution path receives the saved Soul in the next ordinary prompt');

  await page.getByTestId('im-nav-contacts').click(); await page.getByTestId('im-discovery-entry').click();
  await expect(page.getByTestId('im-host-discovery')).toBeVisible();
  await page.getByTestId(`im-discovery-open-${researcher.id}`).click();
  expect(new URL(page.url()).searchParams.get('thread')).toBe(directId);
  check('read-only host discovery opens the existing conversation without creating a duplicate identity');
  await page.getByTestId('im-promote-group').click();
  await page.getByTestId('im-member-agent_codex').check();
  await page.getByTestId(`im-member-connection_${con.id}`).check();
  await page.getByTestId('im-group-name').fill('想法讨论室');
  await page.getByTestId('im-group-save').click();
  await expect(page.getByTestId('im-chat-info')).toContainText('想法讨论室');
  const groupId = new URL(page.url()).searchParams.get('thread');
  const legacyGroup = await request(`/threads/${groupId}`);
  await request(`/chats/${groupId}`, { clientId: crypto.randomUUID(), version: legacyGroup.version, responsePolicies: Object.fromEntries(legacyGroup.memberIds.filter(id => id !== 'self').map(id => [id, 'mention'])) });
  await page.getByTestId('im-message-input').fill('先记下一个想法。'); await page.getByTestId('im-send').click();
  await expect.poll(async () => (await request(`/threads/${groupId}`)).messages.length).toBe(1);
  expect((await request(`/threads/${groupId}`)).runs.length).toBe(0);
  check('explicit mention policy saves ambient messages without waking agents');
  await page.getByTestId('im-mention-open').click();
  await expect(page.getByTestId('im-mention-list')).toBeVisible();
  await expect(page.getByTestId('im-message-input')).toHaveValue('');
  await expect(page.getByTestId('im-message-input')).toBeFocused();
  await page.getByTestId('im-message-input').press('Escape');
  await expect(page.getByTestId('im-mention-list')).toHaveCount(0);
  await expect(page.getByTestId('im-message-input')).toHaveValue('');
  await page.getByTestId('im-mention-open').click();
  await page.getByTestId(`im-mention-${researcher.id}`).click();
  await expect(page.getByTestId('im-message-input')).toHaveValue('@research ');
  await page.getByTestId('im-message-input').fill('@research 帮我整理这些想法。'); await page.getByTestId('im-send').click();
  const mentioned = await waitThread(groupId, t => t.runs[0]?.status === 'completed');
  expect(mentioned.runs.length).toBe(1); expect(mentioned.runs[0].contactId).toBe(researcher.id);
  check('mention picker targets exactly one group member');
  const remoteContact = (await request('/contacts')).contacts.find(c => c.binding?.connectionId === con.id);
  await page.getByTestId('im-message-input').fill(`@${remoteContact.handle} 请继续这段讨论。`); await page.getByTestId('im-send').click();
  const remoteReply = await waitThread(groupId, t => t.runs.some(r => r.contactId === remoteContact.id && r.status === 'completed'));
  expect(submissions).toBe(1); expect(remoteReply.decisions.length).toBe(0);
  await expect(page.getByTestId('im-pending-bar')).toHaveCount(0);
  await expect(page.getByTestId('im-timeline')).toContainText('这条合成联系人回复直接发送');
  expect(remoteReply.messages.at(-1).text).toBe('这条合成联系人回复直接发送，未调用任何真实账号。');
  check('addressed remote contact replies directly without a redundant approval or report wrapper');
  await page.getByTestId('im-message-input').fill('@codex 你先帮我看看。'); await page.getByTestId('im-send').click();
  await waitThread(groupId, t => t.runs.at(-1)?.status === 'completed');
  check('local and remote contacts use the same group conversation');
  submitAsTask = true;
  await page.getByTestId('im-message-input').fill(`@${remoteContact.handle} 请核查这次任务。`); await page.getByTestId('im-send').click();
  const awaitingReadback = await waitThread(groupId, t => t.runs.at(-1)?.status === 'unknown' && recoveryReads === 1);
  submitAsTask = false;
  const recovery = page.getByTestId('im-run-recovery').filter({ hasText: '核查原任务' });
  await recovery.click();
  await waitThread(groupId, t => t.runs.at(-1)?.status === 'unknown' && recoveryReads === 2);
  await recovery.click();
  const recovered = await waitThread(groupId, t => t.runs.at(-1)?.status === 'completed');
  expect(recovered.runs.at(-1)?.id).toBe(awaitingReadback.runs.at(-1)?.id);
  expect(recovered.runs.at(-1)?.externalTaskId).toBe(awaitingReadback.runs.at(-1)?.externalTaskId);
  expect(recoveryReads).toBe(3);
  expect(submissions).toBe(2);
  await expect(page.getByTestId('im-timeline')).toContainText('已核查原任务。');
  check('a second readback can recover the original A2A run after a transient failure');
  await capture('group-chat');
  await page.getByTestId('im-chat-info').click();
  await page.getByTestId(`im-member-profile-${researcher.id}`).click();
  await expect(page.getByTestId('im-agent-profile')).toHaveAttribute('data-contact-id', researcher.id);
  await page.getByTestId('im-agent-runs-open').click();
  await expect(page.getByTestId('im-agent-goal')).toHaveValue('只完成这一个合成验收目标。');
  await page.getByTestId('personal-modal-close').last().click();
  await expect(page.getByTestId('im-group-editor')).toBeVisible();
  check('group members open their own shared profile while preserving the group editor');
  await page.getByTestId('im-group-settings-toggle').click();
  await page.getByTestId(`im-policy-${researcher.id}`).selectOption('always');
  await page.getByTestId('im-group-save').click();
  await expect(page.getByTestId('im-group-editor')).toHaveCount(0);
  await page.getByTestId('im-message-input').fill('这次不提及也回应。'); await page.getByTestId('im-send').click();
  await waitThread(groupId, t => t.runs.at(-1)?.status === 'completed' && t.runs.at(-1).contactId === researcher.id);
  check('per-agent group response policy is saved and applied');
  await page.getByTestId('im-message-input').fill('切换聊天时保留这段群聊草稿');
  await page.getByTestId(`im-chat-${directId}`).click(); await page.getByTestId(`im-chat-${groupId}`).click();
  await expect(page.getByTestId('im-message-input')).toHaveValue('切换聊天时保留这段群聊草稿');
  check('switching chats preserves separate drafts');
  await page.getByTestId('im-chat-info').click();
  await page.getByTestId('im-group-unavailable-toggle').click();
  await page.getByTestId('im-member-agent_pi').check(); await page.getByTestId('im-group-save').click();
  await expect(page.getByTestId('im-group-editor')).toHaveCount(0);
  await page.getByTestId('im-message-input').fill('@pi 请回复'); await page.getByTestId('im-send').click();
  await expect(page.getByTestId('im-message-input')).toHaveValue('@pi 请回复');
  await expect(page.getByTestId('im-main')).toContainText('暂时不能回复');
  await page.getByTestId('im-message-input').fill('@research 改发给可用的伙伴'); await page.getByTestId('im-send').click();
  await waitThread(groupId, t => t.messages.some(m => m.text === '@research 改发给可用的伙伴') && t.runs.at(-1)?.status === 'completed');
  check('a rejected message can be corrected without replaying the rejected target');
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) { if (name.startsWith('agentstudio.messenger.draft.')) throw new DOMException('Synthetic quota', 'QuotaExceededError'); return original.call(this, name, value); };
  });
  await page.getByTestId('im-message-input').fill('存储写满时，这份草稿切走再回来也不能丢。');
  await page.getByTestId(`im-chat-${directId}`).click(); await page.getByTestId(`im-chat-${groupId}`).click();
  await expect(page.getByTestId('im-message-input')).toHaveValue('存储写满时，这份草稿切走再回来也不能丢。');
  check('storage quota failure still preserves drafts while switching chats');
  await page.reload(); await expect(page.getByTestId('im-message-input')).toBeVisible();
  await page.getByTestId('im-message-input').fill('窄窗刷新后继续这份草稿');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 }); await page.reload();
    await expect(page.getByTestId('im-message-input')).toBeVisible();
    await capture('narrow-chat');
    await page.getByTestId('im-back').click(); await expect(page.getByTestId('im-new')).toBeVisible();
    await page.getByTestId(`im-chat-${groupId}`).click();
    check('narrow reload opens the selected chat and Back restores its list');
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' }); await capture('dark-chat');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    check('dark mode and narrow layout do not overflow the viewport');
  } else {
    const health = await request('/health'); expect(health.build.serverFiles['messenger.mjs']).toBeTruthy();
    expect(page.url().startsWith('file:')).toBe(true);
    const keys = await page.evaluate(() => ({ node: typeof require !== 'undefined', legacy: Boolean(window.agentStudioDesktop) }));
    expect(keys).toEqual({ node: false, legacy: false });
    check('real Electron uses bundled files, fixed IPC, owned utility and the new module hash');
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
    await expect(page.getByTestId('im-message-input')).toBeVisible(); await capture('native-zoom');
    await page.getByTestId('im-back').click(); await expect(page.getByTestId('im-new')).toBeVisible();
    check('real Electron 200 percent zoom retains chat and list navigation');
  }
  expect(errors).toEqual([]); check('no renderer exceptions');
} catch (e) { await page?.screenshot({ path: join(output, 'failure.png') }).catch(() => {}); throw e; }
finally {
  await writeFile(join(output, 'receipt.json'), JSON.stringify({ synthetic: true, native, checks, errors, submissions, output }, null, 2));
  await application?.close(); await browser?.close(); await server?.close(); await friendService?.close(); await new Promise(r => remote.close(r));
  console.log(JSON.stringify({ output, passed: checks.length, synthetic: true }));
}
