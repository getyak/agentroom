import { normalizeAgentAvatar } from './agent-avatar.mjs';
import { canonical } from './decisions.mjs';
import { APIError, digest, id } from './store.mjs';

const kind = 'federated_agent_directory';
const maxAgents = 30;
const maxSkills = 20;
const maxDirectoryBytes = 25_000;
const capabilities = ['conversation', 'read-only'];
const availability = ['ready', 'unavailable', 'unknown'];
const fields = (value, keys) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const identityShareId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value);
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s\x00-\x1f\x7f]/u.test(value);
const mxid = value => token(value) && /^@[^:]+:.+$/.test(value);
const roomId = value => token(value) && value.startsWith('!') && value.length > 1;
const label = (value, max) => typeof value === 'string' && value.trim() && value.trim().length <= max && !/[\x00-\x1f\x7f<>\\/]/u.test(value) ? value.trim() : null;
const publicSeed = (seed, agentId) => /^[A-Za-z0-9_.-]{1,128}$/.test(seed) || seed === `agentroom:${agentId}`;
const epochFields = ['ownerMxid', 'peerMxid', 'roomId', 'peerIdentityKey', 'membershipGeneration', 'channelGeneration', 'sourceDeviceId'];
const cardFields = ['agentId', 'publicationId', 'publicationVersion', 'name', 'avatar', 'capability', 'availability', 'skills', 'identityFiles', 'allowTemplateImport'];
export const shareableIdentityPaths = ['IDENTITY.md', 'SOUL.md', 'AGENTS.md'];
export const validIdentityText = text => typeof text === 'string' && Buffer.byteLength(text) <= 2048 && !text.includes('\0');

const badDirectory = () => new APIError(400, 'federated_agent_directory_invalid', '好友的 Agent 名片目录格式无效');
const friendUnverified = () => new APIError(403, 'federated_agent_friend_unverified', '请先确认当前加密好友会话与成员身份');
const revisionConflict = () => new APIError(409, 'federated_agent_directory_conflict', '展示列表已更新，请刷新后重新确认');
const agentUnavailable = () => new APIError(409, 'federated_agent_unavailable', '所选 Agent 已不可发布，请刷新后重新选择');
const invalidSkill = () => new APIError(400, 'federated_agent_invalid_skill', '请选择该 Agent 当前可发布的技能名称');
const invalidIdentity = () => new APIError(409, 'federated_agent_identity_changed', '已分享的身份版本发生变化，请刷新后选择当前版本');

function readIdentityFiles(value, withText = false) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > shareableIdentityPaths.length) throw badDirectory();
  const seen = new Set();
  return value.map(file => {
    if (!fields(file, withText ? ['path', 'revision', 'text', 'shareId'] : ['path', 'revision']) || !shareableIdentityPaths.includes(file.path) ||
        seen.has(file.path) || !positiveInt(file.revision) || (withText && (!validIdentityText(file.text) || !identityShareId(file.shareId)))) throw badDirectory();
    seen.add(file.path);
    return { path: file.path, revision: file.revision, ...(withText ? { text: file.text, shareId: file.shareId } : {}) };
  }).sort((a, b) => a.path.localeCompare(b.path));
}

function listedIdentityFiles(agent) {
  return (agent.identityFiles ?? []).filter(file => shareableIdentityPaths.includes(file.path) && positiveInt(file.revision) && validIdentityText(file.text));
}

function agentAvatar(agent) {
  if (!agent.avatar) return null;
  try {
    const avatar = normalizeAgentAvatar(agent.avatar);
    if (!publicSeed(avatar.seed, agent.id)) avatar.seed = `agent-${digest(avatar.seed)}`;
    return avatar;
  } catch { return null; }
}

function skillCatalog(agent) {
  const skills = Array.isArray(agent.skillCatalog) ? agent.skillCatalog : [];
  return new Map(skills.slice(0, 100).flatMap(skill => {
    const name = label(skill?.name, 80);
    return name && identifier(skill.id) ? [[skill.id, name]] : [];
  }));
}

function eligible(agent) {
  return agent?.kind === 'agent' && identifier(agent.id) && agent.adopted === true && agent.shareable === true && agent.visibility === 'shared' &&
    token(agent.bindingId) && positiveInt(agent.bindingVersion) && positiveInt(agent.visibilityVersion) && label(agent.name, 80) && capabilities.includes(agent.capability);
}

function agentSummary(agent) {
  return { agentId: agent.id, name: label(agent.name, 80), avatar: agentAvatar(agent), capability: agent.capability,
    availability: availability.includes(agent.availability) ? agent.availability : 'unknown' };
}

function publicationBinding(agent, profileVersion) {
  return { bindingId: agent.bindingId, bindingVersion: agent.bindingVersion, visibilityVersion: agent.visibilityVersion, capability: agent.capability,
    ...(agent.bindingRevision ? { bindingRevision: agent.bindingRevision } : {}), ...(profileVersion ? { profileVersion } : {}) };
}

function normalizedSelections(input) {
  if (!fields(input, ['expectedVersion', 'selections', 'showAllFriendProfiles']) ||
      !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 ||
      !Array.isArray(input.selections) || input.selections.length > maxAgents ||
      (input.showAllFriendProfiles !== undefined && typeof input.showAllFriendProfiles !== 'boolean')) throw badDirectory();
  const seen = new Set();
  return input.selections.map(selection => {
    if (!fields(selection, ['agentId', 'skillIds', 'identityFiles', 'allowTemplateImport']) || !identifier(selection.agentId) || seen.has(selection.agentId) ||
        (selection.allowTemplateImport !== undefined && typeof selection.allowTemplateImport !== 'boolean') || !Array.isArray(selection.skillIds) ||
      selection.skillIds.length > maxSkills || !selection.skillIds.every(identifier) || new Set(selection.skillIds).size !== selection.skillIds.length) throw badDirectory();
    seen.add(selection.agentId);
    const identityFiles = readIdentityFiles(selection.identityFiles);
    if (selection.allowTemplateImport && !identityFiles.length) throw invalidIdentity();
    return { agentId: selection.agentId, skillIds: [...selection.skillIds].sort(), identityFiles, allowTemplateImport: selection.allowTemplateImport === true };
  });
}

/** Decode the bounded card payload after its encrypted room and sender have been verified. */
export function readFederatedAgentDirectory(value) {
  if (!fields(value, ['version', 'revision', 'cards']) || value.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
    !Array.isArray(value.cards) || value.cards.length > maxAgents || (!value.revision && value.cards.length)) throw badDirectory();
  const agents = new Set(), publications = new Set();
  const cards = value.cards.map(card => {
    if (!fields(card, cardFields) || !identifier(card.agentId) || agents.has(card.agentId) || !identifier(card.publicationId) || publications.has(card.publicationId) ||
      !positiveInt(card.publicationVersion) || label(card.name, 80) !== card.name || !capabilities.includes(card.capability) || !availability.includes(card.availability) ||
      !Array.isArray(card.skills) || card.skills.length > maxSkills || !card.skills.every(name => label(name, 80) === name) || new Set(card.skills).size !== card.skills.length) throw badDirectory();
    let avatar = null;
    if (card.avatar !== null) {
      try { avatar = normalizeAgentAvatar(card.avatar); } catch { throw badDirectory(); }
      if (!publicSeed(avatar.seed, card.agentId)) throw badDirectory();
    }
    agents.add(card.agentId); publications.add(card.publicationId);
    const identityFiles = readIdentityFiles(card.identityFiles, true);
    if (card.allowTemplateImport !== undefined && (card.allowTemplateImport !== true || !identityFiles.length)) throw badDirectory();
    return { agentId: card.agentId, publicationId: card.publicationId, publicationVersion: card.publicationVersion, name: card.name, avatar,
      capability: card.capability, availability: card.availability, skills: [...card.skills], ...(identityFiles.length ? { identityFiles } : {}),
      ...(card.allowTemplateImport ? { allowTemplateImport: true } : {}) };
  });
  return { version: 1, revision: value.revision, cards };
}

/** A source-local directory. The coordinator supplies verified rooms and current adoption/binding facts. */
export class FederatedAgentDirectory {
  constructor(store, { resolveFriend, listAgents, resolveAgent, profileVisibility = () => undefined }) {
    this.store = store;
    this.resolveFriend = resolveFriend;
    this.listAgents = listAgents;
    this.resolveAgent = resolveAgent;
    this.profileVisibility = profileVisibility;
  }

  friend(scope) {
    if (!mxid(scope?.ownerMxid) || !mxid(scope.peerMxid) || scope.ownerMxid === scope.peerMxid || !roomId(scope.roomId)) return null;
    const access = this.resolveFriend({ ownerMxid: scope.ownerMxid, peerMxid: scope.peerMxid, roomId: scope.roomId });
    if (access?.verified !== true || access.ownerMxid !== scope.ownerMxid || access.peerMxid !== scope.peerMxid || access.roomId !== scope.roomId || !epochFields.every(key => token(access[key]))) return null;
    return Object.fromEntries(epochFields.map(key => [key, access[key]]));
  }

  candidates(ownerMxid, { automatic = false } = {}) {
    const available = this.listAgents().filter(agent => {
      if (!eligible(agent)) return false;
      const visibility = this.profileVisibility(ownerMxid, agent.id);
      return visibility?.visible !== false || (!automatic && visibility.legacy === true);
    });
    const eligibleAgents = new Map(available.map(agent => [agent.id, agent]));
    return [...eligibleAgents.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, maxAgents).map(agent => ({
      ...agentSummary(agent), visibilityVersion: agent.visibilityVersion, skills: [...skillCatalog(agent)].map(([id, name]) => ({ id, name })),
      identityFiles: listedIdentityFiles(agent).map(({ path, revision }) => ({ path, revision })),
    }));
  }

  state(friend) {
    const directoryId = digest(canonical([friend.ownerMxid, friend.peerMxid, friend.roomId]));
    const epochId = digest(canonical(friend));
    // The earlier layout keyed each epoch directly. Adopt its live selection once,
    // then keep a single head so a new epoch can supersede the previous revision.
    const previous = this.store.get(kind, directoryId) ?? this.store.get(kind, epochId);
    const active = previous?.epochId === epochId || previous?.id === epochId;
    return { directoryId, epochId, ownerMxid: friend.ownerMxid, previous,
      manual: previous?.manual ?? Boolean(previous?.selectionEpoch || previous?.publications.length), publications: active ? previous.publications : [] };
  }

  publishProjection({ directoryId, epochId, ownerMxid, previous, manual }, publications,
    { selected = previous?.selectionEpoch === epochId, enforceSize = false, showAllFriendProfiles = previous?.showAllFriendProfiles } = {}) {
    let cards = this.project(publications, ownerMxid);
    const selectionEpoch = selected ? epochId : null;
    const revision = (previous?.revision ?? 0) + 1;
    const fits = value => Buffer.byteLength(JSON.stringify({ version: 1, revision, cards: value })) <= maxDirectoryBytes;
    if (!fits(cards)) {
      if (enforceSize) throw new APIError(400, 'federated_agent_directory_too_large', '这位好友的分享目录超过大小限制，请减少已选文件或技能');
      // Optional details can be compacted to deliver a current directory, including withdrawals.
      const minimal = cards.map(({ identityFiles: _identity, allowTemplateImport: _template, ...card }) => ({ ...card, skills: [] }));
      while (!fits(minimal)) minimal.pop();
      for (let index = 0; index < minimal.length; index++) {
        const fallback = minimal[index];
        minimal[index] = cards[index];
        if (!fits(minimal)) minimal[index] = fallback;
      }
      cards = minimal;
    }
    if (previous?.epochId === epochId && (previous.selectionEpoch ?? null) === selectionEpoch && previous.showAllFriendProfiles === showAllFriendProfiles &&
      canonical(previous.publications) === canonical(publications) && canonical(previous.cards) === canonical(cards)) {
      return { version: 1, revision: previous.revision, cards };
    }
    this.store.put(kind, { id: directoryId, epochId, revision, publications, cards, selectionEpoch, manual: manual || selected, showAllFriendProfiles });
    return { version: 1, revision, cards };
  }

  save(scope, input, { automatic = false } = {}) {
    const selections = normalizedSelections(input);
    return this.store.transaction(() => {
      const friend = this.friend(scope);
      if (!friend) throw friendUnverified();
      const state = this.state(friend);
      if ((state.previous?.revision ?? 0) !== input.expectedVersion) throw revisionConflict();
      const publications = selections.map(({ agentId, skillIds, identityFiles, allowTemplateImport }) => {
        const agent = this.resolveAgent(agentId);
        const visibility = this.profileVisibility(friend.ownerMxid, agentId);
        if (!eligible(agent) || agent.id !== agentId || (visibility?.visible === false && !visibility.legacy)) throw agentUnavailable();
        const catalog = skillCatalog(agent);
        if (skillIds.some(skillId => !catalog.has(skillId))) throw invalidSkill();
        const approvedSkills = skillIds.map(skillId => ({ id: skillId, name: catalog.get(skillId) }));
        const previous = state.publications.find(record => record.agentId === agentId && record.policy.visibilityVersion === agent.visibilityVersion &&
          record.policy.profileVersion === visibility?.version);
        const files = listedIdentityFiles(agent);
        const approvedIdentityFiles = identityFiles.map(({ path, revision }) => {
          const matches = file => file.path === path && file.revision === revision;
          const prior = previous?.policy.approvedIdentityFiles?.find(file => file.path === path);
          const file = files.find(matches) ?? (prior?.revision === revision ? prior : null);
          if (!file) throw invalidIdentity();
          return { ...file, shareId: prior?.shareId ?? id('is') };
        });
        const policy = { ...publicationBinding(agent, visibility?.version), approvedSkills, ...(approvedIdentityFiles.length ? { approvedIdentityFiles } : {}),
          ...(allowTemplateImport ? { allowTemplateImport: true } : {}) };
        const { approvedIdentityFiles: _oldFiles, allowTemplateImport: _oldTemplate, ...previousBinding } = previous?.policy ?? {};
        const { approvedIdentityFiles: _newFiles, allowTemplateImport: _newTemplate, ...newBinding } = policy;
        const sameRuntime = previous?.policy.bindingId === policy.bindingId && previous?.policy.bindingVersion === policy.bindingVersion;
        return { agentId, publicationId: sameRuntime ? previous.publicationId : id('pub'),
          publicationVersion: previous ? previous.publicationVersion + Number(canonical(previousBinding) !== canonical(newBinding)) : 1, policy };
      });
      const expands = publications.some(item => {
        const prior = state.publications.find(previous => previous.publicationId === item.publicationId);
        return !prior || (item.policy.allowTemplateImport && !prior.policy.allowTemplateImport) ||
          item.policy.approvedSkills.some(skill => !prior.policy.approvedSkills.some(existing => existing.id === skill.id && existing.name === skill.name)) ||
          item.policy.approvedIdentityFiles?.some(file =>
          !prior.policy.approvedIdentityFiles?.some(existing => existing.shareId === file.shareId && existing.revision === file.revision));
      });
      // A temporary loss of runtime proof makes a card unavailable without ending its conversation.
      const dormant = automatic ? state.publications.filter(item => !publications.some(current => current.agentId === item.agentId)) : [];
      return this.publishProjection(state, [...publications, ...dormant].slice(0, maxAgents),
        { selected: !automatic, enforceSize: !automatic && expands, showAllFriendProfiles: input.showAllFriendProfiles });
    });
  }

  setShared(scope, { expectedVersion, agentId, enabled }) {
    if (!identifier(agentId) || typeof enabled !== 'boolean' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw badDirectory();
    return this.store.transaction(() => {
      const friend = this.friend(scope);
      if (!friend) throw friendUnverified();
      const state = this.state(friend);
      if ((state.previous?.revision ?? 0) !== expectedVersion) throw revisionConflict();
      let publications = state.publications;
      const existing = publications.find(item => item.agentId === agentId);
      if (enabled && !existing) {
        const agent = this.resolveAgent(agentId);
        const visibility = this.profileVisibility(friend.ownerMxid, agentId);
        if (!eligible(agent) || agent.id !== agentId || (visibility?.visible === false && !visibility.legacy)) throw agentUnavailable();
        if (publications.length >= maxAgents) throw badDirectory();
        publications = [...publications, { agentId, publicationId: id('pub'), publicationVersion: 1,
          policy: { ...publicationBinding(agent, visibility?.version), approvedSkills: [] } }];
      }
      if (!enabled && existing) publications = publications.filter(item => item !== existing);
      const showAllFriendProfiles = state.previous?.showAllFriendProfiles ?? !state.manual;
      return this.publishProjection(state, publications, { selected: true, enforceSize: enabled && !existing, showAllFriendProfiles });
    });
  }

  sharedAgentIds(scope) {
    const friend = this.friend(scope);
    return friend ? this.state(friend).publications.map(item => item.agentId) : [];
  }

  applyInvitation(scope, selections, showAllFriendProfiles) {
    const friend = this.friend(scope);
    if (!friend) throw friendUnverified();
    const state = this.state(friend);
    if (state.previous?.selectionEpoch === state.epochId || (state.manual && state.publications.length)) return this.view(scope);
    const selected = selections.flatMap(({ agentId, visibilityVersion, skillIds }) => {
      const agent = this.resolveAgent(agentId);
      const visibility = this.profileVisibility(friend.ownerMxid, agentId);
      if (!eligible(agent) || agent.id !== agentId || agent.visibilityVersion !== visibilityVersion ||
          (visibility?.visible === false && !visibility.legacy)) return [];
      const skills = skillCatalog(agent);
      return [{ agentId, skillIds: skillIds.filter(id => skills.has(id)) }];
    });
    return this.save(scope, { expectedVersion: state.previous?.revision ?? 0, selections: selected,
      ...(state.previous?.showAllFriendProfiles === undefined && !state.manual && { showAllFriendProfiles }) });
  }

  currentAgent(publication, ownerMxid, resolveAgent = this.resolveAgent) {
    const visibility = this.profileVisibility(ownerMxid, publication.agentId);
    if ((visibility?.visible === false && !visibility.legacy) || publication.policy.profileVersion !== visibility?.version) return null;
    const agent = resolveAgent(publication.agentId, publication.policy.bindingRevision);
    if (!eligible(agent) || agent.id !== publication.agentId || !Object.entries(publicationBinding(agent, visibility?.version)).every(([key, value]) => publication.policy[key] === value)) return null;
    return agent;
  }

  project(publications, ownerMxid) {
    return publications.flatMap(publication => {
      const agent = this.currentAgent(publication, ownerMxid);
      if (!agent) return [];
      const catalog = skillCatalog(agent);
      const skills = [...new Set(publication.policy.approvedSkills.filter(skill => catalog.get(skill.id) === skill.name).map(skill => skill.name))];
      const identityFiles = publication.policy.approvedIdentityFiles;
      return [{ ...agentSummary(agent), publicationId: publication.publicationId, publicationVersion: publication.publicationVersion, skills,
        ...(identityFiles?.length ? { identityFiles } : {}), ...(publication.policy.allowTemplateImport && identityFiles?.length ? { allowTemplateImport: true } : {}) }];
    });
  }

  identityAccess(scope, { publicationId, path, identityKey }) {
    const friend = this.friend(scope);
    if (!friend || friend.peerIdentityKey !== identityKey) return null;
    const publication = this.state(friend).publications.find(item => item.publicationId === publicationId);
    const file = publication?.policy.approvedIdentityFiles?.find(item => item.path === path);
    return file && this.currentAgent(publication, friend.ownerMxid) ? { agentId: publication.agentId, file } : null;
  }

  advanceIdentity(scope, publicationId, shareId, expectedRevision, file) {
    return this.store.transaction(() => {
      const friend = this.friend(scope);
      if (!friend) throw friendUnverified();
      const state = this.state(friend);
      const publication = state.publications.find(item => item.publicationId === publicationId);
      const files = publication?.policy.approvedIdentityFiles;
      if (!files?.some(item => item.path === file.path && item.shareId === shareId && item.revision === expectedRevision) || !this.currentAgent(publication, friend.ownerMxid) ||
          !validIdentityText(file.text) || file.revision !== expectedRevision + 1) throw invalidIdentity();
      const policy = { ...publication.policy, approvedIdentityFiles: files.map(item => item.path === file.path ? { ...item, revision: file.revision, text: file.text } : item) };
      return this.publishProjection(state, state.publications.map(item => item === publication ? { ...item, policy } : item), { enforceSize: true });
    });
  }

  profileSelection(scope) {
    const friend = this.friend(scope);
    if (!friend) return new Set();
    const state = this.state(friend);
    if (state.previous?.showAllFriendProfiles ?? !state.manual) return null;
    return new Set(state.publications.map(item => item.agentId));
  }

  setProfileSelection(scope, expectedVersion, showAllFriendProfiles) {
    if (typeof showAllFriendProfiles !== 'boolean') throw badDirectory();
    return this.store.transaction(() => {
      const friend = this.friend(scope);
      if (!friend) throw friendUnverified();
      const state = this.state(friend);
      if ((state.previous?.revision ?? 0) !== expectedVersion) throw revisionConflict();
      return this.publishProjection(state, state.publications, { showAllFriendProfiles });
    });
  }

  view(scope, { includeDefaults = false } = {}) {
    return this.store.transaction(() => {
      const friend = this.friend(scope);
      if (!friend) return null;
      const state = this.state(friend);
      // An explicit selection, including an empty list, owns this room's directory.
      if (includeDefaults && !state.manual) {
        const selections = this.candidates(friend.ownerMxid, { automatic: true }).map(({ agentId }) => ({ agentId, skillIds: [] }));
        if (selections.length || state.publications.length) {
          return this.save(scope, { expectedVersion: state.previous?.revision ?? 0, selections }, { automatic: true });
        }
      }
      const publications = includeDefaults && state.manual ? state.publications.map(publication => {
        const visibility = this.profileVisibility(friend.ownerMxid, publication.agentId);
        if (!visibility?.visible || publication.policy.profileVersion === visibility.version) return publication;
        const agent = this.resolveAgent(publication.agentId);
        const original = publication.policy;
        if (!eligible(agent) || !Object.entries(publicationBinding(agent)).every(([key, value]) => original[key] === value)) return publication;
        // Restore discoverability previously selected for this friend with a fresh approval boundary.
        return { ...publication, publicationId: id('pub'), publicationVersion: 1,
          policy: { ...publicationBinding(agent, visibility.version), approvedSkills: [] } };
      }) : state.publications;
      return state.previous ? this.publishProjection(state, publications) : { version: 1, revision: 0, cards: [] };
    });
  }

  selections(scope) {
    const friend = this.friend(scope);
    if (!friend) return [];
    return this.state(friend).publications.flatMap(publication => {
      const agent = this.currentAgent(publication, friend.ownerMxid);
      if (!agent) return [];
      const { approvedSkills, approvedIdentityFiles } = publication.policy;
      const skills = skillCatalog(agent);
      return [{ agentId: publication.agentId, skillIds: approvedSkills.filter(skill => skills.get(skill.id) === skill.name).map(skill => skill.id),
        ...(approvedIdentityFiles?.length ? { identityFiles: approvedIdentityFiles.map(({ path, revision }) => ({ path, revision })) } : {}),
        ...(publication.policy.allowTemplateImport ? { allowTemplateImport: true } : {}) }];
    });
  }

  access(scope, { publicationId, identityKey }, resolveAgent) {
    const friend = this.friend(scope);
    if (!friend || friend.peerIdentityKey !== identityKey || !identifier(publicationId)) return null;
    const publication = this.state(friend).publications.find(item => item.publicationId === publicationId);
    const agent = publication && this.currentAgent(publication, friend.ownerMxid, resolveAgent);
    if (!agent) return null;
    return { ownerMxid: friend.ownerMxid, agentId: publication.agentId, publicationVersion: publication.publicationVersion,
      bindingId: agent.bindingId, bindingVersion: agent.bindingVersion, membershipGeneration: friend.membershipGeneration, channelGeneration: friend.channelGeneration,
      capability: agent.capability, verifiedContact: true, costUnits: positiveInt(agent.costUnits) ? agent.costUnits : 1,
      publicName: agent.name, ...(agent.fingerprint ? { bindingFingerprint: agent.fingerprint } : {}),
      ...(publication.policy.approvedIdentityFiles?.length ? { sharedIdentity: publication.policy.approvedIdentityFiles } : {}) };
  }
}
