import { isDeepStrictEqual } from 'node:util';
import { defaultAgentAvatar, normalizeAgentAvatar, agentAvatarActivity, avatarChoices } from './agent-avatar.mjs';
import { agentCardAvatar, agentCardDetails } from './agent-card-profile.mjs';
import { nodePresence } from './remote-nodes.mjs';
import { validateConfiguration, resolveExecution } from './agent-profiles.mjs';
import { APIError, connectionIdentity, digest, groupTaskMissingResult, id, now } from './store.mjs';
import { imSettings, addReaction, REACTIONS } from './im-participation.mjs';
import { validateGroupAvatar } from './group-avatar.mjs';
import { nativeSource } from './native-services.mjs';
import { discoveredContactName } from './contact-names.mjs';
import { localAgentInfo, publicAgentInfo } from './agent-info.mjs';
import { AgentWorkspaces } from './agent-workspaces.mjs';
import { contactIcons, peerAvatarId } from './peer-avatars.mjs';
import { hasTormieNoteActions, isTormieNoteCommand, parseTormieNoteCommand, tormieOwnerChat } from './a2a-transport.mjs';
import { directGroupRecipient, explicitGroupPlan, followupGroupReply, mentionedHandles } from './group-routing.mjs';

const SELF = 'self';
const currentDevice = process.platform === 'darwin' ? '这台 Mac' : '本机';
const policies = ['auto', 'mention', 'always', 'manual'];
const remoteMaterialLimit = 8 * 1024;
const remoteMaterialsLimit = 16 * 1024;
const remoteMaterialsJSONLimit = 24 * 1024;

const fail = (message, status = 400, code = 'bad_request') => { throw new APIError(status, code, message); };
const text = (value, max, fallback = '') => {
  if (value == null) return fallback;
  if (typeof value !== 'string' || value.length > max) fail(`请输入 ${max} 字以内的文本`);
  return value.trim();
};
const identity = contact => ({ id: contact.id, kind: contact.kind, name: contact.name, handle: contact.handle, discovered: Boolean(contact.discovered),
  ...(contact.systemRole === 'guide' ? { systemRole: 'guide' } : {}),
  description: contact.description, instructions: contact.instructions, color: contact.color, icon: contact.icon || 'auto', ...(contact.kind === 'agent' ? { avatar: contact.avatar === undefined ? (!contact.discovered && !contact.avatarDataUrl && !contact.avatarService && (!contact.icon || contact.icon === 'auto') ? defaultAgentAvatar(contact) : null) : contact.avatar } : {}), avatarAgent: contact.avatarAgent || (contact.binding?.type === 'local' ? contact.binding.localAgentId : null), version: contact.version });

/** Personal, single-owner address book. Discovery updates capability facts, never a user's identity. */
export class Messenger {
  constructor(store, options = {}) {
    this.store = store; this.options = options;
    this.workspaces = new AgentWorkspaces(store, options.workspaceOptions);
    if (!store.get('contact', SELF)) store.put('contact', { id: SELF, kind: 'human', name: '你', handle: 'you',
      description: currentDevice + '的使用者', instructions: '', color: 'blue', version: 1, availability: 'self', createdAt: now() });
  }

  sync(detected) {
    for (const agent of detected.agents) {
      const contactId = `agent_${agent.id}`, previous = this.store.get('contact', contactId);
      const handle = agent.id.length <= 32 ? agent.id : `acp-${digest(agent.id).slice(0, 24)}`;
      const naming = discoveredContactName(previous, agent.name, agent.name, handle);
      this.putDiscovered({ id: contactId, kind: 'agent', name: agent.name, handle,
        description: currentDevice + '上的助手', instructions: '', color: agent.id === 'codex' ? 'blue' : 'violet',
        createdAt: now(), ...previous, ...naming, version: (previous?.version || 1) + (previous && previous.name !== naming.name ? 1 : 0), added: previous ? previous.added !== false : false, discovered: true, binding: { type: 'local', localAgentId: agent.id },
        availability: !agent.installed ? 'not_installed' : !agent.execution.supported ? 'unsupported' : agent.auth.status === 'configured' || agent.execution.protocol === 'acp' && agent.auth.status === 'unknown' ? 'ready' : 'login_required',
        profile: agent.profile || null, quota: agent.quota || null, profileCheckedAt: detected.checkedAt || now(), availabilityReason: agent.execution.reason || '', providerName: agent.name });
    }
    const observedIds = new Set(detected.agents.map(agent => agent.id));
    for (const contact of this.store.list('contact')) {
      const agentId = contact.binding?.type === 'local' ? contact.binding.localAgentId : null;
      if (contact.discovered && agentId?.startsWith('acp_') && !observedIds.has(agentId)) this.store.put('contact', {
        ...contact, availability: 'not_installed', availabilityReason: '本机未找到这个 ACP 助手，请重新检查安装',
      });
    }
    for (const connection of this.store.list('connection')) {
      const contactId = `connection_${connection.id}`, previous = this.store.get('contact', contactId);
      const handle = `remote-${connection.id.replace(/[^a-z0-9]/gi, '').slice(-12).toLowerCase()}`;
      const service = nativeSource(this.store, connection)?.service;
      const fallback = { grokbot: 'Grok Bot', muse: 'Muse', dots: 'ChatGPT Dots', cue: 'Cue' }[service] || (connection.type === 'mcp' ? '工具助手' : '个人助手');
      const naming = discoveredContactName(previous, connection.name, fallback, handle);
      this.putDiscovered({ id: contactId, kind: 'agent', name: connection.name, handle,
        description: connection.node ? `${connection.node.name} 上的助手` : connection.type === 'mcp' ? '已连接的工具助手' : '已连接的个人 Agent', instructions: '', color: 'teal',
        createdAt: now(), ...previous, ...naming, version: (previous?.version || 1) + (previous && previous.name !== naming.name ? 1 : 0), discovered: true,
        binding: { type: 'connection', connectionId: connection.id }, availability: 'ready', providerName: connection.name });
    }
    this.options.onSync?.(detected);
    return this.contacts();
  }

  putDiscovered(value) { const previous = this.store.get('contact', value.id); if (JSON.stringify(previous) !== JSON.stringify(value)) this.store.put('contact', value); }

  publicContact(contact) {
    if (['roomie', 'guide'].includes(contact.systemRole) && !contact.binding) return { ...contact, availability: 'configuration_required', providerName: '本机配置向导 · 尚未连接模型', profile: null, execution: null, configurationError: '' };
    const binding = contact.binding;
    const connection = binding?.type === 'connection' ? this.store.get('connection', binding.connectionId) : null;
    const native = connection && nativeSource(this.store, connection);
    const chatBinding = connection?.type === 'mcp' ? contact.chatBackend : binding;
    const base = chatBinding?.type === 'local' ? this.store.get('contact', `agent_${chatBinding.localAgentId}`) : null;
    let execution = null, configurationError = '';
    const profile = base?.profile || (contact.discovered ? contact.profile : null);
    if (connection?.type === 'mcp' && !chatBinding) configurationError = '请在联系人设置中明确选择聊天助手，工具连接本身没有对话模型';
    if (contact.kind === 'agent' && chatBinding?.type === 'local' && profile) { try { execution = resolveExecution(profile, contact.configuration || {}); } catch (error) { configurationError = error.message; } }
    const node = connection?.node ? this.store.get('remote_node', connection.node.id) : null;
    const observed = node?.agents.find(agent => agent.id === connection.node.agentId);
    const displayConfiguration = execution || { ...profile?.defaults,
      ...(contact.configuration?.modelMode === 'fixed' ? { provider: contact.configuration.provider, model: contact.configuration.model } : {}),
      ...(contact.configuration?.thinking && contact.configuration.thinking !== 'follow' ? { thinking: contact.configuration.thinking } : {}) };
    const localQuota = base?.quota || contact.quota;
    const agentOrigin = contact.kind !== 'agent' ? null : contact.externalGuest ? 'friend'
      : node ? 'remote-device' : chatBinding?.type === 'local' || native ? 'local' : connection ? 'service' : null;
    const agentInfo = chatBinding?.type === 'local'
      ? localAgentInfo(profile, displayConfiguration, localQuota, base?.profileCheckedAt || contact.profileCheckedAt)
      : publicAgentInfo(node ? observed?.agentInfo : connection?.agentInfo, { source: node ? `${node.name} 的助手` : '接入服务', checkedAt: node?.lastSeenAt || connection?.checkedAt });
    const threads = this.store.list('thread').filter(thread => thread.purpose !== 'matrix_dm_agent');
    const runs = threads.flatMap(thread => thread.runs).filter(run => run.contactId === contact.id);
    let presence = contact.kind !== 'agent' ? null : node ? { ...nodePresence(node), ...(observed?.activity || {}), deviceAccess: observed?.deviceAccess }
      : chatBinding?.type === 'local' ? { state: !configurationError && (base?.availability || contact.availability) === 'ready' ? 'online' : 'attention', deviceName: currentDevice,
        ...(configurationError ? { reason: configurationError } : {}),
        running: runs.filter(run => ['running', 'verifying'].includes(run.status)).length, waiting: runs.filter(run => run.status === 'needs_input').length, lastSeenAt: null }
      : native ? { state: native.status === 'ready' ? 'online' : native.status === 'reconnecting' ? 'reconnecting' : native.status === 'starting' ? 'unknown' : 'attention',
        deviceName: currentDevice, reason: native.status === 'starting' ? '正在连接原服务' : native.status === 'ready' ? '' : '原服务连接未恢复', lastSeenAt: null }
      : { state: connection ? this.options.a2aPresence?.(connection) || 'unknown' : 'offline', deviceName: '', lastSeenAt: null };
    let remoteAvailability = null;
    if (node) {
      if (!observed) remoteAvailability = 'disconnected';
      else if (presence.state !== 'online') remoteAvailability = 'disconnected';
      else if (observed.availability === 'login_required') remoteAvailability = 'login_required';
      else if (observed.availability === 'not_installed') remoteAvailability = 'not_installed';
      else if (observed.availability !== 'configured') remoteAvailability = 'unsupported';
      if (remoteAvailability && presence.state === 'online') presence = { ...presence, state: 'attention', reason: !observed ? '来源设备已停止共享这位联系人' : observed.availability === 'unsupported' ? (observed.deviceAccess === 'source' ? '从来源设备或受信任的设备使用' : '这位伙伴暂时只能在来源设备中聊天') : '需要在来源设备检查登录或配置' };
    }
    const avatarActivity = contact.kind === 'agent' ? agentAvatarActivity(runs,
      threads.flatMap(t => t.decisions.filter(d => d.runId ? runs.some(r => r.id === d.runId) : binding?.type === 'connection' && d.providerConnectionId === binding.connectionId && t.memberIds?.includes(contact.id))),
      node && presence.state === 'online' ? observed?.activity : undefined) : undefined;
    const shared = contact.discovered && observed?.appearance;
    let appearance = {};
    if (shared) {
      const { photo, ...visual } = shared;
      const cached = photo && this.store.get('remote_avatar', peerAvatarId(node.id, observed.id));
      const localStyle = contact.avatar || (contact.icon && contact.icon !== 'auto');
      appearance = { ...(localStyle ? {} : visual), followsDeviceAvatar: !localStyle,
        ...(cached ? { avatarDataUrl: cached.avatarDataUrl } : {}) };
    }
    const { quota: _storedQuota, ...publicContact } = contact;
    const localCodexAccount = agentOrigin === 'local' && chatBinding?.localAgentId === 'codex' && agentInfo.provider === 'openai'
      && localQuota?.source === 'Codex 账户用量' ? { plan: localQuota.plan || null, historyAvailable: Boolean(localQuota.binding) } : null;
    const a2aCard = connection?.type === 'a2a' && connection.a2aCard;
    const taskTeamIdentity = contact.kind === 'agent' && binding ? digest(JSON.stringify([
      contact.id, contact.version, binding, execution, connection ? connectionIdentity(connection) : null,
    ])) : undefined;
    const card = contact.kind === 'agent' && binding?.type === 'local' && ['codex', 'pi'].includes(binding.localAgentId) &&
      !contact.systemRole && !contact.externalGuest && !contact.groupLegacy && contact.added !== false
      ? { ...agentCardDetails(contact, binding.localAgentId), avatar: agentCardAvatar(contact) } : undefined;
    return { ...publicContact, ...appearance, ...(card && { card }), taskTeamIdentity, agentInfo, agentOrigin, localCodexAccount, avatarActivity, presence,
      ...(binding?.type === 'connection' ? { acceptsChatFiles: connection?.type === 'a2a' && !connection.node && !native } : {}),
      ...(a2aCard ? { a2aCard, ...(connection.avatarDataUrl ? { avatarDataUrl: connection.avatarDataUrl } : {}) } : {}), ...(native?.service ? { avatarService: native.service } : {}), ...(native?.avatarDataUrl ? { avatarDataUrl: native.avatarDataUrl } : {}), connectionType: connection?.type || null, profile, execution, configurationError, ...(contact.kind === 'human' ? { availability: contact.id === SELF ? 'self' : 'local_only' }
      : configurationError ? { availability: 'configuration_required', providerName: connection?.name || base?.providerName || '' }
      : chatBinding?.type === 'local' ? { availability: base?.availability || 'not_installed', providerName: connection?.name || base?.providerName || chatBinding.localAgentId }
        : { availability: remoteAvailability || (native && native.status !== 'ready' ? native.status === 'needs_login' ? 'login_required' : 'disconnected' : connection ? 'ready' : 'disconnected'), providerName: connection?.name || '连接已移除' }) };
  }
  contacts() { return this.store.list('contact').map(c => this.publicContact(c)).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')); }

  addLocalAgents(body, detected) {
    if (!Array.isArray(body.agentIds) || !body.agentIds.length || body.agentIds.length > 5
      || body.agentIds.some(value => typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,159}$/.test(value))) fail('请选择支持聊天的本机助手');
    const agentIds = [...new Set(body.agentIds)];
    // Validate the entire fresh inventory before changing any relationship.
    for (const agentId of agentIds) {
      const agent = detected.agents.find(item => item.id === agentId);
      if (!agent?.installed || agent.execution?.supported !== true) fail('这个助手尚未安装或暂不支持聊天，请重新检查', 409, 'local_agent_unavailable');
    }
    return agentIds.map(agentId => {
      const contact = this.store.require('contact', `agent_${agentId}`);
      if (contact.added === false) this.store.put('contact', { ...contact, added: true, addedAt: now() });
      return this.publicContact(this.store.require('contact', contact.id));
    });
  }

  saveContact(body, contactId) {
    const previous = contactId ? this.store.require('contact', contactId) : null;
    if (previous?.systemRole === 'roomie') fail('请在向导对话中更换配置，系统身份不能通过普通联系人编辑');
    if (contactId === SELF) fail('本机本人身份不能通过联系人编辑');
    if (previous && body.version !== previous.version) fail('联系人已更新，请重新打开后编辑', 409, 'version_conflict');
    const kind = body.kind ?? previous?.kind;
    if (!['agent', 'human'].includes(kind) || (previous && kind !== previous.kind)) fail('联系人类型必须为人或 Agent，保存后不能更换');
    const name = text(body.name ?? previous?.name, 80), handle = text(body.handle ?? previous?.handle, 32).toLowerCase();
    if (!name) fail('请填写联系人名称');
    if (!/^[a-z][a-z0-9_-]{1,31}$/.test(handle) || ['all', 'you', 'self'].includes(handle)) fail('用户名使用 2–32 位小写字母、数字、下划线或短横线，并以字母开头');
    if (this.store.list('contact').some(c => c.id !== contactId && c.handle === handle)) fail('这个用户名已被使用', 409, 'handle_taken');
    let binding = body.binding ?? previous?.binding ?? null;
    if (kind === 'agent') {
      if (binding?.type === 'local') {
        if (!this.store.get('contact', `agent_${binding.localAgentId}`)) fail('请先发现这个本机助手');
        binding = { type: 'local', localAgentId: binding.localAgentId };
      } else if (binding?.type === 'connection') {
        this.store.require('connection', binding.connectionId);
        binding = { type: 'connection', connectionId: binding.connectionId };
      } else fail('请为 Agent 选择一个已发现的助手或连接');
      if (previous?.discovered && JSON.stringify(binding) !== JSON.stringify(previous.binding)) fail('系统联系人不能更换执行后端，请创建新身份');
    } else if (binding) fail('人类联系人不能绑定 Agent 后端');
    const color = body.color ?? previous?.color ?? 'blue';
    if (!avatarChoices.palette.includes(color)) fail('请选择提供的头像颜色');
    let configuration, previousConfiguration;
    try { configuration = validateConfiguration(body.configuration ?? previous?.configuration ?? {}); } catch (error) { fail(error.message); }
    try { previousConfiguration = validateConfiguration(previous?.configuration ?? {}); } catch { previousConfiguration = previous.configuration; }
    const bindingChanged = previous?.kind === 'agent' && (!isDeepStrictEqual(previous.binding, binding) ||
      !isDeepStrictEqual(previousConfiguration, configuration));
    const toolConnection = binding?.type === 'connection' && this.store.require('connection', binding.connectionId).type === 'mcp';
    let chatBackend = body.chatBackend === undefined ? previous?.chatBackend || null : body.chatBackend;
    if (chatBackend) {
      if (!toolConnection || chatBackend.type !== 'local' || !['codex', 'claude', 'pi'].includes(chatBackend.localAgentId) || !this.store.get('contact', `agent_${chatBackend.localAgentId}`)) fail('工具连接的聊天助手必须是已发现、支持执行的本机助手');
      chatBackend = { type: 'local', localAgentId: chatBackend.localAgentId };
    }
    if (kind === 'agent' && binding?.type === 'connection' && !chatBackend && (configuration.modelMode !== 'follow' || configuration.thinking !== 'follow')) fail('这个连接由服务管理模型，不能使用本机 CLI 模型选项');
    let federatedVisibility;
    if (body.federatedVisibility !== undefined) {
      if (kind !== 'agent' || binding?.type !== 'local' || !['codex', 'pi'].includes(binding.localAgentId) || previous?.systemRole ||
          previous?.externalGuest || previous?.groupLegacy || !['shareable', 'private'].includes(body.federatedVisibility)) fail('只能为自有本机 Agent 设置好友可见性');
      const changed = body.federatedVisibility !== (previous?.federatedVisibility ?? 'shareable');
      federatedVisibility = { federatedVisibility: body.federatedVisibility, federatedVisibilityVersion: (previous?.federatedVisibilityVersion ?? 1) + Number(changed) };
    }
    const icon = body.icon ?? previous?.icon ?? 'auto';
    if (!contactIcons.includes(icon)) fail('请选择支持的联系人图标');
    const savedId = contactId || id('contact');
    let avatar = previous?.avatar || null;
    if (body.avatar !== undefined) {
      if (kind !== 'agent' && body.avatar !== null) fail('机器人头像仅用于 Agent');
      try { avatar = body.avatar === null ? null : normalizeAgentAvatar(body.avatar); } catch (error) { fail(error.message); }
    } else if (!previous && kind === 'agent') avatar = defaultAgentAvatar({ id: savedId, name, color });
    const contact = this.store.put('contact', { ...previous, id: savedId, kind, name, handle, nameSource: body.name !== undefined || !previous ? 'custom' : previous.nameSource,
      description: text(body.description ?? previous?.description, 300), instructions: kind === 'agent' ? text(body.instructions ?? previous?.instructions, 3000) : '',
      ...(federatedVisibility || {}), ...(bindingChanged ? { federatedBindingRevision: (previous.federatedBindingRevision ?? 0) + 1 } : {}),
      binding, color, icon, avatar, ...(kind === 'agent' ? { configuration, chatBackend: toolConnection ? chatBackend : null } : {}), version: (previous?.version || 0) + 1, createdAt: previous?.createdAt || now(), updatedAt: now() });
    if (previous && JSON.stringify(previous.binding) !== JSON.stringify(contact.binding)) for (const thread of this.store.list('thread').filter(item => item.memberIds?.includes(contact.id))) this.options.onGroupChanged?.(thread.id);
    return this.publicContact(contact);
  }

  createAgentFromTemplate({ name, localAgentId, files }) {
    return this.store.transaction(() => {
      const contact = this.saveContact({ kind: 'agent', name, handle: id('fork').slice(0, 29), binding: { type: 'local', localAgentId },
        ...(['codex', 'pi'].includes(localAgentId) ? { federatedVisibility: 'private' } : {}) });
      for (const { path, text } of files) this.workspaces.save(contact.id, { path, text, expectedRevision: 0 });
      return { contactId: contact.id, name: contact.name };
    });
  }

  members(values, threadId) {
    if (!Array.isArray(values) || values.length < 1 || values.length > 30 || values.some(v => typeof v !== 'string')) fail('请选择 1–30 位联系人');
    const ids = [...new Set([SELF, ...values])];
    for (const memberId of ids) { const contact = this.store.require('contact', memberId); if (contact.externalGuest && (!threadId || contact.groupId !== threadId)) fail('访客身份只属于原群邀请，不能挪到其他群', 403, 'guest_scope'); }
    if (ids.length < 2) fail('请选择至少一位其他联系人');
    return ids;
  }
  createChat(body, { legacyRoomId } = {}) {
    if (body.allowSilence !== undefined && body.allowSilence !== null && typeof body.allowSilence !== 'boolean') fail('允许静默必须是开关或跟随 IM 设置');
    if (!['direct', 'group'].includes(body.kind)) fail('请选择私聊或群聊');
    if (body.kind !== 'group' && body.groupAvatar !== undefined) fail('只有群聊可以设置群图标');
    const groupAvatar = body.kind === 'group' ? validateGroupAvatar(body.groupAvatar) : null;
    const memberIds = this.members(body.memberIds);
    const legacyRoom = legacyRoomId ? this.store.get('play_room', legacyRoomId) : null;
    if (body.kind === 'group' && memberIds.length < 3 && !(legacyRoom && !legacyRoom.threadId)) fail('群聊至少三位成员；只有你和一位联系人时请开始私聊', 400, 'group_min_members');
    if (body.kind === 'direct' && memberIds.length !== 2) fail('私聊只能有你和一位联系人');
    if (body.kind === 'direct') {
      const peer = this.store.require('contact', memberIds.find(x => x !== SELF));
      if (peer.systemRole === 'roomie') {
        const original = this.store.list('thread').find(t => t.purpose === 'roomie');
        if (original) return original;
      }
      if (peer.added === false) this.store.put('contact', { ...peer, added: true, addedAt: now() });
      const existing = this.store.list('thread').find(t => !t.purpose && t.kind === 'direct' && t.memberIds.includes(memberIds.find(x => x !== SELF)));
      if (existing) return existing;
    }
    const title = body.kind === 'direct' ? this.store.require('contact', memberIds.find(x => x !== SELF)).name : text(body.title, 80);
    if (!title) fail('请填写群名称');
    const thread = { id: id('thr'), kind: body.kind, title, memberIds, version: 1, ...(body.kind === 'group' ? { groupAvatar } : {}),
      members: memberIds.map(contactId => ({ contactId, membershipId: id('membership'), visibleAfterMessageId: null })), responsePolicies: {}, allowSilence: body.allowSilence ?? null,
      status: 'completed', summary: '', createdAt: now(), updatedAt: now(), messages: [], runs: [], artifacts: [], decisions: [], events: [], memoryIds: [] };
    return this.store.put('thread', thread);
  }

  taskTeamPlan(source, body, { requireIdentity = true } = {}) {
    if (source.kind !== 'direct' || source.purpose || source.sharedAgent || !source.memberIds.includes(SELF)) {
      fail('请从自己的私聊发起临时组队', 409, 'task_team_source');
    }
    const title = text(body.title, 80), summary = text(body.text, 8000);
    if (!title || !summary || !Array.isArray(body.steps) || body.steps.length < 2 || body.steps.length > 4) {
      fail('请填写群名、任务摘要和 2–4 个步骤', 400, 'invalid_task_team');
    }
    const steps = body.steps.map((step, index) => {
      if (!step || typeof step.contactId !== 'string' || Object.keys(step).some(key => !['contactId', 'instruction', 'sharePrevious', 'shareAttachments', 'expectedIdentity'].includes(key))
        || [step.sharePrevious, step.shareAttachments].some(value => value !== undefined && typeof value !== 'boolean')) {
        fail('请为每个步骤指定负责人、指令和资料范围', 400, 'invalid_task_team');
      }
      const contact = this.publicContact(this.store.require('contact', step.contactId));
      const connection = contact.binding?.type === 'connection' && this.store.get('connection', contact.binding.connectionId);
      if (contact.kind !== 'agent' || contact.added === false || contact.externalGuest || contact.availability !== 'ready'
        || (contact.binding?.type !== 'local' && (connection?.type !== 'a2a' || nativeSource(this.store, connection)))) {
        fail(`${contact.name} 当前无法参加临时组队`, 409, 'task_team_agent_unavailable');
      }
      if (requireIdentity && (!contact.taskTeamIdentity || step.expectedIdentity !== contact.taskTeamIdentity)) {
        fail(`${contact.name} 的连接或配置已变化，请重新选择后确认`, 409, 'task_team_agent_changed');
      }
      const instruction = text(step.instruction, 2000);
      if (!instruction) fail('请填写每一步的任务', 400, 'invalid_task_team');
      return { contactIds: [contact.id], instruction, expectedIdentity: contact.taskTeamIdentity, sharePrevious: Boolean(connection && index && step.sharePrevious),
        shareAttachments: Boolean(connection && step.shareAttachments) };
    });
    const memberIds = [...new Set(steps.flatMap(step => step.contactIds))];
    if (memberIds.length < 2 || memberIds.length > 3) fail('请选择 2–3 位 Agent', 400, 'invalid_task_team');
    const sourceMessage = body.sourceMessageId ? source.messages.find(message => message.id === body.sourceMessageId) : null;
    if (body.sourceMessageId && !sourceMessage) fail('原私聊消息已不可用', 409, 'task_team_source');
    const ids = body.attachmentIds ?? [];
    if (!Array.isArray(ids) || ids.length > 5 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string')) {
      fail('请选择最多五份文本附件', 400, 'invalid_task_team');
    }
    const attachments = ids.map(id => {
      const attachment = sourceMessage?.role === 'user' && sourceMessage.attachments?.find(item => item.id === id);
      if (!attachment?.text || attachment.media) fail('请选择原私聊消息中的文本附件', 400, 'invalid_task_team');
      return { name: attachment.name, text: attachment.text };
    });
    if (attachments.reduce((size, item) => size + Buffer.byteLength(item.text), 0) > 64 * 1024) {
      fail('临时组队资料合计最多 64 KiB', 400, 'invalid_task_team');
    }
    return { title, summary, memberIds, attachments, steps, sourceMessageId: sourceMessage?.id ?? null };
  }

  createTaskTeam(source, body, origin) {
    const plan = this.taskTeamPlan(source, body);
    const thread = this.createChat({ kind: 'group', title: plan.title, memberIds: plan.memberIds });
    thread.responsePolicies = Object.fromEntries(plan.memberIds.map(id => [id, 'mention']));
    thread.taskTeam = { sourceThreadId: source.id, sourceMessageId: plan.sourceMessageId, runIds: [] };
    const queued = this.appendAcceptedMessage(thread, { text: plan.summary, attachments: plan.attachments },
      input => this.options.validateInput(input, thread.id), SELF, { taskPlan: { stages: plan.steps, total: plan.steps.length } });
    queued.taskTeam.runIds = queued.runs.map(run => run.id);
    if (origin) {
      const message = queued.messages[0];
      Object.assign(message, { ...(plan.memberIds.includes(origin.actorId) ? { role: 'assistant', contactId: origin.actorId } : {}), chatActionId: origin.id,
        originRunId: origin.sourceRunId, artifactReads: origin.artifactReads,
        chatToolReads: origin.reads.map(dep => ({ ...dep, shareActionId: origin.id })) });
    }
    return this.store.put('thread', queued);
  }

  acknowledgeTaskTeamStop(threadId, runId) {
    const thread = this.store.require('thread', threadId);
    const run = thread.runs.find(item => item.id === runId);
    if (!thread.taskTeam || thread.taskTeam.finishedAt || run?.mode !== 'connection' || (run.externalTaskId && run.phase !== 'reconcile') || !this.store.unresolved(run)) {
      fail('此步骤没有可人工确认的远端停止状态', 409, 'task_team_run_resolved');
    }
    Object.assign(run, { status: 'cancelled', stopUnconfirmed: false, requiresReconciliation: false, cancelPending: false, finishedAt: now(), ownerConfirmedRemoteStopAt: now(),
      error: '你确认原服务的任务已停止或不存在。' });
    this.store.event(thread, 'cancelled', run.error, { runId });
    this.store.refreshThread(thread);
    thread.updatedAt = now();
    return this.store.put('thread', thread);
  }

  retryTaskTeamStep(thread, run) {
    const error = '此步骤无法安全续跑。请保留已完成的交付并核对原服务。';
    if (!thread.taskTeam.runIds.includes(run.id) || run.mode !== 'connection' ||
        !run.groupTask || !this.isUnsentTeamStep(thread, run) || run.taskTeamBlock ||
        (run.taskTeamRetries ?? 0) >= 2 || this.store.groupTaskState(thread, run) !== 'ready') {
      fail(error, 409, 'task_team_retry_unavailable');
    }
    const contact = this.store.get('contact', run.contactId);
    const connection = this.store.get('connection', run.connectionId);
    const binding = this.store.get('message_identity', run.id);
    if (contact?.binding?.type !== 'connection' || contact.binding.connectionId !== run.connectionId ||
        contact.version !== run.contactSnapshot?.version || connection?.type !== 'a2a' || nativeSource(this.store, connection) ||
        !binding || Object.entries(connectionIdentity(connection)).some(([key, value]) => binding[key] !== value)) {
      fail('联系人或连接身份已改变，请重新核对授权。', 409, 'approval_identity_changed');
    }
    const dependents = thread.taskTeam.runIds.map(id => thread.runs.find(item => item.id === id)).filter(next => {
      if (!next?.groupTask?.prerequisiteRunIds.includes(run.id) || !this.isUnsentTeamStep(thread, next)) return false;
      if (next.taskTeamBlock) return next.taskTeamBlock === 'missing_result';
      // Older snapshots stored a blocked step without a machine-readable cause.
      return !next.startedAt && next.error === groupTaskMissingResult;
    });
    this.queueTeamStep(thread, run, '继续原步骤。此前未发送，已完成的交付继续保留。');
    run.taskTeamRetries = (run.taskTeamRetries ?? 0) + 1;
    for (const next of dependents) {
      const state = this.store.groupTaskState(thread, next);
      if (state === 'waiting' || state === 'ready') this.queueTeamStep(thread, next, '原前置步骤已恢复，继续等待交付。');
    }
    this.store.refreshThread(thread);
    thread.updatedAt = now();
    return this.store.put('thread', thread);
  }

  isUnsentTeamStep(thread, run) {
    return run.status === 'blocked' && run.phase === 'prepare' && run.deliveryState === 'not_sent' &&
      run.actionState === 'not_started' && !run.dispatchMessageId && !run.externalTaskId && !run.remoteToolRound &&
      !run.requiresReconciliation && !run.stopUnconfirmed && !run.cancelPending &&
      !thread.decisions.some(decision => decision.runId === run.id) &&
      !thread.messages.some(message => message.runId === run.id && message.role === 'assistant') &&
      !thread.artifacts.some(artifact => artifact.runId === run.id);
  }

  queueTeamStep(thread, run, message) {
    run.status = 'queued';
    delete run.startedAt;
    delete run.finishedAt;
    delete run.error;
    delete run.progress;
    delete run.taskTeamBlock;
    this.store.event(thread, 'queued', message, { runId: run.id });
  }

  finishTaskTeam(threadId) {
    const thread = this.store.require('thread', threadId);
    if (!thread.taskTeam) fail('这是普通群聊', 409, 'task_team_required');
    if (thread.taskTeam.finishedAt) return thread;
    if (thread.runs.some(run => ['queued', 'running', 'verifying', 'needs_input'].includes(run.status)
      || this.store.unresolved(run) || run.requiresReconciliation) || thread.decisions.some(decision => decision.state === 'pending')) {
      fail('请先处理正在执行、待审批或待核查的步骤', 409, 'task_team_pending');
    }
    const source = this.store.require('thread', thread.taskTeam.sourceThreadId);
    const completed = thread.taskTeam.runIds.every(id => thread.runs.some(run => run.id === id && run.status === 'completed')
      && thread.messages.some(message => message.runId === id && message.artifactId && message.text.trim()));
    const result = thread.messages.findLast(message => message.artifactId && thread.taskTeam.runIds.includes(message.runId) && thread.runs.some(run => run.id === message.runId && run.status === 'completed'));
    const finishedAt = now();
    Object.assign(thread.taskTeam, { finishedAt, outcome: completed ? 'completed' : 'partial' });
    thread.updatedAt = finishedAt;
    thread.version++;
    source.messages.push({ id: id('msg'), role: 'assistant', text: completed ? `「${thread.title}」已完成` : `「${thread.title}」已结束，部分步骤未完成`,
      createdAt: finishedAt, attachments: [], recipientIds: [SELF], taskTeamReceipt: { threadId: thread.id, title: thread.title,
        messageId: result?.id ?? null, ...(result?.artifactId ? { artifactId: result.artifactId } : {}) } });
    source.updatedAt = finishedAt;
    this.store.put('thread', source);
    return this.store.put('thread', thread);
  }

  updateChat(threadId, body) {
    const thread = this.store.require('thread', threadId);
    if (thread.kind !== 'group') fail('只有群聊可以修改成员和群响应策略');
    if (thread.taskTeam?.finishedAt || (thread.taskTeam && body.memberIds && !isDeepStrictEqual(this.members(body.memberIds, threadId).sort(), [...thread.memberIds].sort()))) {
      fail('临时组队的成员范围已固定', 409, 'task_team_scope');
    }
    if (body.version !== thread.version) fail('群信息已更新，请重新打开后编辑', 409, 'version_conflict');
    const memberIds = body.memberIds === undefined ? thread.memberIds : this.members(body.memberIds, threadId);
    // Ordinary accepted replies retain snapshots; artifact grants are rechecked below.
    const members = memberIds.map(contactId => thread.members.find(m => m.contactId === contactId) || { contactId, membershipId: id('membership'), visibleAfterMessageId: thread.messages.at(-1)?.id || null });
    const responsePolicies = { ...thread.responsePolicies };
    if (body.responsePolicies !== undefined) {
      if (!body.responsePolicies || typeof body.responsePolicies !== 'object' || Array.isArray(body.responsePolicies)) fail('响应策略必须是对象');
      for (const [contactId, policy] of Object.entries(body.responsePolicies)) {
        if (!memberIds.includes(contactId) || this.store.require('contact', contactId).kind !== 'agent' || !policies.includes(policy)) fail('只能设置群内 Agent 的响应策略');
        responsePolicies[contactId] = policy;
      }
    }
    if (body.allowSilence !== undefined && body.allowSilence !== null && typeof body.allowSilence !== 'boolean') fail('允许静默必须是开关或跟随 IM 设置');
    const allowSilence = body.allowSilence === undefined ? thread.allowSilence ?? null : body.allowSilence;
    const groupAvatar = body.groupAvatar === undefined ? thread.groupAvatar ?? null : validateGroupAvatar(body.groupAvatar);
    const title = body.title === undefined ? thread.title : text(body.title, 80);
    if (!title) fail('请填写群名称');
    Object.assign(thread, { title, memberIds, members, responsePolicies, allowSilence, groupAvatar, version: thread.version + 1, updatedAt: now() });
    this.store.refreshThread(thread);
    const saved = this.store.put('thread', thread);
    this.options.onGroupChanged?.(threadId);
    return saved;
  }

  appendMessage(thread, body, validateInput, actorId = SELF, acceptedOptions = {}) {
    return this.store.transaction(() => this.appendAcceptedMessage(thread, body, validateInput, actorId, acceptedOptions));
  }

  appendWorkspaceRun(agentId, trigger, validateInput) {
    const contact = this.publicContact(this.workspaces.ownerAgent(agentId));
    if (!['codex', 'claude', 'pi'].includes(contact.binding.localAgentId) || contact.execution?.runtime?.protocol === 'acp') {
      fail('这个 Agent 尚未支持安全的工作区调度', 409, 'workspace_lifecycle_unsupported');
    }
    const thread = this.createChat({ kind: 'direct', memberIds: [agentId] });
    const text = trigger.kind === 'bootstrap' ? '执行这位 Agent 的首次初始化清单，并在私聊报告结果。' : '执行这位 Agent 的心跳清单，并在私聊报告结果。';
    const accepted = this.appendMessage(thread, { text }, validateInput, SELF, { workspaceTrigger: trigger });
    return { threadId: accepted.id, runId: accepted.runs.at(-1).id };
  }

  appendAcceptedMessage(thread, body, validateInput, actorId, { workspaceTrigger, goalSchedule, taskPlan, workingProject, ownerArtifactHandoff }) {
    if (thread.taskTeam?.finishedAt) fail('这次任务已经结束', 409, 'task_team_finished');
    if (thread.purpose === 'roomie') fail('请从向导对话打开配置', 409, 'roomie_route');
    if (!thread.memberIds.includes(actorId)) fail('你已不在这个群聊中', 403, 'membership_required');
    let artifactHandoff;
    if (Object.hasOwn(body, 'artifactHandoff')) {
      if (!ownerArtifactHandoff || actorId !== SELF || workspaceTrigger || goalSchedule || taskPlan || workingProject) {
        fail('请从自己的普通聊天发送作品修改请求', 403, 'artifact_share_scope');
      }
      artifactHandoff = this.options.prepareArtifactHandoff(thread, body.artifactHandoff);
    }
    const publication = this.options.groupSharing?.prepareMessage(thread, body, actorId);
    const basic = validateInput({ ...body, mode: 'local', localAgentId: 'codex', action: undefined });
    if (isTormieNoteCommand(basic.text)) {
      const peerId = thread.memberIds.find(memberId => memberId !== SELF);
      const contact = peerId && this.store.get('contact', peerId);
      const connection = contact?.binding?.type === 'connection' && this.store.get('connection', contact.binding.connectionId);
      if (actorId !== SELF || !tormieOwnerChat(thread) || !hasTormieNoteActions(connection)) {
        fail('请在已授权笔记操作的 Tormie 私聊中提交这条请求', 409, 'tormie_note_action_scope');
      }
      if (!parseTormieNoteCommand(basic.text)) {
        fail('请使用 /tormie create 或 /tormie update <笔记 ID> <版本>，下一行写入正文', 400, 'tormie_note_action_command');
      }
      if (basic.attachments.length || body.replyTo || body.workspaceFiles?.length) {
        fail('笔记请求只接受正文，请移除附件或回复引用', 400, 'tormie_note_action_material');
      }
    }
    const explicitReply = body.replyTo ? thread.messages.find(m => m.id === body.replyTo) : null;
    if (body.replyTo && !explicitReply) fail('回复的消息已不存在');
    const mentions = mentionedHandles(basic.text);
    const agents = thread.memberIds.filter(memberId => memberId !== SELF)
      .map(memberId => this.publicContact(this.store.require('contact', memberId)))
      .filter(contact => contact.kind === 'agent' && (!this.options.groupSharing || this.options.groupSharing.agentAllowed(thread, contact.id)));
    const personalGroup = thread.kind === 'group' && !thread.purpose && !publication && actorId === SELF;
    const plan = taskPlan || (!artifactHandoff && personalGroup && !explicitReply ? explicitGroupPlan(basic.text, agents) : null);
    if (plan?.error) fail(plan.error, 400, 'invalid_group_task');
    const reply = explicitReply || (personalGroup && !mentions.size && !plan ? followupGroupReply(basic.text, thread, agents) : null);
    const focus = personalGroup && !plan ? (directGroupRecipient(basic.text, mentions, agents) ||
      (!mentions.size && reply?.role === 'assistant' ? agents.find(contact => contact.id === reply.contactId) : null)) : null;
    const targets = agents.filter(contact => {
      if (artifactHandoff) return contact.id === artifactHandoff.agentId;
      if (thread.kind === 'direct') return true;
      const policy = thread.responsePolicies[contact.id] || 'auto';
      if (focus) return policy !== 'manual' && contact.id === focus.id;
      return policy !== 'manual' && (policy === 'auto' || policy === 'always' || mentions.has('all') || mentions.has(contact.handle) || reply?.contactId === contact.id);
    });
    if (artifactHandoff && targets.length !== 1) fail('Agent 已变化，请重新准备这份修改请求', 409, 'handoff_agent_changed');
    const assignments = plan ? plan.stages.flatMap(({ contactIds, instruction, sharePrevious, shareAttachments }, stage) =>
      contactIds.map(contactId => ({ contact: agents.find(agent => agent.id === contactId), instruction, stage, sharePrevious, shareAttachments }))) : targets.map(contact => ({ contact }));
    const skippedContacts = [];
    const inputs = assignments.flatMap(({ contact, instruction, stage, sharePrevious, shareAttachments }, index) => {
      if (plan && ((!taskPlan && contact.binding.type !== 'local') || thread.responsePolicies[contact.id] === 'manual')) {
        fail(`${contact.name} 需要是当前群内允许回应的本机伙伴，才能接收协作步骤`, 409, 'group_task_unavailable');
      }
      const uncertain = thread.runs.some(run => run.contactId === contact.id && (this.store.unresolved(run) || run.requiresReconciliation));
      if (contact.availability !== 'ready' || uncertain) {
        const reason = uncertain ? '原任务结果尚未核查' : contact.configurationError || contact.availabilityReason || '连接或登录暂不可用';
        if (artifactHandoff || plan || thread.kind === 'direct' || mentions.has(contact.handle) || reply?.contactId === contact.id) fail(`${contact.name} 暂时不能回复：${reason}，请在联系人或原任务中处理`, 409, 'agent_unavailable');
        skippedContacts.push({ id: contact.id, name: contact.name, reason });
        return [];
      }
      const binding = contact.binding;
      if (binding.type !== 'local' && basic.attachments.length) {
        const connection = this.store.require('connection', binding.connectionId);
        if (basic.attachments.some(attachment => attachment.media) &&
            (connection.type !== 'a2a' || connection.node || nativeSource(this.store, connection))) {
          fail(`${contact.name} 的连接仅接收文本资料，请移除二进制附件后重试`, 409, 'attachment_provider_unsupported');
        }
        if (connection.type === 'a2a' && actorId === SELF && thread.kind === 'direct' &&
            !thread.purpose && !thread.sharedAgent && !thread.federatedAgentScope && !thread.taskTeam) {
          const sources = basic.attachments.filter(attachment => !attachment.media);
          const sizes = sources.map(source => Buffer.byteLength(source.text));
          if (sizes.some(size => size > remoteMaterialLimit) ||
              sizes.reduce((total, size) => total + size, 0) > remoteMaterialsLimit ||
              Buffer.byteLength(JSON.stringify(sources)) > remoteMaterialsJSONLimit) {
            fail('发送到外部连接的文本资料每份最多 8 KiB，合计最多 16 KiB，请缩小资料范围', 413, 'remote_project_material_limit');
          }
        }
      }
      const input = validateInput({ ...body, mode: binding.type === 'local' ? 'codex' : 'connection',
        localAgentId: binding.localAgentId || contact.chatBackend?.localAgentId || 'codex', connectionId: binding.connectionId, action: undefined });
      const deviceRequest = thread.purpose === 'device_request';
      const contactSnapshot = identity(contact);
      if (thread.kind === 'direct' && !thread.purpose && !thread.sharedAgent && !publication && actorId === SELF &&
          binding.type === 'local' && !contact.systemRole) {
        const soul = this.workspaces.soulForRun(contact.id);
        // Owner chat receives the document as workspace context. Goal runs get only the persona.
        if (soul) contactSnapshot.instructions = goalSchedule ? soul : '';
      }
      const prepared = { ...input, resourceLinksSnapshot: deviceRequest ? [] : (thread.resourceLinkIds || (thread.kind === 'direct' ? contact.resourceLinkIds : []) || []).slice(0,20).map(id => this.store.get('workspace_link', id)).filter(Boolean).map(({ id, label, url }) => ({ id, label, url })), ...(contact.execution ? { executionSnapshot: structuredClone(contact.execution) } : {}), contactId: contact.id, contactSnapshot,
        ...(workingProject ? { workingProject } : {}),
        ...((!workingProject && ['codex', 'pi'].includes(input.localAgentId) && binding.type === 'local' && !deviceRequest && !publication && !workspaceTrigger && (thread.projectGrant || (thread.kind === 'direct' && contact.projectGrant))) ? { projectSnapshot: structuredClone(thread.projectGrant || contact.projectGrant) } : {}),
        imPolicy: { allowSilence: !artifactHandoff && !plan && (thread.responsePolicies[contact.id] !== 'always') && (thread.allowSilence ?? imSettings(this.store).allowSilence), allowReactions: !artifactHandoff && !plan },
        ...(plan ? { groupStage: stage, groupTask: { instruction, step: index + 1, total: plan.total,
          ...(taskPlan ? { sharePrevious, shareAttachments } : {}) }, preservePending: true } : {}),
        participantMemberships: structuredClone(thread.members),
        participantSnapshot: thread.memberIds.map(x => { const { instructions: _instructions, ...peer } = identity(this.store.require('contact', x)); return peer; }),
        conversationSnapshot: { kind: thread.kind, title: thread.title, version: thread.version,
          ...(!deviceRequest && thread.kind === 'direct' && contact.systemRole === 'guide' ? { guide: this.options.guideContext?.() } : {}),
          attention: { addressedContactIds: thread.memberIds.filter(contactId => {
            const member = this.store.require('contact', contactId);
            return member.kind === 'agent' && (artifactHandoff || plan ? contactId === contact.id : mentions.has('all') || mentions.has(member.handle));
          }), replyToContactId: reply?.contactId || null,
          explicitlyAddressed: Boolean(artifactHandoff || plan) || thread.kind === 'direct' || mentions.has('all') || mentions.has(contact.handle) || reply?.contactId === contact.id } },
        visibleAfterMessageId: thread.members.find(m => m.contactId === contact.id)?.visibleAfterMessageId || null,
        responsePolicy: thread.kind === 'direct' ? 'direct' : thread.responsePolicies[contact.id] || 'auto' };
      return [this.options.groupSharing?.prepareRun(thread, prepared, body, actorId) || prepared];
    });
    this.options.groupSharing?.validateDispatch(thread, inputs);
    let messageId;
    const stageRuns = new Map();
    for (const { groupStage, ...input } of inputs) {
      if (input.groupTask) input.groupTask.prerequisiteRunIds = Array.from({ length: groupStage }, (_, stage) => stageRuns.get(stage)).flat();
      const run = this.store.appendRun(thread, { ...input, ...(messageId ? { reuseMessageId: messageId } : {}) });
      if (artifactHandoff) run.artifactHandoff = artifactHandoff;
      if (workspaceTrigger) run.workspaceTrigger = { kind: workspaceTrigger.kind, version: workspaceTrigger.version };
      if (!goalSchedule) this.workspaces.capture(thread, run, actorId, body.workspaceFiles, publication, workspaceTrigger?.identity);
      messageId = run.messageId;
      if (input.groupTask) stageRuns.set(groupStage, [...(stageRuns.get(groupStage) || []), run.id]);
    }
    if (!inputs.length) {
      messageId = id('msg');
      thread.messages.push({ id: messageId, role: 'user', text: basic.text, attachments: basic.attachments.map(a => ({ ...a, id: id('att'), size: a.media?.size ?? Buffer.byteLength(a.text) })), createdAt: now() });
    }
    const message = thread.messages.find(m => m.id === messageId);
    Object.assign(message, { contactId: actorId, recipientIds: [...thread.memberIds], replyTo: reply?.id || null, ...(publication ? { groupShareId: publication.id } : {}), ...(skippedContacts.length ? { skippedContacts } : {}), deliveryState: publication ? 'saved' : thread.memberIds.some(x => x !== SELF && this.store.require('contact', x).kind === 'human') ? 'local_only' : 'saved' });
    if (workspaceTrigger) Object.assign(message, { role: 'system', contactId: null, trigger: `agent_workspace_${workspaceTrigger.kind}` });
    this.options.groupSharing?.acceptedMessage(publication, inputs.length);
    if (!inputs.length) thread.summary = basic.text.slice(0, 120);
    thread.updatedAt = now();
    return this.store.put('thread', thread);
  }

  settings() { return imSettings(this.store); }
  saveSettings(body) {
    const previous = this.settings();
    if (body.version !== previous.version) fail('IM 设置已更新，请刷新后重试', 409, 'version_conflict');
    if (typeof body.allowSilence !== 'boolean') fail('允许静默必须是开关');
    return this.store.put('setting', { id: 'im', version: previous.version + 1, allowSilence: body.allowSilence, updatedAt: now() });
  }
  react(threadId, body) {
    const thread = this.store.require('thread', threadId);
    if (!thread.kind || !REACTIONS.includes(body.emoji) || typeof body.active !== 'boolean') fail('请选择有效的消息表情和操作');
    const message = thread.messages.find(item => item.id === body.messageId && item.role !== 'system');
    if (!message) fail('找不到这条聊天消息', 404, 'not_found');
    if (body.active) addReaction(message, { emoji: body.emoji, contactId: SELF, contactSnapshot: identity(this.store.require('contact', SELF)), createdAt: now(), recipientIds: [...thread.memberIds] });
    else message.reactions = (message.reactions || []).filter(reaction => reaction.contactId !== SELF || reaction.emoji !== body.emoji);
    thread.updatedAt = now(); return this.store.put('thread', thread);
  }

  approvals() {
    return this.store.list('thread').flatMap(thread => thread.decisions.map(decision => {
      const run = thread.runs.find(r => r.id === decision.runId);
      const connectionId = decision.providerConnectionId || run?.connectionId;
      const connection = connectionId ? this.store.get('connection', connectionId) : null;
      const native = connectionId ? this.store.get('native_approval_source', connectionId) : null;
      const linkedContact = decision.providerConnectionId ? this.store.get('contact', `connection_${decision.providerConnectionId}`) : null;
      const federatedCallId = run && this.store.get('mcp_request', run.id)?.federatedCallId;
      const federatedJob = federatedCallId && this.store.get('federated_call_job', federatedCallId);
      const matrixOrigin = federatedJob && this.store.get('agent_call_request', federatedJob.requestKey)?.scope;
      const localName = run?.localAgentId ? ({ codex: 'Codex', claude: 'Claude Code', pi: 'Pi', gemini: 'Gemini CLI', opencode: 'OpenCode' }[run.localAgentId] || run.localAgentId) : null;
      const source = {
        label: native ? 'Grok Bot' : connection ? connection.type === 'mcp' ? 'MCP 工具' : '远端 Agent' : run?.mode === 'connection' || decision.providerConnectionId ? '来源待核对' : localName || '来源待核对',
        name: connection?.name || decision.identity?.label || null,
        connectionId: connectionId || null,
        botId: native?.instanceId || null,
        requestText: thread.messages.find(message => message.id === run?.messageId && message.role === 'user')?.text || null,
        threadKind: matrixOrigin ? matrixOrigin.group ? 'group' : 'direct' : thread.kind || 'task',
        ...(matrixOrigin ? { matrix: { roomId: matrixOrigin.roomId, requesterMxid: matrixOrigin.callerMxid } } : {}),
      };
      return { ...decision, threadId: thread.id, threadTitle: thread.title, contact: run?.contactSnapshot || (linkedContact ? this.publicContact(linkedContact) : null), source };
    })).sort((a, b) => (a.state === 'pending' ? 0 : 1) - (b.state === 'pending' ? 0 : 1) || String(b.createdAt).localeCompare(String(a.createdAt)));
  }
}
