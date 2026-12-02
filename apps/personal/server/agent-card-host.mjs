import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { agentBindingIdentity } from './agent-binding-identity.mjs';
import { avatarChoices, normalizeAgentAvatar } from './agent-avatar.mjs';
import { codexAuthSource } from './codex-isolation.mjs';
import { executeLocalAgent } from './local-agents.mjs';
import { piGuestBindings } from './pi-isolation.mjs';
import { createPlayExecutor } from './play-executor.mjs';
import { APIError, digest } from './store.mjs';

const publishers = 'agent_card_publisher';
const bindings = 'agent_card_binding';
const receipts = 'agent_card_job_receipt';
const fences = 'agent_card_execution_fence';
const jobPattern = /^[A-Za-z0-9_-]{20,100}$/;
const unavailable = () => new APIError(409, 'agent_card_source_unavailable', '请在本机检查 Codex 或 Pi 的模型与登录状态。更换运行配置后请重新生成名片链接。');
const revoked = () => new APIError(403, 'agent_card_access_changed', '这段共享对话的授权状态已经变化。');
const sessionChanged = () => new APIError(409, 'agent_card_session_changed', '来源设备的登录状态已经变化。');
const terminal = error => [403, 404, 410].includes(error?.status);
const bindingKey = (owner, clientId) => digest(JSON.stringify([owner, clientId]));

function processAbsent(pid) {
  if (!Number.isInteger(pid) || pid < 2) return false;
  return (process.platform === 'win32' ? [pid] : [pid, -pid]).every(target => {
    try { process.kill(target, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  });
}

export class AgentCardHost {
  constructor(store, friends, messenger, { deps, executor, resolveBinding, notify, runAgent = executeLocalAgent } = {}) {
    this.store = store;
    this.friends = friends;
    this.notify = notify;
    this.resolveBinding = resolveBinding || (async localAgentId => {
      const contact = store.get('contact', localAgentId);
      const backend = contact?.binding?.localAgentId;
      if (contact?.kind !== 'agent' || contact.discovered && contact.added === false ||
        contact.systemRole || contact.externalGuest || contact.groupLegacy ||
        contact.binding?.type !== 'local' || !['codex', 'pi'].includes(backend)) throw unavailable();
      const current = messenger.publicContact(contact);
      const execution = current.execution;
      if (current.availability !== 'ready' || current.profile?.guestCompatible === false ||
        execution?.agentId !== backend || !execution.provider || !execution.model || execution.runtime?.protocol === 'acp' ||
        backend === 'codex' && execution.provider !== 'openai') throw unavailable();
      if (backend === 'codex') await codexAuthSource(deps);
      const fingerprint = backend === 'codex' ? await agentBindingIdentity(backend, deps)
        : (await piGuestBindings(deps)).get(execution.provider);
      if (!fingerprint) throw unavailable();
      return { backend, execution, fingerprint };
    });
    this.stop = new AbortController();
    this.pending = new Set();
    for (const row of store.list(receipts).filter(row => row.state === 'running')) {
      this.fence(row);
      store.put(receipts, { ...row, state: 'finished', failed: true });
    }
    this.executor = executor || createPlayExecutor(store, {
      deps, folder: 'agent-card-work', directoryPattern: jobPattern,
      protectedDirectories: new Set(store.list(fences).map(row => row.id)),
      authorize: job => {
        if (job.id !== this.activeRun?.id || !this.activeRun.authorized()) throw revoked();
      },
      authorizeContextRead: job => {
        const active = this.activeRun;
        if (active?.id !== job.id) throw revoked();
        return active.revalidate();
      },
      execute: params => {
        const active = this.activeRun;
        if (active?.id !== basename(params.workspace)) throw revoked();
        return runAgent({ ...params, beforeDispatch: active.beforeDispatch,
          onProcess: ({ pid }) => this.store.put(receipts, { ...this.store.get(receipts, active.id), processId: pid }) });
      },
    });
    this.synthetic = Boolean(executor);
  }

  fence(row) {
    if (!processAbsent(row.processId)) this.store.put(fences, { id: row.id, backend: row.backend, processId: row.processId });
  }

  clearStopped() {
    for (const row of this.store.list(fences)) if (processAbsent(row.processId)) this.store.delete(fences, row.id);
  }

  get ownerKey() {
    const session = this.friends.session;
    if (this.friends.origin && session) return digest(JSON.stringify([this.friends.origin, session.profileCode]));
    return null;
  }

  async create(input, authorizeSource) {
    const owner = this.ownerKey;
    const sessionRef = this.friends.session?.credentialRef;
    if (!owner) throw new APIError(401, 'friend_login_required', '请先登录 AgentRoom 账号。');
    const { includeModel, ...card } = input;
    if (Object.keys(card).some(key => !['action', 'clientId', 'localAgentId', 'name', 'description', 'audience', 'recipient', 'shareDuration', 'requireApproval'].includes(key)) ||
        includeModel !== undefined && typeof includeModel !== 'boolean') throw new APIError(400, 'invalid_input', '请检查分享信息');
    if (typeof input.clientId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(input.clientId)) throw unavailable();
    let binding;
    try { binding = await this.resolveBinding(input.localAgentId); }
    catch { throw unavailable(); }
    const mobileSource = authorizeSource ? await authorizeSource() : undefined;
    if (this.ownerKey !== owner || this.friends.session?.credentialRef !== sessionRef) throw sessionChanged();
    const id = bindingKey(owner, input.clientId);
    const previous = this.store.get(bindings, id);
    if (previous && (previous.localAgentId !== input.localAgentId || previous.includeModel !== includeModel || !isDeepStrictEqual(binding, previous.binding))) throw unavailable();
    let pinned = previous;
    if (!pinned) {
      const profile = includeModel === undefined ? undefined : this.shareProfile(input.localAgentId, input.clientId, binding, includeModel);
      pinned = this.store.put(bindings, { id, owner, localAgentId: input.localAgentId, binding, includeModel, profile });
    }
    // The owner list can reconcile this pin if the service creates a card but the response is lost.
    this.store.put(publishers, { id: owner });
    const result = await this.friends.act({ ...card, ...(pinned.profile && { profile: pinned.profile }),
      ...(mobileSource && { mobileSource }) }, this.stop.signal);
    this.store.put(bindings, { ...pinned, cardId: result.card.id });
    if (this.timer) this.kick();
    return result;
  }

  shareProfile(localAgentId, clientId, binding, includeModel) {
    const contact = this.store.get('contact', localAgentId);
    const color = avatarChoices.palette.includes(contact?.color) ? contact.color : 'teal';
    const icon = ['spark', 'code', 'research', 'write', 'compass', 'brain', 'person'].includes(contact?.icon) ? contact.icon : 'auto';
    const profile = { harness: binding.backend, color, icon };
    if (icon === 'auto' && contact?.avatar) {
      const avatar = normalizeAgentAvatar(contact.avatar);
      const generated = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(avatar.seed);
      profile.avatar = { ...avatar, seed: generated ? avatar.seed : digest(JSON.stringify([clientId, avatar.seed])) };
    }
    if (includeModel) {
      const { model, provider, thinking } = binding.execution;
      profile.model = { name: model, provider, ...(thinking && { thinking }) };
    }
    return profile;
  }

  async pinnedBinding(cardId, localAgentId, owner) {
    let pin = this.store.list(bindings).find(row => row.owner === owner && row.cardId === cardId);
    if (!pin) {
      const { cards } = await this.friends.act({ action: 'card-list' }, this.stop.signal);
      const card = cards.find(item => item.id === cardId && item.localAgentId === localAgentId);
      if (card?.clientId) {
        const pending = this.store.get(bindings, bindingKey(owner, card.clientId));
        if (pending?.localAgentId === localAgentId) pin = this.store.put(bindings, { ...pending, cardId });
      }
    }
    if (!pin || pin.localAgentId !== localAgentId) throw unavailable();
    const current = await this.resolveBinding(localAgentId);
    if (!isDeepStrictEqual(current, pin.binding)) throw unavailable();
    return current;
  }

  start() {
    this.timer = setInterval(() => this.kick(), 3000);
    this.timer.unref();
    this.kick();
  }

  kick() {
    this.clearStopped();
    const owner = this.ownerKey;
    if (!owner || this.suspended || this.stop.signal.aborted || !this.store.get(publishers, owner)) return;
    if (this.notify && !this.inboxTask) this.inboxTask = this.refreshInbox(owner).catch(() => {}).finally(() => { this.inboxTask = null; });
    if (!this.task) this.task = this.tick().catch(() => {}).finally(() => { this.task = null; });
  }

  async refreshInbox(owner) {
    const sessionRef = this.friends.session?.credentialRef;
    const { requests } = await this.friends.act({ action: 'card-inbox' }, this.stop.signal);
    if (this.ownerKey !== owner || this.friends.session?.credentialRef !== sessionRef || this.stop.signal.aborted) return;
    const pending = new Set(requests.filter(request => request.status === 'pending').map(request => request.requestId));
    const added = [...pending].some(request => !this.pending.has(request));
    if (added || pending.size !== this.pending.size) this.notify({ agentCardInbox: true, ...(added && { agentCardPending: true }) });
    this.pending = pending;
  }

  async tick() {
    const owner = this.ownerKey;
    if (!owner) return;
    const signal = this.stop.signal;
    const sessionRef = this.friends.session.credentialRef;
    const { jobs } = await this.friends.act({ action: 'card-work' }, signal);
    if (this.ownerKey !== owner || this.friends.session?.credentialRef !== sessionRef || this.suspended || signal.aborted) return;
    const buffered = this.store.list(receipts).find(row => row.owner === owner);
    const job = buffered || jobs.find(item => jobPattern.test(item.id));
    if (!job) return;
    try { await this.run(job, owner, sessionRef, signal); }
    catch (error) {
      if (!terminal(error)) throw error;
      this.store.delete(receipts, job.id);
    } finally { this.activeRun = null; }
  }

  async run(job, owner, sessionRef, signal) {
    let receipt = this.store.get(receipts, job.id);
    if (!receipt) receipt = this.store.put(receipts, { id: job.id, cardId: job.cardId, localAgentId: job.localAgentId, owner,
      claim: randomBytes(32).toString('base64url'), state: 'claiming' });
    const authorized = () => this.ownerKey === owner && this.friends.session?.credentialRef === sessionRef && !this.suspended && !signal.aborted;
    const claim = async claimSignal => {
      if (!authorized()) throw sessionChanged();
      const { context } = await this.friends.act({ action: 'card-claim', jobId: receipt.id, claim: receipt.claim }, claimSignal);
      if (!context || context.cardId !== receipt.cardId || context.localAgentId !== receipt.localAgentId || !(context.deadline > Date.now())) throw revoked();
      return context;
    };
    const binding = () => this.pinnedBinding(receipt.cardId, receipt.localAgentId, owner);
    if (receipt.state === 'claiming') {
      const context = await claim(signal);
      const controller = new AbortController();
      const deadline = AbortSignal.timeout(Math.min(120000, Math.max(1, context.deadline - Date.now())));
      const workSignal = AbortSignal.any([signal, controller.signal, deadline]);
      const revalidate = async () => {
        workSignal.throwIfAborted();
        try {
          await claim(workSignal);
          if (!authorized()) throw sessionChanged();
        } catch (error) {
          controller.abort(error);
          throw error;
        }
        workSignal.throwIfAborted();
      };
      let checking = false;
      const check = setInterval(async () => {
        if (checking) return;
        checking = true;
        try { await revalidate(); }
        catch { /* The work signal carries the access failure. */ }
        finally { checking = false; }
      }, 5000);
      check.unref();
      let text = '';
      try {
        const selected = await binding();
        const beforeDispatch = async () => {
          await revalidate();
          const current = await binding();
          workSignal.throwIfAborted();
          if (!authorized()) throw sessionChanged();
          if (!isDeepStrictEqual(current, selected)) throw unavailable();
          this.store.assertExecutorReady(selected.backend);
          receipt = this.store.put(receipts, { ...receipt, state: 'running', backend: selected.backend });
        };
        this.activeRun = { id: receipt.id, authorized: () => authorized() && !workSignal.aborted, beforeDispatch, revalidate };
        if (this.synthetic) await beforeDispatch();
        const reply = await this.executor.execute({
          agentName: context.agentName, description: context.description, title: 'AgentRoom shared conversation',
          task: context.request, messages: context.history,
        }, workSignal, { id: receipt.id, roomId: receipt.id, backend: selected.backend, executionSnapshot: selected.execution,
          bindingFingerprint: selected.fingerprint });
        workSignal.throwIfAborted();
        await binding();
        const markdown = this.store.vault.redact(reply?.markdown);
        text = typeof markdown === 'string' ? markdown.trim().slice(0, 12000) : '';
      } catch (error) {
        if (error.code === 'stop_unconfirmed') this.fence(this.store.get(receipts, receipt.id) || receipt);
        if (terminal(error) || terminal(workSignal.reason)) throw terminal(error) ? error : workSignal.reason;
        if (!authorized()) {
          // Preserve at-most-once delivery after a session or workspace change.
          this.store.put(receipts, { ...receipt, state: 'finished', failed: true });
          throw error;
        }
      } finally { clearInterval(check); }
      // Persist the result before making any network request. A lost receipt never reruns the harness.
      receipt = this.store.put(receipts, { ...receipt, state: 'finished', ...(text ? { text } : { failed: true }) });
      await claim(signal);
    }
    if (!authorized()) throw sessionChanged();
    if (receipt.text) {
      try { await binding(); }
      catch { receipt = this.store.put(receipts, { ...receipt, state: 'finished', text: undefined, failed: true }); }
    }
    if (!authorized()) throw sessionChanged();
    await this.friends.act({ action: 'card-finish', jobId: receipt.id, claim: receipt.claim,
      ...(receipt.failed ? { failed: true } : { text: receipt.text }) }, signal);
    this.store.delete(receipts, receipt.id);
  }

  async close() {
    this.stop.abort();
    clearInterval(this.timer);
    await Promise.all([this.inboxTask, this.task]);
    await this.executor.close();
  }
}
