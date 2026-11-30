import { publicAgentInfo } from './agent-info.mjs';
import http from 'node:http';
import { hostname } from 'node:os';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { APIError, connectionIdentity, digest, id, now } from './store.mjs';
import { isTailnetIP, tailnetAddresses } from './device-network.mjs';
import { nativeSource } from './native-services.mjs';
import { contactPhoto, sharedAppearance } from './peer-avatars.mjs';

const opaque = /^[A-Za-z0-9_-]{1,160}$/;
const fail = (status, code, message) => { throw new APIError(status, code, message); };
const active = ['queued', 'running', 'verifying', 'needs_input', 'unknown'];
const chatCLIs = new Set(['codex', 'claude', 'pi']);
const matchesToken = (hash, expected) => timingSafeEqual(Buffer.from(hash), Buffer.from(expected || digest('')));

function dispatchContext(parts) {
  const content = parts.map(part => part.text).join('\n\n');
  let payload;
  if (parts.length === 1) {
    try { payload = JSON.parse(content); } catch { /* Direct A2A callers can use a plain text part. */ }
  }
  if (typeof payload?.request !== 'string' || !payload.request.trim()) return { request: content, content: '' };
  // Older receivers can send a fresh ID when interpreting a result as an A2A tool round.
  if (payload.agentroomTools && (payload.toolResults?.length || payload.omittedToolResults > 0)) {
    fail(409, 'device_tool_round_unsupported', '请核查原设备任务，命令没有再次执行');
  }
  const messages = payload.context?.messages;
  const references = Array.isArray(messages) && messages.length ? { messages } : { sources: payload.sources };
  return { request: payload.request, content: JSON.stringify(references), legacyToolRounds: Boolean(payload.agentroomTools) };
}

function legacyDeviceReply(text) {
  try {
    const result = JSON.parse(text);
    if (result?.action === 'tool_call') return ['```json', JSON.stringify(result, null, 2), '```'].join('\n');
  } catch { /* Forward ordinary Markdown unchanged. */ }
  return text;
}

/** A narrow device protocol. The personal HTTP API is never network-exposed. */
export class DesktopSharing {
  constructor(store, messenger, { refresh, validateInput, kick, notify, addresses = tailnetAddresses, port = 18750 }) {
    Object.assign(this, { store, messenger, refresh, validateInput, kick, notify, addresses, port });
    this.identity = store.get('setting', 'sharing-identity') || store.put('setting', { id: 'sharing-identity', nodeId: id('node') });
    this.server = null; this.closed = false; this.error = ''; this.operation = Promise.resolve();
  }
  config() { return this.store.get('setting', 'device-sharing'); }
  url(config) { return this.server?.listening && config ? `http://${config.host}:${this.server.address().port}` : null; }
  shareable(contact) {
    return contact?.kind === 'agent' && !contact.externalGuest && !contact.groupLegacy && contact.binding &&
      !(contact.binding.type === 'connection' && this.store.get('connection', contact.binding.connectionId)?.node);
  }
  contacts() {
    return this.messenger.contacts().filter(contact => this.shareable(contact));
  }
  refreshContacts() {
    this.pendingRefresh ||= Promise.resolve().then(() => this.refresh()).finally(() => { this.pendingRefresh = null; });
    return this.pendingRefresh;
  }
  async refreshForDirectory() {
    const timeout = new AbortController();
    try {
      await Promise.race([this.refreshContacts().catch(() => {}), delay(1000, undefined, { signal: timeout.signal, ref: false })]);
    } finally { timeout.abort(); }
  }
  access(contact, trusted) {
    const binding = contact.binding;
    if (binding.type === 'local') {
      if (trusted) return 'tools';
      return chatCLIs.has(binding.localAgentId) && contact.execution?.runtime?.protocol !== 'acp' ? 'chat' : 'source';
    }
    const connection = this.store.get('connection', binding.connectionId);
    return trusted && connection && (connection.type === 'a2a' || connection.type === 'mcp' && contact.chatBackend) ? 'tools' : 'source';
  }
  shareIdentity(contact) {
    if (!this.shareable(contact) || this.access(contact, true) !== 'tools') return undefined;
    const binding = contact.binding;
    if (binding.type === 'local') return digest(JSON.stringify(binding));
    const connection = this.store.get('connection', binding.connectionId);
    // Native connectors reuse the owner's provider conversation. A device
    // invite has no authority over messages from that prior session.
    if (!connection || nativeSource(this.store, connection)) return undefined;
    return digest(JSON.stringify([binding, connection.type, connectionIdentity(connection), contact.chatBackend || null]));
  }
  scopeFor(grant, contact) {
    if (!grant || !contact) return undefined;
    const scope = grant.scopes.find(scope => scope.contactId === contact.id);
    return scope?.identity === this.shareIdentity(contact) ? scope : undefined;
  }
  sharedWorkParent(thread, run) {
    if (!run.collaboration || run.mode !== 'codex') return undefined;
    const work = this.store.get('collaboration', run.collaboration.workId);
    if (work?.threadId !== thread.id || work.messageId !== run.messageId) return undefined;
    const step = work.steps.find(item => item.id === run.collaboration.stepId && item.contactId === run.contactId);
    if (!step?.runIds.includes(run.id)) return undefined;
    return thread.runs.find(item => item.messageId === work.messageId && item.contactId === run.contactId &&
      item.mode === run.mode && item.localAgentId === run.localAgentId && item.deviceToolGrant?.grantId);
  }
  sharedToolParent(thread, run) {
    const request = this.store.get('mcp_request', run.id);
    if (request?.threadId !== thread.id || request.contactId !== run.contactId) return undefined;
    const parent = thread.runs.find(item => item.id === request.parentRunId && item.contactId === run.contactId);
    return parent && (parent.deviceToolGrant?.grantId || this.sharedWorkParent(thread, parent)) ? parent : undefined;
  }
  assertRun(thread, run) {
    if (thread.purpose !== 'device_request') return undefined;
    if (thread.sharedAgent && !run.deviceToolGrant) {
      const parent = this.sharedWorkParent(thread, run) || this.sharedToolParent(thread, run);
      if (parent) return this.assertRun(thread, parent);
      fail(403, 'device_tools_required', '来源设备尚未授权这次工具执行');
    }
    if (!run.deviceToolGrant) {
      if (run.mode === 'codex' && chatCLIs.has(run.localAgentId) && run.executionSnapshot?.runtime?.protocol !== 'acp') return 'chat';
      fail(403, 'device_tools_required', '来源设备尚未授权这次工具执行');
    }
    const config = this.config(), grant = run.deviceToolGrant;
    const contact = this.store.get('contact', run.contactId);
    const binding = contact?.binding;
    const sameBinding = binding?.type === 'local' ? run.mode === 'codex' && binding.localAgentId === run.localAgentId
      : binding?.type === 'connection' && run.mode === 'connection' && binding.connectionId === run.connectionId &&
        !this.store.get('connection', binding.connectionId)?.node;
    if (grant.grantId) {
      const invitation = this.store.get('device_share_grant', grant.grantId);
      const scope = this.scopeFor(invitation, contact);
      if (this.closed || this.suspended || !config?.enabled || !thread.sharedAgent || !sameBinding ||
          invitation?.recipientAddress !== grant.address || !scope || scope.version !== grant.version) {
        fail(403, 'device_tools_revoked', '本次请求的设备或联系人授权已改变，任务未派发');
      }
      return 'shared';
    }
    if (this.closed || this.suspended || !config?.enabled || config.toolGrantVersion !== grant.version ||
        !config.trustedPeerAddresses?.includes(grant.address) || !config.contactIds.includes(run.contactId) ||
        !sameBinding || contact.externalGuest || contact.groupLegacy) {
      fail(403, 'device_tools_revoked', '本次请求的设备或联系人授权已改变，任务未派发');
    }
    return 'tools';
  }
  status() {
    const config = this.config(), selected = new Set(config?.contactIds || []);
    return { enabled: Boolean(config?.enabled), trustedPeerAddresses: config?.trustedPeerAddresses || [], name: config?.name || hostname().replace(/\.local$/, ''), addresses: this.addresses(),
      host: config?.host || this.addresses()[0] || '', url: this.url(config),
      state: this.server?.listening ? 'online' : config?.enabled ? 'unavailable' : 'disabled', error: this.error,
      contacts: this.contacts().map(c => ({ id: c.id, name: c.name, selected: selected.has(c.id), canChat: this.access(c, false) === 'chat', canUseTools: this.access(c, true) === 'tools', canShare: Boolean(this.shareIdentity(c)), availability: c.availability })),
      grants: this.store.list('device_share_grant').map(grant => ({ id: grant.id, recipientAddress: grant.recipientAddress, contactIds: grant.scopes.map(scope => scope.contactId) })),
      requests: this.store.list('shared_task').slice(0, 30).map(task => ({ id: task.id, contactName: task.contactName, threadId: task.threadId, createdAt: task.createdAt, state: this.taskView(task).status.state })) };
  }
  save(body) {
    const work = () => this.apply(body);
    const pending = this.operation.then(work, work); this.operation = pending.catch(() => {}); return pending;
  }
  async apply(body) {
    if (this.closed) fail(503, 'sharing_closed', '设备共享正在关闭');
    if (!body || typeof body.enabled !== 'boolean' || Object.keys(body).some(k => !['enabled', 'host', 'name', 'contactIds', 'trustedPeerAddresses'].includes(k))) fail(400, 'invalid_sharing', '请检查设备共享设置');
    const previous = this.config();
    if (!body.enabled) {
      if (previous) this.store.put('setting', { ...previous, enabled: false, toolGrantVersion: id('tools') });
      await this.stopListener(); this.error = ''; this.notify(); return this.status();
    }
    await this.refreshContacts();
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const contacts = this.contacts();
    if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name) || !this.addresses().includes(body.host) ||
      !Array.isArray(body.contactIds) || body.contactIds.length > 100 || body.contactIds.some(value => !contacts.some(c => c.id === value))) {
      fail(400, 'invalid_sharing', '请选择本机 Tailscale 地址、设备名称和要共享的联系人');
    }
    const existingPeers = previous?.trustedPeerAddresses || [];
    const addresses = Object.hasOwn(body, 'trustedPeerAddresses') ? body.trustedPeerAddresses : existingPeers;
    if (!Array.isArray(addresses) || addresses.length > 20 ||
        addresses.some(address => !isTailnetIP(address) && !(body.host === '127.0.0.1' && address === '127.0.0.1'))) {
      fail(400, 'invalid_trusted_peers', '请输入受信任设备的 Tailscale IPv4 地址');
    }
    const trustedPeerAddresses = [...new Set(addresses)].sort();
    const contactIds = [...new Set(body.contactIds)];
    const sameGrant = previous?.host === body.host && JSON.stringify(trustedPeerAddresses) === JSON.stringify(existingPeers) &&
      previous.contactIds.length === contactIds.length && contactIds.every(contactId => previous.contactIds.includes(contactId));
    const config = { id: 'device-sharing', type: 'sharing', url: 'agentroom:device-sharing', credentialVersion: 1,
      name, host: body.host, contactIds, enabled: true, trustedPeerAddresses,
      toolGrantVersion: (sameGrant && previous.toolGrantVersion) || id('tools') };
    if (previous?.credentialRef) Object.assign(config, { generation: previous.generation, credentialRef: previous.credentialRef, tokenHash: previous.tokenHash });
    else {
      const token = randomBytes(32).toString('base64url');
      Object.assign(config, { generation: id('generation'), tokenHash: digest(token), credentialRef: this.store.vault.create(token, config) });
    }
    await this.stopListener();
    this.store.put('setting', config);
    await this.listen(); this.notify(); return this.status();
  }
  invitation(body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'invalid_invitation', '请检查设备邀请');
    const keys = Object.keys(body);
    const hasGrantId = typeof body.grantId === 'string' && opaque.test(body.grantId);
    const config = this.config();
    if (this.closed || this.suspended) fail(503, 'sharing_paused', '工作区正在关闭或切换');
    if (keys.length === 2 && hasGrantId && body.revoke === true) {
      const grant = this.store.get('device_share_grant', body.grantId);
      if (grant) {
        this.store.delete('device_share_grant', grant.id);
        this.store.vault.remove(grant.credentialRef);
        this.notify();
      }
      return { revoked: true };
    }
    if (!config?.enabled || !this.server?.listening) fail(409, 'sharing_unavailable', '请先开启设备共享，并确认 Tailscale 已连接');
    if (!keys.length) return { url: this.url(config), token: this.store.vault.authorization(config).Authorization.slice(7) };
    let grant;
    if (keys.length === 1 && hasGrantId) {
      grant = this.store.get('device_share_grant', body.grantId);
      if (!grant) fail(404, 'invitation_not_found', '这份设备邀请已撤销');
    } else if (keys.length === 2 && Object.hasOwn(body, 'recipientAddress') && Object.hasOwn(body, 'contactIds')) {
      grant = this.shareWith(config, body);
    } else fail(400, 'invalid_invitation', '请检查设备邀请');
    return { url: this.url(config), token: this.store.vault.authorization(grant).Authorization.slice(7), grantId: grant.id };
  }
  shareWith(config, { recipientAddress, contactIds }) {
    if (!isTailnetIP(recipientAddress) && !(config.host === '127.0.0.1' && recipientAddress === '127.0.0.1')) {
      fail(400, 'invalid_invitation_recipient', '请输入接收设备的 Tailscale IPv4 地址');
    }
    if (!Array.isArray(contactIds) || contactIds.length === 0 || contactIds.length > 100) fail(400, 'invalid_invitation_contacts', '请选择要共享的 Agent');
    const contacts = new Map(this.contacts().map(contact => [contact.id, contact]));
    const grants = this.store.list('device_share_grant');
    const previous = grants.find(grant => grant.recipientAddress === recipientAddress);
    if (!previous && grants.length >= 20) fail(409, 'invitation_limit', '共享设备已达上限，请先撤销一项邀请');
    const scopes = [...new Set(contactIds)].map(contactId => {
      const contact = contacts.get(contactId);
      const identity = this.shareIdentity(contact);
      if (!identity) fail(400, 'invalid_invitation_contacts', '请选择支持独立会话的 Agent');
      return this.scopeFor(previous, contact) || { contactId, identity, version: id('scope') };
    });
    const grant = previous ? { ...previous, scopes }
      : { id: id('device_grant'), type: 'sharing', url: 'agentroom:device-invitation', credentialVersion: 1, recipientAddress, scopes };
    if (!previous) {
      const token = randomBytes(32).toString('base64url');
      Object.assign(grant, { tokenHash: digest(token), credentialRef: this.store.vault.create(token, grant) });
    }
    try { this.store.put('device_share_grant', grant); }
    catch (error) { if (!previous) this.store.vault.remove(grant.credentialRef); throw error; }
    this.notify();
    return grant;
  }
  async listen() {
    if (this.binding) return this.binding;
    const config = this.config();
    if (this.closed || !config?.enabled || this.server?.listening) return;
    if (!this.addresses().includes(config.host)) { this.error = '没有找到原 Tailscale 地址，请连接 Tailscale 后重试'; return; }
    const server = http.createServer((request, response) => { void this.handle(request, response); });
    server.requestTimeout = 15_000; server.headersTimeout = 10_000;
    server.maxConnections = 32;
    this.server = server;
    const binding = new Promise((resolve, reject) => { server.once('error', reject); server.listen(this.port, config.host, resolve); });
    this.binding = binding;
    try {
      await binding;
      if (this.port === 0) this.port = server.address().port;
      if (this.closed || this.server !== server || !this.config()?.enabled) {
        if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        return;
      }
      this.error = '';
    }
    catch { this.server = null; this.error = '共享端口暂时不可用，请检查 Tailscale 或端口占用'; }
    finally { if (this.binding === binding) this.binding = null; }
    server.on('error', () => { this.error = '设备共享连接中断，请重新开启共享'; this.notify(); });
  }
  start() {
    void this.saveStartup();
    this.timer = setInterval(() => { if (!this.closed) this.operation = this.operation.then(() => this.listen()).catch(() => {}); }, 15_000);
    this.timer.unref();
  }
  async saveStartup() { this.operation = this.operation.then(() => this.listen()); await this.operation; }
  async stopListener() {
    const server = this.server; this.server = null;
    await this.binding?.catch(() => {});
    if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
  async close() { this.closed = true; clearInterval(this.timer); await this.operation; await this.stopListener(); }
  sharedTaskProgress(thread, run) {
    const linked = thread.runs.slice(1).flatMap(child => {
      const parent = this.sharedToolParent(thread, child);
      return parent && (parent === run || this.sharedWorkParent(thread, parent) === run) ? [{ child, parent }] : [];
    });
    const proposal = this.store.listForThread('creation_proposal', thread.id).find(item => item.messageId === run.messageId &&
      item.contributors.some(contributor => contributor.contactId === run.contactId && contributor.runId === run.id));
    const candidate = proposal?.workId && this.store.get('collaboration', proposal.workId);
    const work = candidate && candidate.threadId === thread.id && candidate.messageId === run.messageId && candidate.proposalId === proposal.id ? candidate : null;
    const permissions = this.store.listForThread('capability_request', thread.id).filter(item => item.requestedBy === run.contactId &&
      (item.runId === run.id || work && item.workId === work.id));
    const children = linked.filter(item => item.parent === run).map(item => item.child);
    if (work?.status === 'unknown' || linked.some(({ child }) => this.store.unresolved(child))) return { state: 'unknown', children };
    if (['ready', 'needs_input'].includes(proposal?.state) || ['waiting_permission', 'waiting_local_changes'].includes(work?.status) ||
        permissions.some(item => item.state === 'pending') || linked.some(({ child }) => child.status === 'needs_input')) return { state: 'input-required', children };
    if (proposal?.state === 'draft' || ['queued', 'running', 'waiting_preview', 'cancelling'].includes(work?.status) ||
        linked.some(({ child }) => ['queued', 'running', 'verifying'].includes(child.status))) return { state: 'working', children };
    let workReply = '';
    if (work?.status === 'completed') workReply = '来源设备已完成并保存作品。';
    else if (proposal?.state === 'rejected') workReply = '来源设备未批准这次作品方案。';
    else if (['blocked', 'failed', 'cancelled'].includes(work?.status)) workReply = '来源设备的共创步骤未完成。';
    return { children, workReply };
  }
  taskView(task) {
    const thread = this.store.get('thread', task.threadId), run = thread?.runs[0];
    const awaitingProvider = run?.status === 'blocked' && run.requiresReconciliation && ['input-required', 'auth-required'].includes(run.remoteStatus);
    const parentState = awaitingProvider ? run.remoteStatus : ({ queued: 'submitted', running: 'working', verifying: 'working', needs_input: 'input-required', blocked: 'failed', cancelled: 'canceled' })[run?.status] || run?.status || 'unknown';
    const progress = task.deviceShareVersion && thread?.sharedAgent && run && ['working', 'completed'].includes(parentState)
      ? this.sharedTaskProgress(thread, run) : { children: [] };
    const state = progress.state || parentState;
    const visibleReply = item => {
      const artifact = thread.artifacts.find(entry => entry.runId === item.id);
      return thread.messages.filter(message => message.role === 'assistant' && message.runId === item.id).map(message => message.text).join('\n\n') ||
        (artifact && this.store.get('artifact', artifact.id)?.body) || '';
    };
    const reply = state === 'completed' ? [visibleReply(run), ...progress.children.map(child => visibleReply(child) ||
      (child.status !== 'completed' ? '来源设备的工具请求未完成。' : '')), progress.workReply].filter(Boolean).join('\n\n') : '';
    const statusMessage = run?.error || (state === 'input-required' ? '请在来源设备查看并处理这次请求的审批。' : '');
    return { kind: 'task', id: task.messageId, status: { state, timestamp: run?.finishedAt || thread?.updatedAt || task.createdAt,
      ...(statusMessage ? { message: { kind: 'message', role: 'agent', messageId: `${task.messageId}_status`, parts: [{ kind: 'text', text: statusMessage }] } } : {}) },
      metadata: { nodeId: this.identity.nodeId, uncertain: state === 'unknown', externalEffectsVerified: false },
      ...(reply ? { artifacts: [{ artifactId: `${task.messageId}_result`, parts: [{ kind: 'text', text: task.legacyToolRounds ? legacyDeviceReply(reply) : reply }] }] } : {}) };
  }
  async handle(request, response) {
    let rpcId = null;
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); response.end(JSON.stringify(this.store.vault.redact(body))); };
    try {
      const config = this.config(), token = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : '';
      const address = request.socket.remoteAddress?.replace(/^::ffff:/, ''), tokenHash = digest(token);
      const legacy = matchesToken(tokenHash, config?.tokenHash);
      const grant = !legacy && this.store.list('device_share_grant').find(value => value.recipientAddress === address && matchesToken(tokenHash, value.tokenHash));
      if (!config?.enabled || !token || (!legacy && !grant)) fail(401, 'unauthorized', '设备访问令牌无效');
      if (this.closed || this.suspended) fail(503, 'sharing_paused', '工作区正在关闭或切换');
      if (request.headers.origin || request.headers['sec-fetch-site'] === 'cross-site') fail(403, 'browser_forbidden', '请通过 AgentRoom 连接设备');
      if (!isTailnetIP(address) && !(config.host === '127.0.0.1' && address === '127.0.0.1')) fail(403, 'tailnet_required', '设备共享仅允许 Tailscale 网络');
      const publicURL = this.url(config);
      if (!publicURL || request.headers.host !== new URL(publicURL).host) fail(403, 'host_forbidden', '设备地址不匹配');
      const generation = grant ? grant.id : config.generation;
      const current = () => {
        const configNow = this.config(), grantNow = grant && this.store.get('device_share_grant', grant.id);
        if (this.closed || this.suspended || !configNow?.enabled || configNow.generation !== config.generation ||
            grant && (!grantNow || grantNow.recipientAddress !== address || !matchesToken(tokenHash, grantNow.tokenHash))) fail(401, 'sharing_revoked', '这次共享已停用');
        return { config: configNow, grant: grantNow };
      };
      const visible = (current, contact) => current.grant ? Boolean(this.scopeFor(current.grant, contact)) : current.config.contactIds.includes(contact.id);
      const trusted = config => config.trustedPeerAddresses?.includes(address) === true;
      const assertTask = (task, { config, grant }) => {
        const scope = this.scopeFor(grant, this.store.get('contact', contactId));
        const scoped = scope && task?.deviceShareVersion === scope.version;
        if (!task || task.contactId !== contactId || (grant ? !scoped : task.devicePeer && (task.devicePeer !== address || !trusted(config)))) {
          fail(404, 'task_not_found', '这个联系人没有该任务');
        }
      };
      if (request.method === 'GET' && request.url === '/.well-known/agentroom-node.json') {
        await this.refreshForDirectory(); const latest = current(), origin = this.url(latest.config);
        const includeAppearance = request.headers['agentroom-appearance'] === '1';
        return send(200, { protocol: 'agentroom-node/1', kind: 'desktop', id: this.identity.nodeId, name: latest.config.name, ...(grant ? { scopedInvitation: true } : {}),
          agents: this.contacts().filter(c => visible(latest, c)).map(c => {
            const runs = this.store.list('thread').filter(t => t.purpose !== 'matrix_dm_agent').flatMap(t => t.runs).filter(r => r.contactId === c.id);
            const deviceAccess = this.access(c, Boolean(grant) || trusted(latest.config));
            return { id: c.id, name: c.name, description: c.description, agentInfo: publicAgentInfo(c.agentInfo), ...(includeAppearance ? { appearance: sharedAppearance(c) } : {}),
              url: `${origin}/agents/${c.id}`, taskIdScheme: 'messageId',
              deviceAccess, availability: deviceAccess === 'source' ? 'unsupported' : c.availability === 'ready' ? 'configured' : c.availability,
              activity: { running: runs.filter(r => ['running', 'verifying'].includes(r.status)).length, waiting: runs.filter(r => r.status === 'needs_input').length } };
          }) });
      }
      const avatarMatch = request.method === 'GET' && request.url?.match(/^\/agents\/([A-Za-z0-9_-]{1,160})\/avatar$/);
      if (avatarMatch) {
        const latest = current();
        const contact = this.store.get('contact', avatarMatch[1]);
        const photo = this.shareable(contact) && visible(latest, contact) && contactPhoto(this.messenger.publicContact(contact));
        if (!photo) fail(404, 'avatar_not_found', '联系人没有共享照片');
        response.writeHead(200, { 'content-type': 'image/png', 'content-length': photo.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.end(photo);
        return;
      }
      const match = request.url?.match(/^\/agents\/([A-Za-z0-9_-]{1,160})$/);
      if (request.method !== 'POST' || !match) fail(404, 'not_found', '未知设备接口');
      if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(415, 'content_type', '请求必须使用 JSON');
      let size = 0; const chunks = [];
      for await (const chunk of request) { size += chunk.length; if (size > 2_000_000) fail(413, 'request_too_large', '消息超过大小限制'); chunks.push(chunk); }
      let rpc;
      try { rpc = JSON.parse(Buffer.concat(chunks)); } catch { fail(400, 'invalid_json', '消息不是有效 JSON'); }
      if (rpc?.jsonrpc !== '2.0' || !['number', 'string'].includes(typeof rpc.id)) fail(400, 'invalid_rpc', '无效的设备请求');
      rpcId = rpc.id;
      const contactId = match[1];
      if (rpc.method === 'tasks/get') {
        if (!opaque.test(rpc.params?.id || '')) fail(400, 'invalid_task', '任务标识无效');
        const task = this.store.get('shared_task', `${generation}_${rpc.params.id}`);
        assertTask(task, current());
        return send(200, { jsonrpc: '2.0', id: rpcId, result: this.taskView(task) });
      }
      if (rpc.method !== 'message/send') fail(400, 'method_not_found', '不支持此设备操作');
      const message = rpc.params?.message;
      if (message?.kind !== 'message' || message.role !== 'user' || typeof message.messageId !== 'string' || message.messageId.length < 8 || !opaque.test(message.messageId) ||
        !Array.isArray(message.parts) || !message.parts.length || message.parts.length > 20 || message.parts.some(p => p?.kind !== 'text' || typeof p.text !== 'string' || !p.text.trim())) fail(400, 'invalid_message', '请输入带稳定标识的文本消息');
      const taskId = `${generation}_${message.messageId}`, fingerprint = digest(JSON.stringify({ contactId, message }));
      const previous = this.store.get('shared_task', taskId);
      if (previous) {
        assertTask(previous, current());
        if (previous.fingerprint !== fingerprint) fail(409, 'idempotency_conflict', '相同消息标识的内容发生变化');
        return send(200, { jsonrpc: '2.0', id: rpcId, result: this.taskView(previous) });
      }
      await this.refreshContacts(); const latest = current();
      const contact = this.contacts().find(c => c.id === contactId && visible(latest, c));
      const scope = this.scopeFor(latest.grant, contact);
      const access = contact ? this.access(contact, Boolean(scope) || trusted(latest.config)) : 'source';
      if (access === 'source') fail(409, 'contact_unavailable', '这位联系人需要从来源设备或受信任的设备使用');
      const { request: userRequest, content, legacyToolRounds } = access === 'tools' ? dispatchContext(message.parts)
        : { request: '请以你的联系人身份回复对方提供的对话。只使用所附内容，不读取这台机器的其他聊天或记忆。', content: message.parts.map(p => p.text).join('\n\n') };
      const task = this.store.transaction(() => {
        // Discovery yielded: a duplicate may already have committed.
        const existing = this.store.get('shared_task', taskId);
        if (existing) {
          assertTask(existing, latest);
          if (existing.fingerprint !== fingerprint) fail(409, 'idempotency_conflict', '相同消息标识的内容发生变化');
          return existing;
        }
        if (this.store.list('shared_task').filter(t => active.includes(this.store.get('thread', t.threadId)?.runs[0]?.status)).length >= 100) fail(429, 'queue_full', '设备待处理消息已满，请稍后再试');
        const stamp = now(), thread = { id: id('thr'), purpose: 'device_request', title: `设备消息 · ${contact.name}`, kind: 'direct', memberIds: ['self', contact.id],
          members: [{ contactId: 'self', membershipId: id('membership'), visibleAfterMessageId: null }, { contactId: contact.id, membershipId: id('membership'), visibleAfterMessageId: null }], responsePolicies: {}, allowSilence: false, version: 1,
          createdAt: stamp, updatedAt: stamp, status: 'queued', summary: '', messages: [], runs: [], artifacts: [], decisions: [], events: [], memoryIds: [], ...(scope ? { sharedAgent: true } : {}) };
        const attachments = [];
        for (let offset = 0; offset < content.length; offset += 450_000) attachments.push({ name: `对方提供的对话-${attachments.length + 1}.txt`, text: content.slice(offset, offset + 450_000) });
        this.store.put('thread', thread);
        const accepted = this.messenger.appendMessage(thread, { text: userRequest, attachments }, this.validateInput);
        if (access === 'tools') {
          accepted.runs[0].deviceToolGrant = scope ? { grantId: latest.grant.id, version: scope.version, address } : { version: latest.config.toolGrantVersion, address };
          this.store.put('thread', accepted);
        }
        return this.store.put('shared_task', { id: taskId, messageId: message.messageId, generation, contactId, contactName: contact.name, fingerprint,
          threadId: thread.id, createdAt: stamp, ...(scope ? { deviceShareVersion: scope.version } : {}),
          ...(access === 'tools' ? { devicePeer: address, ...(legacyToolRounds ? { legacyToolRounds } : {}) } : {}) });
      });
      this.kick(); this.notify(); return send(200, { jsonrpc: '2.0', id: rpcId, result: this.taskView(task) });
    } catch (error) {
      if (!response.headersSent && !response.destroyed) send(error.status || 500, { jsonrpc: '2.0', id: rpcId, error: { code: -32000, message: error.status ? error.message : '设备请求未完成，请核查原任务' } });
    }
  }
}
