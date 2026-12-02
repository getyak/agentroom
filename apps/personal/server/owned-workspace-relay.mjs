import { randomUUID } from 'node:crypto';
import { APIError, digest } from './store.mjs';

const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const receipt = /^[A-Za-z0-9_-]{22,80}$/;
const claimToken = /^[A-Za-z0-9_-]{43}$/;
const heartbeatLifetime = 30_000;
const requestLifetime = 120_000;
const claimLifetime = 20_000;
// An empty agent ID marks a source-scoped request and cannot collide with an Agent ID.
const previewAgent = '';
const maximumQueuedPreviews = 20;
const maximumQueuedChatCommands = 24;
export const maximumOwnedApprovalPreviews = 24;
const approvalCategories = new Set(['tool', 'agent', 'provider', 'permission', 'action']);
export const maximumWorkspaceResultBytes = 60_000;
const invalid = () => new APIError(400, 'owned_workspace_invalid', '请检查工作区操作');
const unavailable = () => new APIError(404, 'owned_workspace_unavailable', '这个工作区或 Agent 当前不可用');
const conflicted = () => new APIError(409, 'owned_workspace_changed', '工作区状态已变化，请刷新后重试');
const offline = () => new APIError(503, 'owned_workspace_offline', '来源 Mac 当前未连接');

export const ownedWorkspaceRelayActions = {
  'owned-workspace-submit': ['actorCode', 'sourceId', 'agentId', 'threadId', 'operation', 'clientId', 'text'],
  'owned-workspace-result': ['actorCode', 'sourceId', 'requestId'],
  'owned-workspace-claim': ['actorCode', 'sourceId', 'epoch', 'claim', 'approvalPreview'],
  'owned-workspace-finish': ['actorCode', 'sourceId', 'epoch', 'requestId', 'claim', 'result'],
  'owned-workspace-withdraw': ['actorCode', 'sourceId', 'epoch'],
};

function validate(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid();
  return value;
}

function command(input) {
  const clientId = validate(input.clientId, receipt);
  if (input.operation === 'approval-preview' && input.agentId === undefined && input.threadId === undefined && input.text === undefined) {
    return { operation: 'approval-preview', clientId };
  }
  const agentId = validate(input.agentId, identifier);
  if (input.operation === 'open' && input.threadId === undefined && input.text === undefined) {
    return { operation: 'open', agentId, clientId };
  }
  const threadId = validate(input.threadId, identifier);
  if (input.operation === 'read' && input.text === undefined) return { operation: 'read', agentId, threadId, clientId };
  if (input.operation === 'send' && typeof input.text === 'string' && input.text.length <= 30_000 && input.text.trim()) {
    return { operation: 'send', agentId, threadId, clientId, text: input.text.trim() };
  }
  throw invalid();
}

function projectedApprovals(value, agents) {
  if (!Array.isArray(value.approvals) || value.approvals.length > maximumOwnedApprovalPreviews) throw invalid();
  const ids = new Set();
  const approvals = value.approvals.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw invalid();
    const { id, agentId, threadId, category, originalAppOnly, createdAt } = row;
    for (const field of [id, agentId, threadId]) validate(field, identifier);
    if (ids.has(id) || !agents.has(agentId) || !approvalCategories.has(category) || typeof originalAppOnly !== 'boolean') throw invalid();
    if (createdAt !== undefined && (typeof createdAt !== 'string' || createdAt.length !== 24 ||
        !Number.isFinite(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt)) throw invalid();
    ids.add(id);
    return { id, agentId, threadId, category, originalAppOnly, ...(createdAt && { createdAt }) };
  });
  return { approvals };
}

function projectedResult(value, request) {
  if (value?.unavailable === true && Object.keys(value).length === 1) return value;
  const thread = value?.thread;
  if (!thread || !identifier.test(thread.id ?? '') || thread.agentId !== request.agent_id ||
      request.thread_id && thread.id !== request.thread_id ||
      typeof thread.title !== 'string' || thread.title.length > 140 ||
      !Array.isArray(thread.messages) || thread.messages.length > 100) throw invalid();
  const messages = thread.messages.map(message => {
    if (!message || !identifier.test(message.id ?? '') || !['user', 'assistant'].includes(message.role) ||
        typeof message.text !== 'string' || typeof message.createdAt !== 'string' || message.createdAt.length > 64) throw invalid();
    return { id: message.id, role: message.role, text: message.text, createdAt: message.createdAt };
  });
  return { thread: { id: thread.id, agentId: thread.agentId, title: thread.title, messages,
    ...(thread.truncated === true && { truncated: true }) } };
}

export class OwnedWorkspaceRelay {
  constructor(directory) {
    this.directory = directory;
    this.db = directory.db;
    this.clock = directory.clock;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS owned_workspace_presence (
        owner TEXT NOT NULL, source_id TEXT NOT NULL, epoch INTEGER NOT NULL, seen_at INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0, approval_preview_seen_at INTEGER NOT NULL DEFAULT 0,
        source_session TEXT REFERENCES friend_login_sessions(token_hash) ON DELETE SET NULL,
        PRIMARY KEY(owner,source_id), FOREIGN KEY(owner,source_id) REFERENCES mobile_sources(owner,source_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS owned_workspace_requests (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, source_id TEXT NOT NULL, epoch INTEGER NOT NULL,
        browser_session TEXT NOT NULL REFERENCES friend_login_sessions(token_hash) ON DELETE CASCADE,
        client_id TEXT NOT NULL, agent_id TEXT NOT NULL, thread_id TEXT, request_hash TEXT NOT NULL,
        command TEXT, claim_hash TEXT, claim_expires_at INTEGER, result TEXT, result_hash TEXT, expires_at INTEGER NOT NULL,
        UNIQUE(owner,source_id,browser_session,client_id),
        FOREIGN KEY(owner,source_id) REFERENCES mobile_sources(owner,source_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS owned_workspace_request_expiry ON owned_workspace_requests(expires_at);
      CREATE INDEX IF NOT EXISTS owned_workspace_request_queue ON owned_workspace_requests(owner,source_id,epoch);
      CREATE TRIGGER IF NOT EXISTS owned_workspace_approval_agent_removed
      AFTER UPDATE OF agents ON mobile_sources
      WHEN OLD.agents != NEW.agents AND EXISTS (
        SELECT 1 FROM json_each(OLD.agents) a WHERE json_extract(a.value,'$.id') NOT IN (
          SELECT json_extract(b.value,'$.id') FROM json_each(NEW.agents) b
        )
      )
      BEGIN
        DELETE FROM owned_workspace_requests WHERE owner=NEW.owner AND source_id=NEW.source_id AND agent_id='';
      END;
    `);
    const columns = this.db.prepare('PRAGMA table_info(owned_workspace_presence)').all();
    if (!columns.some(column => column.name === 'enabled')) {
      this.directory.transaction(() => this.db.exec(`
        ALTER TABLE owned_workspace_presence ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE owned_workspace_presence ADD COLUMN source_session TEXT REFERENCES friend_login_sessions(token_hash) ON DELETE SET NULL;
        DELETE FROM owned_workspace_requests;
      `));
    }
    if (!columns.some(column => column.name === 'approval_preview_seen_at')) {
      this.db.exec('ALTER TABLE owned_workspace_presence ADD COLUMN approval_preview_seen_at INTEGER NOT NULL DEFAULT 0');
    }
  }

  usesPreviewBudget(input, session, browser, token) {
    if (!browser) return false;
    if (input.action === 'owned-workspace-submit') return input.operation === 'approval-preview';
    if (input.action !== 'owned-workspace-result') return false;
    if (typeof input.requestId !== 'string' || !identifier.test(input.requestId) ||
        typeof input.sourceId !== 'string' || !identifier.test(input.sourceId)) return true;
    const request = this.db.prepare(`SELECT agent_id FROM owned_workspace_requests
      WHERE id=? AND owner=? AND source_id=? AND browser_session=?`)
      .get(input.requestId, session.code, input.sourceId, digest(token));
    // Removed or expired preview receipts can race the next result poll.
    return !request || request.agent_id === previewAgent;
  }

  act(input, session, browser, token) {
    const native = ['owned-workspace-claim', 'owned-workspace-finish', 'owned-workspace-withdraw'].includes(input.action);
    if (!session || native === browser) throw new APIError(401, 'friend_login_required', '请先登录 AgentRoom 账号');
    if (input.actorCode !== session.code) throw new APIError(409, 'friend_login_changed', '登录状态已改变，请刷新后重试');
    const sourceId = validate(input.sourceId, identifier);
    return this.directory.transaction(() => {
      const now = this.clock();
      this.db.prepare('DELETE FROM owned_workspace_requests WHERE expires_at<=?').run(now);
      const source = this.db.prepare('SELECT * FROM mobile_sources WHERE owner=? AND source_id=?').get(session.code, sourceId);
      if (!source || (native && source.publisher_device !== session.device)) throw unavailable();
      const agents = new Set(JSON.parse(source.agents).map(agent => agent.id));
      const sessionHash = digest(token);
      switch (input.action) {
        case 'owned-workspace-submit': return this.submit(source, agents, input, sessionHash, now);
        case 'owned-workspace-result': return this.result(source, agents, input, sessionHash, now);
        case 'owned-workspace-claim': return this.claim(source, agents, input, sessionHash, now);
        case 'owned-workspace-finish': return this.finish(source, agents, input, sessionHash, now);
        case 'owned-workspace-withdraw': return this.withdraw(source, input, now);
        default: throw invalid();
      }
    });
  }

  presence(source, now) {
    return this.db.prepare(`SELECT p.epoch,p.seen_at,p.enabled,p.approval_preview_seen_at,p.source_session,s.token_hash IS NOT NULL AS signed_in
      FROM owned_workspace_presence p
      LEFT JOIN friend_login_sessions s ON s.token_hash=p.source_session AND s.expires_at>? AND s.browser=0
        AND s.code=p.owner AND s.device_key=?
      WHERE p.owner=? AND p.source_id=?`).get(now, source.publisher_device, source.owner, source.source_id);
  }

  browserSources(owner, sources) {
    const now = this.clock();
    const seen = new Map(this.db.prepare(`SELECT p.source_id,p.seen_at,p.approval_preview_seen_at FROM owned_workspace_presence p
      JOIN friend_login_sessions s ON p.source_session=s.token_hash AND s.expires_at>? AND s.browser=0
      JOIN mobile_sources m ON m.owner=p.owner AND m.source_id=p.source_id AND m.publisher_device=s.device_key AND s.code=m.owner
      WHERE p.owner=? AND p.enabled=1`).all(now, owner).map(row => [row.source_id, row]));
    return sources.map(source => {
      const presence = seen.get(source.id);
      if (!presence) return source;
      const online = now - presence.seen_at < heartbeatLifetime;
      return { ...source, webChat: { online }, ...(presence.approval_preview_seen_at && {
        webApprovalPreview: { online: online && now - presence.approval_preview_seen_at < heartbeatLifetime },
      }) };
    });
  }

  requireApprovalPreview(presence, now) {
    if (!presence?.approval_preview_seen_at || !presence.enabled || !presence.signed_in) throw unavailable();
    if (now - presence.seen_at >= heartbeatLifetime || now - presence.approval_preview_seen_at >= heartbeatLifetime) throw offline();
  }

  submit(source, agents, input, browserSession, now) {
    const presence = this.presence(source, now);
    if (presence && (!presence.enabled || !presence.signed_in)) throw unavailable();
    const operation = command(input);
    const preview = operation.operation === 'approval-preview';
    if (preview) this.requireApprovalPreview(presence, now);
    else if (!agents.has(operation.agentId)) throw unavailable();
    const content = JSON.stringify(operation);
    const fingerprint = digest(content);
    const existing = this.db.prepare(`SELECT id,request_hash FROM owned_workspace_requests
      WHERE owner=? AND source_id=? AND browser_session=? AND client_id=?`)
      .get(source.owner, source.source_id, browserSession, operation.clientId);
    if (existing) {
      if (existing.request_hash !== fingerprint) throw conflicted();
      return { requestId: existing.id };
    }
    if (!presence || now - presence.seen_at >= heartbeatLifetime) throw offline();
    const count = this.db.prepare(`SELECT count(*) AS n FROM owned_workspace_requests
      WHERE owner=? AND command IS NOT NULL AND (agent_id=?)=?`).get(source.owner, previewAgent, Number(preview));
    if (count.n >= (preview ? maximumQueuedPreviews : maximumQueuedChatCommands)) {
      throw new APIError(429, 'owned_workspace_busy', '目前有较多未完成的工作区操作');
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO owned_workspace_requests
      (id,owner,source_id,epoch,browser_session,client_id,agent_id,thread_id,request_hash,command,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, source.owner, source.source_id, presence.epoch, browserSession, operation.clientId, operation.agentId ?? previewAgent,
        operation.threadId ?? null, fingerprint, content, now + requestLifetime);
    return { requestId: id };
  }

  result(source, agents, input, browserSession, now) {
    const row = this.db.prepare(`SELECT agent_id,epoch,result FROM owned_workspace_requests
      WHERE id=? AND owner=? AND source_id=? AND browser_session=?`)
      .get(validate(input.requestId, identifier), source.owner, source.source_id, browserSession);
    const presence = this.presence(source, now);
    if (!row || !presence?.signed_in || !presence.enabled || presence.epoch !== row.epoch) throw unavailable();
    if (row.agent_id === previewAgent) this.requireApprovalPreview(presence, now);
    else if (!agents.has(row.agent_id)) throw unavailable();
    if (!row.result) return { state: 'waiting' };
    const result = JSON.parse(row.result);
    if (row.agent_id === previewAgent && result.approvals) result.approvals = result.approvals.filter(row => agents.has(row.agentId));
    return { state: 'complete', ...result };
  }

  assertEpoch(input) {
    if (!Number.isSafeInteger(input.epoch) || input.epoch < 1) throw invalid();
    return input.epoch;
  }

  activeRequest(source, now, where, argumentsForRequest) {
    return this.db.prepare(`SELECT r.* FROM owned_workspace_requests r
      JOIN friend_login_sessions s ON s.token_hash=r.browser_session AND s.expires_at>? AND s.browser=1
      WHERE r.owner=? AND r.source_id=? AND ${where}`)
      .get(now, source.owner, source.source_id, ...argumentsForRequest);
  }

  claim(source, agents, input, sessionHash, now) {
    const epoch = this.assertEpoch(input);
    const proof = digest(validate(input.claim, claimToken));
    if (input.approvalPreview !== undefined && typeof input.approvalPreview !== 'boolean') throw invalid();
    const preview = input.approvalPreview === true;
    const existing = this.presence(source, now);
    if (existing && (existing.epoch > epoch || existing.epoch === epoch &&
        (!existing.enabled || existing.source_session !== sessionHash))) throw conflicted();
    if (existing && existing.epoch < epoch) {
      this.db.prepare('DELETE FROM owned_workspace_requests WHERE owner=? AND source_id=?').run(source.owner, source.source_id);
    } else if (existing && (Boolean(existing.approval_preview_seen_at) !== preview || now - existing.seen_at >= heartbeatLifetime ||
        preview && now - existing.approval_preview_seen_at >= heartbeatLifetime)) {
      this.db.prepare('DELETE FROM owned_workspace_requests WHERE owner=? AND source_id=? AND agent_id=?')
        .run(source.owner, source.source_id, previewAgent);
    }
    this.db.prepare(`INSERT INTO owned_workspace_presence (owner,source_id,epoch,seen_at,enabled,source_session,approval_preview_seen_at) VALUES (?,?,?,?,1,?,?)
      ON CONFLICT(owner,source_id) DO UPDATE SET epoch=excluded.epoch,seen_at=excluded.seen_at,enabled=1,
        source_session=excluded.source_session,approval_preview_seen_at=excluded.approval_preview_seen_at`)
      .run(source.owner, source.source_id, epoch, now, sessionHash, preview ? now : 0);
    if (!existing?.enabled || !existing.signed_in || now - existing.seen_at >= heartbeatLifetime) this.directory.bump(source.owner);
    const row = this.activeRequest(source, now, `r.epoch=? AND r.command IS NOT NULL AND
      (r.claim_hash=? OR r.claim_expires_at IS NULL OR r.claim_expires_at<=?)
      ORDER BY (r.claim_hash IS NOT ?) ASC,(r.agent_id=?) ASC,r.rowid LIMIT 1`, [epoch, proof, now, proof, previewAgent]);
    if (!row) return { request: null };
    if (row.agent_id === previewAgent ? !preview : !agents.has(row.agent_id)) {
      this.db.prepare('DELETE FROM owned_workspace_requests WHERE id=?').run(row.id);
      return { request: null };
    }
    this.db.prepare('UPDATE owned_workspace_requests SET claim_hash=?,claim_expires_at=? WHERE id=?').run(proof, now + claimLifetime, row.id);
    return { request: { id: row.id, ...JSON.parse(row.command) } };
  }

  finish(source, agents, input, sessionHash, now) {
    const epoch = this.assertEpoch(input);
    const proof = digest(validate(input.claim, claimToken));
    const row = this.activeRequest(source, now, 'r.id=? AND r.epoch=? AND r.claim_hash=?',
      [validate(input.requestId, identifier), epoch, proof]);
    const presence = this.presence(source, now);
    if (!row || !presence?.enabled || presence.epoch !== epoch ||
        presence.source_session !== sessionHash) throw unavailable();
    const preview = row.agent_id === previewAgent;
    if (preview) this.requireApprovalPreview(presence, now);
    else if (!agents.has(row.agent_id)) throw unavailable();
    const result = input.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw invalid();
    const unavailableResult = result.unavailable === true && Object.keys(result).length === 1;
    const value = JSON.stringify(preview && !unavailableResult ? projectedApprovals(result, agents) : projectedResult(result, row));
    if (Buffer.byteLength(value) > maximumWorkspaceResultBytes) throw invalid();
    const fingerprint = digest(value);
    if (row.result_hash) {
      if (row.result_hash !== fingerprint) throw conflicted();
      return { ok: true };
    }
    if (row.claim_expires_at <= now) throw unavailable();
    this.db.prepare('UPDATE owned_workspace_requests SET command=NULL,result=?,result_hash=? WHERE id=?').run(value, fingerprint, row.id);
    return { ok: true };
  }

  withdraw(source, input, now) {
    const epoch = this.assertEpoch(input);
    const existing = this.presence(source, now);
    if (existing && epoch < existing.epoch) throw conflicted();
    this.db.prepare('DELETE FROM owned_workspace_requests WHERE owner=? AND source_id=?').run(source.owner, source.source_id);
    this.db.prepare(`INSERT INTO owned_workspace_presence (owner,source_id,epoch,seen_at,enabled,source_session)
      VALUES (?,?,?,?,0,NULL) ON CONFLICT(owner,source_id) DO UPDATE SET epoch=excluded.epoch,enabled=0,source_session=NULL,approval_preview_seen_at=0`)
      .run(source.owner, source.source_id, epoch, now);
    if (existing?.enabled) this.directory.bump(source.owner);
    return { ok: true };
  }
}
