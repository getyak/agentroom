import { agentBindingIdentity } from './agent-binding-identity.mjs';
import { resolveExecution } from './agent-profiles.mjs';
import { canonical } from './decisions.mjs';
import { FederatedAgentDirectory } from './federated-agent-directory.mjs';
import { APIError, digest } from './store.mjs';

const runtimeBindings = 'federated_agent_runtime_binding';
const maxLease = 60_000;
const paused = () => new APIError(503, 'agent_call_authority_paused', '正在等待当前加密好友关系的同步凭据');
const changed = () => new APIError(403, 'agent_call_access_changed', '当前 Matrix 账号、来源设备或好友关系已变化');
const invalid = () => new APIError(400, 'federated_authority_invalid', '联邦调用凭据格式无效');
const token = value => typeof value === 'string' && /^[^\s\u0000-\u001f\u007f]{1,512}$/u.test(value);
const mxid = value => token(value) && /^@[^:]+:.+$/.test(value);
const roomId = value => token(value) && value.startsWith('!') && value.length > 1;
const sameOwner = (a, b) => Boolean(a && b && a.ownerMxid === b.ownerMxid && a.sourceDeviceId === b.sourceDeviceId && a.sourceGeneration === b.sourceGeneration);
const deviceEpoch = owner => digest(canonical([owner.sourceDeviceId, owner.sourceGeneration]));
const channelEpoch = (owner, channel) => digest(canonical([deviceEpoch(owner), channel.channelGeneration]));

function readSnapshot(input, time) {
  if (!input || !Number.isSafeInteger(input.sequence) || input.sequence < 1 || !Number.isSafeInteger(input.observedAt)
    || !Number.isSafeInteger(input.validUntil) || input.validUntil <= time || input.observedAt > time + 1000
    || input.validUntil <= input.observedAt || input.validUntil - input.observedAt > maxLease
    || !Array.isArray(input.channels) || input.channels.length > 500) throw invalid();
  const owner = input.owner === null ? null : { ownerMxid: input.owner?.ownerMxid, sourceDeviceId: input.owner?.sourceDeviceId, sourceGeneration: input.owner?.sourceGeneration };
  if (owner ? !mxid(owner.ownerMxid) || !token(owner.sourceDeviceId) || !token(owner.sourceGeneration) : input.channels.length) throw invalid();
  const channels = new Map();
  for (const entry of input.channels) {
    if (!roomId(entry?.roomId) || !mxid(entry.peerMxid) || entry.peerMxid === owner?.ownerMxid || channels.has(entry.roomId)
      || !['verified', 'closed', 'paused'].includes(entry.state)) throw invalid();
    const channel = { roomId: entry.roomId, peerMxid: entry.peerMxid, state: entry.state };
    if (entry.state === 'verified') {
      const { peerIdentityKey, peerDeviceIds, membershipGeneration, channelGeneration } = entry;
      if (![peerIdentityKey, membershipGeneration, channelGeneration].every(token) || !Array.isArray(peerDeviceIds)
        || !peerDeviceIds.length || peerDeviceIds.length > 200 || !peerDeviceIds.every(token)) throw invalid();
      Object.assign(channel, { peerIdentityKey, peerDeviceIds: new Set(peerDeviceIds), membershipGeneration, channelGeneration });
    }
    channels.set(channel.roomId, channel);
  }
  return { owner, channels, sequence: input.sequence, validUntil: input.validUntil };
}

const requestView = record => ({ id: record.id, version: record.version, state: record.state, requestId: record.request.requestId,
  requesterMxid: record.scope.callerMxid, roomId: record.scope.roomId, publicationId: record.scope.publicationId, agentId: record.scope.agentId,
  purpose: record.request.purpose, grantId: record.grantId, updatedAt: record.updatedAt, expiresAt: record.expiresAt });
const grantView = grant => ({ id: grant.id, version: grant.version, status: grant.status, duration: grant.duration, expiresAt: grant.expiresAt,
  usesRemaining: grant.usesRemaining, costUnitsRemaining: grant.costUnitsRemaining, activeCount: grant.activeRunIds.length });

/** Trusted utility command endpoint. Room proof and publisher come only from the app's main process. */
export class FederatedAgentUtility {
  constructor({ publish, clock = Date.now, bindingIdentity = agentBindingIdentity }) {
    this.publish = publish;
    this.clock = clock;
    this.bindingIdentity = bindingIdentity;
    this.publishing = new Set();
  }

  hostOptions() { return { clock: this.clock, resolveAccess: input => this.#resolve(input), publish: payload => this.#publish(payload) }; }

  attach(application) {
    this.application = application;
    this.host = application.federatedAgentHost;
    this.store = application.store;
    this.directory = new FederatedAgentDirectory(this.store, {
      resolveFriend: scope => this.#friend(scope),
      listAgents: () => this.store.list('contact').map(contact => this.#agent(contact.id)),
      resolveAgent: agentId => this.#agent(agentId),
    });
  }

  #lease() {
    if (!this.snapshot || this.snapshot.validUntil <= this.clock()) throw paused();
    return this.snapshot;
  }

  #owner(owner) {
    const active = this.#lease().owner;
    if (!sameOwner(active, owner)) throw changed();
    return active;
  }

  #channel(room, peer) {
    const channel = this.#lease().channels.get(room);
    if (!channel || channel.state === 'paused') throw paused();
    return channel.state === 'verified' && channel.peerMxid === peer ? channel : null;
  }

  #friend({ ownerMxid, peerMxid, roomId }) {
    const owner = this.#lease().owner;
    if (owner?.ownerMxid !== ownerMxid) return null;
    const channel = this.#channel(roomId, peerMxid);
    if (!channel) return null;
    return { verified: true, ownerMxid, peerMxid, roomId, peerIdentityKey: channel.peerIdentityKey,
      membershipGeneration: channel.membershipGeneration, channelGeneration: channelEpoch(owner, channel), sourceDeviceId: deviceEpoch(owner) };
  }

  #agent(agentId) {
    const fingerprint = this.proof?.fingerprint;
    if (!fingerprint || this.proof.validUntil <= this.clock()) return null;
    const contact = this.store.get('contact', agentId);
    const base = this.store.get('contact', 'agent_codex');
    const profile = base?.profile;
    if (contact?.kind !== 'agent' || contact.added === false || contact.systemRole || contact.externalGuest || contact.groupLegacy
      || contact.binding?.type !== 'local' || contact.binding.localAgentId !== 'codex' || !profile || profile.guestCompatible === false) return null;
    let execution;
    try { execution = resolveExecution(profile, contact.configuration || {}); }
    catch { return null; }
    if (execution.provider !== 'openai' || execution.runtime?.protocol === 'acp') return null;
    const bindingId = digest(canonical([contact.id, contact.addedAt || null, contact.binding, execution, fingerprint]));
    const previous = this.store.get(runtimeBindings, agentId);
    const bindingVersion = previous?.bindingId === bindingId ? previous.version : (previous?.version || 0) + 1;
    if (previous?.bindingId !== bindingId) this.store.put(runtimeBindings, { id: agentId, bindingId, version: bindingVersion });
    // Candidate eligibility is local and publishes nothing. The directory
    // stores the owner's explicit per-friend role selection separately.
    return { id: agentId, kind: 'agent', adopted: true, shareable: true, visibility: 'shared', visibilityVersion: 1,
      bindingId, bindingVersion, name: contact.name, avatar: contact.avatar, capability: 'conversation',
      availability: base.availability === 'ready' ? 'ready' : 'unavailable', skillCatalog: [], costUnits: 1 };
  }

  #resolve({ caller, request, scope }) {
    const owner = this.#lease().owner;
    if (!owner || scope && scope.ownerMxid !== owner.ownerMxid || request.roomId !== request.channelRoomId || request.inputRefs.length) return null;
    const room = { ownerMxid: owner.ownerMxid, peerMxid: caller.mxid, roomId: request.channelRoomId };
    const friend = this.#friend(room);
    if (!friend || friend.peerIdentityKey !== caller.identityKey) return null;
    if (!this.proof?.fingerprint || this.proof.validUntil <= this.clock()) throw paused();
    const access = this.directory.access(room, { publicationId: request.publicationId, identityKey: caller.identityKey });
    const agent = access && this.#agent(access.agentId);
    if (!agent || agent.availability !== 'ready') return null;
    return { ...access, bindingFingerprint: this.proof.fingerprint, publicName: agent.name };
  }

  async #replace(input) {
    const snapshot = readSnapshot(input, this.clock());
    if (this.snapshot && snapshot.sequence <= this.snapshot.sequence) throw new APIError(409, 'federated_authority_version_conflict', '联邦作用范围已更新');
    if (!sameOwner(snapshot.owner, this.snapshot?.owner)) this.proof = null;
    this.snapshot = snapshot;
    for (const publication of this.publishing) {
      try { this.#receiptChannel(publication.payload, publication.owner); }
      catch { publication.controller.abort(); }
    }
    // Install membership fences before the asynchronous local credential probe.
    this.host.authorityChanged();
    if (!snapshot.owner) return { sequence: snapshot.sequence };
    let fingerprint;
    try { fingerprint = await this.bindingIdentity('codex', this.application.worker.options.localAgentDeps); }
    catch { /* A missing local credential source leaves execution paused. */ }
    if (this.snapshot === snapshot) {
      this.proof = token(fingerprint) ? { fingerprint, validUntil: snapshot.validUntil } : null;
      this.host.authorityChanged();
    }
    return { sequence: snapshot.sequence };
  }

  #receiptChannel(payload, expectedOwner) {
    const { recipientMxid, recipientIdentityKey, channelRoomId, membershipGeneration, channelGeneration, ownerMxid } = payload;
    const owner = this.#lease().owner;
    const channel = owner?.ownerMxid === ownerMxid && (!expectedOwner || sameOwner(expectedOwner, owner)) && this.#channel(channelRoomId, recipientMxid);
    if (!channel || channel.peerIdentityKey !== recipientIdentityKey || channel.membershipGeneration !== membershipGeneration
      || channelEpoch(owner, channel) !== channelGeneration) throw changed();
    return { owner, channel };
  }

  async #publish(payload) {
    const { owner, channel } = this.#receiptChannel(payload);
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(Math.max(1, this.#lease().validUntil - this.clock()));
    const signal = AbortSignal.any([controller.signal, deadline, payload.signal]);
    const publication = { payload, owner, controller };
    this.publishing.add(publication);
    try {
      signal.throwIfAborted();
      await this.publish({ ...payload, owner, channelGeneration: channel.channelGeneration }, signal);
      signal.throwIfAborted();
    } finally { this.publishing.delete(publication); }
  }

  async command(command) {
    if (!this.application || !command || typeof command.action !== 'string') throw invalid();
    const { action } = command;
    if (action === 'replace-authority') return this.#replace(command.snapshot);
    if (action === 'receive') {
      const { invocation } = command;
      this.#owner(invocation?.owner);
      if (!roomId(invocation.eventRoomId) || invocation.eventRoomId !== invocation.input?.channelRoomId || invocation.input?.roomId !== invocation.eventRoomId
        || !Array.isArray(invocation.input.inputRefs) || invocation.input.inputRefs.length) throw changed();
      const channel = this.#channel(invocation.eventRoomId, invocation.caller?.mxid);
      if (!channel || !token(invocation.eventId) || !invocation.eventId.startsWith('$') || !channel.peerDeviceIds.has(invocation.senderDeviceId)
        || channel.peerIdentityKey !== invocation.caller.identityKey || channel.membershipGeneration !== invocation.membershipGeneration
        || channel.channelGeneration !== invocation.channelGeneration) throw changed();
      return requestView(this.host.receive(invocation.caller, invocation.input, invocation));
    }
    const { ownerMxid } = this.#owner(command.owner);
    if (action === 'candidates') return this.directory.candidates();
    if (action === 'directory' || action === 'save-directory') {
      if (command.scope?.ownerMxid !== ownerMxid) throw changed();
      return action === 'directory' ? this.directory.view(command.scope) : this.directory.save(command.scope, command.input);
    }
    if (action === 'requests') return this.store.list('agent_call_request').filter(record => record.scope.ownerMxid === ownerMxid)
      .slice(0, 200).map(record => requestView(this.host.permissions.getRequest(record.id)));
    if (action === 'grant') {
      const grant = this.host.permissions.getGrant(command.grantId);
      if (grant.scope.ownerMxid !== ownerMxid) throw changed();
      return grantView(grant);
    }
    if (action === 'decide') return requestView(this.host.decide(command.requestKey, { ...command.decision, ownerMxid }));
    if (action === 'revoke') return grantView(this.host.revoke(command.grantId, { ownerMxid, version: command.version }));
    if (action === 'reconcile') return requestView(await this.host.reconcile(command.requestKey, { ownerMxid, version: command.version }));
    throw invalid();
  }
}
