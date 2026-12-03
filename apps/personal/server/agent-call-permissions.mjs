import { isDeepStrictEqual } from 'node:util';
import { APIError, digest, id } from './store.mjs';

const requests = 'agent_call_request';
const decisions = 'agent_call_decision';
const grants = 'agent_call_grant';
const slots = 'agent_call_grant_scope';
const runs = 'agent_call_run';
const day = 86_400_000;
const durations = { day, week: 7 * day, month: 30 * day };
const terminalRunStates = ['succeeded', 'failed'];
const activeRequestStates = ['pending', 'allowed', 'running', 'unknown'];
const requestFields = new Set(['version', 'requestId', 'publicationId', 'roomId', 'channelRoomId', 'purpose', 'inputRefs', 'group', 'ownerReadable']);
const iso = timestamp => new Date(timestamp).toISOString();
const text = (value, max = 255) => typeof value === 'string' && value.length > 0 && value.length <= max
  && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
const purposeText = value => typeof value === 'string' && value.length > 0 && value.length <= 2000 && value.trim() === value
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const mxid = value => text(value) && value.startsWith('@') && value.indexOf(':', 1) > 1 && !value.endsWith(':');
const roomId = value => text(value) && value.length > 1 && value.startsWith('!');
const badRequest = () => new APIError(400, 'invalid_agent_call', '调用请求的版本或内容无效');
const accessChanged = () => new APIError(403, 'agent_call_access_changed', '调用身份或当前授权范围已变化，来源未放行');
const versionConflict = () => new APIError(409, 'version_conflict', '许可状态已更新，请查看最新记录');
const concurrencyLimit = () => new APIError(409, 'agent_call_concurrency_limit', '许可中的并发调用已满');
const grantExpired = (grant, time) => Boolean(grant?.expiresAt && Date.parse(grant.expiresAt) <= time);
const requestExpired = (request, time) => Date.parse(request.expiresAt) <= time;

export function readCallGroup(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 4) return null;
  const { roomId: groupRoomId, ownerJoinEventId, requesterJoinEventId, enableEventId } = input;
  if (!roomId(groupRoomId) || ![ownerJoinEventId, requesterJoinEventId, enableEventId].every(id => text(id, 255) && id.length > 1 && id.startsWith('$') && !/\s/u.test(id))) return null;
  return { roomId: groupRoomId, ownerJoinEventId, requesterJoinEventId, enableEventId };
}

function normalizedRequest(input) {
  if (!input || Object.keys(input).some(key => !requestFields.has(key)) || input.version !== 1
    || !text(input.requestId, 160) || !text(input.publicationId) || !roomId(input.roomId) || !roomId(input.channelRoomId)
    || !purposeText(input.purpose) || !Array.isArray(input.inputRefs) || input.inputRefs.length > 50) throw badRequest();
  const inputRefs = input.inputRefs.map(ref => {
    if (!ref || Object.keys(ref).length !== 2 || ![input.roomId, input.channelRoomId].includes(ref.roomId)
      || !text(ref.eventId) || ref.eventId.length === 1 || !ref.eventId.startsWith('$')) throw badRequest();
    return { roomId: ref.roomId, eventId: ref.eventId };
  });
  const group = input.group === undefined ? undefined : readCallGroup(input.group);
  if (group === null || (group && (group.roomId !== input.roomId || input.channelRoomId === input.roomId))) throw badRequest();
  if (input.ownerReadable !== undefined &&
    (input.ownerReadable !== true || group || input.roomId !== input.channelRoomId || inputRefs.length)) throw badRequest();
  return {
    version: input.version, requestId: input.requestId, publicationId: input.publicationId,
    roomId: input.roomId, channelRoomId: input.channelRoomId, purpose: input.purpose, inputRefs, ...(group ? { group } : {}), ...(input.ownerReadable ? { ownerReadable: true } : {}),
  };
}

function scopeFor(caller, request, access) {
  if (!access || !mxid(access.ownerMxid) || access.ownerMxid === caller.mxid || !text(access.agentId)
    || !positiveInteger(access.publicationVersion) || !text(access.bindingId) || !positiveInteger(access.bindingVersion)
    || !text(access.membershipGeneration) || !text(access.channelGeneration) || !text(access.capability)
    || !positiveInteger(access.costUnits)) throw accessChanged();
  return {
    callerMxid: caller.mxid, callerIdentityKey: caller.identityKey, ownerMxid: access.ownerMxid, agentId: access.agentId,
    publicationId: request.publicationId, publicationVersion: access.publicationVersion,
    bindingId: access.bindingId, bindingVersion: access.bindingVersion, roomId: request.roomId,
    membershipGeneration: access.membershipGeneration, channelRoomId: request.channelRoomId,
    channelGeneration: access.channelGeneration, capability: access.capability, ...(request.group ? { group: request.group } : {}),
    ...(request.ownerReadable ? { ownerReadable: true } : {}),
  };
}

function longLivedEligible(access) {
  return access.verifiedContact === true && ['conversation', 'read-only'].includes(access.capability);
}

function workspaceReferences(input) {
  if (!Array.isArray(input) || input.length > 20) throw badRequest();
  const paths = new Set();
  return input.map(ref => {
    if (!ref || Object.keys(ref).length !== 2 || !text(ref.path, 200) || paths.has(ref.path) || !positiveInteger(ref.revision)) throw badRequest();
    paths.add(ref.path);
    return { path: ref.path, revision: ref.revision };
  }).sort((a, b) => a.path.localeCompare(b.path));
}

function grantWindow(grant, time) {
  if (grant.revokedAt || grant.duration !== 'long-lived') return grant;
  const start = Date.parse(grant.createdAt);
  const budgetWindowStart = iso(start + Math.floor((time - start) / durations.month) * durations.month);
  if (budgetWindowStart <= grant.budgetWindowStart) return grant;
  return { ...grant, budgetWindowStart, uses: 0, costUnits: 0 };
}

function grantView(grant, time) {
  const current = grantWindow(grant, time);
  const usesRemaining = current.maxUses - current.uses;
  const costUnitsRemaining = current.maxCostUnits - current.costUnits;
  let status = 'active';
  if (current.revokedAt) status = 'revoked';
  else if (current.expiresAt && Date.parse(current.expiresAt) <= time) status = 'expired';
  else if (!usesRemaining || !costUnitsRemaining) status = 'exhausted';
  return { ...current, status, usesRemaining, costUnitsRemaining };
}

function canConsume(grant, access, time) {
  const current = grantView(grant, time);
  return current.status === 'active' && current.costUnitsRemaining >= access.costUnits
    && (access.workspaceFilesAllowed !== false || !current.workspaceFiles?.length)
    && (current.duration !== 'long-lived' || longLivedEligible(access));
}

export class AgentCallPermissions {
  constructor(store, { resolveAccess, pinWorkspaceFiles, clock = Date.now }) {
    this.store = store;
    this.resolveAccess = resolveAccess;
    this.pinWorkspaceFiles = pinWorkspaceFiles;
    this.clock = clock;
  }

  // Only the verified transport and the source workspace call this ledger. The
  // synchronous resolver checks the current publication, device trust, channel,
  // membership, capability and input visibility from local authoritative state.
  receive(identity, input, { eventTimestamp, replayVerified = false } = {}) {
    if (!mxid(identity?.mxid) || !text(identity.identityKey, 512)) throw accessChanged();
    if (!positiveInteger(eventTimestamp)) throw badRequest();
    const caller = { mxid: identity.mxid, identityKey: identity.identityKey };
    const request = normalizedRequest(input);
    const key = digest(JSON.stringify([caller.mxid, request.requestId]));
    const fingerprint = digest(JSON.stringify(request));
    return this.store.transaction(() => {
      const time = this.clock();
      const previous = this.store.get(requests, key);
      if (previous && previous.caller.identityKey !== caller.identityKey) throw accessChanged();
      if (previous && previous.fingerprint !== fingerprint) {
        throw new APIError(409, 'idempotency_conflict', '相同的调用标识对应不同请求内容');
      }
      if (previous && replayVerified) return this.#reconcileAccess(previous, time);
      const access = this.resolveAccess({ caller, request, scope: previous?.scope, phase: 'receive' });
      const scope = scopeFor(caller, request, access);
      if (previous) return this.#refresh(previous, time);
      const scopeId = digest(JSON.stringify(scope));
      const deadline = Math.min(time, eventTimestamp) + day;
      const reusable = deadline > time ? this.#reusableGrant(scopeId) : null;
      const grantId = reusable && canConsume(reusable, access, time) ? reusable.id : null;
      return this.store.put(requests, {
        id: key, version: 1, state: deadline <= time ? 'expired' : grantId ? 'allowed' : 'pending',
        caller, request, scope, scopeId, fingerprint, grantId, decision: null, runId: null,
        receivedAt: iso(time), expiresAt: iso(deadline), updatedAt: iso(time),
      });
    });
  }

  #reusableGrant(scopeId) {
    const slot = this.store.get(slots, scopeId);
    return slot ? this.store.require(grants, slot.grantId) : null;
  }

  #currentAccess(record, phase) {
    const { caller, request, scope, scopeId } = record;
    const access = this.resolveAccess({ caller, request, scope, phase });
    if (digest(JSON.stringify(scopeFor(caller, request, access))) !== scopeId) throw accessChanged();
    return access;
  }

  #updateRequest(record, time, changes) {
    return this.store.put(requests, { ...record, ...changes, version: record.version + 1, updatedAt: iso(time) });
  }

  #refresh(record, time) {
    if (!activeRequestStates.includes(record.state)) return record;
    const grant = record.grantId ? this.store.require(grants, record.grantId) : null;
    if (grant?.revokedAt) return this.#updateRequest(record, time, { state: 'revoked', ...(grant.revocationReason ? { reason: grant.revocationReason } : {}) });
    if (['pending', 'allowed'].includes(record.state) && (requestExpired(record, time)
      || grantExpired(grant, time))) return this.#updateRequest(record, time, { state: 'expired' });
    return record;
  }

  #reconcileAccess(previous, time) {
    const record = this.#refresh(previous, time);
    const active = activeRequestStates.includes(record.state);
    const grant = record.grantId ? this.store.require(grants, record.grantId) : null;
    if (!active && (!grant || grant.revokedAt || (grant.expiresAt && Date.parse(grant.expiresAt) <= time))) return record;
    try { this.#currentAccess(record, 'reconcile'); }
    catch (error) {
      if (error?.code === 'agent_call_authority_paused') return record;
      if (error?.code !== 'agent_call_access_changed') throw error;
      if (grant && !grant.revokedAt) this.store.put(grants, { ...grant, revokedAt: iso(time), revokedFromVersion: grant.version,
        revocationReason: 'scope-changed', version: grant.version + 1 });
      if (active) return this.#updateRequest(record, time, { state: 'revoked', reason: 'scope-changed' });
    }
    return record;
  }

  reconcileAccess(requestKey) {
    return this.store.transaction(() => this.#reconcileAccess(this.store.require(requests, requestKey), this.clock()));
  }

  getRequest(requestKey) {
    return this.store.transaction(() => this.#refresh(this.store.require(requests, requestKey), this.clock()));
  }

  getGrant(grantId) {
    return grantView(this.store.require(grants, grantId), this.clock());
  }

  decide(requestKey, { version, action, duration = 'once', maxUses, maxConcurrent, maxCostUnits, workspaceFiles = [] }) {
    if (!positiveInteger(version) || !['allow', 'deny'].includes(action)) throw badRequest();
    if (action === 'allow' && !['once', 'day', 'week', 'month', 'long-lived'].includes(duration)) throw badRequest();
    if (action === 'allow' && duration !== 'once' && (![maxUses, maxConcurrent, maxCostUnits].every(positiveInteger)
      || maxConcurrent > maxUses)) throw badRequest();
    const references = workspaceReferences(workspaceFiles);
    if (references.length && (action !== 'allow' || !this.pinWorkspaceFiles)) throw badRequest();
    const decisionKey = `${requestKey}:${version}`;
    const scope = action === 'deny' || duration === 'once' ? [action] : [action, duration, maxUses, maxConcurrent, maxCostUnits];
    if (references.length) scope.push(references);
    const fingerprint = digest(JSON.stringify(scope));
    const result = this.store.transaction(() => {
      const time = this.clock();
      const record = this.#refresh(this.store.require(requests, requestKey), time);
      const previous = this.store.get(decisions, decisionKey);
      if (previous) {
        if (previous.fingerprint !== fingerprint) return versionConflict();
        return record;
      }
      if (record.version !== version) return versionConflict();
      if (record.state !== 'pending') return new APIError(409, 'agent_call_not_pending', '这条调用已经处理或过期');
      const decision = { action, version: version + 1, decidedAt: iso(time) };
      if (action === 'deny') {
        this.store.put(decisions, { ...decision, id: decisionKey, requestKey, fingerprint, grantId: null });
        return this.#updateRequest(record, time, { state: 'denied', decision });
      }
      const access = this.#currentAccess(record, 'decision');
      if (references.length && access.workspaceFilesAllowed === false) throw accessChanged();
      if (duration === 'once') [maxUses, maxConcurrent, maxCostUnits] = [1, 1, access.costUnits];
      if (maxCostUnits < access.costUnits) throw badRequest();
      if (duration === 'long-lived' && !longLivedEligible(access)) {
        throw new APIError(403, 'agent_call_long_lived_ineligible', '当前联系人和能力范围不符合长期许可条件');
      }
      const existing = duration !== 'once' ? this.#reusableGrant(record.scopeId) : null;
      if (existing && canConsume(existing, access, time)) {
        throw new APIError(409, 'agent_call_grant_exists', '此范围已有有效许可，请使用或撤销该许可');
      }
      if (existing?.activeRunIds.length) throw concurrencyLimit();
      const files = references.length ? this.pinWorkspaceFiles(record.scope.agentId, references) : [];
      const expiresAt = duration === 'once' ? record.expiresAt : duration === 'long-lived' ? null : iso(time + durations[duration]);
      const grant = this.store.put(grants, {
        id: id('callgrant'), scope: record.scope, scopeId: record.scopeId, version: 1,
        requestKey: duration === 'once' ? record.id : null, fingerprint: duration === 'once' ? record.fingerprint : null,
        duration, createdAt: iso(time), expiresAt, maxUses, maxConcurrent, maxCostUnits, uses: 0, costUnits: 0,
        budgetWindowStart: iso(time), activeRunIds: [], lastUsedAt: null, revokedAt: null, ...(files.length ? { workspaceFiles: files } : {}),
      });
      if (duration !== 'once') this.store.put(slots, { id: record.scopeId, grantId: grant.id });
      this.store.put(decisions, { ...decision, id: decisionKey, requestKey, fingerprint, grantId: grant.id });
      return this.#updateRequest(record, time, { state: 'allowed', decision, grantId: grant.id });
    });
    if (result instanceof APIError) throw result;
    return result;
  }

  // The optional enqueuer can only write the durable worker job. External
  // dispatch happens after commit and uses the original run ID on recovery.
  begin(requestKey, enqueue) {
    return this.store.transaction(() => {
      const time = this.clock();
      const record = this.#refresh(this.store.require(requests, requestKey), time);
      if (record.runId) return { claimed: false, request: record, run: this.store.require(runs, record.runId) };
      if (record.state !== 'allowed') return { claimed: false, request: record, run: null };
      const access = this.#currentAccess(record, 'begin');
      const grant = grantWindow(this.store.require(grants, record.grantId), time);
      if (grant.scopeId !== record.scopeId || (grant.duration === 'once'
        && (grant.requestKey !== record.id || grant.fingerprint !== record.fingerprint))) throw accessChanged();
      if (!canConsume(grant, access, time)) {
        const request = this.#updateRequest(record, time, { state: 'pending', grantId: null, decision: null });
        return { claimed: false, request, run: null };
      }
      if (grant.activeRunIds.length >= grant.maxConcurrent) throw concurrencyLimit();
      const run = this.store.put(runs, {
        id: id('callrun'), requestKey, grantId: grant.id, scope: record.scope, state: 'running', costUnits: access.costUnits,
        externalTaskId: null, startedAt: iso(time), updatedAt: iso(time), ...(grant.workspaceFiles?.length ? { workspaceFiles: grant.workspaceFiles } : {}),
      });
      // Usage changes cannot invalidate an owner's outstanding revoke action.
      this.store.put(grants, { ...grant, uses: grant.uses + 1,
        costUnits: grant.costUnits + access.costUnits, lastUsedAt: iso(time), activeRunIds: [...grant.activeRunIds, run.id] });
      const request = this.#updateRequest(record, time, { state: 'running', runId: run.id });
      const enqueued = enqueue?.({ request, run });
      if (typeof enqueued?.then === 'function') throw new TypeError('Agent call enqueuer must be synchronous');
      return { claimed: true, request, run };
    });
  }

  assertRunAccess(requestKey, phase = 'dispatch', { undispatched = false } = {}) {
    if (!['dispatch', 'tool', 'publish'].includes(phase)) throw badRequest();
    return this.store.transaction(() => {
      const record = this.store.require(requests, requestKey);
      if (!record.runId) throw accessChanged();
      const run = this.store.require(runs, record.runId);
      const grant = this.store.require(grants, run.grantId);
      const time = this.clock();
      if (grant.revokedAt) throw new APIError(403, 'agent_call_revoked', '这次调用的许可已撤销');
      if (phase === 'dispatch' && undispatched && requestExpired(record, time)) {
        throw new APIError(403, 'agent_call_expired', '这次调用在启动前已过期');
      }
      if (grantExpired(grant, time)) {
        throw new APIError(403, 'agent_call_expired', '这次调用的许可已过期');
      }
      const access = this.#currentAccess(record, phase);
      if (!isDeepStrictEqual(run.workspaceFiles ?? [], grant.workspaceFiles ?? []) ||
        (run.workspaceFiles?.length && access.workspaceFilesAllowed === false) ||
        (run.state !== 'running' && !(phase === 'publish' && run.state === 'succeeded'))
        || (grant.duration === 'long-lived' && !longLivedEligible(access))) throw accessChanged();
      return run;
    });
  }

  finish(requestKey, { runId, state, externalTaskId, undispatched = false }) {
    if (!['running', 'unknown', ...terminalRunStates].includes(state)
      || (externalTaskId !== undefined && !text(externalTaskId, 512))) throw badRequest();
    return this.store.transaction(() => {
      const time = this.clock();
      const record = this.#refresh(this.store.require(requests, requestKey), time);
      const conflict = () => new APIError(409, 'agent_call_receipt_conflict', '回执与来源已记录的运行或任务标识不同');
      if (!record.runId || record.runId !== runId) throw conflict();
      const run = this.store.require(runs, runId);
      if (run.externalTaskId && externalTaskId && run.externalTaskId !== externalTaskId) throw conflict();
      const taskId = run.externalTaskId ?? externalTaskId ?? null;
      if (state === run.state && taskId === run.externalTaskId) return record;
      if (terminalRunStates.includes(run.state) || (state === 'running' && run.state !== 'running')) throw conflict();
      this.store.put(runs, { ...run, state, externalTaskId: taskId, updatedAt: iso(time) });
      let requestState = record.state === 'revoked' ? 'revoked' : state;
      if (terminalRunStates.includes(state)) {
        const grant = this.store.require(grants, run.grantId);
        this.store.put(grants, { ...grant, activeRunIds: grant.activeRunIds.filter(id => id !== runId) });
        if (requestState === 'failed' && undispatched && (requestExpired(record, time) || grantExpired(grant, time))) requestState = 'expired';
      }
      return this.#updateRequest(record, time, { state: requestState });
    });
  }

  revoke(grantId, { version }) {
    if (!positiveInteger(version)) throw badRequest();
    return this.store.transaction(() => {
      const time = this.clock();
      const grant = grantWindow(this.store.require(grants, grantId), time);
      if (grant.revokedAt && [grant.version, grant.revokedFromVersion].includes(version)) return grantView(grant, time);
      if (grant.version !== version) throw versionConflict();
      return grantView(this.store.put(grants, { ...grant, revokedAt: iso(time), revokedFromVersion: version, version: version + 1 }), time);
    });
  }
}
