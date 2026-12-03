import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AgentCallPermissions } from './agent-call-permissions.mjs';
import { agentBindingIdentity } from './agent-binding-identity.mjs';
import { piGuestBindings } from './pi-isolation.mjs';
import { executeLocalAgent } from './local-agents.mjs';
import { createPlayExecutor } from './play-executor.mjs';
import { FederatedAgentArtifacts } from './federated-agent-artifacts.mjs';
import { FederatedWorkspaceEdits } from './federated-workspace-edits.mjs';
import { APIError, digest, now } from './store.mjs';

const jobs = 'federated_call_job';
const receipts = 'federated_call_receipt';
const requestOrigins = 'federated_call_origin';
const attempts = 'federated_call_attempt';
const requests = 'agent_call_request';
const workspaceReads = 'federated_call_workspace_read';
const receiptLifetime = 86_400_000;
const accessChanged = () => new APIError(403, 'agent_call_access_changed', '这次联邦调用的身份、权限或执行绑定已变化');
const versionConflict = () => new APIError(409, 'version_conflict', '联邦调用状态已更新，请刷新后重试');
const stopUnconfirmed = () => new APIError(409, 'agent_call_stop_unconfirmed', '原执行的停止尚未核实，已保留原记录与运行目录');
const terminal = ['completed', 'cancelled', 'blocked', 'failed', 'unknown'];
const deferred = new Set(['agent_call_access_changed', 'agent_call_concurrency_limit', 'agent_call_authority_paused', 'unknown_execution']);
const unconfirmed = new Set(['aborted', 'output_limit', 'timeout', 'stop_unconfirmed']);
const receiptKey = (key, version) => digest(JSON.stringify([key, version]));
const unresolvedCall = run => Boolean(run.federatedCallId && (run.stopUnconfirmed || run.status === 'unknown'));
const threadScope = (record, run) => run.workspaceFiles?.length ? digest(JSON.stringify([record.scopeId, run.grantId])) : record.scopeId;

// Match the text a recipient can decode from an encrypted Agent receipt.
function federatedAgentResult(result) {
  const text = result?.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '').trim();
  return text && (text.length > 8192 ? `${text.slice(0, 8188).trimEnd()}\n…` : text) || undefined;
}

function originalProcessAbsent(processId) {
  if (!Number.isSafeInteger(processId) || processId < 2) return false;
  // The adapter launches a detached POSIX group. A missing leader alone does
  // not prove that its children have exited.
  const targets = process.platform === 'win32' ? [processId] : [processId, -processId];
  return targets.every(target => {
    try { process.kill(target, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  });
}

export class FederatedAgentHost {
  constructor(store, worker, options) {
    this.store = store;
    this.worker = worker;
    this.options = options;
    this.stop = new AbortController();
    this.artifactDrafts = options.artifacts ? new FederatedAgentArtifacts(store, options.artifacts) : null;
    this.workspaces = options.messenger?.workspaces;
    this.workspaceEdits = this.workspaces ? new FederatedWorkspaceEdits(store, this.workspaces) : null;
    this.permissions = new AgentCallPermissions(store, { clock: options.clock, resolveAccess: input => this.#access(input),
      ...(this.workspaces ? { pinWorkspaceFiles: (agentId, files) => this.workspaces.pinForAgentCall(agentId, files) } : {}) });
    this.executor = options.execute ? null : createPlayExecutor(store, {
      deps: options.localAgentDeps, folder: 'federated-call-work', directoryPattern: /^callrun_[A-Za-z0-9_-]+$/,
      protectedDirectories: new Set(store.list('thread').filter(thread => thread.federatedAgentScope)
        .flatMap(thread => thread.runs.filter(unresolvedCall).map(run => run.federatedCallId))),
      authorize: job => this.#assertJob(job.id, 'tool'),
      scopedMCP: (job, name, args, callId, signal) => this.#callMCP(job.id, name, args, callId, signal),
      readWorkspaceFile: (job, args) => this.#readWorkspaceFile(job.id, args),
      ...(this.workspaceEdits ? { proposeWorkspaceEdit: (job, args) => this.#proposeWorkspaceEdit(job.id, args) } : {}),
      ...(this.artifactDrafts ? { draftArtifact: (job, args) => this.artifactDrafts.propose(this.#assertJob(job.id, 'tool'), args) } : {}),
      execute: params => {
        const job = this.store.require(jobs, basename(params.workspace));
        return executeLocalAgent({ ...params, beforeDispatch: async () => {
          if (await this.#bindingProof(job) !== job.binding.fingerprint) throw accessChanged();
          this.#beforeDispatch(job);
        },
        assertDeviceAccess: () => this.#assertJob(job.id, 'dispatch'), onProcess: ({ pid }) => {
          const attempt = this.store.require(attempts, job.id);
          this.store.put(attempts, { ...attempt, ...(Number.isSafeInteger(pid) && pid > 0 ? { processId: pid } : {}) });
        } });
      },
    });
  }

  #access(input) {
    const access = this.options.resolveAccess(input);
    // Workspace reads are separately approved on the grant; the transport still admits conversation only.
    return access?.capability === 'conversation' ? access : null;
  }

  #contact(agentId) {
    const contact = this.store.get('contact', agentId);
    if (!contact || contact.kind !== 'agent' || contact.added === false || contact.systemRole || contact.externalGuest
      || contact.binding?.type !== 'local' || !['codex', 'pi'].includes(contact.binding.localAgentId)) throw accessChanged();
    return contact;
  }

  #binding(record, access) {
    const contact = this.#contact(record.scope.agentId);
    if (!this.executor) return { contactId: contact.id };
    const current = this.options.messenger.publicContact(contact);
    const backend = contact.binding.localAgentId;
    if (current.availability !== 'ready' || current.profile?.guestCompatible === false || current.execution?.agentId !== backend ||
      !current.execution.provider || (backend === 'codex' && current.execution.provider !== 'openai')
      || current.execution.runtime?.protocol === 'acp' || typeof access?.bindingFingerprint !== 'string' || !access.bindingFingerprint) throw accessChanged();
    return { contactId: contact.id, fingerprint: access.bindingFingerprint, execution: current.execution };
  }

  #bindingProof(job) {
    const execution = job.binding.execution;
    if (execution.agentId === 'pi') return piGuestBindings(this.options.localAgentDeps).then(bindings => bindings.get(execution.provider));
    return agentBindingIdentity('codex', this.options.localAgentDeps);
  }

  #assertJob(jobId, phase) {
    if (this.stop.signal.aborted || this.suspended) throw accessChanged();
    const job = this.store.require(jobs, jobId);
    const run = this.permissions.assertRunAccess(job.requestKey, phase, { undispatched: !this.store.get(attempts, jobId) });
    if (run.id !== jobId || !isDeepStrictEqual(run.workspaceFiles ?? [], job.workspaceFiles ?? []) ||
        (run.workspaceFiles?.length && run.grantId !== job.grantId)) throw accessChanged();
    const record = this.permissions.getRequest(job.requestKey);
    const access = this.#access({ caller: record.caller, request: record.request, scope: record.scope, phase });
    if (!access || !isDeepStrictEqual(this.#binding(record, access), job.binding)
      || !isDeepStrictEqual(this.#sources(record.request, access), job.sources)
      || !isDeepStrictEqual(access.sharedIdentity ?? [], job.sharedIdentity ?? [])) throw accessChanged();
    return job;
  }

  #readWorkspaceFile(jobId, args) {
    return this.store.transaction(() => {
      const job = this.#assertJob(jobId, 'tool');
      if (!this.workspaces || !job.workspaceFiles?.length) throw new APIError(403, 'workspace_read_forbidden', '本次运行没有读取这份资料的此版本权限');
      const file = this.workspaces.readForAgentCall(job.binding.contactId, job.workspaceFiles, args);
      const id = digest(JSON.stringify([job.id, file.path, file.revision]));
      if (!this.store.get(workspaceReads, id)) this.store.put(workspaceReads, { id, runId: job.id, path: file.path, revision: file.revision, readAt: now() });
      return file;
    });
  }

  authorizeMCP(jobId, phase) {
    if (this.suspended || this.stop.signal.aborted) throw new APIError(409, 'agent_call_authority_paused', '来源暂时不能核对联邦工具权限');
    const job = this.#assertJob(jobId, phase);
    return { job, request: this.permissions.getRequest(job.requestKey) };
  }

  async #callMCP(jobId, name, args, callId, signal) {
    const { job } = this.authorizeMCP(jobId, 'tool');
    const mcp = this.options.mcpAccess;
    if (!mcp || !job.federatedMCP?.length) throw new APIError(403, 'mcp_access_changed', '本次联邦调用没有外部工具范围');
    const context = { threadId: job.threadId, runId: job.runId, federatedCallId: job.id, signal };
    if (name !== 'mcp_search') return mcp.request(context, args, callId);
    const result = await mcp.search(context, args);
    signal.throwIfAborted();
    const current = this.#assertJob(jobId, 'tool');
    if (!current.mcpCatalogRead && (result.tools.length || result.unavailable.length)) this.store.put(jobs, { ...current, mcpCatalogRead: true });
    return result;
  }

  #beforeDispatch(job) {
    this.store.transaction(() => {
      this.#assertJob(job.id, 'dispatch');
      this.store.assertExecutorReady(job.binding.execution?.agentId || this.#contact(job.binding.contactId).binding.localAgentId);
      if (this.store.get(attempts, job.id)) throw new APIError(409, 'agent_call_already_dispatched', '原调用已记录派发尝试，需核查原运行');
      this.store.put(attempts, { id: job.id, threadId: job.threadId, runId: job.runId, attemptedAt: now() });
    });
  }

  #proposeWorkspaceEdit(jobId, args) {
    return this.store.transaction(() => this.workspaceEdits.propose(this.#assertJob(jobId, 'tool'), args));
  }

  #receipt(record, retryId, createdAt = (this.options.clock ?? Date.now)()) {
    const original = receiptKey(record.id, record.version);
    const key = retryId ? digest(JSON.stringify([original, retryId])) : original;
    if (!this.store.get(receipts, key)) this.store.put(receipts, { id: key, requestKey: record.id, state: record.state, version: record.version,
      ...(record.reason ? { reason: record.reason } : {}),
      createdAt, delivery: 'queued' });
  }

  receive(identity, input, { eventRoomId, eventTimestamp, recipientDevice, transportId, verifiedChannelGeneration } = {}) {
    if (this.suspended || this.stop.signal.aborted || !eventRoomId || input?.channelRoomId !== eventRoomId) throw accessChanged();
    const record = this.store.transaction(() => {
      const requestKey = digest(JSON.stringify([identity?.mxid, input?.requestId]));
      const origin = this.store.get(requestOrigins, requestKey);
      if (origin && !isDeepStrictEqual(origin.recipientDevice, recipientDevice)) throw accessChanged();
      const previous = origin && this.store.get(requests, requestKey);
      if (previous && verifiedChannelGeneration !== previous.scope.channelGeneration) throw accessChanged();
      const received = this.permissions.receive(identity, input, { eventTimestamp, replayVerified: Boolean(previous && recipientDevice) });
      if (recipientDevice && (!origin || origin.transportId !== transportId)) {
        this.store.put(requestOrigins, { id: received.id, recipientDevice, transportId });
      }
      this.#receipt(received);
      if (origin && transportId && origin.transportId !== transportId) this.#receipt(received, transportId);
      return received;
    });
    this.#queueIfAllowed(record);
    this.kick();
    return record;
  }

  decide(requestKey, { ownerMxid, ...decision }) {
    if (this.suspended || this.stop.signal.aborted || this.permissions.getRequest(requestKey).scope.ownerMxid !== ownerMxid) throw accessChanged();
    const current = this.store.transaction(() => {
      const record = this.permissions.reconcileAccess(requestKey);
      if (record.reason === 'scope-changed') this.#receipt(record);
      return record;
    });
    if (current.reason === 'scope-changed') {
      this.kick();
      throw accessChanged();
    }
    const record = this.store.transaction(() => {
      const chosen = this.permissions.decide(requestKey, decision);
      this.#receipt(chosen);
      return chosen;
    });
    this.#queueIfAllowed(record);
    this.kick();
    return record;
  }

  revoke(grantId, { ownerMxid, version }) {
    if (this.suspended || this.stop.signal.aborted || this.permissions.getGrant(grantId).scope.ownerMxid !== ownerMxid) throw accessChanged();
    const grant = this.permissions.revoke(grantId, { version });
    if (this.options.mcpAccess) {
      for (const job of this.store.list(jobs)) {
        if (job.federatedMCP?.length && this.store.get('agent_call_run', job.id)?.grantId === grantId) this.options.mcpAccess.cancelChildren(job.threadId, job.runId);
      }
    }
    this.authorityChanged();
    return grant;
  }

  async reconcile(requestKey, { ownerMxid, version }) {
    const check = () => {
      const record = this.permissions.getRequest(requestKey);
      if (this.suspended || this.stop.signal.aborted || record.scope.ownerMxid !== ownerMxid) throw accessChanged();
      if (version !== record.version) throw versionConflict();
      if (!['unknown', 'revoked'].includes(record.state) || !record.runId) throw stopUnconfirmed();
      return record;
    };
    const record = check();
    const job = this.store.require(jobs, record.runId);
    const attempt = this.store.get(attempts, job.id);
    if (!attempt || job.requestKey !== requestKey || attempt.threadId !== job.threadId || attempt.runId !== job.runId) throw stopUnconfirmed();
    const stopped = originalProcessAbsent(attempt.processId) || (this.options.inspectAttempt
      && await this.options.inspectAttempt(structuredClone(attempt)) === 'stopped');
    if (!stopped) throw stopUnconfirmed();
    this.store.transaction(() => {
      check();
      if (!isDeepStrictEqual(attempt, this.store.get(attempts, job.id))) throw stopUnconfirmed();
      this.store.updateThread(job.threadId, thread => {
        const run = thread.runs.find(item => item.id === job.runId && item.federatedCallId === job.id);
        if (!run || run.status !== 'unknown') throw stopUnconfirmed();
        run.status = 'failed'; run.stopUnconfirmed = false; run.requiresReconciliation = false; run.executionUnverified = true;
        run.error = '已核对原进程停止，原调用没有可验证的结果。'; run.finishedAt = now();
        this.store.event(thread, 'failed', run.error, { runId: run.id });
        this.store.put(attempts, { ...attempt, stoppedAt: now(), reconciledWithoutResult: true });
      });
      this.observe(job.threadId, job.runId);
    });
    this.authorityChanged();
    return this.permissions.getRequest(requestKey);
  }

  #queueIfAllowed(record) {
    if (record.state !== 'allowed') return;
    try {
      const result = this.permissions.begin(record.id, ({ request, run }) => this.#enqueue(request, run));
      this.#receipt(result.request);
      if (result.claimed) this.worker.kick();
    } catch (error) {
      if (!deferred.has(error.code)) throw error;
    }
  }

  #sources(request, access) {
    const sources = request.inputRefs.map(ref => {
      const resolved = access.inputMessages?.find(item => item.roomId === ref.roomId && item.eventId === ref.eventId);
      if (typeof resolved?.text !== 'string' || Buffer.byteLength(resolved.text) > 12_000) throw accessChanged();
      return { ...ref, text: resolved.text };
    });
    if (sources.reduce((bytes, source) => bytes + Buffer.byteLength(source.text), 0) > 60_000) throw accessChanged();
    return sources;
  }

  #enqueue(record, claim) {
    const { scope, request } = record;
    const access = this.#access({ caller: record.caller, request, scope, phase: 'begin' });
    if (!access) throw accessChanged();
    const binding = this.#binding(record, access);
    const backend = binding.execution?.agentId || this.#contact(binding.contactId).binding.localAgentId;
    const sources = this.#sources(request, access);
    const federatedMCP = this.options.mcpAccess?.federatedConnections(binding.contactId) ?? [];
    const scopeId = threadScope(record, claim);
    const threadId = `thr_federated_${scopeId}`;
    const thread = this.store.get('thread', threadId) || { id: threadId, purpose: 'device_request', kind: 'direct',
      federatedAgentScope: scopeId, title: '联邦 Agent 调用', createdAt: now(), version: 1, memberIds: [], members: [],
      messages: [], runs: [], artifacts: [], decisions: [], events: [], memoryIds: [] };
    if (thread.federatedAgentScope !== scopeId || thread.purpose !== 'device_request') throw accessChanged();
    const run = this.store.appendRun(thread, { text: request.purpose, mode: 'codex', contactId: binding.contactId,
      localAgentId: backend, executionSnapshot: binding.execution, memoryIds: [], resourceLinksSnapshot: [] });
    run.federatedCallId = claim.id;
    this.store.put('thread', thread);
    this.store.put(jobs, { id: claim.id, requestKey: record.id, threadId, runId: run.id, binding, sources,
      ...(federatedMCP.length ? { federatedMCP } : {}),
      ...(claim.workspaceFiles?.length ? { workspaceFiles: claim.workspaceFiles, grantId: claim.grantId } : {}),
      ...(access.sharedIdentity?.length ? { sharedIdentity: access.sharedIdentity } : {}),
      agentName: typeof access.publicName === 'string' && access.publicName.trim() ? access.publicName.trim().slice(0, 80) : 'AgentRoom Agent' });
    this.#receipt(record);
  }

  activityReplies(requests) {
    const keys = new Set(requests.filter(record => record.request.ownerReadable).map(record => record.id));
    return new Map(this.store.list(receipts).flatMap(row => keys.has(row.requestKey) && row.delivery === 'sent' && row.sharedResult
      ? [[row.requestKey, row.sharedResult]] : []));
  }

  #history(thread, run, job) {
    const runIndex = thread.runs.findIndex(item => item.id === run.id);
    const history = [];
    for (const previous of thread.runs.slice(0, runIndex).slice(-16)) {
      const prior = this.store.get(jobs, previous.federatedCallId);
      if (!prior || prior.threadId !== job.threadId || previous.status !== 'completed') continue;
      const record = this.permissions.getRequest(prior.requestKey);
      if (record.state !== 'succeeded' || this.store.get(receipts, receiptKey(record.id, record.version))?.delivery !== 'sent') continue;
      const request = thread.messages.find(message => message.id === previous.messageId && message.role === 'user');
      const result = thread.messages.find(message => message.runId === previous.id && message.role === 'assistant');
      if (request && result) history.push({ role: 'user', text: request.text.slice(0, 2000) }, { role: 'assistant', text: result.text.slice(0, 3000) });
    }
    return history;
  }

  async execute(thread, run, signal) {
    const job = this.#assertJob(run.federatedCallId, 'dispatch');
    const backend = job.binding.execution?.agentId || this.#contact(job.binding.contactId).binding.localAgentId;
    if (job.threadId !== thread.id || job.runId !== run.id || run.localAgentId !== backend) throw accessChanged();
    const request = this.permissions.getRequest(job.requestKey);
    if (thread.federatedAgentScope !== threadScope(request, job)) throw accessChanged();
    if (this.executor) {
      const identity = await this.#bindingProof(job);
      if (identity !== job.binding.fingerprint) throw accessChanged();
    }
    signal.throwIfAborted();
    const context = { agentName: job.agentName, title: 'AgentRoom private conversation', task: request.request.purpose,
      messages: this.#history(thread, run, job), sources: job.sources,
      ...(job.federatedMCP?.length ? { externalToolsAvailable: true } : {}),
      ...(job.workspaceFiles?.length ? { workspaceFiles: job.workspaceFiles.map(({ path, revision, size }) => ({ path, revision, size })) } : {}),
      ...(job.sharedIdentity?.length ? { identityFiles: job.sharedIdentity.map(({ path, revision, text }) => ({ path, revision, text })) } : {}) };
    const beforeTool = () => this.#assertJob(job.id, 'tool');
    let output;
    try {
      if (this.executor) output = await this.executor.execute(context, signal, { id: job.id, roomId: job.id, backend, executionSnapshot: job.binding.execution,
        bindingFingerprint: job.binding.fingerprint });
      else {
        this.#beforeDispatch(job);
        output = await this.options.execute({ context, signal, beforeTool, readWorkspaceFile: args => this.#readWorkspaceFile(job.id, args),
          scopedMCP: (name, args, callId) => this.#callMCP(job.id, name, args, callId, signal),
          ...(this.workspaceEdits ? { proposeWorkspaceEdit: args => this.#proposeWorkspaceEdit(job.id, args) } : {}) });
      }
    } catch (error) {
      if (!unconfirmed.has(error.code) || !this.store.get(attempts, job.id)) throw error;
      const interrupted = new APIError(503, 'codex_interrupted', '原调用执行结果尚未确认，已保留原运行。');
      interrupted.stopUnconfirmed = error.code === 'stop_unconfirmed';
      throw interrupted;
    }
    signal.throwIfAborted();
    try { this.#assertJob(job.id, 'publish'); }
    catch (error) {
      // Keep completed group work at the source during a membership refresh. The outbox still requires a current proof.
      if (!error.holdGroupResult) throw error;
    }
    if (this.workspaceEdits?.hasDraft(job)) return '已提交工作区修改草稿，等待所有者审阅。';
    if (this.options.mcpAccess?.hasFederatedRequest(job.id)) return '已向所有者申请外部工具操作，等待审批。';
    if (this.store.require(jobs, job.id).mcpCatalogRead) return '已核对来源设备的外部工具。需要执行时，可以提出具体操作。';
    const body = typeof output?.markdown === 'string' && output.markdown.trim();
    if (!body || Buffer.byteLength(body) > 64_000) throw new APIError(502, 'agent_call_result_invalid', '联邦助手未返回有效的文本结果');
    return this.store.vault.redactString(body);
  }

  observe(threadId, runId) {
    const run = this.store.get('thread', threadId)?.runs.find(item => item.id === runId);
    const job = run?.federatedCallId && this.store.get(jobs, run.federatedCallId);
    if (!job || job.threadId !== threadId || job.runId !== runId || !terminal.includes(run.status) || job.observedState === run.status) return;
    this.store.transaction(() => {
      const record = this.permissions.finish(job.requestKey, { runId: job.id, undispatched: !this.store.get(attempts, job.id),
        state: run.status === 'completed' ? 'succeeded' : run.status === 'unknown' ? 'unknown' : 'failed' });
      this.#receipt(record);
      this.store.put(jobs, { ...job, observedState: run.status });
    });
    if (run.status !== 'completed' && job.federatedMCP?.length) this.options.mcpAccess?.cancelChildren(threadId, runId);
    this.kick();
  }

  authorityChanged() {
    if (this.stop.signal.aborted || this.suspended) return;
    const time = (this.options.clock ?? Date.now)();
    for (const stored of this.store.list(requests)) {
      if (stored.state === 'expired') {
        // A status read can persist expiration before the next reconciliation.
        const expiredAt = Date.parse(stored.updatedAt);
        if (time - expiredAt <= receiptLifetime) this.#receipt(stored, undefined, expiredAt);
      }
      if (!stored.grantId && !['pending', 'allowed', 'running', 'unknown'].includes(stored.state)) continue;
      this.store.transaction(() => {
        const current = this.permissions.reconcileAccess(stored.id);
        if (current.version !== stored.version) this.#receipt(current);
      });
    }
    const sending = this.sendingResult;
    if (sending) {
      try { this.#assertJob(sending.runId, 'publish'); }
      catch (error) {
        sending.controller.abort();
        if (!(error instanceof APIError)) throw error;
      }
    }
    for (const job of this.store.list(jobs)) {
      if (job.observedState && job.observedState !== 'unknown') continue;
      const run = this.store.get('thread', job.threadId)?.runs.find(item => item.id === job.runId);
      if (terminal.includes(run?.status)) {
        this.observe(job.threadId, job.runId);
      } else if (run) {
        try { this.#assertJob(job.id, 'dispatch'); }
        catch (error) {
          if (!(error instanceof APIError)) throw error;
          if (error.code === 'agent_call_authority_paused' && (run.status === 'queued' ||
              (error.holdGroupResult && this.store.get(attempts, job.id)))) continue;
          if (run.status === 'queued') {
            this.store.updateThread(job.threadId, thread => {
              const selected = thread.runs.find(item => item.id === job.runId);
              selected.status = 'cancelled'; selected.finishedAt = now();
            });
            this.observe(job.threadId, job.runId);
          } else this.worker.cancel(job.threadId, job.runId);
        }
      }
    }
    for (const stored of this.store.list(requests)) {
      if (!['pending', 'allowed', 'running', 'unknown'].includes(stored.state)) continue;
      const record = this.permissions.getRequest(stored.id);
      this.#receipt(record);
      this.#queueIfAllowed(record);
    }
    this.worker.kick();
    this.kick();
  }

  canDispatch(thread, run) {
    if (this.stop.signal.aborted || this.suspended) return false;
    const job = this.store.get(jobs, run.federatedCallId);
    if (!job || job.threadId !== thread.id || job.runId !== run.id) return true; // Fail closed at execute, without stalling other jobs.
    try { this.#assertJob(job.id, 'dispatch'); }
    catch (error) { if (error?.code === 'agent_call_authority_paused') return false; }
    return true;
  }

  start() {
    this.authorityChanged();
    this.timer = setInterval(() => {
      try { this.authorityChanged(); }
      catch { this.options.onChange?.({ kind: 'federated_agent_reconciliation' }); }
    }, 2000);
    this.timer.unref();
  }

  kick() { if (!this.stop.signal.aborted) void this.flush().catch(() => {}); }

  flush() {
    this.outboxDirty = true;
    if (this.flushing) return this.flushing;
    this.flushing = Promise.resolve().then(async () => {
      do {
        this.outboxDirty = false;
        await this.#publishQueued();
      } while (this.outboxDirty && !this.stop.signal.aborted);
    }).finally(() => {
      this.flushing = null;
      if (this.outboxDirty) this.kick();
    });
    return this.flushing;
  }

  async #publishQueued() {
    if (typeof this.options.publish !== 'function' || this.suspended) return;
    const failed = new Set();
    for (const row of this.store.list(receipts).reverse()) {
      if (this.stop.signal.aborted) return;
      if (row.delivery !== 'queued' || failed.has(row.requestKey)) continue;
      const record = this.permissions.getRequest(row.requestKey);
      const createdAt = row.createdAt ?? Date.parse(record.updatedAt);
      if ((this.options.clock ?? Date.now)() - createdAt > receiptLifetime) {
        this.store.put(receipts, { ...row, delivery: 'expired' });
        continue;
      }
      const { scope, request } = record;
      const event = { version: 1, requestId: request.requestId, publicationId: request.publicationId,
        requestVersion: row.version * 2 + (row.bodySuppressed ? 1 : 0), state: row.state, ...(row.reason ? { reason: row.reason } : {}) };
      if (row.state === 'succeeded') {
        try {
          const job = this.#assertJob(record.runId, 'publish');
          const original = this.store.require('thread', job.threadId).messages
            .find(message => message.runId === job.runId && message.role === 'assistant')?.text;
          event.result = federatedAgentResult(original);
          if (!event.result) throw accessChanged();
        } catch (error) {
          if (error?.code === 'agent_call_authority_paused') { failed.add(row.requestKey); continue; }
          if (!(error instanceof APIError)) throw error;
          // A previous delivery may have committed with its ack lost. Use a
          // new id and higher wire version for the body-free terminal update.
          const state = error.code === 'agent_call_expired' ? 'expired' : error.code === 'agent_call_revoked' ? 'revoked' : 'failed';
          const reason = state === 'revoked' ? this.permissions.getGrant(record.grantId).revocationReason : undefined;
          this.store.transaction(() => {
            this.store.put(receipts, { ...row, delivery: 'suppressed' });
            this.store.put(receipts, { ...row, id: digest(`${row.id}:suppressed`), state, ...(reason ? { reason } : {}), delivery: 'queued', bodySuppressed: true });
          });
          this.outboxDirty = true;
          continue;
        }
      }
      const sending = event.result ? { runId: record.runId, controller: new AbortController() } : null;
      try {
        this.sendingResult = sending;
        const expiration = sending ? Date.parse(this.permissions.getGrant(record.grantId).expiresAt) : NaN;
        const remaining = expiration - (this.options.clock ?? Date.now)();
        const guard = Number.isFinite(remaining) && remaining < 30_000 ? AbortSignal.timeout(Math.max(1, remaining)) : undefined;
        const signal = sending ? AbortSignal.any([this.stop.signal, sending.controller.signal, ...(guard ? [guard] : [])]) : this.stop.signal;
        const recipientDevice = this.store.get(requestOrigins, record.id)?.recipientDevice;
        await this.options.publish({ transactionId: row.id, channelRoomId: scope.channelRoomId, recipientMxid: scope.callerMxid,
          recipientIdentityKey: scope.callerIdentityKey, ownerMxid: scope.ownerMxid, roomId: scope.roomId,
          channelGeneration: scope.channelGeneration, membershipGeneration: scope.membershipGeneration,
          publicationVersion: scope.publicationVersion, createdAt, recipientDevice, event, signal });
        signal.throwIfAborted();
        const sharedResult = request.ownerReadable && event.result;
        this.store.put(receipts, { ...row, delivery: 'sent', ...(sharedResult ? { sharedResult } : {}) });
        if (sharedResult) this.options.onChange?.({ kind: 'federated_agent_activity' });
      } catch { failed.add(row.requestKey); }
      finally { this.sendingResult = null; }
    }
  }

  async close() {
    clearInterval(this.timer);
    this.stop.abort();
    await this.flushing?.catch(() => {});
    await this.executor?.close();
  }
}
