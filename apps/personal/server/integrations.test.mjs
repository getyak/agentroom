import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPersonalServer } from './index.mjs';

const agents = ['codex', 'claude'].map(id => ({ id, name: id, installed: true, version: '1.2.3', auth: { status: 'configured' }, execution: { supported: true },
  profile: { agentId: id, defaults: { provider: 'synthetic', model: 'synthetic-model', thinking: 'high' }, models: [], providers: ['synthetic'], thinkingLevels: ['high'], version: 'synthetic-profile' } }));
test('CC Switch metadata refreshes independently and synthetic discovery excludes the real home', async t => {
  const isolated = await fixture(t);
  assert.deepEqual((await isolated.request('/integrations')).body.ccSwitch, { status: 'not_found', clients: [], profiles: null });
  let calls = 0;
  const injected = await fixture(t, { discoverCcSwitch: async () => ({ status: ++calls === 1 ? 'available' : 'unavailable', clients: [], profiles: calls === 1 ? 2 : null }) });
  const first = await injected.request('/integrations');
  assert.equal(first.status, 200); assert.equal(first.body.ccSwitch.profiles, 2);
  const refreshed = await injected.request('/integrations/refresh', {});
  assert.equal(refreshed.status, 200); assert.equal(refreshed.body.ccSwitch.status, 'unavailable');
  assert.equal(refreshed.body.agents.length, 2);
});

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agentstudio-integrations-'));
  const app = await createPersonalServer({ dataDir, port: 0, codexCommand: '/missing-get479-synthetic-cli',
    discoverLocalAgents: async () => ({ checkedAt: new Date().toISOString(), agents }), ...options });
  const address = await app.listen(); const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const request = async (path, body) => {
    const response = await fetch(base + '/api' + path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { app, request };
}
async function until(probe) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) { const result = await probe(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Acceptance condition timed out');
}
async function provider(t, handler) {
  const server = http.createServer(handler); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}
const sendJSON = (response, body, status = 200) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };

test('A2A preview reads metadata and pins the original endpoint and tenant before confirmation', async t => {
  const token = 'synthetic-preview-private-token';
  const reads = [];
  let route = '/rpc', tenant = 'workspace';
  const base = await provider(t, (req, res) => {
    reads.push(req.method);
    sendJSON(res, { name: 'Preview agent', description: `Public description ${token}`, skills: [{ name: 'Inspect task', description: token }],
      capabilities: { extensions: [{ uri: 'https://github.com/google-a2a/a2a-x402/v0.1', required: false }] },
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
      securityRequirements: [{ schemes: { bearer: {} } }],
      supportedInterfaces: [{ url: `http://${req.headers.host}${route}`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', tenant }] });
  });
  const { app, request } = await fixture(t);
  const input = { url: base, token };
  const preview = await request('/integrations/preview', input);
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body, { type: 'a2a', url: base + '/rpc', name: 'Preview agent', previewKey: preview.body.previewKey, description: 'Public description [REDACTED]',
    skills: [{ name: 'Inspect task', description: '[REDACTED]' }], requiresAuth: true, paymentDeclared: true,
    routing: { protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', tenant: 'workspace' } });
  assert.match(preview.body.previewKey, /\S+/);
  assert.equal(app.store.list('connection').length, 0);
  assert.equal(app.store.vault.recordNames().length, 0);
  assert.equal(app.store.vault.keyExists(), false);
  assert.equal((await request('/integrations/connect', { ...input, token: 'different-private-token', previewKey: preview.body.previewKey })).body.error.code, 'integration_preview_changed');
  route = '/other';
  assert.equal((await request('/integrations/connect', { ...input, previewKey: preview.body.previewKey })).body.error.code, 'integration_preview_changed');
  route = '/rpc'; tenant = 'another-workspace';
  assert.equal((await request('/integrations/connect', { ...input, previewKey: preview.body.previewKey })).body.error.code, 'integration_preview_changed');
  tenant = 'workspace';
  assert.equal(app.store.list('connection').length, 0);
  const saved = await request('/integrations/connect', { ...input, previewKey: preview.body.previewKey, clientId: 'verified-a2a-preview' });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.type, 'a2a');
  assert.equal(saved.body.url, base + '/rpc');
  const again = await request('/integrations/preview', input);
  assert.equal(again.body.connectionId, saved.body.id);
  assert.equal((await request('/integrations/connect', { ...input, previewKey: again.body.previewKey })).body.id, saved.body.id);
  assert.equal(app.store.list('connection').length, 1);
  assert.ok(reads.length > 0 && reads.every(method => method === 'GET'));
});

test('preview preserves unsupported A2A cards and rejects cross-origin routing', async t => {
  let required = true;
  const seen = [];
  const foreign = await provider(t, (_req, res) => { seen.push('foreign'); res.writeHead(404).end(); });
  const base = await provider(t, (req, res) => {
    seen.push(req.method);
    sendJSON(res, { name: 'Synthetic card', capabilities: { extensions: [{ uri: 'https://example.test/required', required }] },
      url: foreign + '/a2a' });
  });
  const { request, app } = await fixture(t);
  assert.equal((await request('/integrations/preview', { url: base })).body.error.code, 'unsupported_a2a_extension');
  required = false;
  assert.equal((await request('/integrations/preview', { url: base })).body.error.code, 'cross_origin_agent_card');
  assert.deepEqual(seen, ['GET', 'GET']);
  assert.equal(app.store.list('connection').length, 0);
});

test('confirmation sends bearer only to a reviewed A2A route and defers avatar read until the review matches', async t => {
  const token = 'synthetic-derived-route-token';
  const derivedReads = [];
  let route = '/agent', tenant = 'workspace', paid = false;
  const base = await provider(t, (req, res) => {
    if (req.url === '/card.json') return sendJSON(res, { name: 'Routed Agent', capabilities: { extendedAgentCard: true },
      supportedInterfaces: [{ url: route, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', tenant }] });
    derivedReads.push([req.url, req.headers.authorization]);
    if (req.url.endsWith('/extendedAgentCard')) {
      return sendJSON(res, { name: 'Authorized Agent', iconUrl: '/avatar.png', metadata: { registryPaymentModel: paid ? 'paid' : 'free' } });
    }
    return res.writeHead(404).end();
  });
  const { app, request } = await fixture(t);
  const input = { url: base + '/card.json', token };
  const preview = await request('/integrations/preview', input);
  assert.equal(preview.status, 200);
  assert.deepEqual(derivedReads.splice(0), [['/agent/workspace/extendedAgentCard', `Bearer ${token}`]]);
  route = '/other';
  assert.equal((await request('/integrations/connect', { ...input, previewKey: preview.body.previewKey })).body.error.code, 'integration_preview_changed');
  route = '/agent'; tenant = 'unreviewed';
  assert.equal((await request('/integrations/connect', { ...input, previewKey: preview.body.previewKey })).body.error.code, 'integration_preview_changed');
  assert.deepEqual(derivedReads.splice(0), []);
  tenant = 'workspace'; paid = true;
  assert.equal((await request('/integrations/connect', { ...input, previewKey: preview.body.previewKey })).body.error.code, 'integration_preview_changed');
  assert.deepEqual(derivedReads.splice(0), [['/agent/workspace/extendedAgentCard', `Bearer ${token}`]]);
  assert.equal(app.store.list('connection').length, 0);
  paid = false;
  assert.equal((await request('/integrations/connect', { ...input, previewKey: preview.body.previewKey })).status, 201);
  assert.deepEqual(derivedReads, [['/agent/workspace/extendedAgentCard', `Bearer ${token}`], ['/avatar.png', `Bearer ${token}`]]);
});

test('A2A preview accepts supported security alternatives and blocks unsupported schemes before saving', async t => {
  const token = 'synthetic-security-preview-token';
  let security;
  const methods = [];
  const base = await provider(t, (req, res) => {
    methods.push(req.method);
    sendJSON(res, { ...security, name: 'Auth fixture', url: `http://${req.headers.host}/rpc` });
  });
  const { app, request } = await fixture(t);
  const v1 = {
    securitySchemes: {
      oauth: { oauth2SecurityScheme: { flows: {} } },
      bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } },
    },
    supportedInterfaces: [{ url: '/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
  };
  const legacy = {
    securitySchemes: {
      key: { type: 'apiKey', name: 'X-Api-Key', in: 'header' },
      bearer: { type: 'http', scheme: 'bearer' },
    },
  };
  for (const declared of [
    { ...v1, securityRequirements: [{ schemes: { oauth: { list: ['read'] } } }] },
    { ...v1, securityRequirements: [{ schemes: { bearer: {}, oauth: {} } }] },
    { ...legacy, security: [{ key: [] }] },
    { ...legacy, security: [{ undeclared: [] }] },
  ]) {
    security = declared;
    const blocked = await request('/integrations/preview', { url: base, token });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.body.error.code, 'unsupported_a2a_auth');
  }
  security = { ...legacy, security: [{ key: [] }, {}] };
  assert.equal((await request('/integrations/preview', { url: base })).body.requiresAuth, false);
  security = { ...v1, securityRequirements: [{ schemes: { oauth: {} } }, { schemes: { bearer: {} } }] };
  const authenticated = await request('/integrations/preview', { url: base });
  assert.equal(authenticated.status, 200);
  assert.equal(authenticated.body.requiresAuth, true);
  assert.equal((await request('/integrations/connect', { url: base, previewKey: authenticated.body.previewKey })).body.error.code, 'integration_auth_required');
  security = { ...legacy, security: [{ bearer: [] }] };
  const preview = await request('/integrations/preview', { url: base, token });
  assert.equal(preview.body.requiresAuth, true);
  security = { ...legacy, security: [{ key: [] }] };
  assert.equal((await request('/integrations/connect', { url: base, token, previewKey: preview.body.previewKey })).body.error.code, 'unsupported_a2a_auth');
  assert.equal(app.store.list('connection').length, 0);
  assert.ok(methods.every(method => method === 'GET'));
});

test('A2A payment metadata is disclosed without a request to the task endpoint', async t => {
  let model = 'freemium', paywall = false;
  const reads = [];
  const base = await provider(t, (req, res) => {
    reads.push([req.method, req.url]);
    if (paywall) return res.writeHead(402).end();
    sendJSON(res, { name: 'Synthetic payment declaration', url: `http://${req.headers.host}/tasks`,
      capabilities: { extensions: [{ uri: 'https://a2a-registry.org/extensions/registry/v1', required: false,
        params: { payment: { model, protocols: model === 'free' ? [] : ['stripe'], direction: 'inbound' } } }] } });
  });
  const { request, app } = await fixture(t);
  const input = { url: base + '/card.json' };
  assert.equal((await request('/integrations/preview', input)).body.paymentDeclared, true);
  model = 'free';
  assert.equal((await request('/integrations/preview', input)).body.paymentDeclared, false);
  paywall = true;
  const blocked = await request('/integrations/preview', input);
  assert.equal(blocked.status, 402);
  assert.equal(blocked.body.error.code, 'integration_payment_required');
  assert.deepEqual(reads, Array.from({ length: 3 }, () => ['GET', '/card.json']));
  assert.equal(app.store.list('connection').length, 0);
});

test('MCP preview authenticates read-only and confirms against fresh discovery without executing tools', async t => {
  const token = 'synthetic-mcp-preview-private-token';
  const methods = [];
  let protocolVersion = '2025-11-25', nextSession = 0;
  const base = await provider(t, async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw);
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    methods.push(rpc.method);
    if (rpc.method === 'notifications/initialized') return res.writeHead(202).end();
    if (rpc.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', `preview-session-${++nextSession}`);
      return sendJSON(res, { jsonrpc: '2.0', id: rpc.id, result: {
        protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'Synthetic MCP preview', version: '1.0.0' },
      } });
    }
    if (rpc.method === 'tools/list') return sendJSON(res, { jsonrpc: '2.0', id: rpc.id, result: {
      tools: [{ name: 'list_preview', description: `Read-only ${token}`, inputSchema: { type: 'object' } }],
    } });
    return res.writeHead(405).end();
  });
  const { request, app } = await fixture(t);
  const url = base + '/mcp';
  assert.equal((await request('/integrations/preview', { url })).body.error.code, 'integration_auth_required');
  assert.equal((await request('/integrations/preview', { url, token: 'incorrect-synthetic-mcp-token' })).body.error.code, 'integration_auth_rejected');
  const preview = await request('/integrations/preview', { url, token });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body, { type: 'mcp', name: 'Synthetic MCP preview', url, requiresAuth: true, paymentDeclared: false,
    skills: [{ name: 'list_preview', description: 'Read-only [REDACTED]' }], previewKey: preview.body.previewKey });
  assert.equal(app.store.list('connection').length, 0);
  assert.equal(app.store.vault.recordNames().length, 0);
  assert.equal(app.store.vault.keyExists(), false);
  protocolVersion = '2025-06-18';
  const changed = await request('/integrations/connect', { url, token, previewKey: preview.body.previewKey });
  assert.equal(changed.body.error.code, 'integration_preview_changed');
  assert.equal(app.store.list('connection').length, 0);
  protocolVersion = '2025-11-25';
  const accepted = await request('/integrations/connect', { url, token, previewKey: preview.body.previewKey });
  assert.equal(accepted.status, 201);
  assert.equal(accepted.body.name, 'Synthetic MCP preview');
  const savedSession = app.store.require('connection', accepted.body.id).sessionId;
  const duplicate = await request('/integrations/preview', { url, token });
  assert.equal(duplicate.body.connectionId, accepted.body.id);
  assert.equal((await request('/integrations/connect', { url, token, previewKey: duplicate.body.previewKey })).body.id, accepted.body.id);
  assert.equal(app.store.require('connection', accepted.body.id).sessionId, savedSession);
  assert.deepEqual(new Set(methods), new Set(['initialize', 'notifications/initialized', 'tools/list']));
});

test('MCP confirmation returns the binding of the reviewed save even when a subsequent update replaces it', async t => {
  const base = await provider(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    if (rpc.method === 'notifications/initialized') return res.writeHead(202).end();
    const result = rpc.method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'Reviewed presence', version: '1.0.0' } }
      : { tools: [] };
    sendJSON(res, { jsonrpc: '2.0', id: rpc.id, result });
  });
  const url = base + '/mcp';
  let workspace;
  let original;
  const { app, request } = await fixture(t, { onChange: () => {
    const saved = workspace?.store.list('connection').find(connection => connection.url === url);
    if (!saved || original) return;
    original = saved;
    workspace.store.put('connection', { ...saved, url: base + '/replacement', credentialVersion: 1 });
  } });
  workspace = app;
  const preview = await request('/integrations/preview', { url });
  assert.equal(preview.status, 200);
  const confirmed = await request('/integrations/connect', { url, previewKey: preview.body.previewKey });
  assert.equal(confirmed.status, 201);
  assert.equal(confirmed.body.url, original.url);
  assert.match(confirmed.body.quickBinding, /^[0-9a-f]{64}$/);
  const catalog = await request('/mcp/access');
  assert.notEqual(confirmed.body.quickBinding, catalog.body.connections[0].quickBinding);
});

test('selecting a discovered local agent persists, and accepted work keeps the original executor', async t => {
  let finish; const called = [];
  const { app, request } = await fixture(t, { executeLocalAgent: async input => {
    called.push(input.id); await new Promise(resolve => { finish = resolve; });
    return { markdown: '# Synthetic Claude result', identity: { id: input.id, name: 'Claude Code' } };
  } });
  assert.equal((await request('/integrations/local/claude', {})).status, 200);
  const accepted = (await request('/threads', { text: '合成执行者快照', clientId: 'snapshot-executor-1' })).body;
  await until(() => finish);
  await request('/integrations/local/codex', {});
  finish();
  const done = await until(async () => { const thread = (await request('/threads/' + accepted.id)).body; return thread.status === 'completed' && thread; });
  assert.deepEqual(called, ['claude']); assert.equal(done.runs[0].localAgentId, 'claude');
  assert.equal(done.runs[0].chosenExecutor, 'claude'); assert.equal(app.store.get('artifact', done.artifacts[0].id).source, 'claude');
  assert.equal((await request('/bootstrap')).body.settings.localAgentId, 'codex');
});

test('missing login blocks activation and does not replace the selected provider', async t => {
  const { request } = await fixture(t, { discoverLocalAgents: async () => ({ agents: [{ ...agents[1], auth: { status: 'required' } }] }) });
  assert.equal((await request('/integrations/local/claude', {})).status, 409);
  assert.equal((await request('/bootstrap')).body.settings.localAgentId, 'codex');
  assert.equal((await request('/integrations/local/not-a-command', { command: 'anything' })).status, 404);
});

test('public A2A URL connects without a token; raw request receipt survives changed metadata and provider outage', async t => {
  let name = 'My synthetic agent', reads = 0;
  const endpoint = await provider(t, (request, response) => {
    reads++; sendJSON(response, { name, url: `http://${request.headers.host}/rpc`, protocolVersion: '0.3.0', preferredTransport: 'JSONRPC' });
  });
  const { request, app } = await fixture(t);
  const body = { url: endpoint, clientId: 'auto-url-original-request' };
  const first = await request('/integrations/connect', body);
  assert.equal(first.status, 201); assert.equal(first.body.type, 'a2a'); assert.equal(first.body.name, name);
  const firstReads = reads; name = 'A changed remote display name';
  const again = await request('/integrations/connect', body);
  assert.equal(again.status, 201); assert.deepEqual(again.body, first.body); assert.equal(reads, firstReads);
  assert.equal(app.store.list('connection').length, 1);
  assert.equal((await request('/integrations/connect', { ...body, url: endpoint + '/other' })).status, 409);
});

test('A2A card metadata reaches the contact without raw provider fields', async t => {
  let model = 'other-model', available = true;
  const endpoint = await provider(t, (req, res) => sendJSON(res, { name: 'Other platform', url: `http://${req.headers.host}/rpc`,
    agentInfo: { model, provider: 'other-provider', thinking: 'medium', token: 'PRIVATE', quota: { status: 'available', credits: { balance: '8.25', unlimited: false }, checkedAt: '2026-11-14T08:00:00Z', accountId: 'PRIVATE' } } }, available ? 200 : 503));
  const { request } = await fixture(t);
  const added = await request('/integrations/connect', { url: endpoint });
  assert.equal(added.status, 201);
  const contact = (await request('/contacts')).body.contacts.find(c => c.binding?.connectionId === added.body.id);
  assert.equal(contact.agentInfo.model, 'other-model'); assert.equal(contact.agentInfo.thinking, 'medium');
  assert.equal(contact.agentInfo.quota.credits.balance, '8.25');
  assert.ok(!JSON.stringify(contact).includes('PRIVATE'));
  model = 'updated-model';
  assert.equal((await request(`/contacts/${contact.id}/info`, { url: 'https://other.example' })).status, 400);
  const fresh = await request(`/contacts/${contact.id}/info`, {});
  assert.equal(fresh.status, 200); assert.equal(fresh.body.agentInfo.model, model);
  available = false;
  assert.equal((await request(`/contacts/${contact.id}/info`, {})).status, 502);
  const retained = (await request(`/contacts/${contact.id}`)).body;
  assert.deepEqual(retained.agentInfo, fresh.body.agentInfo);
});

test('authorized v1 A2A profiles keep descriptive metadata and a checked avatar on the bound contact', async t => {
  const token = 'synthetic-tormie-card-token';
  const avatarDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mMAAQAABQABDQottAAAAABJRU5ErkJggg==';
  let skillName = '问笔记';
  let hostileReads = 0, avatarMode = 'valid', extendedAvailable = true;
  const observed = [];
  const hostile = await provider(t, (_req, res) => { hostileReads++; res.writeHead(404).end(); });
  const base = await provider(t, (req, res) => {
    observed.push([req.url, req.headers.authorization]);
    if (req.url === '/.well-known/agent-card.json') return sendJSON(res, {
      name: 'Public Agent', description: 'Public description',
      capabilities: { extendedAgentCard: true },
      supportedInterfaces: [{ url: '/a2a', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
    });
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
    if (req.url === '/a2a/extendedAgentCard' && extendedAvailable) return sendJSON(res, {
      name: 'Tormie', description: 'Read ' + token + ' with this account',
      iconUrl: avatarMode === 'foreign' ? hostile + '/avatar' : '/a2a/avatar',
      skills: [{ id: 'ask', name: skillName, description: '读取笔记统计', examples: ['我有多少条笔记？'], private: 'discard-me' },
        { id: 'invalid', name: 12, description: 'discard-me' }],
      supportedInterfaces: [{ url: hostile + '/rpc', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
    });
    if (req.url === '/a2a/avatar' && avatarMode === 'redirect') return res.writeHead(307, { Location: hostile + '/avatar' }).end();
    if (req.url === '/a2a/avatar') return res.writeHead(200, { 'Content-Type': 'image/png' })
      .end(avatarMode === 'valid' ? Buffer.from(avatarDataUrl.split(',')[1], 'base64') : Buffer.alloc(100_000));
    return res.writeHead(404).end();
  });
  const { app, request } = await fixture(t);
  const unauthenticated = await request('/integrations/connect', { url: base });
  assert.equal(unauthenticated.body.name, 'Public Agent');
  assert.deepEqual(observed, [['/.well-known/agent-card.json', undefined]]);
  const unauthedContact = (await request('/contacts')).body.contacts.find(c => c.binding?.connectionId === unauthenticated.body.id);
  assert.equal(unauthedContact.a2aCard.description, 'Public description');
  assert.equal(unauthedContact.avatarDataUrl, undefined);

  const added = await request('/integrations/connect', { url: base, expectedType: 'a2a', name: 'My note assistant', token });
  assert.equal(added.status, 201);
  assert.equal(added.body.name, 'My note assistant');
  assert.equal(added.body.url, base + '/a2a');
  const contact = (await request('/contacts')).body.contacts.find(c => c.binding?.connectionId === added.body.id);
  assert.deepEqual(contact.a2aCard, { name: 'Tormie', description: 'Read [REDACTED] with this account',
    skills: [{ name: '问笔记', description: '读取笔记统计', examples: ['我有多少条笔记？'] }] });
  assert.equal(contact.avatarDataUrl, avatarDataUrl);
  assert.ok(!JSON.stringify(app.store.require('connection', added.body.id)).includes(token));
  assert.deepEqual(observed.slice(1), [['/.well-known/agent-card.json', 'Bearer ' + token],
    ['/a2a/extendedAgentCard', 'Bearer ' + token], ['/a2a/avatar', 'Bearer ' + token]]);
  for (const mode of ['foreign', 'redirect', 'oversized']) {
    skillName = '更新后的技能';
    avatarMode = mode;
    const read = await request(`/contacts/${contact.id}/info`, {});
    assert.equal(read.status, 200);
    assert.equal(read.body.a2aCard.skills[0].name, skillName);
    assert.equal(read.body.avatarDataUrl, undefined);
  }
  extendedAvailable = false;
  assert.equal((await request(`/contacts/${contact.id}/info`, {})).status, 502);
  const readded = await request('/integrations/connect', { url: base, expectedType: 'a2a', token });
  assert.equal(readded.body.id, added.body.id);
  assert.equal((await request(`/contacts/${contact.id}`)).body.a2aCard.skills[0].name, skillName);
  assert.equal(hostileReads, 0);
});

test('v1 A2A note statistics preserve a validated structured result in the final chat message', async t => {
  const citation = { label: 'Tormie note statistics', url: 'https://api.tormie.com/api/v1/records/share-stats' };
  const stats = { type: 'tormie.note-count', version: 1, count: 5048, asOf: '2026-11-29T12:00:00Z', scope: 'active_notes', citation };
  let result = 'valid';
  const base = await provider(t, (req, res) => {
    if (req.url === '/.well-known/agent-card.json') return sendJSON(res, {
      name: 'Synthetic note assistant',
      supportedInterfaces: [{ url: '/a2a', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
    });
    if (req.url === '/a2a/message:send') return sendJSON(res, {
      task: { id: 'job-' + result, contextId: 'note-stats', status: { state: 'TASK_STATE_WORKING' } },
    });
    if (req.url === '/a2a/tasks/job-' + result) return sendJSON(res, {
      id: 'job-' + result, contextId: 'note-stats', status: { state: 'TASK_STATE_COMPLETED' },
      artifacts: [{ artifactId: 'stats', parts: [
        { text: '共有 **5,048** 条笔记。' },
        { mediaType: 'application/json', data: { ...stats, debug: 'discard-me',
          ...(result === 'unsafe-citation' ? { citation: { ...citation, url: 'https://evil.example/api/v1/records/share-stats' } } : {}),
          ...(result === 'invalid-count' ? { count: -1 } : {}) } },
      ] }],
    });
    return res.writeHead(404).end();
  });
  const { app, request } = await fixture(t);
  const connection = (await request('/integrations/connect', { url: base })).body;
  const contact = (await request('/contacts')).body.contacts.find(c => c.binding?.connectionId === connection.id);
  const chat = (await request('/chats', { kind: 'direct', memberIds: [contact.id], clientId: 'note-stats-chat' })).body;
  const thread = () => app.store.require('thread', chat.id);
  await request(`/threads/${chat.id}/messages`, { text: 'How many notes?', clientId: 'stats-valid' });
  await until(() => thread().runs[0]?.status === 'completed');
  const first = (await request(`/threads/${chat.id}`)).body.messages.at(-1);
  assert.equal(first.text, '共有 **5,048** 条笔记。');
  assert.deepEqual(first.noteStatistics, { ...stats, asOf: '2026-11-29T12:00:00.000Z' });

  for (const [index, invalid] of ['unsafe-citation', 'invalid-count'].entries()) {
    result = invalid;
    await request(`/threads/${chat.id}/messages`, { text: 'How many now?', clientId: 'stats-' + invalid });
    await until(() => thread().runs[index + 1]?.status === 'completed');
    const reply = (await request(`/threads/${chat.id}`)).body.messages.at(-1);
    assert.equal(reply.text, first.text);
    assert.equal(reply.noteStatistics, undefined);
  }
});

const tormieNoteActionId = '8a2cfb6b-d683-4664-b3dc-a7838a0a5763';
const tormieRecordId = '069143c2-095b-4ea5-8ad7-f02f2012dc46';

async function noteActionFixture(t, { authorized = true, host, dropAcknowledgement = false } = {}) {
  const token = 'synthetic-note-action-token';
  const sends = [], reads = [];
  let result, taskId;
  const base = await provider(t, async (req, res) => {
    if (req.url === '/.well-known/agent-card.json') return sendJSON(res, {
      name: 'Synthetic note assistant', capabilities: { extendedAgentCard: true },
      supportedInterfaces: [{ url: '/a2a', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
    });
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
    if (req.url === '/a2a/extendedAgentCard') return sendJSON(res, {
      name: 'Tormie', skills: authorized ? [{ id: 'tormie_note_actions', name: 'Request note writes', description: 'Ask the owner to review one note.' }] : [],
    });
    if (req.url === '/a2a/message:send') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      sends.push(payload);
      taskId = payload.message.messageId;
      if (dropAcknowledgement) return req.socket.destroy();
      return sendJSON(res, { task: { id: taskId, contextId: 'note-actions', status: { state: 'TASK_STATE_WORKING' } } });
    }
    if (req.url.startsWith('/a2a/tasks/')) {
      reads.push(req.url);
      return sendJSON(res, { id: taskId, ...result });
    }
    return res.writeHead(404).end();
  });
  const { app, request } = await fixture(t, host ? {
    integrationFetch: (url, options) => fetch(url.replace(host, base), options),
  } : {});
  const connection = (await request('/integrations/connect', { url: host || base, token })).body;
  const contact = (await request('/contacts')).body.contacts.find(c => c.binding?.connectionId === connection.id);
  const opened = await request('/chats', { kind: 'direct', memberIds: [contact.id], clientId: 'note-action-chat' });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  const chat = opened.body;
  const read = async () => (await request(`/threads/${chat.id}`)).body;
  const send = (text, clientId = 'note-action-send') => request(`/threads/${chat.id}/messages`, { text, clientId });
  const cancel = (runId) => request(`/threads/${chat.id}/cancel`, { runId, clientId: 'note-action-end-wait' });
  const reconcile = (runId, clientId) => request(`/threads/${chat.id}/reconcile`, { runId, clientId });
  const wait = async (status, numberOfReads = 1, runIndex = 0) => {
    await until(() => app.store.require('thread', chat.id).runs[runIndex]?.status === status && reads.length >= numberOfReads);
    return read();
  };
  return { base, contact, request, sends, reads, send, cancel, reconcile, wait, setResult(value) { result = value; } };
}

function noteActionTask(state, part, text, id) {
  const parts = [{ text }, { mediaType: 'application/json', data: part }];
  return {
    ...(id && { id }), contextId: 'note-actions',
    status: { state, ...(state === 'TASK_STATE_INPUT_REQUIRED' && { message: { role: 'ROLE_AGENT', messageId: 'remote-review', parts } }) },
    ...(state === 'TASK_STATE_COMPLETED' && { artifacts: [{ artifactId: 'saved-note', parts }] }),
  };
}

test('Tormie note update waits for owner review and verifies the exact saved version on the original task', async t => {
  const f = await noteActionFixture(t);
  const draft = 'SYNTHETIC exact replacement with @someone';
  const command = `/tormie update ${tormieRecordId} 3\n${draft}`;
  const review = { type: 'tormie.note-review', version: 1, action: 'update', requestId: tormieNoteActionId,
    url: f.base + '/api/v1/note-action-requests/' + tormieNoteActionId + '/review' };
  f.setResult(noteActionTask('TASK_STATE_INPUT_REQUIRED', { ...review, draft }, draft));
  assert.equal(f.contact.a2aCard.noteActions, true);
  assert.equal((await f.send(command)).status, 200);
  const pending = await f.wait('blocked');
  const run = pending.runs[0];
  assert.equal(run.externalTaskId, run.id);
  assert.deepEqual(run.tormieNoteReview, review);
  assert.equal(run.requiresReconciliation, true);
  assert.ok(!JSON.stringify([run, pending.events]).includes(draft));
  assert.deepEqual(JSON.parse(f.sends[0].message.parts[0].text), { request: command });

  const saved = { type: 'tormie.note-saved', version: 1, action: 'update', requestId: tormieNoteActionId, recordId: tormieRecordId, recordVersion: 4,
    url: f.base + `/?record=${tormieRecordId}&version=4` };
  f.setResult(noteActionTask('TASK_STATE_COMPLETED', { ...saved, recordVersion: 5, url: f.base + `/?record=${tormieRecordId}&version=5` }, draft));
  assert.equal((await f.reconcile(run.id, 'verify-wrong-version')).status, 200);
  const mismatch = await f.wait('unknown', 2);
  assert.equal(mismatch.messages.length, 1);

  f.setResult(noteActionTask('TASK_STATE_COMPLETED', { ...saved, requestId: tormieRecordId }, draft));
  assert.equal((await f.reconcile(run.id, 'verify-wrong-request')).status, 200);
  const wrongReview = await f.wait('unknown', 3);
  assert.equal(wrongReview.messages.length, 1);

  f.setResult(noteActionTask('TASK_STATE_COMPLETED', { ...saved, draft }, draft));
  assert.equal((await f.reconcile(run.id, 'verify-note')).status, 200);
  const finished = await f.wait('completed', 4);
  assert.equal(finished.runs[0].id, run.id);
  assert.equal(finished.runs[0].tormieNoteReview, undefined);
  assert.deepEqual(finished.messages.at(-1).tormieNoteSaved, saved);
  assert.ok(!JSON.stringify(finished.messages.at(-1)).includes(draft));
  const repeated = await f.reconcile(run.id, 'verify-saved-note-again');
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.runs[0].status, 'completed');
  assert.equal(repeated.body.messages.filter(message => message.tormieNoteSaved).length, 1);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.reads, Array(4).fill('/a2a/tasks/' + run.id));
});

test('Tormie note mutation rejects a switched task and untrusted review or saved receipt URLs', async t => {
  const f = await noteActionFixture(t);
  const reviewPath = '/api/v1/note-action-requests/' + tormieNoteActionId + '/review';
  const review = { type: 'tormie.note-review', version: 1, action: 'create', requestId: tormieNoteActionId, url: f.base + reviewPath };
  f.setResult(noteActionTask('TASK_STATE_INPUT_REQUIRED', review, 'This task ID was switched.', 'another-note-task'));
  assert.equal((await f.send('/tormie create\nSynthetic note')).status, 200);
  const pending = await f.wait('unknown');
  const run = pending.runs[0];
  assert.equal(run.tormieNoteReview, undefined);
  assert.equal(run.externalTaskId, run.id);

  const unsafeLinks = [
    'https://elsewhere.example' + reviewPath,
    f.base.replace('://', '://username@') + reviewPath,
    f.base + reviewPath + '?redirect=elsewhere',
    f.base + reviewPath + '#',
    f.base + reviewPath.replace('/review', '/other/../review'),
    f.base + reviewPath.replace(tormieNoteActionId, tormieRecordId),
  ];
  for (const [index, url] of unsafeLinks.entries()) {
    f.setResult(noteActionTask('TASK_STATE_INPUT_REQUIRED', { ...review, url }, 'Do not display raw review content.'));
    assert.equal((await f.reconcile(run.id, `check-review-${index}`)).status, 200);
    const checked = await f.wait('blocked', index + 2);
    assert.equal(checked.runs[0].tormieNoteReview, undefined);
    assert.ok(!JSON.stringify(checked.events).includes('Do not display raw review content.'));
  }
  const officialReview = { ...review, url: 'https://api.tormie.com' + reviewPath };
  f.setResult(noteActionTask('TASK_STATE_INPUT_REQUIRED', officialReview, 'The upstream Tormie account owns this review.'));
  assert.equal((await f.reconcile(run.id, 'check-official-review')).status, 200);
  const waiting = await f.wait('blocked', unsafeLinks.length + 2);
  assert.deepEqual(waiting.runs[0].tormieNoteReview, officialReview);

  const saved = { type: 'tormie.note-saved', version: 1, action: 'create', requestId: tormieNoteActionId, recordId: tormieRecordId, recordVersion: 1,
    url: 'https://app.tormie.com' + `/?record=${tormieRecordId}&version=1&extra=invalid` };
  f.setResult(noteActionTask('TASK_STATE_COMPLETED', saved, 'A spoofed saved receipt.'));
  assert.equal((await f.reconcile(run.id, 'check-invalid-completion')).status, 200);
  const invalid = await f.wait('unknown', unsafeLinks.length + 3);
  assert.equal(invalid.messages.length, 1);
  assert.equal(invalid.runs[0].requiresReconciliation, true);

  const officialRecordUrl = `https://app.tormie.com/?record=${tormieRecordId}&version=1`;
  f.setResult(noteActionTask('TASK_STATE_COMPLETED', { ...saved, url: officialRecordUrl }, 'One note confirmed.'));
  assert.equal((await f.reconcile(run.id, 'check-valid-completion')).status, 200);
  const done = await f.wait('completed', unsafeLinks.length + 4);
  assert.equal(done.messages.at(-1).tormieNoteSaved.url, officialRecordUrl);
  assert.equal(f.sends.length, 1);
  assert.ok(f.reads.every(path => path === '/a2a/tasks/' + run.id));
});

test('a lost Tormie note POST acknowledgement resumes by the original message ID', async t => {
  const f = await noteActionFixture(t, { dropAcknowledgement: true });
  const review = { type: 'tormie.note-review', version: 1, action: 'create', requestId: tormieNoteActionId,
    url: f.base + '/api/v1/note-action-requests/' + tormieNoteActionId + '/review' };
  f.setResult(noteActionTask('TASK_STATE_INPUT_REQUIRED', review, 'Review this request in Tormie.'));
  assert.equal((await f.send('/tormie create\nOriginal draft')).status, 200);
  const pending = await f.wait('blocked');
  const run = pending.runs[0];
  assert.equal(run.externalTaskId, f.sends[0].message.messageId);
  assert.equal(run.remoteReceipt.taskId, run.externalTaskId);
  assert.deepEqual(run.tormieNoteReview, review);
  assert.deepEqual(f.reads, ['/a2a/tasks/' + run.externalTaskId]);
  assert.equal(f.sends.length, 1);
});

test('ending the wait for a Tormie note preserves uncertainty and allows a new private turn', async t => {
  const f = await noteActionFixture(t);
  const review = { type: 'tormie.note-review', version: 1, action: 'create', requestId: tormieNoteActionId,
    url: 'https://app.tormie.com/api/v1/note-action-requests/' + tormieNoteActionId + '/review' };
  f.setResult(noteActionTask('TASK_STATE_INPUT_REQUIRED', review, 'Owner review required.'));
  assert.equal((await f.send('/tormie create\nIndependent note')).status, 200);
  const pending = await f.wait('blocked');
  const prior = pending.runs[0];
  assert.deepEqual(prior.tormieNoteReview, review);
  const dismissed = await f.cancel(prior.id);
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.body.runs[0].requiresReconciliation, false);
  assert.equal(dismissed.body.runs[0].tormieNoteReview, undefined);
  assert.equal(dismissed.body.runs[0].externalTaskId, prior.id);
  assert.equal(dismissed.body.runs[0].verificationState, 'not_provided');
  assert.equal(dismissed.body.messages.length, 1);

  f.setResult({ contextId: 'another-thread-turn', status: { state: 'TASK_STATE_COMPLETED' },
    artifacts: [{ artifactId: 'read-result', parts: [{ text: 'A new turn has been handled.' }] }] });
  assert.equal((await f.send('How many notes?', 'note-action-new-read')).status, 200);
  const next = await f.wait('completed', 2, 1);
  assert.equal(next.runs[0].status, 'cancelled');
  assert.equal(f.sends.length, 2);
  assert.notEqual(f.sends[1].message.messageId, prior.id);
});

test('the Tormie command stays in a private chat with the authenticated, recognized integration', async t => {
  const readOnly = await noteActionFixture(t, { authorized: false });
  assert.equal((await readOnly.send('/tormie create\nRead-only draft')).status, 409);
  assert.equal(readOnly.sends.length, 0);
  const foreign = await noteActionFixture(t, { host: 'https://elsewhere.example' });
  assert.equal(foreign.contact.a2aCard.noteActions, undefined);
  assert.equal((await foreign.send('/tormie create\nForeign endpoint draft')).status, 409);
  assert.equal(foreign.sends.length, 0);

  const f = await noteActionFixture(t);
  const group = (await f.request('/chats', {
    kind: 'group', title: 'Synthetic privacy test', memberIds: [f.contact.id, 'agent_codex'], clientId: 'note-action-group',
  })).body;
  assert.ok(group.id);
  const rejected = await f.request(`/threads/${group.id}/messages`, { text: '/tormie create\nPrivate group draft', clientId: 'reject-group-note-draft' });
  assert.equal(rejected.status, 409);
  const groupRead = await f.request(`/threads/${group.id}`);
  assert.ok(!JSON.stringify(groupRead).includes('Private group draft'));
  assert.equal(f.sends.length, 0);
});

test('standard v1 A2A discovery pins the binding and reconciles only the original task', async t => {
  const events = [];
  let complete = false, advertisedBinding = 'JSONRPC';
  const base = await provider(t, async (req, res) => {
    const event = { path: req.url, version: req.headers['a2a-version'], method: req.method };
    events.push(event);
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
      return sendJSON(res, { name: 'Synthetic v1 agent', description: 'Local protocol fixture', version: '1.0.0',
        defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [],
        agentInfo: { model: advertisedBinding === 'JSONRPC' ? 'rpc-model' : 'rest-model' },
        capabilities: { streaming: true, pushNotifications: true, extendedAgentCard: true },
        supportedInterfaces: [{ url: `http://${req.headers.host}/rpc`, protocolBinding: advertisedBinding, protocolVersion: '1.0' }] });
    }
    if (req.method !== 'POST') return sendJSON(res, {}, 404);
    let raw = ''; for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw); event.rpc = rpc;
    if (rpc.method === 'SendMessage') {
      return sendJSON(res, { jsonrpc: '2.0', id: rpc.id, result: {
        task: { id: 'provider-owned-task', contextId: 'provider-context', status: { state: 'TASK_STATE_WORKING' } },
      } });
    }
    if (rpc.method !== 'GetTask') return sendJSON(res, {}, 400);
    return sendJSON(res, { jsonrpc: '2.0', id: rpc.id, result: complete
      ? { id: 'provider-owned-task', contextId: 'provider-context', status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'result', parts: [{ text: 'Checked with the original task.' }] }] }
      : { id: 'mismatched-task', contextId: 'provider-context', status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'wrong', parts: [{ text: 'Wrong task, do not use.' }] }] } });
  });
  const { request, app } = await fixture(t);
  const added = await request('/integrations/connect', { url: base, expectedType: 'a2a', name: 'Configured v1 agent' });
  assert.equal(added.status, 201);
  assert.equal(added.body.type, 'a2a');
  assert.equal(added.body.name, 'Configured v1 agent');
  assert.deepEqual(events.map(({ method, path }) => [method, path]), [['GET', '/.well-known/agent-card.json']]);
  const created = await request('/threads', { text: 'Use the checked task', mode: 'connection', connectionId: added.body.id, clientId: 'v1-create' });
  assert.equal(created.status, 201);
  const current = () => app.store.require('thread', created.body.id);
  const decision = await until(() => current().decisions[0]);
  assert.equal(JSON.parse(decision.preview).method, 'SendMessage');
  advertisedBinding = 'HTTP+JSON';
  const readded = await request('/integrations/connect', { url: base });
  assert.equal(readded.status, 409);
  assert.equal(readded.body.error.code, 'a2a_binding_conflict');
  const contact = (await request('/contacts')).body.contacts.find(item => item.binding?.connectionId === added.body.id);
  assert.equal((await request(`/contacts/${contact.id}/info`, {})).status, 502);
  assert.equal(app.store.require('connection', added.body.id).agentInfo.model, 'rpc-model');
  assert.equal((await request(`/decisions/${decision.id}`, { choice: 'approve', version: decision.version, clientId: 'v1-approve' })).status, 200);
  const unknown = await until(() => current().status === 'unknown' && current());
  assert.equal(unknown.runs[0].externalTaskId, 'provider-owned-task');
  assert.equal(unknown.artifacts.length, 0);
  complete = true;
  assert.equal((await request(`/threads/${created.body.id}/reconcile`, { clientId: 'v1-reconcile' })).status, 200);
  const result = await until(() => current().status === 'completed' && current());
  assert.match(result.messages.at(-1).text, /Checked with the original task/);
  const calls = events.filter(event => event.rpc);
  assert.deepEqual(calls.map(event => event.rpc.method), ['SendMessage', 'GetTask', 'GetTask']);
  assert.ok(events.every(event => event.version === '1.0'));
  assert.equal(calls[0].rpc.params.message.role, 'ROLE_USER');
  assert.equal(calls[0].rpc.params.message.messageId, unknown.runs[0].dispatchMessageId);
  assert.equal(calls[0].rpc.id, unknown.runs[0].dispatchMessageId);
  assert.ok(calls.slice(1).every(event => typeof event.rpc.id === 'string' && event.rpc.id.startsWith('rpc_')));
  assert.equal(new Set(calls.map(event => event.rpc.id)).size, calls.length);
  assert.equal(calls[0].rpc.params.configuration.returnImmediately, true);
  assert.ok(calls.slice(1).every(event => event.rpc.params.id === 'provider-owned-task'));
});

test('a card and a direct A2A endpoint cannot reuse the same URL and account across bindings', async t => {
  let tenant = 'tenant-1';
  const base = await provider(t, (req, res) => sendJSON(res, {
    name: 'Synthetic card account',
    supportedInterfaces: [{ url: `http://${req.headers.host}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0', tenant }],
  }));
  const { request, app } = await fixture(t);
  const direct = await request('/connections', { name: 'Direct account', type: 'a2a', url: base + '/rpc', token: 'synthetic-direct-account' });
  assert.equal(direct.status, 201);
  const card = await request('/integrations/connect', { url: base, token: 'synthetic-card-account' });
  assert.equal(card.status, 201);
  assert.notEqual(card.body.id, direct.body.id);
  const sameCard = await request('/integrations/connect', { url: base, token: 'synthetic-card-account' });
  assert.equal(sameCard.status, 201);
  assert.equal(sameCard.body.id, card.body.id);
  tenant = 'tenant-2';
  const differentTenant = await request('/integrations/connect', { url: base, token: 'synthetic-card-account' });
  assert.equal(differentTenant.status, 409);
  assert.equal(differentTenant.body.error.code, 'a2a_binding_conflict');
  const cardForDirect = await request('/integrations/connect', { url: base, token: 'synthetic-direct-account' });
  assert.equal(cardForDirect.status, 409);
  const directForCard = await request('/connections', { name: 'Other direct account', type: 'a2a', url: base + '/rpc', token: 'synthetic-card-account' });
  assert.equal(directForCard.status, 409);
  assert.deepEqual(app.store.list('connection').map(({ id }) => id).sort(), [direct.body.id, card.body.id].sort());
  assert.equal(app.store.require('connection', direct.body.id).a2aTransport, undefined);
  assert.equal(app.store.require('connection', card.body.id).a2aTransport.tenant, 'tenant-1');
});

test('A2A rejects a response with the SDK counter instead of the dispatched JSON-RPC ID', async t => {
  const calls = [];
  const base = await provider(t, async (req, res) => {
    if (req.method === 'GET') return sendJSON(res, {
      name: 'Synthetic uncorrelated reply',
      supportedInterfaces: [{ url: `http://${req.headers.host}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    });
    let body = ''; for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body));
    sendJSON(res, { jsonrpc: '2.0', id: 1, result: {
      message: { role: 'ROLE_AGENT', messageId: 'not-a-receipt', parts: [{ text: 'This result belongs to a different request.' }] },
    } });
  });
  const { request, app } = await fixture(t);
  const added = await request('/integrations/connect', { url: base, expectedType: 'a2a', name: 'Checked JSON-RPC agent' });
  assert.equal(added.status, 201);
  const thread = await request('/threads', { text: 'Correlate the receipt', mode: 'connection', connectionId: added.body.id, clientId: 'wrong-rpc-id-create' });
  assert.equal(thread.status, 201);
  const current = () => app.store.require('thread', thread.body.id);
  const decision = await until(() => current().decisions[0]);
  assert.equal((await request(`/decisions/${decision.id}`, { choice: 'approve', version: decision.version, clientId: 'wrong-rpc-id-approve' })).status, 200);
  const result = await until(() => ['completed', 'unknown'].includes(current().status) && current());
  assert.equal(result.status, 'unknown');
  assert.ok(!result.runs[0].externalTaskId);
  assert.equal(result.artifacts.length, 0);
  assert.equal((await request(`/threads/${thread.body.id}/retry`, { clientId: 'wrong-rpc-id-retry' })).status, 409);
  assert.deepEqual(calls.map(rpc => [rpc.method, rpc.id]), [['SendMessage', result.runs[0].dispatchMessageId]]);
});

test('a v1 HTTP+JSON agent is polled for the original task under its advertised tenant', async t => {
  const observed = [];
  const base = await provider(t, (req, res) => {
    if (req.url === '/.well-known/agent-card.json') return sendJSON(res, {
      name: 'Synthetic tenant', supportedInterfaces: [{ url: `http://${req.headers.host}/agent`, protocolBinding: 'HTTP+JSON',
        protocolVersion: '1.0', tenant: 'workspace-1' }],
    });
    observed.push([req.method, req.url]);
    if (req.method === 'POST' && req.url === '/agent/workspace-1/message:send') {
      return sendJSON(res, { task: { id: 'job-1', contextId: 'original-context', status: { state: 'TASK_STATE_WORKING' } } });
    }
    if (req.method === 'GET' && req.url === '/agent/workspace-1/tasks/job-1') {
      return sendJSON(res, { id: 'job-1', contextId: 'original-context', status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'result', parts: [{ text: 'Saved from the tenant.' }] }] });
    }
    return sendJSON(res, {}, 404);
  });
  const { request, app } = await fixture(t);
  const added = await request('/integrations/connect', { url: base });
  assert.equal(added.status, 201);
  const thread = await request('/threads', { text: 'Read the tenant result', mode: 'connection', connectionId: added.body.id, clientId: 'tenant-create' });
  assert.equal(thread.status, 201);
  const current = () => app.store.require('thread', thread.body.id);
  const decision = await until(() => current().decisions[0]);
  assert.equal(JSON.parse(decision.preview).endpoint, base + '/agent/workspace-1/message:send');
  assert.equal((await request(`/decisions/${decision.id}`, { choice: 'approve', version: decision.version, clientId: 'tenant-approve' })).status, 200);
  const result = await until(() => current().status === 'completed' && current());
  assert.match(result.messages.at(-1).text, /Saved from the tenant/);
  assert.deepEqual(observed, [['POST', '/agent/workspace-1/message:send'], ['GET', '/agent/workspace-1/tasks/job-1']]);
});

test('a v1 HTTP+JSON binding uses its own account and never follows a send redirect', async t => {
  let redirectTargetReads = 0, sent = 0, observedAuthorization;
  const redirectTarget = await provider(t, (_req, res) => { redirectTargetReads++; res.writeHead(500).end(); });
  const base = await provider(t, (req, res) => {
    if (req.url === '/explicit-card.json') return sendJSON(res, {
      name: 'Synthetic HTTP agent synthetic-http-agent-token', agentInfo: { model: 'synthetic-http-agent-token' },
      supportedInterfaces: [{ url: `http://${req.headers.host}/agent`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
    });
    if (req.url === '/agent/message:send' && req.method === 'POST') {
      sent++; observedAuthorization = req.headers.authorization;
      res.writeHead(307, { Location: redirectTarget + '/capture' }).end();
    } else res.writeHead(404).end();
  });
  const { request, app } = await fixture(t);
  const added = await request('/integrations/connect', { url: base + '/explicit-card.json', token: 'synthetic-http-agent-token' });
  assert.equal(added.status, 201);
  assert.ok(!JSON.stringify(added.body).includes('synthetic-http-agent-token'));
  assert.ok(!JSON.stringify(app.store.require('connection', added.body.id)).includes('synthetic-http-agent-token'));
  const thread = await request('/threads', { text: 'Send only once', mode: 'connection', connectionId: added.body.id, clientId: 'http-create' });
  assert.equal(thread.status, 201);
  const current = () => app.store.require('thread', thread.body.id);
  const decision = await until(() => current().decisions[0]);
  assert.equal((await request(`/decisions/${decision.id}`, { choice: 'approve', version: decision.version, clientId: 'http-approve' })).status, 200);
  const unknown = await until(() => current().status === 'unknown' && current());
  assert.ok(!unknown.runs[0].externalTaskId);
  assert.equal((await request(`/threads/${thread.body.id}/retry`, { clientId: 'http-retry' })).status, 409);
  assert.deepEqual([sent, redirectTargetReads, observedAuthorization], [1, 0, 'Bearer synthetic-http-agent-token']);
});

test('an advertised v0.3 card sends once through its legacy SDK binding', async t => {
  const requests = [];
  const base = await provider(t, async (req, res) => {
    if (req.method === 'GET') return req.url === '/.well-known/agent.json'
      ? sendJSON(res, { name: 'Legacy standard agent', protocolVersion: '0.3.0', preferredTransport: 'JSONRPC',
        url: `http://${req.headers.host}/legacy-rpc`, capabilities: {}, defaultInputModes: ['text'], defaultOutputModes: ['text'], skills: [] })
      : sendJSON(res, {}, 404);
    let raw = ''; for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw); requests.push({ path: req.url, rpc, version: req.headers['a2a-version'] });
    sendJSON(res, { jsonrpc: '2.0', id: rpc.id, result: {
      kind: 'message', role: 'agent', messageId: 'legacy-reply', parts: [{ kind: 'text', text: 'Legacy reply ready.' }],
    } });
  });
  const { request, app } = await fixture(t);
  const added = await request('/integrations/connect', { url: base });
  assert.equal(added.status, 201);
  const thread = await request('/threads', { text: 'Legacy request', mode: 'connection', connectionId: added.body.id, clientId: 'legacy-create' });
  assert.equal(thread.status, 201);
  const current = () => app.store.require('thread', thread.body.id);
  const decision = await until(() => current().decisions[0]);
  assert.equal((await request(`/decisions/${decision.id}`, { choice: 'approve', version: decision.version, clientId: 'legacy-approve' })).status, 200);
  const result = await until(() => current().status === 'completed' && current());
  assert.match(result.messages.at(-1).text, /Legacy reply ready/);
  assert.deepEqual(requests.map(({ path, rpc, version }) => [path, rpc.method, version]), [['/legacy-rpc', 'message/send', '0.3']]);
  assert.equal(requests[0].rpc.id, result.runs[0].dispatchMessageId);
});

test('concurrent identical quick connects share discovery and never execute an MCP tool', async t => {
  let initializes = 0, tools = 0, calls = 0;
  const endpoint = await provider(t, async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const rpc = JSON.parse(body);
    if (rpc.method === 'initialize') { initializes++; sendJSON(response, { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'Synthetic' }, capabilities: { tools: {} } } }); }
    else if (rpc.method === 'notifications/initialized') response.writeHead(202).end();
    else if (rpc.method === 'tools/list') { tools++; sendJSON(response, { jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'read', inputSchema: { type: 'object' } }] } }); }
    else { calls++; response.writeHead(400).end(); }
  });
  const { request, app } = await fixture(t, { toolPresets: [{ id: 'deepwiki', name: 'Synthetic docs', type: 'mcp', url: endpoint + '/mcp' }] });
  const catalog = () => request('/mcp/access').then(result => result.body);
  assert.deepEqual((await catalog()).presets.map(({ id, connectionId }) => [id, connectionId]), [['deepwiki', null]]);
  const body = { presetId: 'deepwiki', clientId: 'preset-same-click-double' };
  const results = await Promise.all([request('/integrations/connect', body), request('/integrations/connect', body)]);
  assert.ok(results.every(result => result.status === 201)); assert.equal(results[0].body.id, results[1].body.id);
  const { id, quickBinding } = results[0].body;
  const { presets, connections } = await catalog();
  assert.equal(presets[0].connectionId, id);
  assert.ok(quickBinding);
  assert.equal(connections[0].quickBinding, quickBinding);
  assert.equal((await request('/integrations/connect', { presetId: 'deepwiki', clientId: 'stale-preset-catalog' })).body.id, id);
  assert.deepEqual([initializes, tools, calls], [1, 1, 0]); assert.equal(app.store.list('connection').length, 1);
  assert.equal((await request('/integrations/connect', { presetId: 'deepwiki', url: 'https://example.com/' })).status, 400);
});

test('an agent card cannot transfer a credential to a different origin or accept credential URLs', async t => {
  let hostileReads = 0;
  const hostile = await provider(t, (_request, response) => { hostileReads++; response.writeHead(500).end(); });
  const endpoint = await provider(t, (_request, response) => sendJSON(response, { name: 'Untrusted metadata', url: hostile + '/rpc' }));
  const { request, app } = await fixture(t);
  assert.equal((await request('/integrations/connect', { url: endpoint, token: 'synthetic-private-credential' })).status, 400);
  assert.equal(hostileReads, 0); assert.equal(app.store.list('connection').length, 0);
  assert.equal((await request('/integrations/connect', { url: 'https://name:secret@example.com/' })).status, 400);
  assert.equal((await request('/integrations/connect', { url: 'http://192.0.2.8/rpc' })).status, 400);
});

test('a card cannot turn the connection credential into an endpoint path or tenant', async t => {
  const token = 'synthetic-card-routing-secret';
  const base = await provider(t, (req, res) => sendJSON(res, {
    name: 'Synthetic routing echo', supportedInterfaces: [{
      protocolBinding: 'HTTP+JSON', protocolVersion: '1.0',
      url: `http://${req.headers.host}/agent${req.url === '/path.json' ? '/' + token : ''}`,
      ...(req.url === '/tenant.json' ? { tenant: token } : {}),
    }],
  }));
  const { request, app } = await fixture(t);
  for (const path of ['/path.json', '/tenant.json']) {
    const added = await request('/integrations/connect', { url: base + path, token });
    assert.equal(added.status, 400);
    assert.ok(!JSON.stringify(added.body).includes(token));
  }
  assert.equal(app.store.list('connection').length, 0);
});

test('unconfirmed local stop stays unknown after cancel and cannot replay or overlap queued work', async t => {
  let rejectExecution, executionCalls = 0;
  const { app, request } = await fixture(t, { executeLocalAgent: async () => {
    executionCalls++; return new Promise((_resolve, reject) => { rejectExecution = reject; });
  } });
  await request('/integrations/local/claude', {});
  const first = (await request('/threads', { text: '合成停止状态', clientId: 'stop-fence-first-request' })).body;
  await until(() => rejectExecution);
  await request(`/threads/${first.id}/messages`, { text: '排队后续', clientId: 'stop-fence-queued-followup' });
  await request(`/threads/${first.id}/cancel`, { clientId: 'stop-fence-cancel-request' });
  const failure = new Error('synthetic stop unconfirmed'); failure.code = 'stop_unconfirmed'; rejectExecution(failure);
  const unknown = await until(async () => { const value = (await request('/threads/' + first.id)).body; return value.status === 'unknown' && value; });
  assert.equal(unknown.runs[0].stopUnconfirmed, true); assert.equal(unknown.runs[1].status, 'queued');
  assert.equal((await request(`/threads/${first.id}/retry`, { clientId: 'stop-fence-no-retry-again' })).status, 409);
  await request(`/threads/${first.id}/cancel`, { clientId: 'stop-fence-no-clear-unknown' });
  assert.equal((await request('/threads/' + first.id)).body.status, 'unknown');
  assert.equal((await request('/threads', { text: 'another task', clientId: 'stop-fence-new-task' })).status, 409);
  assert.equal(executionCalls, 1);
  app.store.recover(); assert.equal(app.store.require('thread', first.id).runs[0].stopUnconfirmed, true);
});
