import { agentBindingIdentity } from './agent-binding-identity.mjs';
import { randomUUID } from 'node:crypto';
import { readCallGroup } from './agent-call-permissions.mjs';
import { piGuestBindings } from './pi-isolation.mjs';
import { resolveExecution } from './agent-profiles.mjs';
import { canonical } from './decisions.mjs';
import { friendAgentDisplayName, friendAgentProfileLifetime, friendConversationCard, maxFriendAgentRoster, readFriendAgentRoster } from './friend-agent-roster.mjs';
import { FederatedAgentDirectory, readFederatedAgentDirectory, shareableIdentityPaths, validIdentityText } from './federated-agent-directory.mjs';
import { APIError, digest } from './store.mjs';
import { callerProjectReceipt, registerCallerProjectOwner, saveCallerProjectResult, selectedCallerProject } from './caller-project-result.mjs';

const runtimeBindings = 'federated_agent_runtime_binding';
const peerDirectories = 'federated_agent_peer_cards';
const ownProfiles = 'matrix_agent_profile';
const peerProfiles = 'matrix_agent_peer_profile';
const peerRosters = 'matrix_agent_peer_roster';
const outgoingCalls = 'federated_agent_outgoing_call';
const rejectedCalls = 'federated_agent_rejected_call';
const outgoingIdentity = 'federated_agent_outgoing_identity';
const workspaceProposals = 'agent_workspace_proposal';
const maxLease = 60_000;
const paused = () => new APIError(503, 'agent_call_authority_paused', '正在等待当前加密好友关系的同步凭据');
const changed = () => new APIError(403, 'agent_call_access_changed', '当前 Matrix 账号、来源设备或好友关系已变化');
const invalid = () => new APIError(400, 'federated_authority_invalid', '联邦调用凭据格式无效');
const token = value => typeof value === 'string' && /^[^\s\u0000-\u001f\u007f]{1,512}$/u.test(value);
const mxid = value => token(value) && /^@[^:]+:.+$/.test(value);
const roomId = value => token(value) && value.startsWith('!') && value.length > 1;
const eventId = value => token(value) && value.startsWith('$') && value.length > 1;
const sameOwner = (a, b) => Boolean(a && b && a.ownerMxid === b.ownerMxid && a.sourceDeviceId === b.sourceDeviceId && a.sourceGeneration === b.sourceGeneration);
const deviceEpoch = owner => digest(canonical([owner.sourceDeviceId, owner.sourceGeneration]));
const channelEpoch = (owner, channel) => digest(canonical([deviceEpoch(owner), channel.channelGeneration]));
const peerScopeKey = (owner, channel) => digest(canonical([owner.ownerMxid, deviceEpoch(owner), channel.roomId, channel.peerMxid,
  channel.peerIdentityKey, channel.membershipGeneration, channel.channelGeneration]));
const sameDevice = (channel, device) => Boolean(device && channel?.peerDeviceIds.has(device.deviceId) &&
  channel.deviceKeys.get(device.deviceId)?.curveKey === device.curveKey && channel.deviceKeys.get(device.deviceId)?.edKey === device.edKey);
const localRequestId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value);
const purposeText = value => typeof value === 'string' && value.length > 0 && value.length <= 2000 && value.trim() === value
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const validProposal = proposal => localRequestId(proposal?.id) && token(proposal.publicationId) && localRequestId(proposal.shareId) && shareableIdentityPaths.includes(proposal.path) &&
  Number.isSafeInteger(proposal.expectedRevision) && proposal.expectedRevision > 0 && validIdentityText(proposal.text);
const profileContact = contact => contact?.kind === 'agent' && contact.added !== false && !contact.systemRole &&
  !contact.externalGuest && !contact.groupLegacy && purposeText(contact.name) && contact.name.length <= 80;
const profileNames = profile => profile.names ?? profile.agents.map(({ name }) => name);
const identityStates = ['pending', 'approved', 'rejected', 'conflict'];
const retryableCallStates = ['pending', 'allowed', 'running', 'unknown'];
const templateRuntimes = { codex: 'Codex', claude: 'Claude Code', pi: 'Pi' };

function extendsDirectory(previous, incoming) {
  if (previous.cards.length !== incoming.cards.length) return false;
  let extended = false;
  return previous.cards.every((card, index) => {
    const { identityFiles: oldFiles, allowTemplateImport: oldFlag, ...base } = card;
    const { identityFiles: files, allowTemplateImport: flag, ...nextBase } = incoming.cards[index];
    extended ||= Boolean((files && !oldFiles) || (flag && !oldFlag));
    return canonical(base) === canonical(nextBase) && (!oldFiles || canonical(oldFiles) === canonical(files)) && (!oldFlag || flag);
  }) && extended;
}

function readGroups(input) {
  if (!Array.isArray(input) || input.length > 200) throw invalid();
  const groups = new Map();
  for (const entry of input) {
    if (!roomId(entry?.roomId) || groups.has(entry.roomId) || !['verified', 'paused', 'closed'].includes(entry.state)) throw invalid();
    if (entry.state !== 'verified') {
      groups.set(entry.roomId, { state: entry.state });
      continue;
    }
    const { members, agents } = entry;
    if (!members || typeof members !== 'object' || Array.isArray(members) || Object.keys(members).length > 500 ||
        !Object.entries(members).every(([user, join]) => mxid(user) && (join === null || eventId(join))) ||
        !Array.isArray(agents) || agents.length > 100) throw invalid();
    const publications = new Map();
    for (const agent of agents) {
      if (!mxid(agent?.ownerMxid) || !token(agent.agentId) || !token(agent.sourceDeviceId) || !eventId(agent.eventId)) throw invalid();
      const key = canonical([agent.ownerMxid, agent.agentId]);
      if (publications.has(key)) throw invalid();
      publications.set(key, { ownerMxid: agent.ownerMxid, agentId: agent.agentId, sourceDeviceId: agent.sourceDeviceId, eventId: agent.eventId });
    }
    groups.set(entry.roomId, { state: 'verified', canManage: entry.canManage === true, members: new Map(Object.entries(members)), publications });
  }
  return groups;
}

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
      const { peerIdentityKey, peerDeviceIds, membershipGeneration, channelGeneration, friendshipOnly } = entry;
      if (![peerIdentityKey, membershipGeneration, channelGeneration].every(token) || !Array.isArray(peerDeviceIds)
        || !peerDeviceIds.length || peerDeviceIds.length > 200 || !peerDeviceIds.every(token)
        || (friendshipOnly !== undefined && friendshipOnly !== true)) throw invalid();
      const deviceKeys = new Map(peerDeviceIds.flatMap(deviceId => {
        const item = entry.deviceKeys && Object.hasOwn(entry.deviceKeys, deviceId) ? entry.deviceKeys[deviceId] : undefined;
        return item && token(item.curveKey) && token(item.edKey) ? [[deviceId, { curveKey: item.curveKey, edKey: item.edKey }]] : [];
      }));
      Object.assign(channel, { peerIdentityKey, peerDeviceIds: new Set(peerDeviceIds), deviceKeys, membershipGeneration, channelGeneration, friendshipOnly });
    }
    channels.set(channel.roomId, channel);
  }
  const groups = readGroups(input.groups === undefined ? [] : input.groups);
  if (!owner && groups.size) throw invalid();
  return { owner, channels, groups, sequence: input.sequence, validUntil: input.validUntil };
}

const requestView = record => ({ id: record.id, version: record.version, state: record.state, requestId: record.request.requestId,
  requesterMxid: record.scope.callerMxid, roomId: record.scope.roomId, publicationId: record.scope.publicationId, agentId: record.scope.agentId,
  purpose: record.request.purpose, grantId: record.grantId, receivedAt: record.receivedAt, updatedAt: record.updatedAt, expiresAt: record.expiresAt,
  ...(record.reason ? { reason: record.reason } : {}) });
const grantView = grant => ({ id: grant.id, version: grant.version, status: grant.status, duration: grant.duration, expiresAt: grant.expiresAt,
  usesRemaining: grant.usesRemaining, costUnitsRemaining: grant.costUnitsRemaining, activeCount: grant.activeRunIds.length,
  ...(grant.workspaceFiles?.length ? { workspaceFiles: grant.workspaceFiles.map(({ path, revision }) => ({ path, revision })) } : {}) });
const targetKey = (publicationId, device) => digest(canonical([publicationId, device.deviceId, device.curveKey, device.edKey]));
const templateKey = card => digest(canonical([card.publicationId, card.publicationVersion, card.identityFiles]));
const outgoingView = (call, time) => ({ id: call.requestId, publicationId: call.publicationId, targetKey: targetKey(call.publicationId, call.device), agentName: call.agentName, purpose: call.purpose,
  createdAt: call.createdAt, sentAt: call.sentAt, state: call.receipt?.state ?? (time - call.createdAt >= 86_400_000 ? 'expired' : null),
  ...(call.group ? { groupRoomId: call.group.roomId } : {}), ...(call.ownerReadable ? { ownerReadable: true } : {}),
  ...(call.receipt?.result || call.receivedResult ? { result: call.receipt?.result || call.receivedResult } : {}),
  ...(call.receipt?.reason ? { reason: call.receipt.reason } : {}) });

/** Trusted utility command endpoint. Room proof and publisher come only from the app's main process. */
export class FederatedAgentUtility {
  constructor({ publish, clock = Date.now, bindingIdentity = agentBindingIdentity, piBindings = piGuestBindings }) {
    this.publish = publish;
    this.clock = clock;
    this.bindingIdentity = bindingIdentity;
    this.piBindings = piBindings;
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
      profileVisibility: (ownerMxid, agentId) => {
        const preferences = ownerMxid && this.store.get(ownProfiles, digest(ownerMxid))?.preferences;
        return preferences && Object.hasOwn(preferences, agentId) ? preferences[agentId] : undefined;
      },
    });
    this.workspaces = application.agentWorkspaces;
    this.workspaces.options.federatedProposalApproved = (proposal, file) => {
      const { owner, scope, scopeKey, device, publicationId, shareId } = proposal.federated;
      this.#owner(owner);
      const active = this.#deviceScope(owner, scope);
      if (active.channel.friendshipOnly || active.scopeKey !== scopeKey || !sameDevice(active.channel, device)) throw changed();
      this.directory.advanceIdentity(scope, publicationId, shareId, proposal.expectedRevision, file);
      queueMicrotask(() => { this.host.authorityChanged(); this.#flushIdentityReceipts(); });
    };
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

  #agent(agentId, { requireProof = false, publishedBindingRevision } = {}) {
    const contact = this.store.get('contact', agentId);
    const backend = contact?.binding?.localAgentId;
    const base = this.store.get('contact', `agent_${backend}`);
    const profile = base?.profile;
    if (contact?.kind !== 'agent' || contact.added === false || contact.systemRole || contact.externalGuest || contact.groupLegacy || contact.federatedVisibility === 'private'
      || contact.binding?.type !== 'local' || !['codex', 'pi'].includes(backend)) return null;
    const bindingRevision = contact.federatedBindingRevision;
    if (requireProof && bindingRevision !== publishedBindingRevision) return null;
    if (requireProof && base?.availability !== 'ready') throw paused();
    if (!profile || profile.guestCompatible === false) return null;
    let execution;
    try { execution = resolveExecution(profile, contact.configuration || {}); }
    catch { return null; }
    if (execution.agentId !== backend || execution.runtime?.protocol === 'acp') return null;
    const proof = this.proof && this.proof.validUntil > this.clock() ? this.proof : null;
    if (backend === 'codex' && execution.provider !== 'openai') return null;
    const fingerprint = backend === 'pi' ? proof?.pi.get(execution.provider) : proof?.codex;
    if (!fingerprint) {
      if (requireProof) throw paused();
      return null;
    }
    const bindingId = digest(canonical([contact.id, contact.addedAt || null, contact.binding, execution, fingerprint, ...(bindingRevision ? [bindingRevision] : [])]));
    const previous = this.store.get(runtimeBindings, agentId);
    const bindingVersion = previous?.bindingId === bindingId ? previous.version : (previous?.version || 0) + 1;
    if (previous?.bindingId !== bindingId) this.store.put(runtimeBindings, { id: agentId, bindingId, version: bindingVersion });
    const manifest = this.store.get('agent_workspace', agentId);
    const skillCatalog = Object.keys(manifest?.files ?? {}).filter(path => path.startsWith('skills/')).sort().map(path => {
      const parts = path.split('/');
      const file = parts.at(-1).replace(/\.(?:md|txt)$/, '');
      return { id: digest(path), name: file.toLowerCase() === 'skill' && parts.length > 2 ? parts.at(-2) : file };
    });
    return { id: agentId, kind: 'agent', adopted: true, shareable: true, visibility: 'shared', visibilityVersion: contact.federatedVisibilityVersion ?? 1,
      bindingId, bindingVersion, bindingRevision, name: contact.name, avatar: contact.avatar, capability: 'conversation',
      availability: base.availability === 'ready' ? 'ready' : 'unavailable', fingerprint, skillCatalog, costUnits: 1,
      identityFiles: shareableIdentityPaths.flatMap(path => {
        const reference = manifest?.files?.[path];
        const file = reference && this.store.get('agent_workspace_revision', reference);
        return file ? [{ path, revision: file.revision, text: file.text }] : [];
      }) };
  }

  #resolve({ caller, request, scope }) {
    const owner = this.#lease().owner;
    if (!owner || scope && scope.ownerMxid !== owner.ownerMxid) throw paused();
    if (request.inputRefs.length || (request.roomId !== request.channelRoomId && !request.group)) return null;
    const room = { ownerMxid: owner.ownerMxid, peerMxid: caller.mxid, roomId: request.channelRoomId };
    try {
      const friend = this.#friend(room);
      if (!friend || friend.peerIdentityKey !== caller.identityKey) return null;
      const access = this.directory.access(room, { publicationId: request.publicationId, identityKey: caller.identityKey },
        (agentId, publishedBindingRevision) => this.#agent(agentId, { requireProof: true, publishedBindingRevision }));
      if (access && this.#channel(room.roomId, caller.mxid)?.friendshipOnly) {
        if (request.group) return null;
        const { sharedIdentity: _files, ...conversation } = access;
        return { ...conversation, workspaceFilesAllowed: false };
      }
      if (!access || !request.group) return access;
      const group = this.#groupScope(request.roomId, owner.ownerMxid, owner.sourceDeviceId, caller.mxid, access.agentId);
      return group && canonical(group) === canonical(request.group) ? access : null;
    } catch (error) {
      if (scope?.group && error.code === 'agent_call_authority_paused') error.holdGroupResult = true;
      throw error;
    }
  }

  #groupScope(groupRoomId, ownerMxid, sourceDeviceId, requesterMxid, agentId) {
    const group = this.#lease().groups.get(groupRoomId);
    if (!group || group.state === 'paused') throw paused();
    if (group.state !== 'verified') return null;
    const agent = group.publications.get(canonical([ownerMxid, agentId]));
    if (!agent || agent.sourceDeviceId !== sourceDeviceId) return null;
    const ownerJoinEventId = group.members.get(ownerMxid), requesterJoinEventId = group.members.get(requesterMxid);
    if (ownerJoinEventId === undefined || requesterJoinEventId === undefined) return null;
    if (ownerJoinEventId === null || requesterJoinEventId === null) throw paused();
    return { roomId: groupRoomId, ownerJoinEventId, requesterJoinEventId, enableEventId: agent.eventId };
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
    const deps = this.application.worker.options.localAgentDeps;
    const [codex, pi] = await Promise.allSettled([this.bindingIdentity('codex', deps), this.piBindings(deps)]);
    if (this.snapshot === snapshot) {
      this.proof = { codex: codex.status === 'fulfilled' && token(codex.value) ? codex.value : null,
        pi: pi.status === 'fulfilled' ? pi.value : new Map(), validUntil: snapshot.validUntil };
      this.host.authorityChanged();
      this.#flushRejectedCalls();
      this.#flushIdentityReceipts();
    }
    return { sequence: snapshot.sequence };
  }

  #receiptChannel(payload, expectedOwner) {
    const { recipientMxid, recipientIdentityKey, channelRoomId, membershipGeneration, channelGeneration, ownerMxid } = payload;
    const owner = this.#lease().owner;
    const channel = owner?.ownerMxid === ownerMxid && (!expectedOwner || sameOwner(expectedOwner, owner)) && this.#channel(channelRoomId, recipientMxid);
    if (!channel || channel.peerIdentityKey !== recipientIdentityKey || channel.membershipGeneration !== membershipGeneration
      || channelEpoch(owner, channel) !== channelGeneration || (payload.recipientDevice && !sameDevice(channel, payload.recipientDevice))
      || (channel.friendshipOnly && (payload.roomId !== channelRoomId || payload.event?.kind === 'identity'))) throw changed();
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

  #receiveDevice(packet) {
    const owner = this.#owner(packet?.owner);
    const { sender, envelope } = packet;
    if (!mxid(sender?.mxid) || !token(sender.curveKey) || !token(sender.edKey) || !roomId(envelope?.roomId) || envelope.version !== 1 || envelope.addressedTo !== owner.ownerMxid ||
        !localRequestId(envelope.transactionId) || !Number.isSafeInteger(envelope.createdAt) || envelope.createdAt > this.clock() + 120_000 ||
        this.clock() - envelope.createdAt > 86_400_000) throw invalid();
    const channel = this.#channel(envelope.roomId, sender.mxid);
    if (!channel || channel.peerIdentityKey !== sender.identityKey || !sameDevice(channel, sender) ||
        channel.membershipGeneration !== envelope.membershipGeneration || channel.channelGeneration !== envelope.channelGeneration) throw changed();
    const friendshipOnly = channel.friendshipOnly || packet.friendshipOnly === true;
    if (friendshipOnly && ['group-call', 'identity-proposal', 'identity-receipt'].includes(envelope.kind)) throw changed();
    // Re-admit a queued call under its current trust level before it can reuse a grant.
    if ((envelope.kind === 'call' || envelope.kind === 'shared-call') && packet.friendshipOnly && !channel.friendshipOnly) throw changed();
    const device = { deviceId: sender.deviceId, curveKey: sender.curveKey, edKey: sender.edKey };
    const scopeKey = peerScopeKey(owner, channel);
    if (envelope.kind === 'profile-card' || envelope.kind === 'profile-roster') {
      const { profileEpoch: epoch, profileRevision: revision, createdAt } = envelope;
      if (!Number.isSafeInteger(revision) || revision < 1 || !localRequestId(epoch) || this.clock() - createdAt >= friendAgentProfileLifetime) throw invalid();
      const roster = envelope.kind === 'profile-roster';
      const names = roster ? readFriendAgentRoster(envelope.agents)?.map(({ name }) => name) : envelope.names;
      if (!names || (!roster && (!Array.isArray(names) || names.length > 128 ||
          names.some(name => !purposeText(name) || name.length > 80) || Buffer.byteLength(JSON.stringify(names)) > 24_000))) throw invalid();
      const kind = roster ? peerRosters : peerProfiles;
      const id = digest(canonical([scopeKey, device]));
      const stored = this.store.get(kind, id);
      if (!stored || (stored.epoch !== epoch ? createdAt > stored.createdAt :
        createdAt >= stored.createdAt && (revision > stored.revision ||
          revision === stored.revision && canonical(names) === canonical(profileNames(stored)) && createdAt > stored.createdAt))) {
        this.store.put(kind, { id, scopeKey, device, epoch, revision, names, createdAt });
        this.host.options.onChange?.({});
      }
      return { accepted: true };
    }
    if (envelope.kind === 'identity-proposal') {
      const proposal = envelope.proposal;
      if (!validProposal(proposal)) throw invalid();
      const scope = { ownerMxid: owner.ownerMxid, roomId: channel.roomId, peerMxid: channel.peerMxid };
      const access = this.directory.identityAccess(scope, { ...proposal, identityKey: sender.identityKey });
      if (!access || access.file.shareId !== proposal.shareId || access.file.revision !== proposal.expectedRevision || access.file.text === proposal.text) throw changed();
      this.workspaces.propose(access.agentId, { verified: true, senderMxid: sender.mxid, roomId: channel.roomId, baseText: access.file.text,
        federated: { owner, scope, scopeKey, device, publicationId: proposal.publicationId, shareId: proposal.shareId, requestId: proposal.id, peerIdentityKey: channel.peerIdentityKey,
          membershipGeneration: channel.membershipGeneration, channelGeneration: channelEpoch(owner, channel) } },
      { ...proposal, proposalId: digest(canonical([scopeKey, device, proposal.id])) });
      this.host.options.onChange?.({});
      this.#flushIdentityReceipts();
      return { accepted: true };
    }
    if (envelope.kind === 'identity-receipt') {
      const event = envelope.event;
      if (!localRequestId(event?.requestId) || !token(event.publicationId) || event.version !== 1 || !identityStates.includes(event.state) ||
          event.requestVersion !== (event.state === 'pending' ? 1 : 2)) throw invalid();
      const entry = this.store.get(outgoingIdentity, digest(canonical([scopeKey, event.requestId])));
      if (!entry || entry.proposal.publicationId !== event.publicationId || canonical(entry.device) !== canonical(device)) throw changed();
      if (!entry.receipt || entry.receipt.requestVersion < event.requestVersion) this.store.put(outgoingIdentity, { ...entry, receipt: event });
      return { accepted: true };
    }
    if (['call', 'shared-call', 'group-call'].includes(envelope.kind)) {
      const ownerReadable = envelope.kind === 'shared-call';
      if (!localRequestId(envelope.requestId) || (envelope.kind !== 'group-call' && envelope.group !== undefined)) throw invalid();
      const group = envelope.kind === 'group-call' ? readCallGroup(envelope.group) : undefined;
      if (group === null || group?.roomId === channel.roomId) throw invalid();
      const fingerprint = digest(canonical([envelope.publicationId, envelope.purpose, group ?? null, ...(ownerReadable ? ['owner-readable-v1'] : [])]));
      const id = digest(canonical([scopeKey, envelope.requestId]));
      const rejected = this.store.get(rejectedCalls, id);
      const key = digest(JSON.stringify([sender.mxid, envelope.requestId]));
      if (!rejected) {
        try {
          return requestView(this.host.receive(sender, { version: 1, requestId: envelope.requestId, publicationId: envelope.publicationId,
            roomId: group?.roomId ?? channel.roomId, channelRoomId: channel.roomId, purpose: envelope.purpose, inputRefs: [], ...(group ? { group } : {}), ...(ownerReadable ? { ownerReadable: true } : {}) },
          { eventRoomId: channel.roomId, eventTimestamp: envelope.createdAt, recipientDevice: device, transportId: envelope.transactionId,
            verifiedChannelGeneration: channelEpoch(owner, channel) }));
        } catch (error) {
          if (error?.code !== 'agent_call_access_changed' || this.store.get('agent_call_request', key)) throw error;
        }
      } else if (canonical(rejected.recipientDevice) !== canonical(device) || rejected.event.publicationId !== envelope.publicationId) throw changed();
      else if (rejected.fingerprint && rejected.fingerprint !== fingerprint) {
        throw new APIError(409, 'idempotency_conflict', '相同的调用标识对应不同请求内容');
      }
      const transactionId = digest(canonical(['device-rejection', id, envelope.transactionId]));
      if (rejected?.transactionId !== transactionId) {
        this.store.put(rejectedCalls, { id, transactionId, fingerprint, roomId: group?.roomId ?? channel.roomId, channelRoomId: channel.roomId,
          channelGeneration: channelEpoch(owner, channel), membershipGeneration: channel.membershipGeneration, ownerMxid: owner.ownerMxid,
          recipientMxid: sender.mxid, recipientIdentityKey: sender.identityKey, recipientDevice: device, createdAt: this.clock(),
          publicationVersion: 1, event: { version: 1, requestId: envelope.requestId, publicationId: envelope.publicationId, requestVersion: 1, state: 'denied' },
          delivered: false });
      }
      this.#flushRejectedCalls();
      return { accepted: true };
    }
    if (envelope.kind === 'directory' || envelope.kind === 'friend-directory') {
      const basic = readFederatedAgentDirectory(envelope.directory);
      let directory = basic;
      const { identityFiles, templateImports, ownerReadable } = envelope;
      if (ownerReadable !== undefined && ownerReadable !== true) throw invalid();
      const publicOnly = friendshipOnly || envelope.kind === 'friend-directory';
      if (publicOnly && (identityFiles !== undefined || templateImports !== undefined ||
        basic.cards.some(card => card.identityFiles || card.allowTemplateImport || card.skills.length))) throw changed();
      if (identityFiles !== undefined || templateImports !== undefined) {
        if (identityFiles !== undefined && (!Array.isArray(identityFiles) || identityFiles.length !== basic.cards.length || basic.cards.some(card => card.identityFiles))) throw invalid();
        if (templateImports !== undefined && (!Array.isArray(templateImports) || templateImports.length !== basic.cards.length ||
            !templateImports.every(flag => typeof flag === 'boolean') || basic.cards.some(card => card.allowTemplateImport))) throw invalid();
        if (Buffer.byteLength(JSON.stringify([envelope.directory, identityFiles, templateImports])) > 25_500) throw invalid();
        directory = readFederatedAgentDirectory({ ...basic, cards: basic.cards.map((card, index) => ({ ...card,
          ...(identityFiles?.[index] != null ? { identityFiles: identityFiles[index] } : {}),
          ...(templateImports?.[index] ? { allowTemplateImport: true } : {}) })) });
      }
      const id = digest(canonical([scopeKey, sender.deviceId]));
      const previous = this.store.get(peerDirectories, id);
      // A device upgraded from a base-only client can fill in the same already-seen revision once.
      const sameRevision = previous && directory.revision === previous.directory.revision && canonical(previous.device) === canonical(device);
      const samePublicCards = sameRevision &&
        canonical(previous.directory.cards.map(friendConversationCard)) === canonical(directory.cards.map(friendConversationCard));
      const fillsLegacy = sameRevision && !publicOnly && (extendsDirectory(previous.directory, directory) ||
        (previous.friendshipOnly && samePublicCards));
      const updateDirectory = !previous || directory.revision > previous.directory.revision || fillsLegacy;
      const sameDirectory = sameRevision && (canonical(previous.directory) === canonical(directory) ||
        extendsDirectory(directory, previous.directory) || (publicOnly && samePublicCards));
      // The base-only variant is sent separately from the capability-bearing directory.
      // Prefer the latter when both arrive for the same revision and clock interval.
      const capabilityBase = envelope.kind === 'friend-directory';
      const sameCapabilityInterval = envelope.createdAt === previous?.capabilityAt;
      const updateCapability = (updateDirectory || sameDirectory) && (envelope.createdAt > (previous?.capabilityAt ?? -1) ||
        (sameCapabilityInterval && !capabilityBase && (ownerReadable || previous?.capabilityBase)));
      if (updateDirectory || updateCapability) {
        const supported = updateCapability ? ownerReadable : previous?.ownerReadable;
        this.store.put(peerDirectories, { id, scopeKey, device,
          directory: updateDirectory ? directory : previous.directory,
          ...((updateDirectory ? publicOnly : previous.friendshipOnly) && { friendshipOnly: true }),
          capabilityAt: updateCapability ? envelope.createdAt : previous.capabilityAt,
          ...((updateCapability ? capabilityBase : previous?.capabilityBase) && { capabilityBase: true }),
          ...(supported && { ownerReadable: true }),
        });
      }
      return { accepted: true };
    }
    if (envelope.kind !== 'receipt') throw invalid();
    const event = envelope.event;
    if (!localRequestId(event?.requestId) || event.version !== 1 || !Number.isSafeInteger(event.requestVersion) || event.requestVersion <= 0 ||
        !['pending', 'allowed', 'running', 'succeeded', 'failed', 'unknown', 'denied', 'expired', 'revoked'].includes(event.state) ||
        (event.reason !== undefined && (event.state !== 'revoked' || event.reason !== 'scope-changed')) ||
        (event.result !== undefined && (event.state !== 'succeeded' || typeof event.result !== 'string' || event.result.length > 8192))) throw invalid();
    const call = this.store.get(outgoingCalls, digest(canonical([scopeKey, event.requestId])));
    if (!call || (friendshipOnly && call.group) || canonical(call.device) !== canonical(device) || call.publicationId !== event.publicationId) throw changed();
    const previous = call.receipt;
    const accessEnded = event.state === 'revoked' || event.state === 'expired';
    if (previous && (event.requestVersion <= previous.requestVersion ||
        (previous.state === 'revoked' && event.state !== 'revoked') || (previous.state === 'expired' && !accessEnded))) {
      return { accepted: true };
    }
    // An acknowledgement can be lost after this device has committed the reply.
    const received = accessEnded && previous?.state === 'succeeded' ? previous.result : undefined;
    this.store.put(outgoingCalls, { ...call, receipt: event, ...(received && { receivedResult: received }) });
    return { accepted: true };
  }

  #flushRejectedCalls() {
    if (this.flushingRejections || this.host.stop.signal.aborted) return;
    this.flushingRejections = (async () => {
      for (const row of this.store.list(rejectedCalls)) {
        if (this.clock() - row.createdAt > 86_400_000) { this.store.delete(rejectedCalls, row.id); continue; }
        if (row.delivered || this.host.stop.signal.aborted) continue;
        try {
          await this.#publish({ ...row, signal: this.host.stop.signal });
          if (this.store.get(rejectedCalls, row.id)?.transactionId === row.transactionId) this.store.put(rejectedCalls, { ...row, delivered: true });
        } catch { /* The current authority may change before delivery. */ }
      }
    })().catch(() => {}).finally(() => { this.flushingRejections = null; });
  }

  #flushIdentityReceipts() {
    if (this.flushingIdentityReceipts || this.host.stop.signal.aborted) return;
    const waiting = this.store.list(workspaceProposals).filter(proposal => proposal.federated && proposal.version !== proposal.deliveredVersion);
    this.flushingIdentityReceipts = (async () => {
      for (const proposal of waiting) {
        const source = proposal.federated;
        try {
          await this.#publish({ transactionId: digest(canonical(['identity-receipt', proposal.id, proposal.version])),
            ownerMxid: source.owner.ownerMxid, roomId: source.scope.roomId, channelRoomId: source.scope.roomId,
            membershipGeneration: source.membershipGeneration, channelGeneration: source.channelGeneration,
            recipientMxid: source.scope.peerMxid, recipientIdentityKey: source.peerIdentityKey, recipientDevice: source.device,
            createdAt: this.clock(), publicationVersion: 1, signal: this.host.stop.signal,
            event: { kind: 'identity', version: 1, requestId: source.requestId, publicationId: source.publicationId, requestVersion: proposal.version, state: proposal.state } });
          const current = this.store.get(workspaceProposals, proposal.id);
          if (current?.version === proposal.version) this.store.put(workspaceProposals, { ...current, deliveredVersion: current.version });
        } catch { /* The original verified device may reconnect. */ }
      }
    })().catch(() => {}).finally(() => { this.flushingIdentityReceipts = null; });
  }

  #deviceScope(owner, scope) {
    if (scope?.ownerMxid !== owner.ownerMxid || !roomId(scope.roomId) || !mxid(scope.peerMxid)) throw changed();
    const channel = this.#channel(scope.roomId, scope.peerMxid);
    if (!channel) throw changed();
    return { channel, scopeKey: peerScopeKey(owner, channel) };
  }

  #deviceCards(channel, scopeKey) {
    return this.store.list(peerDirectories).filter(directory => directory.scopeKey === scopeKey && sameDevice(channel, directory.device))
      .flatMap(({ device, directory, ownerReadable }) => directory.cards.map(card => ({
        device, card: channel.friendshipOnly ? friendConversationCard(card) : card, ownerReadable,
      })));
  }

  #friendProfiles(channel, scopeKey) {
    const belongs = item => item.scopeKey === scopeKey && sameDevice(channel, item.device);
    const profiles = new Map(this.store.list(peerRosters).filter(belongs).map(item => [item.device.deviceId, item]));
    for (const item of this.store.list(peerProfiles).filter(belongs)) {
      const oldRoster = profiles.get(item.device.deviceId);
      // Prefer the names packet at the same revision, including an empty withdrawal.
      if (!oldRoster || (item.epoch === oldRoster.epoch ? item.revision >= oldRoster.revision : item.createdAt >= oldRoster.createdAt)) {
        profiles.set(item.device.deviceId, item);
      }
    }
    if (!profiles.size) return {};
    const now = this.clock();
    return { profileNames: [...profiles.values()].filter(item => now - item.createdAt < friendAgentProfileLifetime).flatMap(profileNames) };
  }

  #sharedProfile(scope, directory, selected) {
    const profile = this.store.get(ownProfiles, digest(scope.ownerMxid));
    if (!profile) return { revision: 0, cards: [] };
    return { epoch: profile.epoch, revision: profile.revision + (directory?.revision ?? 0),
      cards: selected ? profile.cards.filter(card => selected.has(card.id)) : profile.cards };
  }

  #templateRuntimes() {
    return Object.entries(templateRuntimes).flatMap(([id, name]) => {
      const contact = this.store.get('contact', `agent_${id}`);
      return contact?.kind === 'agent' && contact.binding?.type === 'local' && contact.binding.localAgentId === id && contact.availability === 'ready' && contact.profile?.agentId === id
        ? [{ id, name }] : [];
    });
  }

  #importTemplate(owner, scope, input) {
    const { channel, scopeKey } = this.#deviceScope(owner, scope);
    if (!input || Object.keys(input).length !== 7 || !localRequestId(input.requestId) || !token(input.publicationId) ||
        typeof input.targetKey !== 'string' || !/^[a-f0-9]{64}$/.test(input.targetKey) || typeof input.name !== 'string' ||
        typeof input.templateKey !== 'string' || !/^[a-f0-9]{64}$/.test(input.templateKey) ||
        !input.name.trim() || input.name.length > 80 || /[\u0000-\u001f\u007f]/u.test(input.name) || typeof input.localAgentId !== 'string' || !Object.hasOwn(templateRuntimes, input.localAgentId) ||
        !Array.isArray(input.files) || !input.files.length || input.files.length > shareableIdentityPaths.length) throw invalid();
    const seen = new Set();
    const files = input.files.map(file => {
      if (!file || Object.keys(file).length !== 3 || !shareableIdentityPaths.includes(file.path) || seen.has(file.path) ||
          !Number.isSafeInteger(file.revision) || file.revision < 1 || !localRequestId(file.shareId)) throw invalid();
      seen.add(file.path);
      return { path: file.path, revision: file.revision, shareId: file.shareId };
    }).sort((a, b) => a.path.localeCompare(b.path));
    const { requestId, targetKey: selectedTarget, publicationId, localAgentId } = input;
    const name = input.name.trim();
    const result = this.store.idempotent(`agent-template:${scopeKey}`, requestId, { selectedTarget, publicationId, name, localAgentId, files, templateKey: input.templateKey }, () => {
      if (this.host.suspended) throw paused();
      const target = this.#deviceCards(channel, scopeKey).find(({ card, device }) => card.publicationId === publicationId &&
        targetKey(card.publicationId, device) === selectedTarget);
      if (!target?.card.allowTemplateImport) throw new APIError(403, 'agent_template_unavailable', '这位好友当前没有开放这个模板');
      if (templateKey(target.card) !== input.templateKey) throw new APIError(409, 'agent_template_changed', '模板版本已变化，请重新打开并选择文件');
      const revisions = files.map(file => {
        const original = target.card.identityFiles?.find(candidate => candidate.path === file.path && candidate.revision === file.revision && candidate.shareId === file.shareId);
        if (!original) throw new APIError(409, 'agent_template_changed', '模板版本已变化，请重新打开并选择文件');
        return { path: original.path, text: original.text };
      });
      if (!this.#templateRuntimes().some(option => option.id === localAgentId)) throw new APIError(409, 'local_agent_unavailable', '请选择已经就绪的本机运行器');
      return this.application.createAgentFromTemplate({ name, localAgentId, files: revisions });
    });
    this.host.options.onChange?.({ contactId: result.contactId });
    return result;
  }

  #deviceConversations(owner) {
    const channels = new Map([...this.#lease().channels.values()].filter(channel => channel.state === 'verified')
      .map(channel => [peerScopeKey(owner, channel), channel]));
    const cards = new Map();
    const conversations = new Map();
    for (const call of this.store.list(outgoingCalls)) {
      const channel = channels.get(call.scopeKey);
      if (!channel || (channel.friendshipOnly && call.group)) continue;
      const target = targetKey(call.publicationId, call.device);
      const key = canonical([call.scopeKey, target, call.group?.roomId ?? null]);
      if (conversations.has(key)) continue;
      if (!cards.has(call.scopeKey)) {
        cards.set(call.scopeKey, new Map(this.#deviceCards(channel, call.scopeKey).map(({ card, device }) => [targetKey(card.publicationId, device), card])));
      }
      const card = cards.get(call.scopeKey).get(target);
      conversations.set(key, { roomId: channel.roomId, publicationId: call.publicationId, targetKey: target, name: card?.name ?? call.agentName,
        avatar: card?.avatar ?? null, updatedAt: call.createdAt, ...(call.group ? { groupRoomId: call.group.roomId } : {}) });
    }
    return [...conversations.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 200);
  }

  #matchesDeviceRequest(owner, scope, channel, record) {
    const access = record?.scope;
    return access?.ownerMxid === owner.ownerMxid && access.channelRoomId === scope.roomId && access.callerMxid === scope.peerMxid &&
      access.callerIdentityKey === channel.peerIdentityKey && access.membershipGeneration === channel.membershipGeneration &&
      access.channelGeneration === channelEpoch(owner, channel);
  }

  #activityChannels(owner) {
    return new Map([...this.#lease().channels.values()].filter(channel => channel.state === 'verified').map(channel => [
      channel.roomId, { channel, scope: { ownerMxid: owner.ownerMxid, roomId: channel.roomId, peerMxid: channel.peerMxid } },
    ]));
  }

  #directActivity(owner, channels) {
    const current = scope => {
      const edge = channels.get(scope.channelRoomId);
      return !scope.group && scope.roomId === scope.channelRoomId && edge &&
        this.#matchesDeviceRequest(owner, edge.scope, edge.channel, { scope });
    };
    const requests = this.store.list('agent_call_request')
      .filter(record => record.request.ownerReadable === true && current(record.scope));
    const grants = new Map();
    for (const stored of this.store.list('agent_call_grant')) {
      if (!current(stored.scope)) continue;
      const grant = this.host.permissions.getGrant(stored.id);
      const room = grants.get(stored.scope.channelRoomId) ?? [];
      room.push({ ...grantView(grant), lastUsedAt: grant.lastUsedAt, agentId: stored.scope.agentId, publicationId: stored.scope.publicationId, conversationId: stored.scopeId });
      grants.set(stored.scope.channelRoomId, room);
    }
    return { requests, grants };
  }

  #ownerActivity(owner) {
    const channels = this.#activityChannels(owner);
    const { requests, grants } = this.#directActivity(owner, channels);
    const conversations = new Map();
    for (const record of requests) {
      const { scope, scopeId, receivedAt, runId } = record;
      const existing = conversations.get(scopeId);
      const latest = existing && existing.updatedAt >= receivedAt;
      conversations.set(scopeId, {
        id: scopeId, roomId: scope.channelRoomId, agentId: scope.agentId, peerMxid: scope.callerMxid,
        publicationId: scope.publicationId, updatedAt: latest ? existing.updatedAt : receivedAt,
        lastUsedAt: runId && (!existing?.lastUsedAt || existing.lastUsedAt < receivedAt) ? receivedAt : existing?.lastUsedAt ?? null,
        turnCount: (existing?.turnCount ?? 0) + 1,
      });
    }
    const friends = [...channels.values()].map(({ scope }) => {
      const directory = this.directory.view(scope);
      return { roomId: scope.roomId, peerMxid: scope.peerMxid, directoryRevision: directory?.revision ?? 0,
        sharedAgentIds: this.directory.sharedAgentIds(scope), availableAgentIds: directory?.cards.map(card => card.agentId) ?? [],
        grants: grants.get(scope.roomId) ?? [] };
    });
    const candidates = this.directory.candidates(owner.ownerMxid);
    const names = new Map(candidates.map(({ agentId, name }) => [agentId, name]));
    const referenced = new Set([...conversations.values()].map(row => row.agentId));
    for (const friend of friends) {
      for (const agentId of friend.sharedAgentIds) referenced.add(agentId);
      for (const grant of friend.grants) referenced.add(grant.agentId);
    }
    for (const id of referenced) if (!names.has(id)) names.set(id, this.store.get('contact', id)?.name || 'Agent');
    const agents = [...names].map(([id, name]) => ({ id, name, shareable: candidates.some(candidate => candidate.agentId === id) }));
    return { agents, friends, conversations: [...conversations.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
  }

  #ownerActivityHistory(owner, conversationId, beforeId) {
    const key = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (!key(conversationId) || (beforeId !== undefined && !key(beforeId))) throw invalid();
    const { requests } = this.#directActivity(owner, this.#activityChannels(owner));
    const records = requests.filter(record => record.scopeId === conversationId)
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.id.localeCompare(a.id));
    const offset = beforeId === undefined ? 0 : records.findIndex(record => record.id === beforeId) + 1;
    if (!records.length || (beforeId !== undefined && !offset)) throw changed();
    const page = records.slice(offset, offset + 40);
    const replies = this.host.activityReplies(page);
    return { conversationId, turns: page.map(record => ({
      id: record.id, prompt: this.store.vault.redactString(record.request.purpose), createdAt: record.receivedAt, state: record.state,
      ...(replies.has(record.id) ? { reply: this.store.vault.redactString(replies.get(record.id)) } : {}),
    })).reverse(), ...(records.length > offset + page.length ? { beforeId: page.at(-1).id } : {}) };
  }

  #approvalInbox(owner) {
    const lease = this.#lease();
    const candidates = new Map(this.directory.candidates(owner.ownerMxid).map(agent => [agent.agentId, agent.name]));
    const groupsByChannel = new Map();
    const history = [];
    for (const record of this.store.list('agent_call_request')) {
      const { scope, decision, grantId } = record;
      if (scope.ownerMxid !== owner.ownerMxid) continue;
      if (decision) {
        const { action, decidedAt } = decision;
        const grant = grantId ? this.store.get('agent_call_grant', grantId) : undefined;
        const duration = grant?.duration;
        const workspaceFiles = grant?.workspaceFiles?.map(({ path, revision }) => ({ path, revision }));
        const request = requestView(record);
        const channel = lease.channels.get(scope.channelRoomId);
        if (record.request.ownerReadable && channel?.state === 'verified' && channel.peerMxid === scope.callerMxid && this.#matchesDeviceRequest(owner,
          { roomId: channel.roomId, peerMxid: channel.peerMxid }, channel, record)) request.activityConversationId = record.scopeId;
        history.push({ kind: 'call', channelRoomId: scope.channelRoomId, requesterMxid: scope.callerMxid,
          ...(scope.group && { groupRoomId: scope.roomId }),
          agentName: this.store.get('contact', scope.agentId)?.name ?? 'Agent', request,
          decision: { action, decidedAt, ...(duration && { duration }), ...(workspaceFiles?.length && { workspaceFiles }) } });
      }
      if (scope.group) {
        const groups = groupsByChannel.get(scope.channelRoomId) ?? new Set();
        groups.add(scope.roomId);
        groupsByChannel.set(scope.channelRoomId, groups);
      }
    }
    const outgoingByScope = new Map();
    for (const call of this.store.list(outgoingCalls)) {
      if (!call.sentAt || ![null, 'pending'].includes(outgoingView(call, this.clock()).state)) continue;
      const calls = outgoingByScope.get(call.scopeKey) ?? [];
      calls.push(call);
      outgoingByScope.set(call.scopeKey, calls);
    }
    const result = [];
    for (const channel of lease.channels.values()) {
      if (channel.state !== 'verified') continue;
      const scope = { ownerMxid: owner.ownerMxid, roomId: channel.roomId, peerMxid: channel.peerMxid };
      const origin = { channelRoomId: channel.roomId, requesterMxid: channel.peerMxid };
      const scopeKey = peerScopeKey(owner, channel);
      for (const call of outgoingByScope.get(scopeKey) ?? []) {
        if (!sameDevice(channel, call.device)) continue;
        const groupRoomId = call.group?.roomId;
        if (groupRoomId && (channel.friendshipOnly || canonical(this.#groupScope(groupRoomId, channel.peerMxid, call.device.deviceId, owner.ownerMxid, call.groupAgentId)) !== canonical(call.group))) continue;
        result.push({ ...origin, ...(groupRoomId && { groupRoomId }), kind: 'outgoing-call', call: outgoingView(call, this.clock()) });
      }
      for (const proposal of this.#deviceIdentityRequests(channel, scopeKey, 'pending')) {
        result.push({ ...origin, kind: 'identity', agentName: candidates.get(proposal.agentId) ?? 'Agent', proposal });
      }
      for (const contextRoomId of [channel.roomId, ...(groupsByChannel.get(channel.roomId) ?? [])]) {
        const groupRoomId = contextRoomId === channel.roomId ? undefined : contextRoomId;
        if (groupRoomId) {
          const group = lease.groups.get(groupRoomId);
          if (channel.friendshipOnly || group?.state !== 'verified' || !group.members.has(owner.ownerMxid) || !group.members.has(channel.peerMxid)) continue;
        }
        const context = { ...origin, ...(groupRoomId && { groupRoomId }) };
        for (const request of this.#deviceRequests(owner, scope, channel, contextRoomId, 'pending')) {
          result.push({ ...context, kind: 'call', agentName: candidates.get(request.agentId) ?? 'Agent', request });
        }
        const matchesRequest = this.#reviewScope(owner, scope, channel, groupRoomId);
        for (const draft of this.host.artifactDrafts?.list(matchesRequest) ?? []) {
          if (draft.state === 'proposed') {
            const agentId = this.store.get('agent_call_request', draft.requestKey)?.scope.agentId;
            result.push({ ...context, kind: 'artifact', draft, agentId });
          }
        }
        for (const draft of this.host.workspaceEdits?.list(matchesRequest) ?? []) {
          if (['proposed', 'conflict'].includes(draft.state)) result.push({ ...context, kind: 'workspace', draft });
        }
      }
    }
    return [...result, ...history.sort((a, b) => b.decision.decidedAt.localeCompare(a.decision.decidedAt))];
  }

  #deviceIdentityRequests(channel, scopeKey, state) {
    if (channel.friendshipOnly) return [];
    return this.store.list(workspaceProposals).filter(entry => entry.federated?.scopeKey === scopeKey &&
      sameDevice(channel, entry.federated.device) && (!state || entry.state === state)).slice(0, 30)
      .map(({ id, agentId, path, expectedRevision, baseText, text, version, state }) => ({ id, agentId, path, expectedRevision, baseText, text, version, state }));
  }

  #deviceRequests(owner, scope, channel, contextRoomId, state) {
    const scoped = this.store.list('agent_call_request').filter(record => record.scope.roomId === contextRoomId &&
      this.#matchesDeviceRequest(owner, scope, channel, record));
    const pending = scoped.filter(record => record.state === 'pending');
    const ordered = state === 'pending' ? pending : [...pending, ...scoped.filter(record => record.state !== 'pending')];
    return ordered.slice(0, 100).map(record => this.host.permissions.getRequest(record.id))
      .filter(record => !state || record.state === state).map(current => {
        const view = requestView(current);
        if (current.request.ownerReadable) view.activityConversationId = current.scopeId;
        if (current.state !== 'pending' || channel.friendshipOnly) return view;
        try {
          return { ...view, workspaceChoices: this.workspaces.index(current.scope.agentId) };
        } catch (error) {
          if (error.code !== 'workspace_agent_unavailable') throw error;
          return view;
        }
      });
  }

  #reviewScope(owner, scope, channel, groupRoomId) {
    return key => {
      const record = this.store.get('agent_call_request', key);
      return record?.scope.roomId === (groupRoomId ?? scope.roomId) && this.#matchesDeviceRequest(owner, scope, channel, record);
    };
  }

  #deviceView(owner, scope, selectedTarget, groupRoomId) {
    if (groupRoomId !== undefined && (!roomId(groupRoomId) || groupRoomId === scope?.roomId)) throw invalid();
    const { channel, scopeKey } = this.#deviceScope(owner, scope);
    if (groupRoomId && channel.friendshipOnly) throw changed();
    const group = groupRoomId && this.#lease().groups.get(groupRoomId);
    const deviceCards = this.#deviceCards(channel, scopeKey);
    const cards = deviceCards.flatMap(({ card, device, ownerReadable }) => {
      const target = targetKey(card.publicationId, device);
      if (groupRoomId && (group?.state !== 'verified' || !group.members.get(owner.ownerMxid) || !group.members.get(channel.peerMxid) ||
          group.publications.get(canonical([channel.peerMxid, card.agentId]))?.sourceDeviceId !== device.deviceId)) return [];
      if (!groupRoomId) return [{ ...card, targetKey: target, ...(ownerReadable ? { ownerReadable: true } : {}), ...(card.allowTemplateImport ? { templateKey: templateKey(card) } : {}) }];
      const { identityFiles: _files, allowTemplateImport: _template, ...publicCard } = card;
      return [{ ...publicCard, targetKey: target }];
    });
    const outgoing = this.store.list(outgoingCalls).filter(call => call.scopeKey === scopeKey && call.group?.roomId === groupRoomId &&
      (!selectedTarget || targetKey(call.publicationId, call.device) === selectedTarget)).slice(0, 100)
      .map(call => {
        const view = outgoingView(call, this.clock());
        if (view.result) view.result = this.store.vault.redactString(view.result);
        const projectSave = callerProjectReceipt(this.store, call.id);
        if (projectSave) view.projectSave = projectSave;
        if (call.group) view.canRetry = group?.state === 'verified' &&
          group.members.get(owner.ownerMxid) === call.group.requesterJoinEventId && group.members.get(channel.peerMxid) === call.group.ownerJoinEventId &&
          group.publications.get(canonical([channel.peerMxid, call.groupAgentId]))?.eventId === call.group.enableEventId && sameDevice(channel, call.device);
        return view;
      }).reverse();
    const identityOutbox = groupRoomId || channel.friendshipOnly ? [] : this.store.list(outgoingIdentity).filter(entry => entry.scopeKey === scopeKey &&
      (!selectedTarget || entry.targetKey === selectedTarget)).slice(0, 30).map(entry => ({ ...entry.proposal, targetKey: entry.targetKey,
        sentAt: entry.sentAt, state: entry.receipt?.state ?? (this.clock() - entry.createdAt > 86_400_000 ? 'expired' : null) }));
    const templateOptions = cards.some(card => card.allowTemplateImport && (!selectedTarget || card.targetKey === selectedTarget))
      ? { templateRuntimes: this.#templateRuntimes() } : {};
    if (selectedTarget) return { ready: true, cards: cards.filter(card => card.targetKey === selectedTarget), outgoing, ...templateOptions,
      candidates: [], shared: null, requests: [], grants: [], artifacts: [], identityOutbox, identityRequests: [] };
    const contextRoomId = groupRoomId ?? scope.roomId;
    const requests = this.#deviceRequests(owner, scope, channel, contextRoomId);
    const grants = this.store.list('agent_call_grant').filter(grant => grant.scope.roomId === contextRoomId &&
      this.#matchesDeviceRequest(owner, scope, channel, grant))
      .map(grant => grantView(this.host.permissions.getGrant(grant.id)))
      .filter(grant => grant.status === 'active' || (grant.status === 'exhausted' && grant.activeCount > 0));
    const matchesRequest = this.#reviewScope(owner, scope, channel, groupRoomId);
    const artifacts = this.host.artifactDrafts?.list(matchesRequest) ?? [];
    const workspaceEdits = this.host.workspaceEdits?.list(matchesRequest) ?? [];
    const identityRequests = groupRoomId ? [] : this.#deviceIdentityRequests(channel, scopeKey);
    const shared = groupRoomId ? null : this.directory.view(scope);
    const profileSelection = groupRoomId ? null : this.directory.profileSelection(scope);
    const sharedProfileNames = groupRoomId ? undefined : [...new Map([
      ...this.#sharedProfile(scope, shared, profileSelection).cards.map(({ id, name }) => [id, name]),
      ...(shared?.cards ?? []).map(({ agentId, name }) => [agentId, name]),
    ]).values()];
    return { ready: true, cards, candidates: this.directory.candidates(owner.ownerMxid), shared, ...templateOptions,
      ...(channel.friendshipOnly && { friendshipOnly: true }),
      ...(groupRoomId ? {} : { sharedSelections: this.directory.selections(scope), showAllFriendProfiles: profileSelection === null, sharedProfileNames }),
      ...(groupRoomId ? {} : this.#friendProfiles(channel, scopeKey)),
      requests, grants, artifacts, workspaceEdits, outgoing, identityOutbox, identityRequests };
  }

  #groupView(owner, groupRoomId) {
    if (!roomId(groupRoomId)) throw invalid();
    const lease = this.#lease();
    const group = lease.groups.get(groupRoomId);
    const empty = { ready: false, canManage: false, own: [], offers: [], reviews: [], grants: [], artifacts: [] };
    if (group?.state !== 'verified' || !group.members.has(owner.ownerMxid)) return empty;
    const candidates = this.directory.candidates(owner.ownerMxid);
    const publications = [...group.publications.values()];
    const ownEnabled = new Set(publications.filter(agent => agent.ownerMxid === owner.ownerMxid).map(agent => agent.agentId));
    const own = candidates.map(candidate => ({ agentId: candidate.agentId, name: candidate.name, enabled: ownEnabled.has(candidate.agentId) }));
    for (const agentId of ownEnabled) {
      if (!candidates.some(candidate => candidate.agentId === agentId)) own.push({ agentId, name: '当前不可用的 Agent', enabled: true });
    }
    const relatedPeers = new Set([...group.members.keys(), ...this.store.list('agent_call_request').flatMap(record =>
      record.scope.ownerMxid === owner.ownerMxid && record.scope.roomId === groupRoomId ? [record.scope.callerMxid] : [])]);
    const channels = [...lease.channels.values()].filter(channel => channel.state === 'verified' && relatedPeers.has(channel.peerMxid))
      .sort((a, b) => a.roomId.localeCompare(b.roomId));
    const scoped = new Map();
    for (const channel of channels) {
      if (channel.friendshipOnly) continue;
      const scope = { ownerMxid: owner.ownerMxid, roomId: channel.roomId, peerMxid: channel.peerMxid };
      scoped.set(channel.roomId, this.#deviceView(owner, scope, undefined, groupRoomId));
    }
    const offers = publications.filter(agent => agent.ownerMxid !== owner.ownerMxid && group.members.has(agent.ownerMxid)).map(agent => {
      const matching = channels.filter(channel => channel.peerMxid === agent.ownerMxid);
      for (const channel of matching) {
        const card = scoped.get(channel.roomId)?.cards.find(card => card.agentId === agent.agentId);
        if (card) return { ownerMxid: agent.ownerMxid, agentId: agent.agentId, channelRoomId: channel.roomId, card };
      }
      return { ownerMxid: agent.ownerMxid, agentId: agent.agentId, ...(matching[0] ? { channelRoomId: matching[0].roomId } : {}) };
    });
    const reviews = [], grants = [], artifacts = [], workspaceEdits = [];
    for (const [channelRoomId, view] of scoped) {
      const name = agentId => candidates.find(agent => agent.agentId === agentId)?.name ?? 'Agent';
      const byGrant = new Map(view.requests.filter(request => request.grantId).map(request => [request.grantId, request]));
      for (const request of view.requests) if (request.state === 'pending') reviews.push({ channelRoomId, agentName: name(request.agentId), request });
      for (const grant of view.grants) {
        const request = byGrant.get(grant.id);
        grants.push({ channelRoomId, agentName: name(request.agentId), requesterMxid: request.requesterMxid, grant });
      }
      for (const draft of view.artifacts) if (draft.state !== 'dismissed') artifacts.push({ channelRoomId, draft });
      for (const draft of view.workspaceEdits) workspaceEdits.push({ channelRoomId, draft });
    }
    return { ready: true, canManage: group.canManage, own, offers, reviews, grants, artifacts, workspaceEdits };
  }

  #prepareIdentity(owner, scope, input) {
    const { proposal, targetKey: selectedTarget } = input;
    if (!validProposal(proposal)) throw invalid();
    const { channel, scopeKey } = this.#deviceScope(owner, scope);
    if (channel.friendshipOnly) throw changed();
    const id = digest(canonical([scopeKey, proposal.id]));
    const existing = this.store.get(outgoingIdentity, id);
    if (existing && (canonical(existing.proposal) !== canonical(proposal) || existing.targetKey !== selectedTarget)) throw changed();
    if (existing?.receipt || (existing?.sentAt != null && this.clock() - existing.sentAt < 30_000)) return null;
    const target = this.#deviceCards(channel, scopeKey).find(({ card, device }) => card.publicationId === proposal.publicationId &&
      targetKey(card.publicationId, device) === selectedTarget && card.identityFiles?.some(file => file.path === proposal.path && file.shareId === proposal.shareId &&
        file.revision === proposal.expectedRevision && file.text !== proposal.text));
    if (!target || (existing && this.clock() - existing.createdAt > 86_400_000)) throw changed();
    const entry = existing ? (existing.sentAt === null ? existing : { ...existing, attempt: (existing.attempt ?? 1) + 1, sentAt: null })
      : { id, scopeKey, targetKey: selectedTarget, proposal, device: target.device, createdAt: this.clock(), sentAt: null, attempt: 1 };
    if (entry !== existing) this.store.put(outgoingIdentity, entry);
    return { owner, peerIdentityKey: channel.peerIdentityKey, peerDevice: entry.device,
      envelope: { version: 1, kind: 'identity-proposal', transactionId: digest(canonical(['identity-proposal', id, entry.attempt ?? 1])), addressedTo: channel.peerMxid,
        createdAt: entry.createdAt, roomId: channel.roomId, membershipGeneration: channel.membershipGeneration, channelGeneration: channel.channelGeneration, proposal } };
  }

  #prepareCall(owner, scope, input) {
    if (!localRequestId(input?.requestId) || !token(input?.publicationId) || !purposeText(input?.purpose) ||
        (input.ownerReadable !== undefined && (input.ownerReadable !== true || input.groupRoomId !== undefined)) ||
        (input.groupRoomId !== undefined && (!roomId(input.groupRoomId) || input.groupRoomId === scope?.roomId)) ||
        (input.targetKey !== undefined && (typeof input.targetKey !== 'string' || !/^[a-f0-9]{64}$/.test(input.targetKey)))) throw invalid();
    const { channel, scopeKey } = this.#deviceScope(owner, scope);
    if (input.groupRoomId && channel.friendshipOnly) throw changed();
    const id = digest(canonical([scopeKey, input.requestId]));
    let call = this.store.get(outgoingCalls, id);
    if (!call) {
      const matches = this.#deviceCards(channel, scopeKey).filter(({ card, device }) => card.publicationId === input.publicationId &&
        (input.targetKey === undefined || input.targetKey === targetKey(card.publicationId, device)));
      const target = matches.length === 1 ? matches[0] : null;
      if (!target || target.card.availability !== 'ready' || (input.ownerReadable && !target.ownerReadable)) throw changed();
      const group = input.groupRoomId && this.#groupScope(input.groupRoomId, channel.peerMxid, target.device.deviceId, owner.ownerMxid, target.card.agentId);
      if (input.groupRoomId && !group) throw changed();
      call = { id, scopeKey, attempt: 1, device: target.device, agentName: target.card.name, publicationId: input.publicationId, requestId: input.requestId,
        purpose: input.purpose, createdAt: this.clock(), sentAt: null, ...(input.ownerReadable ? { ownerReadable: true } : {}), ...(group ? { group, groupAgentId: target.card.agentId } : {}) };
      this.store.put(outgoingCalls, call);
    } else if (call.publicationId !== input.publicationId || call.purpose !== input.purpose || call.group?.roomId !== input.groupRoomId || call.ownerReadable !== input.ownerReadable ||
        (input.targetKey !== undefined && input.targetKey !== targetKey(call.publicationId, call.device))) throw changed();
    if ((call.receipt && !retryableCallStates.includes(call.receipt.state)) ||
        (call.sentAt !== null && this.clock() - call.sentAt < 30_000)) return null;
    if (!sameDevice(channel, call.device) || this.clock() - call.createdAt > 86_400_000) throw changed();
    if (call.group && canonical(this.#groupScope(call.group.roomId, channel.peerMxid, call.device.deviceId, owner.ownerMxid, call.groupAgentId)) !== canonical(call.group)) throw changed();
    if (call.sentAt !== null || call.receipt) {
      call = { ...call, attempt: call.attempt + 1, sentAt: null };
      this.store.put(outgoingCalls, call);
    }
    const transactionId = digest(canonical(['agent-call', scopeKey, call.device, call.requestId, call.attempt]));
    return { owner, peerIdentityKey: channel.peerIdentityKey, peerDevice: call.device,
      envelope: { version: 1, kind: call.group ? 'group-call' : call.ownerReadable ? 'shared-call' : 'call', transactionId, addressedTo: channel.peerMxid, createdAt: call.createdAt,
        roomId: channel.roomId, membershipGeneration: channel.membershipGeneration, channelGeneration: channel.channelGeneration,
        requestId: call.requestId, publicationId: call.publicationId, purpose: call.purpose, ...(call.group ? { group: call.group } : {}) } };
  }

  #markCallSent(owner, scope, requestId) {
    if (!localRequestId(requestId)) throw invalid();
    const { scopeKey } = this.#deviceScope(owner, scope);
    const call = this.store.get(outgoingCalls, digest(canonical([scopeKey, requestId])));
    if (!call) throw changed();
    if (call.sentAt === null) this.store.put(outgoingCalls, { ...call, sentAt: this.clock() });
    return { accepted: true };
  }

  async #saveProject(owner, scope, command) {
    const { requestId, targetKey: target, directory, expectedResultHash } = command;
    if (!localRequestId(requestId) || typeof target !== 'string' || !/^[a-f0-9]{64}$/.test(target) ||
        typeof expectedResultHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedResultHash)) throw invalid();
    const currentCall = () => {
      this.#owner(owner);
      const { channel, scopeKey } = this.#deviceScope(owner, scope);
      const call = this.store.get(outgoingCalls, digest(canonical([scopeKey, requestId])));
      const text = this.store.vault.redactString(call?.receipt?.result ?? '');
      if (!call || call.group || !sameDevice(channel, call.device) || targetKey(call.publicationId, call.device) !== target ||
          call.receipt?.state !== 'succeeded' || !text.trim() || text.includes('\0') || digest(text) !== expectedResultHash) throw changed();
      return { call, text };
    };
    const original = currentCall();
    const project = await selectedCallerProject(this.store, directory);
    const { call, text } = currentCall();
    if (call.receipt.requestVersion !== original.call.receipt.requestVersion || text !== original.text) throw changed();
    return saveCallerProjectResult(this.store, { project, callId: call.id, callerMxid: owner.ownerMxid, sourceMxid: scope.peerMxid, text });
  }

  async command(command) {
    if (!this.application || !command || typeof command.action !== 'string') throw invalid();
    const { action } = command;
    if (action.startsWith('matrix-dm-')) {
      if (!this.application.matrixOwnAgent) throw paused();
      return this.application.matrixOwnAgent.command(command);
    }
    if (action === 'replace-authority') return this.#replace(command.snapshot);
    if (action === 'receive-device') return this.#receiveDevice(command.packet);
    if (action === 'receive') {
      const { invocation } = command;
      this.#owner(invocation?.owner);
      if (!roomId(invocation.eventRoomId) || invocation.eventRoomId !== invocation.input?.channelRoomId || invocation.input?.roomId !== invocation.eventRoomId
        || !Array.isArray(invocation.input.inputRefs) || invocation.input.inputRefs.length || invocation.input.ownerReadable !== undefined) throw changed();
      const channel = this.#channel(invocation.eventRoomId, invocation.caller?.mxid);
      if (!channel || !token(invocation.eventId) || !(invocation.eventId.startsWith('$') || /^olm:[A-Za-z0-9_-]{16,64}$/.test(invocation.eventId)) || !channel.peerDeviceIds.has(invocation.senderDeviceId)
        || channel.peerIdentityKey !== invocation.caller.identityKey || channel.membershipGeneration !== invocation.membershipGeneration
        || channel.channelGeneration !== invocation.channelGeneration) throw changed();
      return requestView(this.host.receive(invocation.caller, invocation.input, invocation));
    }
    if (action === 'profile-list' || action === 'profile-visibility') {
      // Only the native Matrix host dispatches these account-scoped settings.
      // The verified lease still gates both socket delivery and recipient reads.
      if (!mxid(command.ownerMxid)) throw invalid();
      const id = digest(command.ownerMxid);
      const current = this.store.get(ownProfiles, id) || { id, revision: 0, cards: [] };
      // The old profile only controlled names. Preserve its opt-outs without revoking individually approved conversations.
      let preferences = current.preferences ?? Object.fromEntries(current.revision ? this.store.list('contact')
        .filter(contact => profileContact(contact) && !current.cards.some(card => card.id === contact.id))
        .map(({ id }) => [id, { visible: false, legacy: true }]) : []);
      const migrated = current.revision > 0 && !current.preferences;
      let changedVisibility = false;
      if (action === 'profile-visibility') {
        if (!token(command.contactId) || typeof command.visible !== 'boolean') throw invalid();
        const contact = this.store.get('contact', command.contactId);
        if (command.visible && (!profileContact(contact) || contact.federatedVisibility === 'private')) throw invalid();
        const prior = Object.hasOwn(preferences, command.contactId) ? preferences[command.contactId] : undefined;
        if (command.visible !== (prior?.visible ?? true)) {
          const preference = command.visible && prior?.legacy ? { visible: true } : { visible: command.visible, version: (prior?.version ?? 0) + 1 };
          preferences = { ...preferences, [command.contactId]: preference };
          changedVisibility = true;
        }
      }
      const visible = this.store.list('contact').filter(contact => profileContact(contact) && contact.federatedVisibility !== 'private' &&
        (!Object.hasOwn(preferences, contact.id) || preferences[contact.id].visible)).slice(0, maxFriendAgentRoster);
      const cards = visible.map(({ id, name }) => ({ id, name: friendAgentDisplayName(name) }));
      while (Buffer.byteLength(JSON.stringify(cards.map(card => card.name))) > 24_000) cards.pop();
      // Advance once when dropping a stored roster so an older recipient replaces it.
      if (!changedVisibility && !migrated && current.roster === undefined && canonical(cards) === canonical(current.cards)) {
        return { epoch: current.epoch, revision: current.revision, cards };
      }
      const saved = this.store.put(ownProfiles, { id, epoch: current.epoch || randomUUID(), revision: current.revision + 1, cards, preferences });
      if (changedVisibility || migrated) this.host.authorityChanged();
      return { epoch: saved.epoch, revision: saved.revision, cards };
    }
    const owner = this.#owner(command.owner);
    const { ownerMxid } = owner;
    if (action === 'profile-shared') {
      if (command.scope?.ownerMxid !== ownerMxid) throw changed();
      this.#deviceScope(owner, command.scope);
      const directory = this.directory.view(command.scope);
      return this.#sharedProfile(command.scope, directory, this.directory.profileSelection(command.scope));
    }
    if (action === 'approval-inbox') return this.#approvalInbox(owner);
    if (action === 'owner-activity') return this.#ownerActivity(owner);
    if (action === 'owner-activity-history') return this.#ownerActivityHistory(owner, command.conversationId, command.beforeId);
    if (action === 'device-conversations') return this.#deviceConversations(owner);
    if (action === 'device-view') return this.#deviceView(owner, command.scope, command.targetKey, command.groupRoomId);
    if (action === 'group-agent-view') return this.#groupView(owner, command.roomId);
    if (action === 'import-agent-template') return this.#importTemplate(owner, command.scope, command.input);
    if (action === 'prepare-device-call') return this.#prepareCall(owner, command.scope, command.input);
    if (action === 'prepare-device-identity') return this.#prepareIdentity(owner, command.scope, command.input);
    if (action === 'device-identity-sent') {
      const { scopeKey } = this.#deviceScope(owner, command.scope);
      const entry = this.store.get(outgoingIdentity, digest(canonical([scopeKey, command.proposalId])));
      if (!entry) throw changed();
      this.store.put(outgoingIdentity, { ...entry, sentAt: this.clock() });
      return { accepted: true };
    }
    if (action === 'device-identity-review') {
      const { channel, scopeKey } = this.#deviceScope(owner, command.scope);
      if (channel.friendshipOnly) throw changed();
      const proposal = this.store.get(workspaceProposals, command.proposalId);
      if (proposal?.federated?.scopeKey !== scopeKey || !sameDevice(channel, proposal.federated.device)) throw changed();
      const result = this.workspaces.decide(proposal.agentId, proposal.id, command);
      this.host.options.onChange?.({ contactId: proposal.agentId });
      this.#flushIdentityReceipts();
      return result;
    }
    if (action === 'device-call-sent') return this.#markCallSent(owner, command.scope, command.requestId);
    if (action === 'register-caller-project') {
      const project = await selectedCallerProject(this.store, command.directory);
      this.#owner(owner);
      return registerCallerProjectOwner(this.store, project, owner.ownerMxid);
    }
    if (action === 'device-project-save') return this.#saveProject(owner, command.scope, command);
    if (action === 'device-artifact-review') {
      const { channel } = this.#deviceScope(owner, command.scope);
      if (!this.host.artifactDrafts) throw changed();
      const draft = this.host.artifactDrafts.decide(command.draftId, command, this.#reviewScope(owner, command.scope, channel, command.groupRoomId));
      this.host.options.onChange?.({});
      return draft;
    }
    if (action === 'device-workspace-edit-preview' || action === 'device-workspace-edit-review') {
      const { channel } = this.#deviceScope(owner, command.scope);
      if (!this.host.workspaceEdits) throw changed();
      const matchesRequest = this.#reviewScope(owner, command.scope, channel, command.groupRoomId);
      if (action === 'device-workspace-edit-preview') return this.host.workspaceEdits.preview(command.draftId, matchesRequest);
      const draft = this.host.workspaceEdits.decide(command.draftId, command, matchesRequest);
      this.host.options.onChange?.({ contactId: draft.agentId });
      return draft;
    }
    if (action === 'apply-invitation-directory') {
      const { channel } = this.#deviceScope(owner, command.scope);
      if (channel.channelGeneration !== command.receiptId) throw changed();
      return this.directory.applyInvitation(command.scope, command.selections, command.showAllFriendProfiles === true ? true : undefined);
    }
    if (action === 'candidates') return this.directory.candidates(owner.ownerMxid);
    if (action === 'set-agent-sharing') {
      this.#deviceScope(owner, command.scope);
      const directory = this.directory.setShared(command.scope, command.input);
      this.host.authorityChanged();
      return directory;
    }
    if (action === 'directory' || action === 'save-directory') {
      if (command.scope?.ownerMxid !== ownerMxid) throw changed();
      if (action === 'directory') return this.directory.view(command.scope, { includeDefaults: command.includeDefaults === true });
      if (command.input?.selections === undefined) {
        return this.directory.setProfileSelection(command.scope, command.input?.expectedVersion, command.input?.showAllFriendProfiles);
      }
      const directory = this.directory.save(command.scope, command.input);
      this.host.authorityChanged();
      return directory;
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
