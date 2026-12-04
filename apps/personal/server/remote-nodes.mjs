import { publicAgentInfo } from './agent-info.mjs';
import { APIError, id, now } from './store.mjs';
import { validateBearerToken } from './vault.mjs';

import { deviceOrigin } from './device-network.mjs';
import { fetchPeerPhoto, peerAvatarId, readSharedAppearance } from './peer-avatars.mjs';
const originURL = deviceOrigin;

export function nodePresence(node, clock = Date.now()) {
  const lastSeenAt = node.lastSeenAt || (node.status === 'reachable' ? node.checkedAt : null);
  const recent = lastSeenAt && clock - Date.parse(lastSeenAt) < 60_000;
  return { state: node.status === 'attention' ? 'attention' : !recent ? 'offline' : node.status === 'reachable' ? 'online' : 'reconnecting', deviceName: node.name, lastSeenAt: lastSeenAt || null, checkedAt: node.checkedAt, reason: node.error || '' };
}
const safeName = value => typeof value === 'string' && value.trim() && value.length <= 100 && !/[\u0000-\u001f\u007f]/.test(value);
const credentialChanged = () => new APIError(409, 'node_credentials_changed', '这台服务器已使用另一个令牌连接；请先处理旧任务并移除原连接');
const nodePreviewChanged = () => new APIError(409, 'node_preview_changed', '设备身份或共享联系人已变化，请重新预览并选择联系人');

function nodeInput(body) {
  const origin = originURL(body.url), token = validateBearerToken(body.token);
  if (!token || !/^[A-Za-z0-9_-]{32,512}$/.test(token)) throw new APIError(400, 'node_token_required', '请填写节点生成的访问令牌');
  if (origin.includes(token)) throw new APIError(400, 'invalid_node_url', '节点地址不能包含访问令牌');
  return { origin, token };
}

function reviewAgentIDs(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 100 || !value.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(id)) ||
      new Set(value).size !== value.length) throw new APIError(400, 'bad_request', '共享联系人列表无效');
  return [...value].sort();
}

function assertRoutingDoesNotEchoToken(node, token) {
  if (node.id.includes(token) || node.agents.some(agent => agent.id.includes(token))) {
    throw new APIError(400, 'invalid_node_manifest', '节点的身份和共享联系人标识不能包含访问令牌');
  }
}

async function inspect(origin, headers) {
  let response;
  try { response = await fetch(`${origin}/.well-known/agentroom-node.json`, { headers: { ...headers, Accept: 'application/json', 'AgentRoom-Appearance': '1' }, signal: AbortSignal.timeout(8000), redirect: 'error' }); }
  catch { throw new APIError(502, 'node_unreachable', '暂时连不上这台服务器，请检查 Tailscale 和节点服务'); }
  if ([401, 403].includes(response.status)) { await response.body?.cancel(); throw new APIError(401, 'node_unauthorized', '节点没有接受这个令牌，请核对服务器和令牌'); }
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) { await response.body?.cancel(); throw new APIError(502, 'invalid_node_manifest', '这个地址没有返回 AgentRoom 节点信息'); }
  let size = 0; const chunks = [];
  try {
    for await (const chunk of response.body) { size += chunk.length; if (size > 524_288) throw new Error(); chunks.push(chunk); }
  } catch { throw new APIError(502, 'invalid_node_manifest', '节点信息不完整或超过大小限制'); }
  let manifest;
  try { manifest = JSON.parse(Buffer.concat(chunks)); } catch { throw new APIError(502, 'invalid_node_manifest', '节点信息不是有效 JSON'); }
  if (manifest?.protocol !== 'agentroom-node/1' || !/^node_[A-Za-z0-9_-]{1,100}$/.test(manifest.id) || !safeName(manifest.name) ||
    !Array.isArray(manifest.agents) || (manifest.kind !== 'desktop' && !manifest.agents.length) || manifest.agents.length > (manifest.kind === 'desktop' ? 100 : 3) || new Set(manifest.agents.map(a => a?.id)).size !== manifest.agents.length) throw new APIError(400, 'invalid_node_manifest', '节点身份或助手列表无效');
  const agents = manifest.agents.map(agent => {
    if (!(manifest.kind === 'desktop' ? typeof agent?.id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(agent.id) : ['codex', 'claude', 'pi'].includes(agent?.id)) || !safeName(agent.name) || agent.taskIdScheme !== 'messageId' ||
      agent.url !== `${origin}/agents/${agent.id}`) throw new APIError(400, 'invalid_node_manifest', '节点中的助手地址必须属于同一台服务器');
    const deviceAccess = manifest.kind === 'desktop' && ['tools', 'chat', 'source'].includes(agent.deviceAccess) ? agent.deviceAccess : undefined;
    return { id: agent.id, name: agent.name, url: agent.url, agentInfo: publicAgentInfo(agent.agentInfo, { source: '来源设备' }), availability: ['configured', 'not_installed', 'login_required', 'unsupported', 'configuration_required'].includes(agent.availability) ? agent.availability : 'unknown', description: typeof agent.description === 'string' ? agent.description.slice(0, 300) : '',
      deviceAccess, ...(manifest.kind === 'desktop' ? { appearance: readSharedAppearance(agent.appearance) } : {}),
      activity: { running: Math.max(0, Math.min(1000, Number(agent.activity?.running) || 0)), waiting: Math.max(0, Math.min(1000, Number(agent.activity?.waiting) || 0)) } };
  });
  return { id: manifest.id, name: manifest.name, kind: manifest.kind === 'desktop' ? 'desktop' : 'server',
    scopedInvitation: manifest.kind === 'desktop' && manifest.scopedInvitation === true,
    origin, agents, checkedAt: now(), lastSeenAt: now(), status: 'reachable', error: '' };
}

/** Enrollment creates ordinary A2A connections; no new execution scheduler. */
export class RemoteNodes {
  constructor(store, publicConnection) { this.store = store; this.publicConnection = publicConnection; this.checks = new Map(); this.closed = false; }
  list() {
    return this.store.list('remote_node').flatMap(node => {
      const connections = this.store.list('connection').filter(c => c.node?.id === node.id);
      if (!connections.length) return [];
      const { credentialFingerprint: _private, selectedAgentIds: _selected, ...value } = node;
      return [{ ...value, presence: nodePresence(node), agents: connections.map(connection => {
        const observed = node.agents.find(a => a.id === connection.node.agentId);
        return { id: connection.node.agentId, name: observed?.name || ({ codex: 'Codex', claude: 'Claude Code', pi: 'Pi' })[connection.node.agentId],
          url: connection.url, availability: observed?.availability || 'withdrawn', description: observed?.description || '', agentInfo: observed?.agentInfo, deviceAccess: observed?.deviceAccess, activity: observed?.activity, connectionId: connection.id };
      }) }];
    });
  }
  async preview(body) {
    if (Object.keys(body).some(key => !['url', 'token'].includes(key))) throw new APIError(400, 'bad_request', '设备预览只接受地址和令牌');
    const { origin, token } = nodeInput(body);
    const node = await inspect(origin, { Authorization: `Bearer ${token}` });
    assertRoutingDoesNotEchoToken(node, token);
    const redact = value => value.replaceAll(token, '[REDACTED]');
    return { id: node.id, name: redact(node.name), agents: node.agents.map(({ id, name, availability }) => ({ id, name: redact(name), availability })) };
  }
  async connect(body) {
    if (!body || Object.keys(body).some(k => !['url', 'token', 'clientId', 'expectedNodeId', 'expectedAgentIds', 'selectedAgentIds'].includes(k))) throw new APIError(400, 'bad_request', '节点只接受地址、令牌、已核对的联系人和请求标识');
    const { origin, token } = nodeInput(body);
    const { expectedNodeId } = body;
    const expectedAgentIds = reviewAgentIDs(body.expectedAgentIds);
    const selectedAgentIds = reviewAgentIDs(body.selectedAgentIds);
    if (expectedNodeId !== undefined && (typeof expectedNodeId !== 'string' || !/^node_[A-Za-z0-9_-]{1,100}$/.test(expectedNodeId)) ||
        selectedAgentIds && (!expectedNodeId || !expectedAgentIds || !selectedAgentIds.length)) {
      throw new APIError(400, 'bad_request', '请选择至少一位已预览的设备联系人');
    }
    const fingerprint = this.store.vault.fingerprint(token, 'node', origin), input = { origin, credentialFingerprint: fingerprint };
    if (expectedNodeId !== undefined) input.expectedNodeId = expectedNodeId;
    if (expectedAgentIds) input.expectedAgentIds = expectedAgentIds;
    if (selectedAgentIds) input.selectedAgentIds = selectedAgentIds;
    if (body.clientId) { const receipt = this.store.replay('nodes:connect', body.clientId, input); if (receipt.found) return receipt.value; }
    const known = this.list().find(n => n.origin === origin);
    const knownFingerprint = known && this.store.require('remote_node', known.id).credentialFingerprint;
    if (known && known.kind !== 'desktop' && knownFingerprint !== fingerprint) throw credentialChanged();
    const node = await inspect(origin, { Authorization: `Bearer ${token}` });
    assertRoutingDoesNotEchoToken(node, token);
    const advertised = new Set(node.agents.map(agent => agent.id));
    if (expectedNodeId && expectedNodeId !== node.id ||
        expectedAgentIds && (expectedAgentIds.length !== advertised.size || expectedAgentIds.some(id => !advertised.has(id))) ||
        selectedAgentIds?.some(id => !advertised.has(id))) throw nodePreviewChanged();
    if (!node.agents.length) throw new APIError(409, 'node_empty', '这台设备尚未共享联系人，请先在来源设备选择联系人');
    if (known && known.id !== node.id || this.list().some(n => n.id === node.id && n.origin !== origin)) throw new APIError(409, 'node_identity_changed', '服务器身份或地址已改变，请先核对并移除原连接');
    const created = [], retired = [];
    const save = () => {
      // Discovery awaited network I/O. Re-read authority inside the write
      // transaction; another enrollment may have committed while it waited.
      const current = this.list();
      const atOrigin = current.find(n => n.origin === origin);
      if (atOrigin && atOrigin.id !== node.id || current.some(n => n.id === node.id && n.origin !== origin)) throw new APIError(409, 'node_identity_changed', '服务器身份或地址已改变，请先核对并移除原连接');
      const previousNode = this.store.get('remote_node', node.id);
      const existing = this.store.list('connection').filter(c => c.node?.id === node.id);
      const changed = atOrigin && previousNode.credentialFingerprint !== fingerprint;
      if (changed) {
        if (!node.scopedInvitation || known?.kind !== 'desktop' || previousNode.credentialFingerprint !== knownFingerprint) throw credentialChanged();
        const connectionIds = new Set(existing.map(connection => connection.id));
        if (this.store.list('thread').some(thread => thread.runs.some(run => connectionIds.has(run.connectionId) &&
            (['queued', 'running', 'verifying', 'needs_input'].includes(run.status) || this.store.unresolved(run) || run.requiresReconciliation)))) {
          throw new APIError(409, 'node_previous_tasks_pending', '请先完成或核查这台设备的原任务，再粘贴新邀请');
        }
        for (const connection of existing) {
          const next = { ...connection, credentialVersion: (connection.credentialVersion || 0) + 1 };
          next.credentialRef = this.store.vault.create(token, next);
          created.push(next.credentialRef);
          retired.push(connection.credentialRef);
          next.credentialFingerprint = this.store.vault.fingerprint(token, 'a2a', next.url);
          Object.assign(connection, this.store.put('connection', next));
        }
      }
      const allowed = selectedAgentIds ? [...new Set([
        ...(previousNode?.selectedAgentIds || []), ...existing.map(connection => connection.node.agentId), ...selectedAgentIds,
      ])] : previousNode?.selectedAgentIds;
      const suppressed = (previousNode?.suppressedAgentIds || []).filter(id => !selectedAgentIds?.includes(id));
      const connections = node.agents.filter(agent => !suppressed.includes(agent.id) && (!allowed || allowed.includes(agent.id))).map(agent => {
        const previous = existing.find(c => c.node.agentId === agent.id);
        if (previous) return previous;
        const connection = { id: id('con'), name: `${agent.name} · ${node.name}`, type: 'a2a', url: agent.url, createdAt: now(), checkedAt: node.checkedAt,
          credentialVersion: 1, node: { id: node.id, name: node.name, agentId: agent.id, origin, taskIdScheme: 'messageId' } };
        connection.credentialRef = this.store.vault.create(token, connection);
        created.push(connection.credentialRef);
        connection.credentialFingerprint = this.store.vault.fingerprint(token, 'a2a', agent.url);
        return this.store.put('connection', connection);
      });
      this.store.put('remote_node', { ...node, ...(allowed && { selectedAgentIds: allowed }), suppressedAgentIds: suppressed, credentialFingerprint: fingerprint });
      return { node: this.list().find(n => n.id === node.id), connections: connections.map(this.publicConnection) };
    };
    let result;
    try { result = body.clientId ? this.store.idempotent('nodes:connect', body.clientId, input, save) : this.store.transaction(save); }
    catch (error) { for (const ref of created) this.store.vault.remove(ref); throw error; }
    for (const ref of retired.filter(Boolean)) {
      try { this.store.vault.remove(ref); } catch { /* Removing the connection can still clear an obsolete vault record. */ }
    }
    await this.syncPhotos(node.id, { Authorization: `Bearer ${token}` }, () => this.store.get('remote_node', node.id)?.credentialFingerprint === fingerprint, known?.agents);
    return result;
  }
  check(nodeId) {
    if (this.closed) throw new APIError(503, 'nodes_closed', '设备连接正在关闭');
    if (this.checks.has(nodeId)) return this.checks.get(nodeId);
    const promise = this.performCheck(nodeId).finally(() => this.checks.delete(nodeId));
    this.checks.set(nodeId, promise); return promise;
  }
  async performCheck(nodeId) {
    const node = this.store.require('remote_node', nodeId), connection = this.store.list('connection').find(c => c.node?.id === node.id);
    if (!connection) throw new APIError(404, 'node_not_connected', '这个节点已经移除');
    const headers = this.store.vault.authorization(connection);
    const stillCurrent = () => this.store.get('connection', connection.id)?.credentialRef === connection.credentialRef && !this.closed;
    try {
      const observed = await inspect(node.origin, headers);
      if (!stillCurrent()) throw new APIError(409, 'node_removed', '设备连接已移除');
      if (observed.id !== node.id) throw new APIError(409, 'node_identity_changed', '远端节点身份已变化，请核对后重新连接');
      const created = [];
      try {
        this.store.transaction(() => {
          const latest = this.store.require('remote_node', nodeId);
          for (const agent of observed.agents) {
            if (latest.suppressedAgentIds?.includes(agent.id) || (latest.selectedAgentIds && !latest.selectedAgentIds.includes(agent.id)) ||
                this.store.list('connection').some(c => c.node?.id === node.id && c.node.agentId === agent.id)) continue;
            const added = { id: id('con'), name: `${agent.name} · ${observed.name}`, type: 'a2a', url: agent.url, createdAt: now(), checkedAt: observed.checkedAt, credentialVersion: 1,
              node: { id: node.id, name: observed.name, agentId: agent.id, origin: node.origin, taskIdScheme: 'messageId' } };
            added.credentialRef = this.store.vault.create(headers.Authorization.slice(7), added); created.push(added.id);
            this.store.put('connection', added);
          }
          this.store.put('remote_node', { ...latest, ...observed });
        });
      } catch (error) { for (const connectionId of created) this.store.vault.removeForConnection(connectionId); throw error; }
      await this.syncPhotos(nodeId, headers, stillCurrent, node.agents);
    } catch (error) {
      if (stillCurrent()) this.store.put('remote_node', { ...this.store.require('remote_node', nodeId), checkedAt: now(),
        status: [401, 403, 409].includes(error.status) ? 'attention' : 'unreachable', error: error.message });
      throw error;
    }
    return this.list().find(n => n.id === node.id);
  }
  async syncPhotos(nodeId, headers, authorized, previousAgents = []) {
    const node = this.store.get('remote_node', nodeId);
    if (node?.kind !== 'desktop' || this.closed || !authorized()) return;
    const connected = new Set(this.store.list('connection').filter(c => c.node?.id === node.id).map(c => c.node.agentId));
    const publishedPhotos = new Map(node.agents.filter(a => connected.has(a.id) && a.appearance?.photo)
      .map(a => [peerAvatarId(node.id, a.id), a]));
    for (const agent of previousAgents.filter(a => a.appearance?.photo)) {
      const id = peerAvatarId(node.id, agent.id);
      if (!publishedPhotos.has(id)) this.store.delete('remote_avatar', id);
    }
    const pending = [...publishedPhotos.entries()].filter(([id, agent]) => this.store.get('remote_avatar', id)?.photo !== agent.appearance.photo);
    const signal = AbortSignal.timeout(4000);
    for (let offset = 0; offset < pending.length && !signal.aborted && !this.closed && authorized(); offset += 4) {
      await Promise.all(pending.slice(offset, offset + 4).map(async ([id, agent]) => {
        const photo = await fetchPeerPhoto(agent, headers, signal);
        if (!photo || this.closed || !authorized()) return;
        const latest = this.store.get('remote_node', node.id);
        if (!latest?.suppressedAgentIds?.includes(agent.id) && latest?.agents.find(a => a.id === agent.id)?.appearance?.photo === photo.photo) {
          this.store.put('remote_avatar', { id, ...photo });
        }
      }));
    }
  }
  suppress(connection) {
    if (!connection?.node) return;
    const node = this.store.get('remote_node', connection.node.id);
    if (node) this.store.put('remote_node', { ...node, suppressedAgentIds: [...new Set([...(node.suppressedAgentIds || []), connection.node.agentId])] });
    this.store.delete('remote_avatar', peerAvatarId(connection.node.id, connection.node.agentId));
  }
  start(notify, interval = 30_000) {
    if (interval === 0) return;
    const poll = async () => {
      for (const node of this.list()) {
        if (this.closed) return;
        try { await this.check(node.id); } catch { /* Preserve the last directory and show failure state. */ }
        if (!this.closed) notify({ kind: 'device_presence' });
      }
    };
    this.timer = setInterval(() => { void poll(); }, interval); this.timer.unref(); void poll();
  }
  async close() { this.closed = true; clearInterval(this.timer); await Promise.allSettled(this.checks.values()); }
}
