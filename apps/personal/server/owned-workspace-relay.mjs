import { randomUUID } from 'node:crypto';
import { APIError, digest } from './store.mjs';
import { approvalChoices, approvalLabel, minimumRoomMembers, maximumRoomMembers, reviewFingerprint } from './owned-workspace-approval.mjs';

const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const receipt = /^[A-Za-z0-9_-]{22,80}$/;
const claimToken = /^[A-Za-z0-9_-]{43}$/;
const heartbeatLifetime = 30_000;
const requestLifetime = 120_000;
const excerptReadLifetime = 25_000;
const maximumExcerptLength = 2_000;
const claimLifetime = 20_000;
const authorizationLifetime = 4_000;
const approvalAnswerWindow = 15_000;
// An empty agent ID marks a source-scoped request and cannot collide with an Agent ID.
const previewAgent = '';
const maximumQueuedPreviews = 20;
const maximumQueuedChatCommands = 24;
const maximumQueuedApprovalDecisions = 4;
export const maximumOwnedApprovalPreviews = 24;
const approvalCategories = new Set(['tool', 'agent', 'provider', 'permission', 'action']);
export const maximumWorkspaceResultBytes = 60_000;
const invalid = () => new APIError(400, 'owned_workspace_invalid', '请检查工作区操作');
const unavailable = () => new APIError(404, 'owned_workspace_unavailable', '这个工作区或 Agent 当前不可用');
const conflicted = () => new APIError(409, 'owned_workspace_changed', '工作区状态已变化，请刷新后重试');
const offline = () => new APIError(503, 'owned_workspace_offline', '来源 Mac 当前未连接');

export const ownedWorkspaceRelayActions = {
  'owned-workspace-submit': ['actorCode', 'sourceId', 'agentId', 'threadId', 'operation', 'clientId', 'text',
    'decisionId', 'reviewRequestId', 'version', 'choice', 'beforeMessageId'],
  'owned-workspace-result': ['actorCode', 'sourceId', 'requestId', 'clientId', 'agentId', 'threadId'],
  'owned-workspace-claim': ['actorCode', 'sourceId', 'epoch', 'claim', 'approvalPreview', 'approvalDecisions'],
  'owned-workspace-authorize-answer': ['actorCode', 'sourceId', 'epoch', 'requestId', 'claim'],
  'owned-workspace-finish': ['actorCode', 'sourceId', 'epoch', 'requestId', 'claim', 'result'],
  'owned-workspace-withdraw': ['actorCode', 'sourceId', 'epoch', 'offline'],
};

function validate(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid();
  return value;
}

function looksUpSend(input) {
  return input.clientId !== undefined || input.agentId !== undefined || input.threadId !== undefined;
}

function command(input) {
  const clientId = validate(input.clientId, receipt);
  if (input.operation === 'history') {
    if ([input.text, input.decisionId, input.reviewRequestId, input.version, input.choice].some(value => value !== undefined)) throw invalid();
    return { operation: 'history', clientId, agentId: validate(input.agentId, identifier), threadId: validate(input.threadId, identifier),
      beforeMessageId: validate(input.beforeMessageId, identifier) };
  }
  if (input.beforeMessageId !== undefined) throw invalid();
  if (input.operation === 'approval-detail' && [input.text, input.reviewRequestId, input.version, input.choice].every(value => value === undefined)) {
    return { operation: input.operation, clientId, agentId: validate(input.agentId, identifier),
      threadId: validate(input.threadId, identifier), decisionId: validate(input.decisionId, identifier) };
  }
  if (input.operation === 'approval-answer' && [input.agentId, input.threadId, input.text, input.decisionId].every(value => value === undefined)
      && Number.isSafeInteger(input.version) && input.version >= 1 && input.version < Number.MAX_SAFE_INTEGER && approvalChoices.has(input.choice)) {
    return { operation: input.operation, clientId, reviewRequestId: validate(input.reviewRequestId, identifier), version: input.version, choice: input.choice };
  }
  if ([input.decisionId, input.reviewRequestId, input.version, input.choice].some(value => value !== undefined)) throw invalid();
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
    const canReview = row.canReview === true && !originalAppOnly && category === 'action';
    return { id, agentId, threadId, category, originalAppOnly, ...(createdAt && { createdAt }), ...(canReview && { canReview }) };
  });
  return { approvals };
}

function isWritingApproval(operation) {
  return operation === 'approval-detail' || operation === 'approval-answer';
}

function projectedApprovalDetail(value, request, agents) {
  const detail = value.approvalDetail, command = JSON.parse(request.approval_scope);
  if (!detail || detail.id !== command.decisionId || detail.agentId !== request.agent_id || detail.threadId !== request.thread_id
      || detail.kind !== 'create-local-group' || !Number.isSafeInteger(detail.version) || detail.version < 1
      || !approvalLabel(detail.title) || !Array.isArray(detail.members) || detail.members.length < minimumRoomMembers
      || detail.members.length > maximumRoomMembers || typeof value.reviewTag !== 'string' || !reviewFingerprint.test(value.reviewTag)) throw invalid();
  const ids = new Set();
  const members = detail.members.map(member => {
    if (!member || typeof member.id !== 'string' || !identifier.test(member.id) || ids.has(member.id)
        || !approvalLabel(member.name) || (member.id === 'self' ? member.name !== '本人' : !agents.has(member.id))) throw invalid();
    ids.add(member.id);
    return { id: member.id, name: member.name };
  });
  if (!ids.has('self') || !ids.has(detail.agentId)) throw invalid();
  const { id, agentId, threadId, kind, version, title } = detail;
  return { approvalDetail: { id, agentId, threadId, version, kind, title, members }, reviewTag: value.reviewTag };
}

function projectedApprovalReceipt(value, request) {
  const result = value.approvalReceipt;
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw invalid();
  if (result.state === 'changed' || result.state === 'unavailable') return { approvalReceipt: { state: result.state } };
  const command = JSON.parse(request.approval_scope);
  if (result.state !== 'recorded' || request.authorized_until === null || result.choice !== command.choice
      || result.version !== command.version + 1 || typeof result.decidedAt !== 'string' || result.decidedAt.length !== 24
      || !Number.isFinite(Date.parse(result.decidedAt)) || new Date(result.decidedAt).toISOString() !== result.decidedAt) throw invalid();
  return { approvalReceipt: { state: 'recorded', choice: result.choice, version: result.version, decidedAt: result.decidedAt } };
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
  const { historyCursor, readSequence, readBaseline } = thread;
  if (historyCursor !== undefined && (historyCursor !== messages[0]?.id || !identifier.test(historyCursor))) throw invalid();
  if (readSequence !== undefined && (!Number.isSafeInteger(readSequence) ||
      readSequence < messages.filter(message => message.role === 'assistant').length) ||
      readBaseline !== undefined && (!Number.isSafeInteger(readBaseline) || readBaseline < 0 ||
        readSequence === undefined || readBaseline > readSequence)) throw invalid();
  const sentMessageId = request.operation === 'send' && messages.find(message => message.id === thread.sentMessageId && message.role === 'user')?.id;
  return { thread: { id: thread.id, agentId: thread.agentId, title: thread.title, messages,
    ...(request.operation !== 'history' && readSequence !== undefined && { readSequence, readBaseline }),
    ...(thread.truncated === true && { truncated: true }), ...(historyCursor && { historyCursor }),
    ...(sentMessageId && { sentMessageId }) } };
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
        approval_decisions_seen_at INTEGER NOT NULL DEFAULT 0,
        source_session TEXT REFERENCES friend_login_sessions(token_hash) ON DELETE SET NULL,
        PRIMARY KEY(owner,source_id), FOREIGN KEY(owner,source_id) REFERENCES mobile_sources(owner,source_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS owned_workspace_requests (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, source_id TEXT NOT NULL, epoch INTEGER NOT NULL,
        browser_session TEXT NOT NULL REFERENCES friend_login_sessions(token_hash) ON DELETE CASCADE,
        client_id TEXT NOT NULL, agent_id TEXT NOT NULL, thread_id TEXT, request_hash TEXT NOT NULL,
        command TEXT, claim_hash TEXT, claim_expires_at INTEGER, result TEXT, result_hash TEXT, expires_at INTEGER NOT NULL,
        operation TEXT, authorized_until INTEGER, approval_scope TEXT,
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
    if (!columns.some(column => column.name === 'approval_decisions_seen_at')) {
      this.db.exec('ALTER TABLE owned_workspace_presence ADD COLUMN approval_decisions_seen_at INTEGER NOT NULL DEFAULT 0');
    }
    const requestColumns = this.db.prepare('PRAGMA table_info(owned_workspace_requests)').all();
    if (!requestColumns.some(column => column.name === 'operation')) this.db.exec('ALTER TABLE owned_workspace_requests ADD COLUMN operation TEXT');
    if (!requestColumns.some(column => column.name === 'authorized_until')) this.db.exec('ALTER TABLE owned_workspace_requests ADD COLUMN authorized_until INTEGER');
    if (!requestColumns.some(column => column.name === 'approval_scope')) this.db.exec('ALTER TABLE owned_workspace_requests ADD COLUMN approval_scope TEXT');
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS owned_workspace_review_agent_removed
      AFTER UPDATE OF agents ON mobile_sources
      WHEN OLD.agents != NEW.agents AND EXISTS (
        SELECT 1 FROM json_each(OLD.agents) a WHERE json_extract(a.value,'$.id') NOT IN (
          SELECT json_extract(b.value,'$.id') FROM json_each(NEW.agents) b
        )
      )
      BEGIN
        DELETE FROM owned_workspace_requests WHERE owner=NEW.owner AND source_id=NEW.source_id
          AND operation IN ('approval-detail','approval-answer');
      END;`);
  }

  usesPreviewBudget(input, session, browser, token) {
    if (!browser) return false;
    if (input.action === 'owned-workspace-submit') return input.operation === 'approval-preview' || isWritingApproval(input.operation);
    if (input.action !== 'owned-workspace-result') return false;
    if (looksUpSend(input)) return false;
    if (typeof input.requestId !== 'string' || !identifier.test(input.requestId) ||
        typeof input.sourceId !== 'string' || !identifier.test(input.sourceId)) return true;
    const request = this.db.prepare(`SELECT agent_id,operation FROM owned_workspace_requests
      WHERE id=? AND owner=? AND source_id=? AND browser_session=?`)
      .get(input.requestId, session.code, input.sourceId, digest(token));
    // Removed or expired preview receipts can race the next result poll.
    return !request || request.agent_id === previewAgent || isWritingApproval(request.operation);
  }

  act(input, session, browser, token) {
    const isPublisher = ['owned-workspace-claim', 'owned-workspace-authorize-answer', 'owned-workspace-finish', 'owned-workspace-withdraw'].includes(input.action);
    if (!session || isPublisher && browser) throw new APIError(401, 'friend_login_required', '请先登录 AgentRoom 账号');
    if (input.actorCode !== session.code) throw new APIError(409, 'friend_login_changed', '登录状态已改变，请刷新后重试');
    const sourceId = validate(input.sourceId, identifier);
    return this.directory.transaction(() => {
      const now = this.clock();
      this.db.prepare('DELETE FROM owned_workspace_requests WHERE expires_at<=?').run(now);
      const source = this.db.prepare('SELECT * FROM mobile_sources WHERE owner=? AND source_id=?').get(session.code, sourceId);
      if (!source || (isPublisher && source.publisher_device !== session.device)) throw unavailable();
      const agents = new Set(JSON.parse(source.agents).map(agent => agent.id));
      const sessionHash = digest(token);
      switch (input.action) {
        case 'owned-workspace-submit':
          if (!browser && (input.operation === 'approval-preview' || isWritingApproval(input.operation))) throw unavailable();
          return this.submit(source, agents, input, sessionHash, now);
        case 'owned-workspace-result': return this.result(source, agents, input, sessionHash, now);
        case 'owned-workspace-claim': return this.claim(source, agents, input, sessionHash, now);
        case 'owned-workspace-authorize-answer': return this.authorizeAnswer(source, agents, input, sessionHash, now);
        case 'owned-workspace-finish': return this.finish(source, agents, input, sessionHash, now);
        case 'owned-workspace-withdraw': return this.withdraw(source, input, now);
        default: throw invalid();
      }
    });
  }

  presence(source, now) {
    return this.db.prepare(`SELECT p.epoch,p.seen_at,p.enabled,p.approval_preview_seen_at,p.approval_decisions_seen_at,p.source_session,s.token_hash IS NOT NULL AS signed_in
      FROM owned_workspace_presence p
      LEFT JOIN friend_login_sessions s ON s.token_hash=p.source_session AND s.expires_at>? AND s.browser=0
        AND s.code=p.owner AND s.device_key=?
      WHERE p.owner=? AND p.source_id=?`).get(now, source.publisher_device, source.owner, source.source_id);
  }

  browserSources(owner, sources) {
    const now = this.clock();
    const seen = new Map(this.db.prepare(`SELECT p.source_id,p.seen_at,p.approval_preview_seen_at,p.approval_decisions_seen_at,s.token_hash IS NOT NULL AS signed_in
      FROM owned_workspace_presence p JOIN mobile_sources m ON m.owner=p.owner AND m.source_id=p.source_id
      LEFT JOIN friend_login_sessions s ON p.source_session=s.token_hash AND s.expires_at>? AND s.browser=0
        AND m.publisher_device=s.device_key AND s.code=m.owner
      WHERE p.owner=? AND p.enabled=1`).all(now, owner).map(row => [row.source_id, row]));
    return sources.map(source => {
      const presence = seen.get(source.id);
      if (!presence) return source;
      const online = Boolean(presence.signed_in) && now - presence.seen_at < heartbeatLifetime;
      return { ...source, webChat: { online }, ...(presence.approval_preview_seen_at && {
        webApprovalPreview: { online: online && now - presence.approval_preview_seen_at < heartbeatLifetime },
      }), ...(presence.approval_decisions_seen_at && {
        webApprovalDecisions: { online: online && now - presence.approval_decisions_seen_at < heartbeatLifetime
          && Boolean(presence.approval_preview_seen_at) && now - presence.approval_preview_seen_at < heartbeatLifetime },
      }) };
    });
  }

  requireApprovalPreview(presence, now) {
    if (!presence?.approval_preview_seen_at || !presence.enabled || !presence.signed_in) throw unavailable();
    if (now - presence.seen_at >= heartbeatLifetime || now - presence.approval_preview_seen_at >= heartbeatLifetime) throw offline();
  }

  requireApprovalDecisions(presence, now) {
    if (!presence?.approval_decisions_seen_at) throw unavailable();
    this.requireApprovalPreview(presence, now);
    if (now - presence.approval_decisions_seen_at >= heartbeatLifetime) throw offline();
  }

  review(source, agents, session, epoch, reviewRequestId) {
    const row = this.db.prepare(`SELECT result FROM owned_workspace_requests WHERE id=? AND owner=? AND source_id=?
      AND browser_session=? AND epoch=? AND operation='approval-detail'`).get(reviewRequestId, source.owner, source.source_id, session, epoch);
    const review = row?.result && JSON.parse(row.result);
    if (!review?.approvalDetail || !review.approvalDetail.members.every(member => member.id === 'self' || agents.has(member.id))) throw unavailable();
    return review;
  }

  submit(source, agents, input, browserSession, now) {
    const presence = this.presence(source, now);
    if (presence && !presence.enabled) throw source.source_origin ? unavailable() : offline();
    if (presence && !presence.signed_in) throw offline();
    const operation = command(input);
    const preview = operation.operation === 'approval-preview';
    const approval = isWritingApproval(operation.operation);
    if (preview) this.requireApprovalPreview(presence, now);
    if (approval) this.requireApprovalDecisions(presence, now);
    if (!preview && operation.operation !== 'approval-answer' && !agents.has(operation.agentId)) throw unavailable();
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
    const count = this.db.prepare(`SELECT count(*) AS n FROM owned_workspace_requests WHERE owner=? AND result IS NULL
      AND (agent_id=?)=? AND (COALESCE(operation,'') IN ('approval-detail','approval-answer'))=?`)
      .get(source.owner, previewAgent, Number(preview), Number(approval));
    if (count.n >= (approval ? maximumQueuedApprovalDecisions : preview ? maximumQueuedPreviews : maximumQueuedChatCommands)) {
      throw new APIError(429, 'owned_workspace_busy', '目前有较多未完成的工作区操作');
    }
    let queued = operation;
    if (operation.operation === 'approval-answer') {
      const { approvalDetail, reviewTag } = this.review(source, agents, browserSession, presence.epoch, operation.reviewRequestId);
      if (operation.version !== approvalDetail.version) throw conflicted();
      const receiptKey = digest(JSON.stringify(['owned-web-review-v1', source.owner, source.source_id, presence.epoch,
        browserSession, operation.reviewRequestId, operation.clientId, reviewTag]));
      queued = { ...operation, decisionId: approvalDetail.id, agentId: approvalDetail.agentId,
        threadId: approvalDetail.threadId, reviewTag, receiptKey };
    }
    const id = randomUUID();
    const queuedCommand = JSON.stringify(queued);
    const approvalScope = approval ? JSON.stringify({ decisionId: queued.decisionId, choice: queued.choice, version: queued.version }) : null;
    this.db.prepare(`INSERT INTO owned_workspace_requests
      (id,owner,source_id,epoch,browser_session,client_id,agent_id,thread_id,request_hash,command,expires_at,operation,approval_scope)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, source.owner, source.source_id, presence.epoch, browserSession, operation.clientId, queued.agentId ?? previewAgent,
        queued.threadId ?? null, fingerprint, queuedCommand, now + requestLifetime,
        approval || operation.operation === 'send' || operation.operation === 'read' ? operation.operation : null, approvalScope);
    return { requestId: id };
  }

  readExcerpt(input, actor, browserSession, now) {
    const [sourceId, agentId, threadId, messageId, reviewedReadId, freshReadId] =
      [input.sourceId, input.agentId, input.threadId, input.messageId, input.reviewedReadId, input.freshReadId]
        .map(value => validate(value, identifier));
    const { start, end } = input;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start ||
        end - start > maximumExcerptLength) throw invalid();
    const source = this.db.prepare('SELECT * FROM mobile_sources WHERE owner=? AND source_id=?').get(actor.code, sourceId);
    if (!source || !JSON.parse(source.agents).some(agent => agent.id === agentId)) throw unavailable();
    const presence = this.presence(source, now);
    if (!presence?.enabled || !presence.signed_in || now - presence.seen_at >= heartbeatLifetime) throw unavailable();
    const reads = this.db.prepare(`SELECT rowid AS ordinal,id,result,expires_at FROM owned_workspace_requests
      WHERE owner=? AND source_id=? AND browser_session=? AND epoch=? AND agent_id=? AND thread_id=? AND operation='read'
        AND result IS NOT NULL AND expires_at>? AND id IN (?,?) ORDER BY ordinal`)
      .all(actor.code, sourceId, browserSession, presence.epoch, agentId, threadId, now, reviewedReadId, freshReadId);
    const [reviewed, fresh] = reads;
    if (!fresh || reviewed.id !== reviewedReadId || fresh.id !== freshReadId ||
        now - (fresh.expires_at - requestLifetime) > excerptReadLifetime || fresh.expires_at - requestLifetime > now) throw unavailable();
    const originalText = read => {
      const { thread } = JSON.parse(read.result);
      if (thread?.id !== threadId || thread.agentId !== agentId || thread.truncated) throw unavailable();
      const messages = thread.messages.filter(message => message.id === messageId);
      if (messages.length !== 1 || messages[0].role !== 'assistant') throw unavailable();
      return messages[0].text;
    };
    const text = originalText(fresh);
    if (text !== originalText(reviewed)) throw unavailable();
    const selected = text.slice(start, end);
    if (end > text.length || !selected.trim() || !selected.isWellFormed()) throw invalid();
    return selected;
  }

  result(source, agents, input, browserSession, now) {
    const recoverSend = looksUpSend(input);
    if (recoverSend && input.requestId !== undefined) throw invalid();
    const row = recoverSend ? this.db.prepare(`SELECT agent_id,epoch,result,operation FROM owned_workspace_requests
      WHERE owner=? AND source_id=? AND browser_session=? AND client_id=? AND agent_id=? AND thread_id=? AND operation='send'`)
      .get(source.owner, source.source_id, browserSession, validate(input.clientId, receipt),
        validate(input.agentId, identifier), validate(input.threadId, identifier))
      : this.db.prepare(`SELECT agent_id,epoch,result,operation FROM owned_workspace_requests
      WHERE id=? AND owner=? AND source_id=? AND browser_session=?`)
        .get(validate(input.requestId, identifier), source.owner, source.source_id, browserSession);
    const presence = this.presence(source, now);
    if (!row || !presence?.signed_in || !presence.enabled || presence.epoch !== row.epoch) throw unavailable();
    if (row.agent_id === previewAgent) this.requireApprovalPreview(presence, now);
    else if (!agents.has(row.agent_id)) throw unavailable();
    if (isWritingApproval(row.operation)) this.requireApprovalDecisions(presence, now);
    if (!row.result) return { state: 'waiting' };
    const result = JSON.parse(row.result);
    if (recoverSend) {
      if (result.thread?.id !== input.threadId || result.thread?.agentId !== input.agentId) throw unavailable();
      return { state: 'complete' };
    }
    if (row.operation === 'approval-detail' && result.approvalDetail) return { state: 'complete', approvalDetail: result.approvalDetail };
    if (row.agent_id === previewAgent && result.approvals) {
      const showReview = presence.approval_decisions_seen_at && now - presence.approval_decisions_seen_at < heartbeatLifetime;
      result.approvals = result.approvals.filter(row => agents.has(row.agentId)).map(({ canReview, ...row }) =>
        showReview && canReview ? { ...row, canReview } : row);
    }
    return { state: 'complete', ...result };
  }

  assertEpoch(input) {
    if (!Number.isSafeInteger(input.epoch) || input.epoch < 1) throw invalid();
    return input.epoch;
  }

  activeRequest(source, now, where, argumentsForRequest) {
    return this.db.prepare(`SELECT r.* FROM owned_workspace_requests r
      JOIN friend_login_sessions s ON s.token_hash=r.browser_session AND s.expires_at>? AND s.code=r.owner
      WHERE r.owner=? AND r.source_id=? AND ${where}`)
      .get(now, source.owner, source.source_id, ...argumentsForRequest);
  }

  claim(source, agents, input, sessionHash, now) {
    const epoch = this.assertEpoch(input);
    const proof = digest(validate(input.claim, claimToken));
    if (input.approvalPreview !== undefined && typeof input.approvalPreview !== 'boolean') throw invalid();
    const preview = input.approvalPreview === true;
    if (input.approvalDecisions !== undefined && typeof input.approvalDecisions !== 'boolean' || input.approvalDecisions === true && !preview) throw invalid();
    const approvals = input.approvalDecisions === true;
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
    if (existing && (Boolean(existing.approval_decisions_seen_at) !== approvals || now - existing.seen_at >= heartbeatLifetime
        || approvals && now - existing.approval_decisions_seen_at >= heartbeatLifetime)) {
      this.db.prepare(`DELETE FROM owned_workspace_requests WHERE owner=? AND source_id=?
        AND operation IN ('approval-detail','approval-answer')`).run(source.owner, source.source_id);
    }
    this.db.prepare(`INSERT INTO owned_workspace_presence (owner,source_id,epoch,seen_at,enabled,source_session,approval_preview_seen_at,approval_decisions_seen_at)
      VALUES (?,?,?,?,1,?,?,?)
      ON CONFLICT(owner,source_id) DO UPDATE SET epoch=excluded.epoch,seen_at=excluded.seen_at,enabled=1,
        source_session=excluded.source_session,approval_preview_seen_at=excluded.approval_preview_seen_at,
        approval_decisions_seen_at=excluded.approval_decisions_seen_at`)
      .run(source.owner, source.source_id, epoch, now, sessionHash, preview ? now : 0, approvals ? now : 0);
    if (!existing?.enabled || !existing.signed_in || now - existing.seen_at >= heartbeatLifetime ||
        Boolean(existing.approval_decisions_seen_at) !== approvals) this.directory.bump(source.owner);
    const row = this.activeRequest(source, now, `r.epoch=? AND r.command IS NOT NULL AND r.result IS NULL AND
      (r.claim_hash=? OR r.authorized_until IS NULL AND (r.claim_expires_at IS NULL OR r.claim_expires_at<=?))
      ORDER BY (r.claim_hash IS NOT ?) ASC,(r.agent_id=?) ASC,r.rowid LIMIT 1`, [epoch, proof, now, proof, previewAgent]);
    if (!row) return { request: null };
    if ((row.agent_id === previewAgent ? !preview : !agents.has(row.agent_id)) || isWritingApproval(row.operation) && !approvals) {
      this.db.prepare('DELETE FROM owned_workspace_requests WHERE id=?').run(row.id);
      return { request: null };
    }
    this.db.prepare('UPDATE owned_workspace_requests SET claim_hash=?,claim_expires_at=? WHERE id=?').run(proof, now + claimLifetime, row.id);
    return { request: { id: row.id, ...JSON.parse(row.command) } };
  }

  authorizeAnswer(source, agents, input, sessionHash, now) {
    const epoch = this.assertEpoch(input);
    const proof = digest(validate(input.claim, claimToken));
    const row = this.activeRequest(source, now, `r.id=? AND r.epoch=? AND r.claim_hash=?
      AND r.operation='approval-answer' AND r.result IS NULL`, [validate(input.requestId, identifier), epoch, proof]);
    const presence = this.presence(source, now);
    if (!row || presence?.epoch !== epoch || presence.source_session !== sessionHash || row.claim_expires_at <= now) throw unavailable();
    this.requireApprovalDecisions(presence, now);
    const command = JSON.parse(row.command);
    const { approvalDetail, reviewTag } = this.review(source, agents, row.browser_session, epoch, command.reviewRequestId);
    if (approvalDetail.version !== command.version || reviewTag !== command.reviewTag) throw unavailable();
    if (row.authorized_until !== null) {
      if (row.authorized_until <= now) throw unavailable();
      return { authorized: true, validForMs: row.authorized_until - now };
    }
    // Receipts remain readable longer than the time in which a new write can execute.
    const until = Math.min(now + authorizationLifetime, row.expires_at - requestLifetime + approvalAnswerWindow, row.claim_expires_at,
      presence.seen_at + heartbeatLifetime, presence.approval_decisions_seen_at + heartbeatLifetime);
    if (until <= now) throw unavailable();
    this.db.prepare('UPDATE owned_workspace_requests SET authorized_until=? WHERE id=?').run(until, row.id);
    return { authorized: true, validForMs: until - now };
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
    const approval = isWritingApproval(row.operation);
    if (approval) this.requireApprovalDecisions(presence, now);
    const result = input.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw invalid();
    const unavailableResult = result.unavailable === true && Object.keys(result).length === 1;
    let projected;
    if (row.operation === 'approval-detail' && !unavailableResult) projected = projectedApprovalDetail(result, row, agents);
    else if (row.operation === 'approval-answer') projected = projectedApprovalReceipt(result, row);
    else projected = preview && !unavailableResult ? projectedApprovals(result, agents) : projectedResult(result, row);
    const value = JSON.stringify(projected);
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
    if (input.offline !== undefined && typeof input.offline !== 'boolean') throw invalid();
    const existing = this.presence(source, now);
    if (existing && epoch < existing.epoch) throw conflicted();
    const remainsAvailable = input.offline === true && existing?.enabled === 1;
    this.db.prepare('DELETE FROM owned_workspace_requests WHERE owner=? AND source_id=?').run(source.owner, source.source_id);
    this.db.prepare(`INSERT INTO owned_workspace_presence (owner,source_id,epoch,seen_at,enabled,source_session)
      VALUES (?,?,?,0,?,NULL) ON CONFLICT(owner,source_id) DO UPDATE SET epoch=excluded.epoch,seen_at=0,
        enabled=excluded.enabled,source_session=NULL,approval_preview_seen_at=0,approval_decisions_seen_at=0`)
      .run(source.owner, source.source_id, epoch, Number(remainsAvailable));
    if (existing?.enabled) this.directory.bump(source.owner);
    return { ok: true };
  }
}
