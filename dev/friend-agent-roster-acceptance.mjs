import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, isAbsolute, resolve, sep } from 'node:path';
import { defaultAgentAvatar } from '../apps/personal/server/agent-avatar.mjs';

const { chromium, expect } = createRequire(new URL('../apps/desktop/package.json', import.meta.url))('@playwright/test');
const staticDir = resolve(process.env.AGENTROOM_FRIEND_ROSTER_DIST || 'apps/personal/dist');
const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert(!evidence || isAbsolute(evidence));
if (evidence) await mkdir(evidence, { recursive: true });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, 'http://localhost');
    const file = resolve(staticDir, pathname === '/' ? 'index.html' : '.' + pathname);
    if (!file.startsWith(staticDir + sep)) return response.writeHead(403).end();
    const body = await readFile(file);
    response.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' }).end(body);
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

const room = { id: '!friend:example.test', title: 'Neo', kind: 'contact', membership: 'join', accepted: true, encrypted: true,
  peerMxid: '@neo:example.test', peerMembership: 'join', verification: { phase: 'verified' }, updatedAt: Date.now() };
const snapshot = { state: 'ready', account: { mxid: '@owner:example.test', deviceId: 'SYNTHETIC', homeserver: 'https://example.test' }, rooms: [room] };
const publication = { agentId: 'researcher', name: '研究助手', avatar: null, capability: 'conversation', availability: 'ready',
  publicationId: 'published-researcher', publicationVersion: 1, targetKey: 'researcher-key', skills: [] };
const unavailable = { agentId: 'other-researcher', name: publication.name, capability: 'conversation', availability: 'unavailable',
  avatar: defaultAgentAvatar({ id: 'other-researcher', name: publication.name, color: 'pink' }), publicationId: 'published-other-researcher',
  publicationVersion: 1, targetKey: 'unavailable-researcher-key', skills: [] };
const sharedDirectory = { ready: true, cards: [publication, unavailable], profileNames: ['资料助手', publication.name], candidates: [], shared: null,
  requests: [], grants: [], artifacts: [], identityRequests: [], identityOutbox: [] };
const browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' && { channel: 'chrome' }) });
try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
  const errors = [], calls = [];
  page.on('pageerror', error => errors.push(error.message));
  let directory;
  let outgoing = [];
  await page.exposeFunction('fixtureMatrix', command => {
    if (command.action === 'agent-call') {
      calls.push(command);
      outgoing = [{ id: command.requestId, agentName: publication.name, targetKey: publication.targetKey,
        publicationId: publication.publicationId, state: 'pending', purpose: command.purpose, createdAt: Date.now(), sentAt: Date.now() }];
    }
    return { ...snapshot, messages: [], ...(['agent-view', 'agent-call'].includes(command.action) &&
      { agents: directory && { ...directory, outgoing } }) };
  });
  await page.addInitScript(() => {
    window.agentStudioPersonal = {
      platform: 'darwin',
      version: 'fixture',
      matrix: command => window.fixtureMatrix(command),
      request: async ({ path }) => ({ status: 200, body: path === '/api/bootstrap'
        ? { threads: [], connections: [], memories: [], settings: { defaultMode: 'local' }, workspace: { onboardingCompleted: true } }
        : path === '/api/contacts' ? { contacts: [] } : path === '/api/approvals' ? { approvals: [] }
          : path === '/api/contact-labels' ? { revision: 0, labels: [], assignments: {} } : { enabled: false, relationships: [] } }),
      onCommand: () => () => {},
      onChanged: () => () => {},
      onMatrixChanged: listener => { window.refreshRoster = listener; return () => {}; },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.getByTestId('im-nav-contacts').click();
  await page.getByTestId('matrix-contact-row').click();
  const card = page.getByTestId('matrix-contact-card');
  const rows = card.getByTestId('federated-agent-card');
  await expect(card.getByTestId('matrix-agents-waiting')).toBeVisible();
  directory = { ...sharedDirectory, cards: [], profileNames: [] };
  await page.evaluate(() => window.refreshRoster());
  await expect(card.getByTestId('federated-agent-cards')).toContainText('这位好友暂无可见的 Agent', { timeout: 12_000 });
  directory = sharedDirectory;
  await page.evaluate(() => window.refreshRoster());
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: '研究助手' })).toHaveCount(2);
  for (const state of ['ready', 'unavailable']) {
    await expect(card.getByTestId('federated-agent-status').and(card.locator(`[data-status="${state}"]`))).toBeVisible();
  }
  const nameOnly = rows.filter({ hasText: '资料助手' });
  await expect(nameOnly).toContainText('仅展示');
  await expect(nameOnly.getByTestId('federated-agent-status')).toHaveCount(0);
  await expect(nameOnly.getByTestId('im-avatar-image')).toHaveCount(0);
  await expect(nameOnly.getByTestId('federated-agent-call-open')).toHaveCount(0);
  const portrait = rows.filter({ has: page.getByTestId('federated-agent-status').and(page.locator('[data-status="unavailable"]')) })
    .getByTestId('im-avatar-image');
  await expect(portrait).toBeVisible();
  await expect.poll(() => portrait.evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
  await expect(card.getByTestId('federated-agent-call-open')).toHaveCount(1);
  if (evidence) await card.screenshot({ path: resolve(evidence, 'friends-agent-roster-contacts.png') });
  await card.getByTestId('matrix-contact-send').click();
  await page.getByTestId('matrix-chat-contact').click();
  await expect(rows).toHaveCount(3);
  await page.setViewportSize({ width: 390, height: 720 });
  await expect(card).toBeVisible();
  assert(await card.evaluate(node => node.scrollWidth <= node.clientWidth), 'Friend roster should fit the narrow profile');
  if (evidence) await card.screenshot({ path: resolve(evidence, 'friends-agent-roster-chat.png') });
  await card.getByTestId('federated-agent-call-open').click();
  assert.equal(calls.length, 0, 'Opening the Agent should not submit a call');
  await page.getByTestId('matrix-agent-call-purpose').fill('请核对这份资料。');
  await page.getByTestId('matrix-agent-call-submit').click();
  await expect(page.getByTestId('matrix-agent-call-result')).toContainText('等待对方审批');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].publicationId, publication.publicationId);
  assert.deepEqual(errors, []);
  console.log('PASS Contacts and chat show authorized directory status, keep legacy names separate, and open the exact approval');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
