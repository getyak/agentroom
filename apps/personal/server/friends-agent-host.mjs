import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { APIError, connectionIdentity, digest, id, now } from './store.mjs';
import { friendGroupID, SOURCE_WORK_LIFETIME } from './friends-groups.mjs';
import { addGroupReplyFile, createPlayExecutor, groupReplyFileTool } from './play-executor.mjs';
import { codexAuthSource } from './codex-isolation.mjs';
import { nativeContactPhoto } from './native-agent-card-portrait.mjs';
import { contactPhoto, sharedAppearance } from './peer-avatars.mjs';
import { agentCardAvatar } from './agent-card-profile.mjs';
import { nativeSource } from './native-services.mjs';

const bindings = 'friend_group_binding';
const sourceWork = 'friend_source_work';
const invalid = () => new APIError(400, 'invalid_group_agent', '请选择来源设备已添加的 Agent');
const revoked = () => new APIError(403, 'group_agent_revoked', '此群的 Agent 共享授权已撤销');
const outputText = result => typeof result?.markdown === 'string' ? result.markdown.trim().slice(0, 12000) : '';
function safeReply(store, answer) {
  const sanitized = store.vault.redact(answer);
  if (JSON.stringify(answer.replyFiles) === JSON.stringify(sanitized.replyFiles)) return sanitized;
  const notice = '附件内容包含来源设备的私有凭据，未发送附件。';
  const text = sanitized.text?.slice(0, 12000 - notice.length - 2);
  return { text: text ? text + '\n\n' + notice : notice, failed: false };
}

const flags = { add: ['groupId', 'contactId', 'recipients'], remove: ['groupId', 'agentId'], list: ['groupId'] };
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const account = /^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/;
const retryable = error => error.status === 429 || error.status >= 500;

function sealedReplyStillSafe(store, payload) {
  const body = payload?.text ?? payload?.content?.parts?.find(part => part.type === 'text')?.text ?? '';
  if (store.vault.redact(body) !== body) return false;
  return (payload?.generatedFiles ?? []).every(file => {
    const text = Buffer.from(file.base64, 'base64').toString('utf8');
    return store.vault.redact(file.name) === file.name && store.vault.redact(text) === text;
  });
}

export class FriendsAgentHost {
  constructor(store, friends, messenger, deps, prepareContactPortrait = nativeContactPhoto) {
    this.store = store;
    this.friends = friends;
    this.messenger = messenger;
    this.deps = deps;
    this.prepareContactPortrait = prepareContactPortrait;
    this.stop = new AbortController();
    this.sourceJobs = new Map();
    this.sourceShares = new Map();
    this.publishedAppearances = new Map();
    this.nextAppearanceSync = 0;
    this.executor = createPlayExecutor(store, {
      deps, folder: 'friends-group-work', directoryPattern: friendGroupID, groupReplyFiles: true,
      authorize: job => this.authorize(job.roomId, job.agentId),
    });
  }

  owns(binding) {
    return binding && binding.origin === this.friends.origin && binding.accountCode === this.friends.session?.profileCode;
  }

  rows(groupId) {
    return this.store.list(bindings).filter(binding => this.owns(binding) && (!groupId || binding.groupId === groupId));
  }

  migrateLegacyBindings() {
    const accountCode = this.friends.legacyProfileCode;
    if (!accountCode) return;
    for (const binding of this.store.list(bindings)) {
      if (binding.origin === this.friends.origin && !binding.accountCode) this.store.put(bindings, { ...binding, accountCode });
    }
  }

  accountChanged() {
    this.publishedAppearances.clear();
    this.nextAppearanceSync = 0;
    this.legacyRun?.controller.abort();
    for (const job of this.sourceJobs.values()) job.controller.abort();
    this.migrateLegacyBindings();
    void this.recoverMobileShares().catch(() => {});
    this.kick();
  }

  authorize(groupId, agentId, { requireReady = true } = {}) {
    const binding = this.store.get(bindings, agentId);
    if (!binding?.active || binding.groupId !== groupId || !this.owns(binding)) throw revoked();
    const local = this.store.get('contact', binding.contactId);
    if (binding.access === 'source') {
      const resolved = this.shareableContact(local, { requireReady });
      if (!same(binding.sourceBinding, this.sourceBinding(resolved))) throw revoked();
      return resolved;
    }
    if (!local || local.kind !== 'agent' || local.binding?.type !== 'local' || local.binding.localAgentId !== 'codex' ||
      local.discovered && local.added === false) throw invalid();
    const resolved = this.messenger.publicContact(local);
    if (resolved.availability !== 'ready' || resolved.execution?.provider !== 'openai' || resolved.profile?.guestCompatible === false) {
      throw new APIError(409, 'group_codex_unavailable', '此群需要当前 Mac 可执行的隔离 Codex，未切换账号');
    }
    return resolved;
  }

  shareableContact(contact, { requireReady = true } = {}) {
    if (!contact || contact.kind !== 'agent' || contact.systemRole || contact.externalGuest || contact.groupLegacy || contact.added === false) throw invalid();
    const binding = contact.binding;
    if (binding?.type === 'connection') {
      const connection = this.store.get('connection', binding.connectionId);
      if (!connection || connection.node || !(connection.type === 'a2a' || (connection.type === 'mcp' && contact.chatBackend))) throw invalid();
      if (nativeSource(this.store, connection)) throw new APIError(409, 'group_agent_session_unavailable', '此服务目前共用已有账户会话，尚不能单独共享 Agent');
    } else if (binding?.type !== 'local') throw invalid();
    const resolved = this.messenger.publicContact(contact);
    if (requireReady && resolved.availability !== 'ready') throw new APIError(409, 'group_agent_unavailable', '请先让来源设备上的 Agent 可以正常回复');
    return resolved;
  }

  sourceBinding(contact) {
    const { binding, chatBackend } = contact;
    const connection = binding.type === 'connection' ? this.store.get('connection', binding.connectionId) : null;
    return [binding, chatBackend || null, connection ? connectionIdentity(connection) : null];
  }

  assertRun(thread, run) {
    const grant = thread.friendAgentGrant, active = this.sourceJobs.get(grant?.jobId);
    if (!run || !active || active.controller.signal.aborted || this.stop.signal.aborted ||
      this.store.get(sourceWork, grant.jobId)?.threadId !== thread.id || active.agentId !== grant.agentId || active.sessionRef !== this.friends.session?.credentialRef) throw revoked();
    const contact = this.authorize(grant.groupId, grant.agentId);
    if (contact.id !== run.contactId) throw revoked();
    return 'shared';
  }

  async revalidate(thread, run) {
    this.assertRun(thread, run);
    const active = this.sourceJobs.get(thread.friendAgentGrant.jobId);
    if (!active?.verify) throw revoked();
    active.checking ||= active.verify().finally(() => { active.checking = undefined; });
    await active.checking;
    this.assertRun(thread, run);
  }

  sourceReplyFileTools(threadId, runId) {
    const thread = this.store.get('thread', threadId);
    const grant = thread?.friendAgentGrant;
    const active = this.sourceJobs.get(grant?.jobId);
    const run = thread?.runs?.find(candidate => candidate.id === runId);
    if (!run || !['running', 'verifying'].includes(run.status) || !active?.verify || active.friendMediaVersion !== 1 || active.messageReceiptVersion !== 1 ||
        this.store.get(sourceWork, grant.jobId)?.replyFilesRunId !== runId) return [];
    this.assertRun(thread, run);
    return [groupReplyFileTool];
  }

  async stageSourceReplyFile(threadId, runId, input, callId) {
    if (!this.sourceReplyFileTools(threadId, runId).length || typeof callId !== 'string') throw revoked();
    const thread = this.store.require('thread', threadId), jobId = thread.friendAgentGrant.jobId;
    const run = thread.runs.find(candidate => candidate.id === runId);
    await this.revalidate(thread, run);
    if (!this.sourceReplyFileTools(threadId, runId).length) throw revoked();
    return this.store.idempotent(`friend-reply-file:${jobId}:${runId}`, digest(callId), input, () => {
      const work = this.store.require(sourceWork, jobId);
      const replyFiles = [...(work.replyFiles ?? [])];
      const receipt = addGroupReplyFile(this.store, replyFiles, input);
      this.store.put(sourceWork, { ...work, replyFiles });
      return receipt;
    });
  }

  async sourceRun(job, context, local, claim, signal) {
    const binding = this.store.require(bindings, job.agentId);
    const authorized = value => value?.access === 'source' && same(binding.recipients, value.recipients) &&
      (value.requester === binding.accountCode || binding.recipients.includes(value.requester));
    if (!authorized(context) || !this.worker || !context.request || typeof context.request !== 'string') throw revoked();
    const work = this.store.require(sourceWork, job.id);
    const stamp = now(), threadId = work.threadId || id('thr'), memberIds = ['self', local.id];
    const thread = { id: threadId, purpose: 'device_request', sharedAgent: true, kind: 'direct', title: `好友共享 · ${context.requester} · ${local.name}`,
      friendAgentGrant: { jobId: job.id, groupId: job.groupId, agentId: job.agentId, requester: context.requester }, memberIds,
      members: memberIds.map(contactId => ({ contactId, membershipId: id('membership'), visibleAfterMessageId: null })),
      responsePolicies: {}, allowSilence: false, version: 1, createdAt: stamp, updatedAt: stamp, status: 'queued', summary: '',
      messages: [], runs: [], artifacts: [], decisions: [], events: [], memoryIds: [] };
    const accepted = work.threadId ? this.store.require('thread', threadId) : this.store.transaction(() => {
      this.store.put('thread', thread);
      const accepted = this.messenger.appendMessage(thread, { text: context.request,
        attachments: [{ name: '共享会话.txt', text: JSON.stringify({ title: context.roomTitle, messages: context.messages }) }] }, this.validateInput);
      accepted.runs[0].imPolicy = { allowSilence: false, allowReactions: false };
      this.store.put(sourceWork, { ...work, threadId });
      return this.store.put('thread', accepted);
    });
    if (!same(thread.friendAgentGrant, accepted.friendAgentGrant) || accepted.runs[0]?.contactId !== local.id) throw revoked();
    const runId = accepted.runs[0].id;
    const currentWork = this.store.require(sourceWork, job.id);
    if (currentWork.replyFilesRunId !== runId) {
      this.store.put(sourceWork, { ...currentWork, replyFilesRunId: runId, replyFiles: [] });
    }
    const cancel = () => {
      if (this.stop.signal.aborted) return; // A subsequent source process resumes the same approved task.
      for (const run of this.store.require('thread', threadId).runs) this.worker.cancel(threadId, run.id);
    };
    signal.addEventListener('abort', cancel, { once: true });
    const limit = Date.parse(work.createdAt) + SOURCE_WORK_LIFETIME;
    let verifyAt = Date.now() + 10_000;
    const active = this.sourceJobs.get(job.id);
    active.verify = async () => {
      while (Date.now() < limit && !signal.aborted) {
        try {
          const { context: current } = await this.friends.call({ action: 'group-claim', jobId: job.id, claim }, signal);
          if (!authorized(current) || current.requester !== context.requester) throw revoked();
          verifyAt = Date.now() + 10_000;
          return;
        } catch (error) {
          if (!retryable(error)) throw error;
          await delay(1000, undefined, { signal });
        }
      }
      throw revoked();
    };
    let finished = false;
    try {
      this.worker.kick();
      while (Date.now() < limit) {
        signal.throwIfAborted();
        const current = this.store.require('thread', threadId), run = current.runs.find(candidate => candidate.id === runId);
        this.assertRun(current, run);
        if (['completed', 'cancelled', 'blocked', 'failed', 'unknown'].includes(run.status)) {
          const works = this.store.listForThread('collaboration', threadId);
          const pendingRuns = current.runs.some(item => ['queued', 'running', 'verifying', 'needs_input'].includes(item.status));
          const pendingReviews = current.decisions.some(item => item.state === 'pending') ||
            this.store.listForThread('creation_proposal', threadId).some(item => item.state === 'ready') ||
            this.store.listForThread('capability_request', threadId).some(item => item.state === 'pending') ||
            works.some(item => ['queued', 'running', 'waiting_permission', 'waiting_preview', 'waiting_local_changes'].includes(item.status));
          if (!pendingRuns && !pendingReviews) {
            await this.revalidate(current, run);
            finished = true;
            const messages = current.messages.filter(message => message.role === 'assistant' && message.runId).map(message => message.text);
            if (works.some(item => item.status === 'completed')) messages.push('已在来源设备完成并核验作品。');
            if (current.runs.some(item => item.id !== runId && ['blocked', 'failed', 'unknown'].includes(item.status))) messages.push('有一项来源操作未完成，请由来源方核查。');
            return { markdown: messages.join('\n\n'),
              replyFiles: run.status === 'completed' ? this.store.require(sourceWork, job.id).replyFiles : [] };
          }
        }
        if (Date.now() >= verifyAt) await this.revalidate(current, run);
        await delay(run.status === 'needs_input' || run.status === 'completed' ? 1000 : 250, undefined, { signal });
      }
      return { markdown: '' };
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!finished) cancel();
    }
  }

  async act(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.action !== 'string' ||
      !Object.hasOwn(flags, input.action) || typeof input.groupId !== 'string' || !friendGroupID.test(input.groupId) ||
      Object.keys(input).some(key => key !== 'action' && !flags[input.action].includes(key))) throw invalid();
    const { groupId } = input;
    const sessionRef = this.friends.session?.credentialRef;
    if (!this.friends.origin) throw new APIError(503, 'friends_not_configured', '此工作区尚未配置好友服务');
    if (input.action === 'list') return { bindings: this.rows(groupId).filter(binding => binding.active || binding.pendingRemove)
      .map(({ id, contactId, pendingRemove, access }) => ({ agentId: id, contactId, pendingRemove: Boolean(pendingRemove), ...(access === 'source' ? { access } : {}) })) };

    if (input.action === 'remove') {
      const binding = this.store.get(bindings, input.agentId);
      if (!binding || binding.groupId !== groupId || !this.owns(binding)) throw revoked();
      this.disable(binding);
      await this.notifyRemoval(binding);
      return { agentId: binding.id };
    }

    if (typeof input.contactId !== 'string' || input.contactId.length > 160) throw invalid();
    const contact = this.store.get('contact', input.contactId);
    if (input.recipients !== undefined) {
      return this.serializeShare(groupId, input.contactId, () => this.shareSource(groupId,
        this.store.get('contact', input.contactId), input.recipients, sessionRef));
    }
    if (!contact || contact.kind !== 'agent' || contact.binding?.type !== 'local' || contact.binding.localAgentId !== 'codex' ||
      contact.discovered && contact.added === false) throw invalid();
    const local = this.messenger.publicContact(contact);
    if (local.availability !== 'ready' || local.execution?.provider !== 'openai' || local.profile?.guestCompatible === false) {
      throw new APIError(409, 'group_codex_unavailable', '请先配置本机默认 OpenAI Codex 与文件认证');
    }
    try { await codexAuthSource(this.deps); }
    catch { throw new APIError(409, 'group_codex_unavailable', '无法建立本机 Codex 的隔离认证'); }
    if (this.friends.session?.credentialRef !== sessionRef) throw revoked();
    let binding = this.rows(groupId).find(item => item.contactId === contact.id && !item.access);
    if (binding?.pendingRemove) throw new APIError(409, 'group_codex_removing', '此群的共享撤销仍在同步');
    if (!binding) {
      binding = { id: randomUUID(), groupId, contactId: contact.id, name: local.name.slice(0, 64), origin: this.friends.origin, accountCode: this.friends.session?.profileCode, active: false };
      this.store.put(bindings, binding);
    }
    await this.friends.act({ action: 'group-agent-add', groupId, agentId: binding.id, name: binding.name });
    const current = this.store.get(bindings, binding.id);
    if (!current || current.pendingRemove) throw revoked();
    this.store.put(bindings, { ...binding, active: true });
    this.kick();
    return { agentId: binding.id };
  }

  serializeShare(groupId, contactId, run) {
    const key = JSON.stringify([this.friends.origin, this.friends.session?.profileCode, groupId, contactId]);
    const previous = this.sourceShares.get(key);
    const task = (previous ? previous.catch(() => {}) : Promise.resolve()).then(() => {
      if (this.stop.signal.aborted || this.suspended) throw revoked();
      return run();
    });
    this.sourceShares.set(key, task);
    return task.finally(() => { if (this.sourceShares.get(key) === task) this.sourceShares.delete(key); });
  }

  relatedShares(groupId, contactId) {
    return this.rows(groupId).filter(binding => binding.contactId === contactId && binding.access === 'source' &&
      !binding.pendingRemove && !binding.mobileRevoked);
  }

  legacyShares(groupId, contactId) {
    return this.rows(groupId).filter(binding => binding.contactId === contactId && !binding.access &&
      (binding.active || binding.pendingRemove));
  }

  activateShare(binding) {
    const siblings = this.relatedShares(binding.groupId, binding.contactId).filter(item => item.id !== binding.id);
    const order = binding.shareOrder ?? 0;
    if (siblings.some(item => item.active && (item.shareOrder ?? 0) > order)) {
      this.disable(binding);
      this.kick();
      throw new APIError(409, 'group_state_changed', '已有更新的群授权，请重新确认');
    }
    const superseded = [
      ...siblings.filter(item => (item.shareOrder ?? 0) <= order),
      ...this.legacyShares(binding.groupId, binding.contactId).filter(item => item.active),
    ];
    this.store.transaction(() => {
      this.store.put(bindings, { ...binding, active: true });
      for (const old of superseded) this.markDisabled(old);
    });
    for (const old of superseded) this.stopShareRuns(old);
    this.kick();
  }

  async recoverMobileShares(contactId) {
    const session = this.friends.session;
    if (!session || this.stop.signal.aborted) return;
    const pending = this.rows().filter(binding => binding.audienceVersion && !binding.active &&
      !binding.pendingRemove && !binding.mobileRevoked && (!contactId || binding.contactId === contactId));
    const groups = new Map(pending.map(binding => [JSON.stringify([binding.groupId, binding.contactId]), binding]));
    for (const { groupId, contactId: agent } of groups.values()) {
      await this.serializeShare(groupId, agent, async () => {
        if (this.friends.session?.credentialRef !== session.credentialRef || this.stop.signal.aborted) return;
        const candidates = this.relatedShares(groupId, agent).sort((a, b) => (b.shareOrder ?? 0) - (a.shareOrder ?? 0));
        if (!candidates.some(item => item.audienceVersion && !item.active)) return;
        let detail;
        try { detail = await this.friends.actForProfile({ action: 'group-view', groupId }, session.profileCode); }
        catch (error) { if ([403, 404].includes(error.status)) return; throw error; }
        if (this.friends.session?.credentialRef !== session.credentialRef || this.stop.signal.aborted) return;
        for (const candidate of candidates) {
          const current = this.store.get(bindings, candidate.id);
          if (!current || current.pendingRemove || current.mobileRevoked || !this.owns(current)) continue;
          if (current.active) break;
          if (current.audienceVersion && detail.agents.some(row =>
            row.id === current.id && row.owner === current.accountCode && row.access === 'source')) {
            this.activateShare(current);
            break;
          }
        }
      });
    }
  }

  async listMobile(contactId) {
    await this.recoverMobileShares(contactId);
    return { shares: this.rows().filter(binding => binding.contactId === contactId && binding.access === 'source' &&
      !binding.mobileRevoked && (binding.active || binding.pendingRemove)).map(binding => ({
      groupId: binding.groupId, agentId: binding.id, pendingRemove: Boolean(binding.pendingRemove),
    })) };
  }

  canShareMobile(contact) {
    try { return Boolean(this.shareableContact(contact)); }
    catch { return false; }
  }

  async shareMobile(groupId, contactId, { audienceVersion, clientId }, revalidate) {
    const session = this.friends.session;
    if (!session) throw revoked();
    return this.serializeShare(groupId, contactId, async () => {
      if (this.friends.session?.credentialRef !== session.credentialRef) throw revoked();
      const detail = await this.friends.actForProfile({ action: 'group-view', groupId }, session.profileCode);
      if (detail.shareAudience !== audienceVersion || !Array.isArray(detail.shareRecipients)) {
        throw new APIError(409, 'group_state_changed', '群成员已变化，请重新确认');
      }
      const mobileSource = await revalidate();
      if (!mobileSource || this.friends.session?.credentialRef !== session.credentialRef) throw revoked();
      return this.shareSource(groupId, this.store.get('contact', contactId), detail.shareRecipients, session.credentialRef,
        { audienceVersion, clientId, mobileSource });
    });
  }

  async revokeMobile(groupId, contactId, agentId, mobileSource) {
    const binding = this.store.get(bindings, agentId);
    const sessionRef = this.friends.session?.credentialRef;
    if (!binding || !this.owns(binding) || binding.groupId !== groupId ||
        binding.contactId !== contactId || binding.access !== 'source') throw revoked();
    const accepted = await this.friends.actForProfile({ action: 'group-agent-remove', groupId, agentId, mobileSource }, binding.accountCode);
    const current = this.store.get(bindings, agentId);
    if (this.friends.session?.credentialRef !== sessionRef || current && !this.owns(current) || accepted.agentId !== agentId) throw revoked();
    if (current && !current.mobileRevoked) {
      this.disable(current);
      this.store.put(bindings, { ...current, active: false, pendingRemove: false, mobileRevoked: true });
    }
    return { agentId };
  }

  async shareSource(groupId, contact, recipients, sessionRef, mobile) {
    const accountCode = this.friends.session?.profileCode;
    if (!sessionRef || this.friends.session?.credentialRef !== sessionRef || !account.test(accountCode)) throw revoked();
    if (!Array.isArray(recipients) || !recipients.length || recipients.length > 7 || recipients.some(value => typeof value !== 'string' || !account.test(value) || value === accountCode) || new Set(recipients).size !== recipients.length) throw invalid();
    const local = this.shareableContact(contact), sourceBinding = this.sourceBinding(local);
    recipients = [...recipients].sort();
    const matches = item => this.owns(item) && item.groupId === groupId && item.contactId === contact.id &&
      item.access === 'source' && same(item.recipients, recipients) && same(item.sourceBinding, sourceBinding);
    let binding = mobile ? this.store.get(bindings, mobile.clientId)
      : this.rows(groupId).find(item => !item.pendingRemove && !item.mobileRevoked && matches(item));
    if (mobile && binding && (!matches(binding) || binding.mobileRevoked || binding.pendingRemove ||
        binding.audienceVersion !== mobile.audienceVersion)) {
      throw new APIError(409, 'group_state_changed', '群授权已变化，请重新确认');
    }
    if (!binding) {
      const shareOrder = Math.max(0, ...this.rows(groupId).filter(item => item.contactId === contact.id).map(item => item.shareOrder ?? 0)) + 1;
      binding = this.store.put(bindings, { id: mobile?.clientId ?? randomUUID(), groupId, contactId: contact.id, name: local.name.slice(0, 64),
        origin: this.friends.origin, accountCode, access: 'source', recipients, sourceBinding, active: false, shareOrder,
        ...(mobile && { audienceVersion: mobile.audienceVersion }) });
    }
    const command = { action: 'group-agent-add', groupId, agentId: binding.id, name: binding.name, access: 'source', recipients };
    const legacy = mobile ? this.legacyShares(groupId, contact.id).map(item => item.id) : [];
    const accepted = mobile ? await this.friends.actForProfile({
      ...command, audienceVersion: mobile.audienceVersion, mobileSource: mobile.mobileSource,
      ...(legacy.length && { supersededLegacy: legacy }),
    }, accountCode) : await this.friends.act(command);
    const current = this.store.get(bindings, binding.id);
    if (this.stop.signal.aborted || !current || current.pendingRemove || current.mobileRevoked ||
        this.friends.session?.credentialRef !== sessionRef || !this.owns(current) ||
      accepted.agentId !== binding.id || accepted.access !== 'source' || !same(accepted.recipients, recipients)) throw revoked();
    this.activateShare(current);
    return { agentId: binding.id, access: 'source' };
  }

  disable(binding) {
    this.markDisabled(binding);
    this.stopShareRuns(binding);
  }

  markDisabled(binding) {
    this.store.put(bindings, { ...binding, active: false, pendingRemove: true });
    for (const work of this.store.list(sourceWork)) if (work.agentId === binding.id) this.store.delete(sourceWork, work.id);
  }

  stopShareRuns(binding) {
    if (this.legacyRun?.agentId === binding.id) this.legacyRun.controller.abort();
    for (const job of this.sourceJobs.values()) if (job.agentId === binding.id) job.controller.abort();
    this.worker?.kick();
  }

  leaveGroup(groupId) {
    if (!friendGroupID.test(groupId)) throw invalid();
    for (const binding of this.rows(groupId)) this.disable(binding);
    this.kick();
  }

  async notifyRemoval(binding) {
    if (!this.owns(binding)) return;
    const sessionRef = this.friends.session?.credentialRef;
    try { await this.friends.act({ action: 'group-agent-remove', groupId: binding.groupId, agentId: binding.id }, this.stop.signal); }
    catch (error) { if (!(error instanceof APIError) || error.status !== 403) throw error; }
    if (this.friends.session?.credentialRef === sessionRef) {
      const current = this.store.get(bindings, binding.id);
      if (!current?.pendingRemove || !this.owns(current)) return;
      if (current.audienceVersion) this.store.put(bindings, { ...current, active: false, pendingRemove: false, mobileRevoked: true });
      else this.store.delete(bindings, current.id);
    }
  }

  start() {
    this.migrateLegacyBindings();
    void this.recoverMobileShares().catch(() => {});
    this.kick();
    this.timer = setInterval(() => this.kick(), 2500);
    this.timer.unref();
  }

  kick() {
    if (this.task || this.suspended || this.stop.signal.aborted || !this.friends.origin ||
      !this.rows().some(binding => binding.active || binding.pendingRemove)) return;
    this.task = this.tick().catch(() => {}).finally(() => { this.task = null; });
  }

  async tick() {
    for (const binding of this.rows().filter(binding => binding.pendingRemove)) await this.notifyRemoval(binding);
    if (!this.rows().some(binding => binding.active)) return;
    const sessionRef = this.friends.session?.credentialRef;
    const { jobs, avatarAppearances, messageReceiptVersion, friendMediaVersion } = await this.friends.call({ action: 'group-work' }, this.stop.signal);
    if (!Array.isArray(jobs) || this.suspended || this.stop.signal.aborted || this.friends.session?.credentialRef !== sessionRef) return;
    if (avatarAppearances === true) this.syncAppearances(sessionRef);
    const available = new Set(this.rows().filter(row => row.active).map(row => row.id));
    const resumes = this.store.list(sourceWork).filter(record => this.owns(record) && available.has(record.agentId));
    const job = [...resumes, ...jobs].find(item => item && available.has(item.agentId) && !this.sourceJobs.has(item.id) &&
      (item.access === 'source' ? this.sourceJobs.size < 4 : !this.legacyRun));
    if (!job) return;
    const active = { agentId: job.agentId, sessionRef, controller: new AbortController(), messageReceiptVersion, friendMediaVersion };
    if (job.access === 'source') this.sourceJobs.set(job.id, active);
    else this.legacyRun = active;
    active.task = this.executeJob(job, active).catch(() => {}).finally(() => {
      if (job.access === 'source') this.sourceJobs.delete(job.id);
      else this.legacyRun = null;
    });
  }

  syncAppearances(sessionRef) {
    if (this.appearanceTask || Date.now() < this.nextAppearanceSync) return;
    this.nextAppearanceSync = Date.now() + 15_000;
    this.appearanceTask = (async () => {
      const rows = this.rows().filter(row => row.active && !row.pendingRemove);
      const active = new Set(rows.map(row => row.id));
      for (const id of this.publishedAppearances.keys()) {
        if (!active.has(id)) this.publishedAppearances.delete(id);
      }
      for (const { id, groupId } of rows) {
        if (this.suspended || this.stop.signal.aborted || this.friends.session?.credentialRef !== sessionRef) return;
        try {
          const contact = this.authorize(groupId, id, { requireReady: false });
          const appearance = sharedAppearance(contact);
          // Use the same portable, privacy-safe portrait as the targeted share card.
          if (appearance.avatar) appearance.avatar = agentCardAvatar(contact);
          const revision = JSON.stringify(appearance);
          if (this.publishedAppearances.get(id) === revision) continue;
          const portraitPng = appearance.photo ? await this.prepareContactPortrait(contactPhoto(contact)) : undefined;
          if (appearance.photo && !portraitPng) continue;
          if (this.suspended || this.stop.signal.aborted || this.friends.session?.credentialRef !== sessionRef) return;
          if (!this.store.get(bindings, id)?.active) continue;
          await this.friends.act({ action: 'group-agent-appearance', groupId, agentId: id, appearance,
            ...(portraitPng && { portraitPng }) }, this.stop.signal);
          if (this.friends.session?.credentialRef === sessionRef) this.publishedAppearances.set(id, revision);
        } catch {
          // A revoked grant or temporary outage cannot block other group work.
        }
      }
    })().finally(() => { this.appearanceTask = null; });
  }

  get running() { return this.legacyRun || this.sourceJobs.values().next().value; }

  canDispatch(thread) {
    const grant = thread.friendAgentGrant;
    return !grant || !this.store.get(sourceWork, grant.jobId) || Boolean(this.sourceJobs.get(grant.jobId)?.verify);
  }

  async executeJob(job, { sessionRef, controller, messageReceiptVersion, friendMediaVersion }) {
    const scoped = job.access === 'source';
    const work = scoped && (this.store.get(sourceWork, job.id) || this.store.put(sourceWork, {
      id: job.id, agentId: job.agentId, groupId: job.groupId, access: job.access, origin: this.friends.origin,
      accountCode: this.friends.session?.profileCode, createdAt: now(),
    }));
    const claim = scoped ? Buffer.from(this.store.vault.fingerprint(job.id, sourceWork, work.origin), 'hex').toString('base64url') : randomBytes(32).toString('base64url');
    const signal = AbortSignal.any([this.stop.signal, controller.signal]);
    let answer = work?.answer;
    let finishPayload = work?.finishPayload;
    if (!answer) {
      let context;
      try { ({ context } = await this.friends.call({ action: 'group-claim', jobId: job.id, claim }, signal)); }
      catch (error) {
        if (scoped && [403, 409].includes(error.status)) {
          this.store.delete(sourceWork, job.id);
          this.worker?.kick();
        }
        throw error;
      }
      let text = '';
      let replyFiles = [];
      try {
        const local = this.authorize(job.groupId, job.agentId);
        const binding = this.store.require(bindings, job.agentId);
        if (scoped !== (binding.access === 'source')) throw revoked();
        if (context.dining) {
          answer = { catalogSearch: true };
        } else {
          const result = scoped ? await this.sourceRun(job, context, local, claim, signal) : await this.executor.execute({ ...context, acceptsReplyFiles: friendMediaVersion === 1 && messageReceiptVersion === 1 }, signal, {
            id: job.id, roomId: job.groupId, agentId: job.agentId, backend: 'codex', executionSnapshot: local.execution,
          });
          text = outputText(result);
          if (friendMediaVersion === 1 && messageReceiptVersion === 1) {
            replyFiles = result?.replyFiles ?? [];
          }
        }
      } catch { /* Failed work is recorded without leaking CLI errors into the room. */ }
      if (signal.aborted) return;
      answer ??= { text, failed: !text && !replyFiles.length, ...(replyFiles.length && { replyFiles }) };
      answer = safeReply(this.store, answer);
      if (scoped) ({ answer } = this.store.put(sourceWork, { ...this.store.require(sourceWork, job.id), answer }));
    }
    if (!signal.aborted && this.friends.session?.credentialRef === sessionRef) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (scoped) {
            if (!this.owns(this.store.get(sourceWork, job.id))) throw revoked();
            this.authorize(job.groupId, job.agentId, { requireReady: false });
          }
          if (!finishPayload && !answer.catalogSearch) {
            answer = safeReply(this.store, answer);
            const generatedFiles = answer.replyFiles?.map(file => ({
              name: file.name, base64: Buffer.from(file.text, 'utf8').toString('base64'),
            }));
            finishPayload = messageReceiptVersion === 1 && !answer.failed
              ? { ...(answer.text && { content: { version: 1, parts: [{ type: 'text', text: answer.text }] } }),
                  ...(generatedFiles?.length && { generatedFiles }), failed: false, receiptVersion: 1 }
              : { text: answer.text, failed: answer.failed };
            if (scoped) ({ finishPayload } = this.store.put(sourceWork, {
              ...this.store.require(sourceWork, job.id), answer, finishPayload,
            }));
          }
          if (!sealedReplyStillSafe(this.store, finishPayload)) {
            const status = await this.friends.call({ action: 'group-reply-status', jobId: job.id, claim }, signal);
            if (status.state === 'running') {
              await this.friends.call({ action: 'group-finish', jobId: job.id, claim, failed: true }, signal);
            }
            if (scoped) this.store.delete(sourceWork, job.id);
            break;
          }
          const result = await this.friends.call(answer.catalogSearch ? { action: 'group-dining-search', jobId: job.id, claim } :
            { action: 'group-finish', jobId: job.id, claim, ...finishPayload }, signal);
          const wantsReceipt = finishPayload?.receiptVersion === 1;
          if (wantsReceipt && (result?.state !== 'finished' || !result.replyId || result.receipt?.version !== 1 ||
              result.receipt.state !== 'committed' || result.receipt.clientId !== job.id || result.receipt.messageId !== result.replyId)) {
            throw new APIError(502, 'group_reply_unconfirmed', '群聊服务尚未确认 Agent 回复');
          }
          if (scoped) this.store.delete(sourceWork, job.id);
          break;
        } catch (error) {
          if (scoped && [400, 403, 409].includes(error.status)) this.store.delete(sourceWork, job.id);
          if (signal.aborted || !retryable(error) || this.friends.session?.credentialRef !== sessionRef) break;
        }
      }
    }
  }

  async close() {
    clearInterval(this.timer);
    this.stop.abort();
    await Promise.all([this.task, this.appearanceTask]);
    await Promise.allSettled(this.sourceShares.values());
    await Promise.all([this.legacyRun?.task, ...[...this.sourceJobs.values()].map(job => job.task)]);
    await this.executor.close();
  }
}
