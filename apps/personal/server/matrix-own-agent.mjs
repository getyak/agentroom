import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveExecution } from './agent-profiles.mjs';
import { codexAuthSource, codexConversationTransport, guestCodexSession } from './codex-isolation.mjs';
import { executeLocalAgent } from './local-agents.mjs';
import { conversationPrompt } from './runtime.mjs';
import { APIError, digest, id, matrixOwnAgentPurpose, now } from './store.mjs';

const jobs = 'matrix_dm_agent_job';
const runtimes = ['codex', 'claude', 'pi'];
const runtimeLabels = { codex: 'Codex', claude: 'Claude Code', pi: 'Pi' };
const active = ['queued', 'running', 'verifying'];
const failed = ['blocked', 'failed', 'unknown'];
const invalid = () => new APIError(400, 'matrix_dm_agent_invalid', '原私聊或 Agent 消息格式无效');
const unavailable = () => new APIError(409, 'matrix_dm_agent_unavailable', '这位本机 Agent 当前无法回应私聊');
const scopeChanged = () => new APIError(403, 'matrix_dm_agent_scope_changed', '原私聊、账号或设备已变化');
const conflict = () => new APIError(409, 'idempotency_conflict', '同一发送标识对应的私聊、Agent 或文本已变化');
const token = value => typeof value === 'string' && /^[^\s\u0000-\u001f\u007f]{1,512}$/u.test(value);
const mxid = value => token(value) && /^@[^:]+:.+$/u.test(value);
const scopeHash = scope => digest(JSON.stringify([scope.roomId, scope.ownerMxid, scope.peerMxid, scope.deviceId, scope.membership]));
const requestKey = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(value)) throw invalid();
  return digest(value);
};
const inputLimit = 8000;
const replyLimit = 12000;
const projectionLimit = 50;
const recoverForMs = 86_400_000;
const receiptBinding = job => ['matrix-dm-agent-context', job.id, job.binding, job.fingerprint];

function matrixName(input, runtime) {
  const name = typeof input === 'string' ? input.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, 80).toWellFormed() : '';
  return name && !/^@[^:\s]+:/u.test(name) ? name : runtimeLabels[runtime];
}

function readScope(value) {
  const { roomId, ownerMxid, peerMxid, deviceId, membership } = value || {};
  if (!token(roomId) || !roomId.startsWith('!') || roomId.length < 2 || !mxid(ownerMxid) || !mxid(peerMxid) ||
      peerMxid === ownerMxid || !token(deviceId) || !token(membership)) throw invalid();
  return { roomId, ownerMxid, peerMxid, deviceId, membership };
}

function readReceipt(receipt, runtime) {
  const { eventId, ownerName, peerName, history } = receipt || {};
  const validEventId = value => token(value) && value.startsWith('$') && value.length > 1;
  const validName = value => typeof value === 'string' && value.trim() && value.length <= 80;
  if (!validEventId(eventId) || !validName(ownerName) || !validName(peerName) ||
      !Array.isArray(history) || history.length > 40) throw invalid();
  const seen = new Set([eventId]);
  let bytes = 0;
  const messages = history.map(entry => {
    const { id, speaker, text, agentName } = entry || {};
    if (!validEventId(id) || seen.has(id) || (speaker !== 'owner' && speaker !== 'peer') ||
        typeof text !== 'string' || !text.trim() || text.length > 24_000 ||
        (agentName !== undefined && !validName(agentName))) throw invalid();
    seen.add(id);
    const message = { id, speaker, text, ...(agentName ? { agentName } : {}) };
    bytes += Buffer.byteLength(JSON.stringify(message));
    if (bytes > 24_000) throw invalid();
    return message;
  });
  return { eventId, ownerName: matrixName(ownerName, runtime), peerName: matrixName(peerName, runtime), history: messages };
}

function matrixConversation(thread, run, job, receipt) {
  const owner = { id: 'self', name: receipt?.ownerName || '我', kind: 'human' };
  const peer = { id: 'peer', name: receipt?.peerName || '好友', kind: 'human' };
  const participants = new Map([[owner.id, owner], [peer.id, peer]]);
  const messages = (receipt?.history || []).map(({ id, speaker, text, agentName }) => {
    const human = speaker === 'owner' ? owner : peer;
    if (!agentName) return { id, contactId: human.id, role: 'user', text };
    const contactId = `${human.id}:agent:${agentName}`;
    participants.set(contactId, { id: contactId, kind: 'agent', name: agentName, ownerId: human.id });
    return { id, contactId, role: 'assistant', text };
  });
  const messageId = receipt?.eventId || run.messageId;
  messages.push({ id: messageId, contactId: owner.id, role: 'user', text: job.text });
  return {
    thread: { ...thread, kind: 'direct', title: peer.name, messages },
    run: { ...run, messageId, contactId: undefined, memoryIds: [],
      contactSnapshot: { id: job.agentId, name: job.name, kind: 'agent', instructions: job.instructions },
      participantSnapshot: [...participants.values()] },
  };
}

function trimReply(text) {
  if (Buffer.byteLength(text) <= replyLimit) return text;
  const bytes = Buffer.from(text);
  let end = replyLimit;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8').trimEnd();
}

/** Native main alone verifies live encrypted Matrix membership and acknowledges the human send. */
export class MatrixOwnAgentRuns {
  constructor(store, worker, { isSuspended, deps, execute = executeLocalAgent }) {
    this.store = store;
    this.worker = worker;
    this.isSuspended = isSuspended;
    this.deps = { home: homedir(), env: process.env, ...deps };
    this.executeLocal = execute;
    for (const job of this.store.list(jobs)) {
      if (!job.sealedReceipt) continue;
      const run = this.store.get('thread', job.threadId)?.runs.find(item => item.id === job.runId);
      if (!active.includes(run?.status)) this.discardContext(job.id);
    }
  }

  command(command) {
    this.assertWorkspace();
    this.store.reconcileMatrixOwnAgentStops();
    if (command.action === 'matrix-dm-replies') return this.replies(command);
    const scope = readScope(command.scope);
    const key = requestKey(command.requestId);
    if (command.action === 'matrix-dm-prepare') return this.prepare(command, scope, key);
    if (command.action === 'matrix-dm-dispatch') return this.dispatch(scope, key, command.receipt);
    if (command.action === 'matrix-dm-finish') return this.finish(scope, key);
    throw invalid();
  }

  assertWorkspace() {
    if (this.isSuspended()) throw new APIError(409, 'workspace_switching', '工作区正在切换，没有接受新的操作');
  }

  localContact(agentId, expected) {
    const contact = this.store.get('contact', agentId);
    const runtime = contact?.binding?.localAgentId;
    const base = this.store.get('contact', `agent_${runtime}`);
    const profile = base?.profile;
    if (contact?.kind !== 'agent' || contact.added === false || contact.systemRole || contact.externalGuest || contact.groupLegacy ||
        contact.binding?.type !== 'local' || !runtimes.includes(runtime) || base?.availability !== 'ready' ||
        profile?.agentId !== runtime || profile.runtime && profile.runtime.protocol !== 'cli' ||
        (expected && (runtime !== expected.runtime || (contact.addedAt || null) !== expected.addedAt))) throw unavailable();
    return { contact, runtime, profile };
  }

  async prepare({ requestId, agentId, text, includeHistory = false }, scope, key) {
    if (typeof includeHistory !== 'boolean' || !token(agentId) || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > inputLimit ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw invalid();
    const binding = scopeHash(scope);
    const fingerprint = digest(JSON.stringify(includeHistory ? [binding, agentId, text, true] : [binding, agentId, text]));
    const previous = () => {
      const existing = this.store.get(jobs, key);
      if (existing && existing.fingerprint !== fingerprint) throw conflict();
      return existing;
    };
    const replay = previous();
    if (replay) return { humanText: `@${replay.name} ${text}` };
    const { contact, runtime, profile } = this.localContact(agentId);
    let execution;
    try { execution = resolveExecution(profile, contact.configuration || {}); }
    catch { throw unavailable(); }
    if (runtime === 'codex' && this.executeLocal === executeLocalAgent) {
      if (execution.provider !== 'openai' || profile.guestCompatible === false) throw unavailable();
      try {
        const [transport] = await Promise.all([codexConversationTransport(this.deps), codexAuthSource(this.deps)]);
        if (!transport) throw unavailable();
      } catch { throw unavailable(); }
    }
    this.assertWorkspace();
    this.localContact(agentId, { runtime, addedAt: contact.addedAt || null });
    try { this.store.assertExecutorReady(runtime); }
    catch { throw unavailable(); }
    const name = matrixName(this.store.vault.redactString(contact.name || ''), runtime);
    const record = this.store.transaction(() => previous() || this.store.put(jobs, { id: key, binding, fingerprint, scope, requestId,
      agentId, runtime, name, includeHistory, humanTextHash: digest(`@${name} ${text}`), preparedAt: Date.now(),
      instructions: contact.instructions || '', addedAt: contact.addedAt || null, execution, text, state: 'prepared' }));
    // Use the exact human message from this send, even when the local vault redact rules match part of it.
    return { humanText: `@${record.name} ${text}` };
  }

  scopedJob(scope, key) {
    const job = this.store.get(jobs, key);
    if (!job || job.binding !== scopeHash(scope)) throw scopeChanged();
    return job;
  }

  discardContext(key) {
    const job = this.store.get(jobs, key);
    if (job?.sealedReceipt) {
      const { sealedReceipt: _receipt, ...retained } = job;
      this.store.put(jobs, retained);
    }
  }

  dispatch(scope, key, receipt) {
    this.store.transaction(() => {
      const job = this.scopedJob(scope, key);
      if (job.state !== 'prepared') return;
      const conversation = readReceipt(receipt, job.runtime);
      const sealedReceipt = job.includeHistory ? this.store.vault.sealLocalRecord(conversation, receiptBinding(job)) : undefined;
      const thread = { id: id('thr'), purpose: matrixOwnAgentPurpose, matrixOwnAgentJobId: key,
        title: 'Matrix 私聊 Agent', createdAt: now(), updatedAt: now(), messages: [], runs: [], artifacts: [], decisions: [], events: [] };
      const run = this.store.appendRun(thread, { text: job.text, localAgentId: job.runtime, contactId: job.agentId, executionSnapshot: job.execution });
      this.store.put('thread', thread);
      this.store.put(jobs, { ...job, sealedReceipt, state: 'dispatched', threadId: thread.id, runId: run.id });
    });
    this.worker.kick();
    return { accepted: true };
  }

  replies({ ownerMxid, deviceId }) {
    if (!mxid(ownerMxid) || !token(deviceId)) throw invalid();
    let pending = false;
    const replies = [], prepared = [], failures = [];
    const cutoff = Date.now() - recoverForMs;
    for (const job of this.store.list(jobs).reverse()) {
      if (job.scope?.ownerMxid !== ownerMxid || job.scope.deviceId !== deviceId) continue;
      const { scope, requestId, name, runtime } = job;
      if (job.state === 'prepared' && job.preparedAt >= cutoff) prepared.push({ scope, requestId, humanTextHash: job.humanTextHash });
      if (job.state !== 'dispatched') continue;
      const thread = this.store.get('thread', job.threadId);
      const run = thread?.runs.find(item => item.id === job.runId);
      if (active.includes(run?.status)) pending = true;
      if (failed.includes(run?.status) && Date.parse(run.finishedAt) >= cutoff) failures.push({ scope, requestId, name });
      if (run?.status !== 'completed') continue;
      const text = thread.messages.find(message => message.role === 'assistant' && message.runId === job.runId)?.text;
      if (text) { pending = true; if (replies.length < projectionLimit) replies.push({ scope, requestId, name, runtime, text }); }
    }
    return { pending, replies, prepared: prepared.slice(-projectionLimit), failures: failures.slice(-projectionLimit) };
  }

  finish(scope, key) {
    const job = this.store.transaction(() => {
      const current = this.scopedJob(scope, key);
      if (current.state === 'finished') return null;
      const { id, binding, fingerprint, name } = current;
      this.store.put(jobs, { id, binding, fingerprint, name, state: 'finished' });
      const run = current.threadId && this.store.get('thread', current.threadId)?.runs.find(item => item.id === current.runId);
      if (run?.status === 'queued') this.store.updateThread(current.threadId, thread => {
        const selected = thread.runs.find(item => item.id === current.runId);
        selected.status = 'cancelled'; selected.finishedAt = now();
      });
      return current;
    });
    if (job?.threadId) this.worker.cancel(job.threadId, job.runId);
    return { accepted: true };
  }

  async execute(thread, run, signal) {
    const job = this.store.get(jobs, thread.matrixOwnAgentJobId);
    const assertActive = () => {
      signal.throwIfAborted();
      const current = job && this.store.get(jobs, job.id);
      if (current?.state !== 'dispatched' || current.threadId !== thread.id || current.runId !== run.id) throw scopeChanged();
      this.localContact(job.agentId, job);
      this.store.assertExecutorReady(job.runtime);
    };
    assertActive();
    const root = join(this.store.dataDir, 'workspaces');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const workspace = await mkdtemp(join(root, 'matrix-dm-'));
    let stopUnconfirmed = false;
    try {
      const isolateCodex = job.runtime === 'codex';
      let isolated;
      if (isolateCodex && this.executeLocal === executeLocalAgent) {
        if (!await codexConversationTransport(this.deps)) throw unavailable();
        isolated = await guestCodexSession(workspace, this.deps);
      }
      assertActive();
      const receipt = job.sealedReceipt && this.store.vault.openLocalRecord(job.sealedReceipt, receiptBinding(job));
      const input = matrixConversation(thread, run, job, receipt);
      const prompt = this.store.vault.redactString(conversationPrompt(this.store, input.thread, input.run));
      const result = await this.executeLocal({ id: job.runtime, prompt, workspace, signal, executionSnapshot: run.executionSnapshot,
        deviceAccess: 'chat', isolateUserContext: isolateCodex, beforeDispatch: assertActive,
        onProcess: ({ pid }) => {
          // The CLI adapter calls this synchronously, before it writes the prompt to stdin.
          if (!Number.isSafeInteger(pid) || pid < 2) throw unavailable();
          this.store.updateThread(thread.id, item => {
            item.runs.find(entry => entry.id === run.id).matrixOwnAgentPid = pid;
          });
        },
        deps: { ...(isolated?.deps || this.deps), executionTimeoutMs: 90_000, maxOutputBytes: 128_000 } });
      assertActive();
      const body = typeof result?.markdown === 'string' ? trimReply(this.store.vault.redactString(result.markdown).trim()) : '';
      if (!body) throw unavailable();
      return body;
    } catch (error) {
      stopUnconfirmed = error.code === 'stop_unconfirmed' || error.stopUnconfirmed === true;
      throw error;
    } finally { if (!stopUnconfirmed) await rm(workspace, { recursive: true, force: true }); }
  }
}
