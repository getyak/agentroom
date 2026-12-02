import { APIError, digest, now } from './store.mjs';
import { agentBindingIdentity } from './agent-binding-identity.mjs';
import { canonical } from './decisions.mjs';
import { friendGroupID } from './friends-groups.mjs';

export const STANDING_FILES = ['AGENTS.md', 'SOUL.md', 'IDENTITY.md', 'USER.md', 'MEMORY.md'];
const ROOT_FILES = [...STANDING_FILES, 'BOOTSTRAP.md', 'HEARTBEAT.md', 'TOOLS.md'];
const SCOPED_PATH = /^(?:memory|skills|tools|canvas|docs|blogs)\/(?:[a-zA-Z0-9][a-zA-Z0-9_-]*\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_-]*\.(?:md|txt)$/;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_CONTEXT_FILE_BYTES = 12 * 1024;
const LIFECYCLE_FILES = { bootstrap: 'BOOTSTRAP.md', heartbeat: 'HEARTBEAT.md' };
const nextHeartbeat = (date, minutes) => new Date(+date + minutes * 60_000).toISOString();
const scopedAdapters = ['codex', 'claude', 'pi'];
const lifecycleAdapters = ['codex', 'pi'];

export const WORKSPACE_READ_TOOL = {
  name: 'workspace_read', description: 'Read a file version explicitly selected by the owner for this Agent and this run. Discover approved paths and revisions in agentWorkspace.onDemand.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['path', 'revision'], properties: { path: { type: 'string' }, revision: { type: 'integer' } } },
  annotations: { readOnlyHint: true, destructiveHint: false },
};

const fileKey = (agentId, path, revision) => digest(JSON.stringify([agentId, path, revision]));

function workspaceError(status, code, message) {
  throw new APIError(status, code, message);
}

const onDemandPath = path => path === 'TOOLS.md' || SCOPED_PATH.test(path);
const excerptFields = new Set(['path', 'revision', 'start', 'end', 'text', 'clientId', 'actorCode', 'groupId', 'audienceVersion']);

function validateFile({ path, expectedRevision, text }) {
  if (typeof path !== 'string' || path.length > 200 || (!ROOT_FILES.includes(path) && !SCOPED_PATH.test(path))) {
    workspaceError(400, 'workspace_invalid_path', '请选择工作区内支持的资料路径');
  }
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) workspaceError(400, 'workspace_invalid_revision', '请提供资料的原版本');
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_FILE_BYTES || text.includes('\0')) workspaceError(400, 'workspace_invalid_text', '请输入 64 KiB 以内的纯文本');
}

function standingText(file) {
  const lines = file.path === 'MEMORY.md' ? file.text.split(/\r\n|\n|\r/) : null;
  const capped = lines?.length > 200 ? lines.slice(0, 200).join('\n') : file.text;
  const bytes = Buffer.from(capped);
  let size = Math.min(bytes.length, MAX_CONTEXT_FILE_BYTES);
  while (size < bytes.length && (bytes[size] & 0xc0) === 0x80) size--;
  return { path: file.path, revision: file.revision, text: bytes.subarray(0, size).toString(), truncated: capped !== file.text || size < bytes.length };
}

export function ownerWorkspaceRun(thread, run) {
  return !thread.purpose && !thread.sharedAgent && !run.sharedGroup && !run.collaboration && !run.agentSchedule && run.mode === 'codex' &&
    thread.kind === 'direct' && thread.memberIds?.length === 2 && thread.memberIds.includes('self') && thread.memberIds.includes(run.contactId);
}

export function agentWorkspaceContext(store, thread, run) {
  if (!ownerWorkspaceRun(thread, run)) return undefined;
  const snapshot = store.get('agent_workspace_snapshot', run.id);
  if (snapshot?.threadId !== thread.id || snapshot.agentId !== run.contactId) return undefined;
  return { files: snapshot.files, ...(snapshot.onDemand?.length ? { onDemand: snapshot.onDemand } : {}), ...(run.workspaceTrigger ? { trigger: run.workspaceTrigger.kind } : {}) };
}

/** Agent files use logical paths in SQLite, with immutable revisions indexed per owned contact. */
export class AgentWorkspaces {
  constructor(store, options = {}) {
    this.store = store;
    this.options = options;
  }

  ownerAgent(agentId, { allowGuide = false } = {}) {
    const contact = this.store.get('contact', agentId);
    if (allowGuide && contact?.kind === 'agent' && contact.systemRole === 'guide') return contact;
    if (contact?.kind !== 'agent' || contact.binding?.type !== 'local' || contact.systemRole || contact.added === false) {
      workspaceError(404, 'workspace_agent_unavailable', '只能配置已添加的本机 Agent 的工作区');
    }
    return contact;
  }

  manifest(agentId) {
    return this.store.get('agent_workspace', agentId) || { id: agentId, files: {} };
  }

  soul(agentId) {
    const ref = this.manifest(agentId).files['SOUL.md'];
    if (!ref) return null;
    const { path, revision, text, updatedAt } = this.store.require('agent_workspace_revision', ref);
    return { path, revision, text, updatedAt };
  }

  readSoul(agentId) {
    this.ownerAgent(agentId, { allowGuide: true });
    return this.soul(agentId);
  }

  soulForRun(agentId) {
    const file = this.soul(agentId);
    return file ? standingText(file).text.trim() : null;
  }

  get(agentId) {
    this.ownerAgent(agentId);
    const manifest = this.manifest(agentId);
    const files = Object.keys(manifest.files).sort().map(path => {
      const { path: filePath, revision, text, updatedAt } = this.store.require('agent_workspace_revision', manifest.files[path]);
      return { path: filePath, revision, text, updatedAt };
    });
    return { agentId, files };
  }

  async shareExcerpt(agentId, input, friends) {
    this.ownerAgent(agentId);
    const { path, revision, start, end, text, clientId, actorCode, groupId, audienceVersion } = input;
    if (Object.keys(input).some(key => !excerptFields.has(key)) ||
        typeof path !== 'string' || path.length > 200 || !(path === 'MEMORY.md' || path.startsWith('memory/') && SCOPED_PATH.test(path)) ||
        !Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end <= start ||
        typeof text !== 'string' || text.length > 4000 || !text.trim() || !text.isWellFormed() ||
        typeof clientId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(clientId) ||
        typeof groupId !== 'string' || !friendGroupID.test(groupId) ||
        typeof audienceVersion !== 'string' || !/^[a-f0-9]{64}$/.test(audienceVersion)) {
      workspaceError(400, 'workspace_invalid_excerpt', '请选择已保存的记忆片段和目标群聊');
    }
    friends.requireSessionActor(actorCode);
    const kind = 'agent_workspace_excerpt_share';
    const requestHash = digest(JSON.stringify([friends.origin, actorCode, agentId, path, revision, start, end, text, groupId, audienceVersion]));
    const attempt = this.store.transaction(() => {
      const previous = this.store.get(kind, clientId);
      if (previous) {
        if (previous.requestHash !== requestHash) workspaceError(409, 'workspace_excerpt_request_changed', '分享内容已变化，请重新确认');
        return previous;
      }
      const reference = fileKey(agentId, path, revision);
      if (this.manifest(agentId).files[path] !== reference) {
        workspaceError(409, 'workspace_revision_conflict', '记忆已更新，请重新载入后选择要分享的文字');
      }
      // Textarea offsets are UTF-16 and use LF for line breaks.
      const source = this.store.require('agent_workspace_revision', reference).text.replace(/\r\n?/g, '\n');
      if (end > source.length || source.slice(start, end) !== text || this.store.vault.redact(text) !== text) {
        workspaceError(400, 'workspace_invalid_excerpt', '片段与保存的原文不一致，或包含受保护的内容');
      }
      return this.store.put(kind, { id: clientId, requestHash });
    });
    if (attempt.receipt) return attempt.receipt;
    const { message } = await friends.act({ action: 'group-share-excerpt', actorCode, groupId, audienceVersion, clientId, text });
    if (typeof message?.id !== 'string' || message.from !== actorCode || message.text !== text) {
      workspaceError(503, 'workspace_excerpt_unconfirmed', '暂时无法确认已发送，请用原分享请求重试');
    }
    const receipt = { groupId, messageId: message.id };
    this.store.put(kind, { ...attempt, receipt });
    return receipt;
  }

  index(agentId) {
    this.ownerAgent(agentId);
    const manifest = this.manifest(agentId);
    return Object.entries(manifest.files).filter(([path]) => onDemandPath(path)).map(([path, reference]) => {
      const { revision, text } = this.store.require('agent_workspace_revision', reference);
      return { path, revision, size: Buffer.byteLength(text) };
    }).sort((a, b) => a.path.localeCompare(b.path));
  }

  pinForAgentCall(agentId, references) {
    this.ownerAgent(agentId);
    return references.map(({ path, revision }) => {
      if (!onDemandPath(path)) workspaceError(400, 'workspace_invalid_path', '请选择可按需读取的工作区资料');
      const file = this.store.get('agent_workspace_revision', fileKey(agentId, path, revision));
      if (file?.agentId !== agentId || file.path !== path || file.revision !== revision) {
        workspaceError(404, 'workspace_missing_revision', '找不到批准的资料版本');
      }
      return { path, revision, size: Buffer.byteLength(file.text), contentHash: digest(file.text) };
    });
  }

  readForAgentCall(agentId, allowed, input) {
    const { path, revision } = input || {};
    const pin = allowed.find(file => file.path === path && file.revision === revision);
    if (!pin || Object.keys(input).length !== 2) workspaceError(403, 'workspace_read_forbidden', '本次运行没有读取这份资料的此版本权限');
    const file = this.store.get('agent_workspace_revision', fileKey(agentId, path, revision));
    if (file?.agentId !== agentId || file.path !== path || file.revision !== revision || digest(file.text) !== pin.contentHash) {
      workspaceError(404, 'workspace_missing_revision', '找不到批准的资料版本');
    }
    return { path, revision, text: file.text };
  }

  save(agentId, input) {
    const { path, expectedRevision, text } = input;
    validateFile(input);
    return this.store.transaction(() => {
      this.ownerAgent(agentId, { allowGuide: path === 'SOUL.md' });
      const manifest = this.manifest(agentId);
      const previous = manifest.files[path] && this.store.require('agent_workspace_revision', manifest.files[path]);
      if (expectedRevision !== (previous?.revision || 0)) workspaceError(409, 'workspace_revision_conflict', '资料已更新，请刷新后再保存');
      if (!previous && Object.keys(manifest.files).length >= 100) workspaceError(409, 'workspace_file_limit', '这个 Agent 的工作区已达到 100 份资料');
      const revision = expectedRevision + 1, updatedAt = now(), id = fileKey(agentId, path, revision);
      const saved = this.store.put('agent_workspace_revision', { id, agentId, path, revision, text, updatedAt });
      this.store.put('agent_workspace', { ...manifest, files: { ...manifest.files, [path]: id } });
      return { path, revision, text: saved.text, updatedAt };
    });
  }

  capture(thread, run, actorId, selected, publication, lifecycleIdentity) {
    const inScope = actorId === 'self' && !publication && ownerWorkspaceRun(thread, run);
    if (selected !== undefined && (!Array.isArray(selected) || selected.length > 20)) workspaceError(400, 'workspace_invalid_scope', '请选择最多 20 份工作区资料和确定的版本');
    if (selected?.length && (!inScope || run.workspaceTrigger || !scopedAdapters.includes(run.localAgentId) || run.executionSnapshot?.runtime?.protocol === 'acp')) {
      workspaceError(403, 'workspace_read_forbidden', '这次会话没有私有工作区的按需读取权限');
    }
    if (!inScope) return;
    const manifest = this.manifest(run.contactId);
    const triggerPath = LIFECYCLE_FILES[run.workspaceTrigger?.kind];
    const paths = triggerPath ? [...STANDING_FILES, triggerPath] : STANDING_FILES;
    const files = paths.filter(path => manifest.files[path])
      .map(path => standingText(this.store.require('agent_workspace_revision', manifest.files[path])))
      .filter(file => file.path !== 'SOUL.md' || file.text.trim());
    const onDemand = [...new Map((selected || []).map(reference => {
      const { path, revision } = reference || {};
      if (typeof path !== 'string' || path.length > 200 || !onDemandPath(path) || !Number.isSafeInteger(revision) || revision < 1) {
        workspaceError(400, 'workspace_invalid_scope', '请选择工作区内按需读取的资料和确定的版本');
      }
      const file = this.store.get('agent_workspace_revision', fileKey(run.contactId, path, revision));
      if (!file) workspaceError(404, 'workspace_missing_revision', '找不到这个 Agent 对应的资料版本');
      return [file.id, { path, revision, size: Buffer.byteLength(file.text) }];
    })).values()];
    if (files.length || onDemand.length) this.store.put('agent_workspace_snapshot', { id: run.id, threadId: thread.id, agentId: run.contactId, files, onDemand,
      ...(lifecycleIdentity ? { lifecycleIdentity } : {}) });
  }

  runTools(threadId, runId) {
    const thread = this.store.get('thread', threadId), run = thread?.runs.find(item => item.id === runId);
    return run && agentWorkspaceContext(this.store, thread, run)?.onDemand?.length ? [WORKSPACE_READ_TOOL] : [];
  }

  readRunFile(threadId, runId, { path, revision }) {
    const thread = this.store.get('thread', threadId), run = thread?.runs.find(item => item.id === runId);
    if (run?.status !== 'running' || !agentWorkspaceContext(this.store, thread, run)?.onDemand?.some(file => file.path === path && file.revision === revision)) {
      workspaceError(403, 'workspace_read_forbidden', '本次运行没有读取这份资料的此版本权限');
    }
    const file = this.store.get('agent_workspace_revision', fileKey(run.contactId, path, revision));
    if (!file) workspaceError(404, 'workspace_missing_revision', '找不到批准的资料版本');
    return { path, revision, text: file.text };
  }

  copySnapshot(thread, original, retry) {
    if (!ownerWorkspaceRun(thread, original) || !ownerWorkspaceRun(thread, retry)) return;
    const snapshot = this.store.get('agent_workspace_snapshot', original.id);
    if (snapshot?.threadId === thread.id && snapshot.agentId === retry.contactId) {
      this.store.put('agent_workspace_snapshot', { ...snapshot, id: retry.id });
    }
  }

  heartbeat(agentId) {
    return this.store.get('agent_workspace_heartbeat', agentId) || { id: agentId, version: 0, enabled: false, intervalMinutes: 60, nextRunAt: null };
  }

  lifecycle(agentId) {
    const contact = this.ownerAgent(agentId);
    const receipt = this.store.get('agent_workspace_bootstrap', agentId);
    const { identity: _privateIdentity, ...heartbeat } = this.heartbeat(agentId);
    const status = run => run && { runId: run.runId, threadId: run.threadId,
      status: this.store.get('thread', run.threadId)?.runs.find(item => item.id === run.runId)?.status || 'unavailable' };
    return { supported: this.lifecycleSupported(contact), bootstrap: status(receipt), heartbeat: { ...heartbeat, lastRun: status(heartbeat.lastRun || null) } };
  }

  lifecycleSupported(contact) {
    const localAgentId = contact.binding?.localAgentId;
    return lifecycleAdapters.includes(localAgentId) && this.store.get('contact', `agent_${localAgentId}`)?.profile?.runtime?.protocol !== 'acp';
  }

  lifecycleBinding(agentId) {
    const contact = this.ownerAgent(agentId);
    if (!this.lifecycleSupported(contact)) workspaceError(409, 'workspace_lifecycle_unsupported', '无法核对这个 Agent 的本机认证与运行绑定');
    const localAgentId = contact.binding.localAgentId;
    const profile = this.store.get('contact', `agent_${localAgentId}`)?.profile;
    const binding = digest(canonical({ binding: contact.binding, configuration: contact.configuration, runtime: profile?.runtime, profileVersion: profile?.version }));
    return { localAgentId, binding };
  }

  async lifecycleIdentity(agentId) {
    const { localAgentId, binding } = this.lifecycleBinding(agentId);
    const credential = await (this.options.bindingIdentity || agentBindingIdentity)(localAgentId, this.options.deps);
    if (typeof credential !== 'string' || !credential || this.lifecycleBinding(agentId).binding !== binding) {
      workspaceError(409, 'workspace_lifecycle_identity_changed', 'Agent 认证或运行绑定已变化，请重新确认工作区触发');
    }
    return { binding, credential };
  }

  checkLifecycleIdentity(agentId, identity) {
    if (!identity?.credential || this.lifecycleBinding(agentId).binding !== identity.binding) {
      workspaceError(409, 'workspace_lifecycle_identity_changed', 'Agent 认证或运行绑定已变化，请重新确认工作区触发');
    }
  }

  assertLifecycleFile(agentId, kind) {
    if (!this.lifecycleSupported(this.ownerAgent(agentId))) workspaceError(409, 'workspace_lifecycle_unsupported', '这个 Agent 尚未支持工作区调度');
    const path = LIFECYCLE_FILES[kind], reference = this.manifest(agentId).files[path];
    if (!reference || !this.store.require('agent_workspace_revision', reference).text.trim()) {
      workspaceError(409, 'workspace_trigger_empty', `请先保存 ${path} 的内容`);
    }
  }

  bootstrap(agentId, enqueue, identity) {
    return this.store.transaction(() => {
      this.ownerAgent(agentId);
      const previous = this.store.get('agent_workspace_bootstrap', agentId);
      if (previous) return previous;
      this.assertLifecycleFile(agentId, 'bootstrap');
      this.checkLifecycleIdentity(agentId, identity);
      const accepted = enqueue(agentId, { kind: 'bootstrap', identity });
      return this.store.put('agent_workspace_bootstrap', { id: agentId, ...accepted });
    });
  }

  configureHeartbeat(agentId, { version, enabled, intervalMinutes }, date, identity) {
    if (typeof enabled !== 'boolean' || !Number.isInteger(intervalMinutes) || intervalMinutes < 15 || intervalMinutes > 1440) {
      workspaceError(400, 'workspace_invalid_heartbeat', '请输入 15 至 1440 分钟的运行间隔');
    }
    return this.store.transaction(() => {
      this.ownerAgent(agentId);
      const previous = this.heartbeat(agentId);
      if (previous.version !== version) workspaceError(409, 'workspace_heartbeat_conflict', '心跳配置已更新，请刷新后重试');
      if (enabled) {
        this.assertLifecycleFile(agentId, 'heartbeat');
        this.checkLifecycleIdentity(agentId, identity);
      }
      return this.store.put('agent_workspace_heartbeat', { ...previous, enabled, intervalMinutes, version: version + 1,
        identity: enabled ? identity : null, nextRunAt: enabled ? nextHeartbeat(date, intervalMinutes) : null, lastError: null });
    });
  }

  dueHeartbeats(date) {
    return this.store.list('agent_workspace_heartbeat').filter(policy => policy.enabled && policy.nextRunAt && +new Date(policy.nextRunAt) <= +date);
  }

  async tickHeartbeats(date, enqueue, canSchedule = () => true) {
    let accepted = 0;
    for (const due of this.dueHeartbeats(date)) {
      try {
        const identity = await this.lifecycleIdentity(due.id);
        if (!canSchedule()) return accepted;
        accepted += this.store.transaction(() => {
          const policy = this.heartbeat(due.id);
          if (policy.version !== due.version || policy.nextRunAt !== due.nextRunAt) return 0;
          this.checkLifecycleIdentity(due.id, policy.identity);
          if (policy.identity.credential !== identity.credential) workspaceError(409, 'workspace_lifecycle_identity_changed', 'Agent 认证已变化，请重新启用工作区心跳');
          const busy = this.store.list('thread').some(thread => thread.runs.some(run => run.contactId === due.id &&
            (['queued', 'running', 'verifying', 'needs_input'].includes(run.status) || this.store.unresolved(run))));
          const nextRunAt = nextHeartbeat(date, policy.intervalMinutes);
          if (busy) { this.store.put('agent_workspace_heartbeat', { ...policy, nextRunAt }); return 0; }
          this.assertLifecycleFile(due.id, 'heartbeat');
          const lastRun = enqueue(due.id, { kind: 'heartbeat', version: due.version, identity });
          this.store.put('agent_workspace_heartbeat', { ...policy, lastRun, nextRunAt, lastError: null });
          return 1;
        });
      } catch (error) {
        if (!(error instanceof APIError)) throw error;
        if (!canSchedule()) return accepted;
        const policy = this.heartbeat(due.id);
        if (policy.version !== due.version || policy.nextRunAt !== due.nextRunAt) continue;
        const staleIdentity = ['workspace_lifecycle_identity_changed', 'workspace_lifecycle_unsupported'].includes(error.code);
        this.store.put('agent_workspace_heartbeat', { ...due, ...(staleIdentity ? { enabled: false, identity: null, version: due.version + 1, nextRunAt: null } : { nextRunAt: nextHeartbeat(date, due.intervalMinutes) }), lastError: error.code });
      }
    }
    return accepted;
  }

  lifecycleAllowed(thread, run) {
    if (!run.workspaceTrigger) return true;
    if (!agentWorkspaceContext(this.store, thread, run)) return false;
    const identity = this.store.get('agent_workspace_snapshot', run.id)?.lifecycleIdentity;
    try { this.checkLifecycleIdentity(run.contactId, identity); } catch { return false; }
    const heartbeat = this.heartbeat(run.contactId);
    return run.workspaceTrigger.kind === 'bootstrap' ? this.store.get('agent_workspace_bootstrap', run.contactId)?.runId === run.id
      : heartbeat.enabled && heartbeat.version === run.workspaceTrigger.version && heartbeat.lastRun?.runId === run.id;
  }

  async assertLifecycleDispatch(threadId, runId) {
    const thread = this.store.require('thread', threadId), run = thread.runs.find(item => item.id === runId);
    if (!run?.workspaceTrigger || !this.lifecycleAllowed(thread, run)) workspaceError(409, 'workspace_lifecycle_identity_changed', '工作区触发已停用或运行绑定已变化');
    const expected = this.store.require('agent_workspace_snapshot', run.id).lifecycleIdentity;
    const currentIdentity = await this.lifecycleIdentity(run.contactId);
    const latest = this.store.require('thread', threadId), selected = latest.runs.find(item => item.id === runId);
    if (!selected || selected.status !== 'running' || currentIdentity.credential !== expected.credential || currentIdentity.binding !== expected.binding || !this.lifecycleAllowed(latest, selected)) {
      workspaceError(409, 'workspace_lifecycle_identity_changed', 'Agent 认证或运行绑定已变化，工作区触发没有执行');
    }
  }

  proposals(agentId) {
    this.ownerAgent(agentId);
    return this.store.listForThread('agent_workspace_proposal', agentId).map(({ threadId: _threadId, federated: _federated, deliveredVersion: _delivered, ...proposal }) => proposal);
  }

  // The caller supplies a verified sender and room from the transport, never the event body.
  propose(agentId, source, input) {
    this.ownerAgent(agentId);
    const { proposalId, path, expectedRevision, text } = input;
    if (source?.verified !== true || typeof source.senderMxid !== 'string' || !source.senderMxid.startsWith('@') || typeof source.roomId !== 'string' || !source.roomId.startsWith('!')) {
      workspaceError(403, 'workspace_proposal_unverified', '身份提案需要已验证的好友会话');
    }
    if (!['AGENTS.md', 'SOUL.md', 'IDENTITY.md'].includes(path)) workspaceError(403, 'workspace_proposal_path', '好友只能提议修改 Agent 身份和角色文件');
    if (typeof proposalId !== 'string' || !/^[a-zA-Z0-9_-]{8,160}$/.test(proposalId)) workspaceError(400, 'workspace_invalid_proposal', '身份提案缺少有效标识');
    validateFile(input);
    const id = digest(JSON.stringify([agentId, source.senderMxid, source.roomId, proposalId]));
    const fingerprint = digest(JSON.stringify([path, expectedRevision, text, ...(source.federated ? [source.federated.publicationId, source.federated.shareId] : [])]));
    return this.store.transaction(() => {
      const previous = this.store.get('agent_workspace_proposal', id);
      if (previous) {
        if (previous.fingerprint !== fingerprint) workspaceError(409, 'workspace_proposal_conflict', '相同身份提案的内容已改变');
        return { id, state: previous.state, version: previous.version };
      }
      this.store.put('agent_workspace_proposal', { id, threadId: agentId, agentId, senderMxid: source.senderMxid, roomId: source.roomId,
        path, expectedRevision, text, fingerprint, state: 'pending', version: 1, createdAt: now(),
        ...(source.federated ? { federated: source.federated, baseText: source.baseText } : {}) });
      return { id, state: 'pending', version: 1 };
    });
  }

  decide(agentId, proposalId, { choice, version }) {
    if (!['approve', 'reject'].includes(choice)) workspaceError(400, 'workspace_invalid_decision', '请选择接受或拒绝身份提案');
    return this.store.transaction(() => {
      this.ownerAgent(agentId);
      const proposal = this.store.get('agent_workspace_proposal', proposalId);
      if (proposal?.agentId !== agentId) workspaceError(404, 'workspace_proposal_not_found', '找不到这个 Agent 的身份提案');
      if (proposal.version !== version || proposal.state !== 'pending') workspaceError(409, 'workspace_proposal_conflict', '身份提案已更新，请刷新后处理');
      let file = null, state = choice === 'approve' ? 'approved' : 'rejected';
      if (choice === 'approve') {
        if (proposal.federated) {
          if (!this.options.federatedProposalApproved) workspaceError(403, 'workspace_proposal_unverified', '请先恢复已验证的好友会话');
          const current = this.manifest(agentId).files[proposal.path];
          if (this.store.get('agent_workspace_revision', current ?? '')?.revision !== proposal.expectedRevision) state = 'conflict';
          else {
            file = this.save(agentId, proposal);
            this.options.federatedProposalApproved(proposal, file);
          }
        } else file = this.save(agentId, proposal);
      }
      this.store.put('agent_workspace_proposal', { ...proposal, state, version: version + 1, decidedAt: now(), ...(file ? { acceptedRevision: file.revision } : {}) });
      return { id: proposal.id, state, version: version + 1, ...(file ? { file } : {}) };
    });
  }
}
