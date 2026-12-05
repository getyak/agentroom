import { A2APresence, probeA2APresence } from './a2a-presence.mjs';
import { notificationItems, UnreadMessages } from './unread.mjs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { syncNativeServices, nativeSource } from './native-services.mjs';
import { readFile, stat, realpath } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { APIError, PersonalStore, digest, id, matrixOwnAgentPurpose, now } from './store.mjs';
import { bindChatAttachments, chatAttachmentLimit, chatMessageFileLimit, draftChatAttachment, readChatAttachment, removeDraftChatAttachment, stageChatAttachment } from './chat-attachments.mjs';
import { PersonalWorker, codexAvailable, validatedPlannedAction } from './runtime.mjs';
import { discoverMCP, initializeMCP, inspectMCPEndpoint, readMCPCatalog } from './mcp-sdk.mjs';
import { ChatTools } from './chat-tools.mjs';
import { MCPAccess, quickMCPBinding } from './mcp-access.mjs';
import { NangoConnections } from './nango.mjs';
import { validateBearerToken } from './vault.mjs';
import { discoverLocalAgents, readLocalCodexUsage } from './local-agents.mjs';
import { publicAgentInfo } from './agent-info.mjs';
import { readCcSwitch, ccSwitchNotFound } from './cc-switch.mjs';
import { AssistantManager, AssistantManagerError, assistantEnvironment } from './assistant-manager.mjs';
import { assistantInventory } from './assistant-inventory.mjs';
import { TOOL_PRESETS, connectionPreview, inspectAgentCard, integrationURL, presetConnection } from './integrations.mjs';
import { Messenger } from './messenger.mjs';
import { changeContactLabels, readContactLabels } from './contact-labels.mjs';
import { AgentOnboarding } from './agent-onboarding.mjs';
import { WorkspaceGuide, guideContext } from './workspace-guide.mjs';
import { Roomie } from './roomie.mjs';
import { ProjectResources } from './project-resources.mjs';
import { AgentExecutionProjects } from './agent-execution-projects.mjs';
import { CreationService } from './creation-service.mjs';
import { ArtifactAPI } from './artifact-api.mjs';
import { MaterialAPI } from './material-api.mjs';
import { AgentScheduler } from './agent-scheduler.mjs';
import { RemoteNodes } from './remote-nodes.mjs';
import { DesktopSharing } from './desktop-sharing.mjs';
import { GroupSharing } from './group-sharing.mjs';
import { FriendsClient } from './friends-client.mjs';
import { directImageBodyLimit, directImagePath } from './friends-service.mjs';
import { FriendsAgentHost } from './friends-agent-host.mjs';
import { AgentCardHost } from './agent-card-host.mjs';
import { FederatedAgentHost } from './federated-agent-host.mjs';
import { MatrixOwnAgentRuns } from './matrix-own-agent.mjs';
import { nativeContactPhoto } from './native-agent-card-portrait.mjs';
import { contactPhoto, sharedAppearance } from './peer-avatars.mjs';
import { createMobileCompanion, readMobileCompanionConfig, verifyCompanionOwner } from './mobile-companion.mjs';
import { GroupTools } from './group-tools.mjs';
import { GroupArtifacts } from './group-artifacts.mjs';
import { createPlayExecutor, sweepGuestHomes } from './play-executor.mjs';
import { PlayNetwork } from './play-network.mjs';
import { collectHostDiscovery } from './host-discovery.mjs';
import { ProviderApprovals } from './provider-approvals.mjs';
import { decisionThread } from './decision-views.mjs';
import { readPiIdentity, resolveExecution, watchAgentProfiles } from './agent-profiles.mjs';

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = resolve(appDir, '../..');
const terminal = ['completed', 'failed', 'cancelled', 'blocked', 'unknown'];

function invalid(message) { throw new APIError(400, 'bad_request', message); }

function textValue(value, name, maximum, optional = false) {
  if (optional && value == null) return '';
  if (typeof value !== 'string' || value.length > maximum || (!optional && !value.trim())) invalid(`${name} 必须是长度不超过 ${maximum} 的文本`);
  return value.trim();
}

function validateInput(store, body, threadId) {
  const text = textValue(body.text, 'text', 30_000, true);
  const mode = body.mode || 'codex';
  if (!['codex', 'local', 'connection'].includes(mode)) invalid('mode 必须是 codex、local 或 connection');
  const localAgentId = body.localAgentId || store.get('setting', 'local-agent')?.agentId || 'codex';
  if (!['codex', 'claude', 'pi'].includes(localAgentId) && store.get('contact', `agent_${localAgentId}`)?.profile?.runtime?.protocol !== 'acp') invalid('请选择已经支持执行的本机助手');
  if (mode === 'codex') store.assertExecutorReady(localAgentId);
  if (!Array.isArray(body.attachments ?? []) || (body.attachments?.length || 0) > 20) invalid('每次最多上传 20 份资料');
  const mediaIds = new Set();
  let mediaBytes = 0;
  const attachments = (body.attachments || []).map((item) => {
    if (item && Object.hasOwn(item, 'mediaId')) {
      if (!threadId || Object.keys(item).length !== 1 || mediaIds.has(item.mediaId)) invalid('附件必须来自当前聊天，且每份只能发送一次');
      const attachment = draftChatAttachment(store, threadId, item.mediaId);
      mediaIds.add(item.mediaId);
      mediaBytes += attachment.size;
      if (mediaIds.size > chatMessageFileLimit || mediaBytes > chatAttachmentLimit) invalid(`每条消息最多附 ${chatMessageFileLimit} 份文件，合计 20 MiB`);
      return attachment;
    }
    const name = textValue(item?.name, '附件名称', 200);
    if (typeof item.text !== 'string' || item.text.length > 500_000 || !item.text.trim()) invalid('附件正文必须是长度不超过 500000 的非空文本');
    return { name, text: item.text };
  });
  if (!text && !attachments.length) invalid('请输入消息或添加附件');
  if (!Array.isArray(body.memoryIds ?? []) || (body.memoryIds?.length || 0) > 20) invalid('memoryIds 必须是最多 20 个显式记忆 ID');
  for (const memoryId of body.memoryIds || []) store.require('memory', memoryId);
  if (mode === 'connection') {
    store.require('connection', body.connectionId);
  }
  let action = null;
  if (body.action) {
    const validateCall = (call) => {
      if (!call || typeof call !== 'object') invalid('工具调用必须是对象');
      const toolName = textValue(call.toolName, 'toolName', 200);
      if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments) || JSON.stringify(call.arguments).length > 100_000) invalid('工具 arguments 必须是不超过 100000 字符的 JSON 对象');
      return { toolName, arguments: call.arguments };
    };
    action = validateCall(body.action);
    if (body.action.verification) {
      action.verification = validateCall(body.action.verification);
      if (body.action.verification.expected) {
        const { path, equals } = body.action.verification.expected;
        if (typeof path !== 'string' || (path !== '' && !path.startsWith('/')) || !Object.hasOwn(body.action.verification.expected, 'equals')) invalid('verification.expected 必须包含 JSON Pointer path 和 equals');
        action.verification.expected = { path, equals };
      }
    }
  }
  return { text, mode, attachments, connectionId: mode === 'connection' ? body.connectionId : null,
    memoryIds: body.memoryIds || [], action, localAgentId, clientId: body.clientId };
}

function endpointURL(value) {
  let parsed;
  try { parsed = new URL(value); } catch { invalid('请输入有效的 JSON-RPC 端点 URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) invalid('连接仅接受无账号、密码或查询参数的 HTTP(S) URL');
  if (parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) invalid('远端连接必须使用 HTTPS；HTTP 仅用于本机回环地址');
  return parsed.href;
}

async function readJSON(request, maximum = 2_000_000) {
  if (!request.headers['content-type']?.split(';')[0].trim().startsWith('application/json')) throw new APIError(415, 'unsupported_media_type', '请求必须使用 application/json');
  let size = 0, chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) throw new APIError(413, 'request_too_large', '请求内容超过大小限制');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('请求正文必须是 JSON 对象');
    return body;
  } catch (error) { if (error instanceof APIError) throw error; invalid('请求正文不是有效 JSON'); }
}

function sameA2ABinding(left, right) {
  if (!left || !right) return !left && !right;
  return left.protocolBinding === right.protocolBinding && left.protocolVersion === right.protocolVersion && left.tenant === right.tenant;
}

function connectionView(connection) {
  return { id: connection.id, name: connection.name, type: connection.type, url: connection.url, createdAt: connection.createdAt,
    ...(connection.nango ? { nango: { integrationId: connection.nango.integrationId, expiresAt: connection.nango.expiresAt } } : {}),
    ...(connection.node ? { node: connection.node } : {}),
    auth: { type: connection.credentialRef ? 'bearer' : 'none', configured: Boolean(connection.credentialRef), identityVerified: false },
    status: connection.checkedAt ? 'checked' : 'configured', checkedAt: connection.checkedAt || null, presetId: connection.presetId,
    capabilities: connection.type === 'a2a' ? ['message/send', 'tasks/get'] : ['tools/list', 'approved tools/call'] };
}

export async function createPersonalServer(options = {}) {
  const build = { ref: String(options.buildRef || process.env.PERSONAL_BUILD_REF || 'development').slice(0, 200), serverFiles: {} };
  for (const filename of ['index.mjs', 'acp-client.mjs', 'acp-runtime.mjs', 'acp-launch.mjs', 'integration-sdks.mjs', 'a2a-transport.mjs', 'mcp-sdk.mjs', 'assistant-inventory.mjs', 'assistant-manager.mjs', 'assistant-install.mjs', 'roomie.mjs', 'roomie-executor.mjs', 'roomie-context.mjs', 'agent-binding-identity.mjs', 'project-resources.mjs', 'agent-execution-projects.mjs', 'playrooms.mjs', 'group-sharing.mjs', 'group-tools.mjs', 'group-artifacts.mjs', 'play-executor.mjs', 'play-network.mjs', 'runtime.mjs', 'im-participation.mjs', 'store.mjs', 'vault.mjs', 'local-agents.mjs', 'integrations.mjs', 'messenger.mjs', 'contact-names.mjs', 'guide-name.mjs', 'unread.mjs', 'group-avatar.mjs', 'agent-profiles.mjs', 'agent-info.mjs', 'agent-onboarding.mjs', 'agent-scheduler.mjs', 'host-discovery.mjs', 'tool-sessions.mjs', 'agentroom-tool-proxy.mjs', 'agentroom-pi-tools.mjs', 'artifact-store.mjs', 'artifact-tools.mjs', 'creation-service.mjs', 'collaboration-runtime.mjs', 'artifact-api.mjs', 'material-api.mjs', 'library-material-index.mjs', 'provider-approvals.mjs', 'native-services.mjs', 'remote-nodes.mjs', 'desktop-sharing.mjs', 'peer-avatars.mjs', 'device-network.mjs', 'mcp-access.mjs', 'nango.mjs']) {
    build.serverFiles[filename] = digest(await readFile(new URL(filename, import.meta.url), 'utf8'));
  }
  try { build.uiEntrySha256 = digest(await readFile(join(options.staticDir || join(appDir, 'dist'), 'index.html'), 'utf8')); }
  catch { build.uiEntrySha256 = null; }
  build.serverFiles['workspace-guide.mjs'] = digest(await readFile(new URL('./workspace-guide.mjs', import.meta.url), 'utf8'));
  build.serverFiles['agent-workspaces.mjs'] = digest(await readFile(new URL('./agent-workspaces.mjs', import.meta.url), 'utf8'));
  build.serverFiles['cc-switch.mjs'] = digest(await readFile(new URL('./cc-switch.mjs', import.meta.url), 'utf8'));
  build.serverFiles['a2a-presence.mjs'] = digest(await readFile(new URL('./a2a-presence.mjs', import.meta.url), 'utf8'));
  for (const file of ['contact-labels.mjs', 'contact-label-name.mjs']) {
    build.serverFiles[file] = digest(await readFile(new URL('./' + file, import.meta.url), 'utf8'));
  }
  for (const file of ['friends-client.mjs', 'friends-service.mjs', 'friends-live-activities.mjs', 'friends-managed-matrix.mjs', 'friends-groups.mjs', 'friends-dining.mjs', 'friends-agent-host.mjs', 'friends-account.mjs', 'friends-provider.mjs', 'agent-card-host.mjs', 'agent-card-sharing.mjs', 'paired-runner-service.mjs', 'mobile-companion.mjs', 'mobile-run-live-activity.mjs', 'workspace-agent-chats.mjs', 'friends-mobile-sources.mjs', 'owned-workspace-approval.mjs', 'owned-workspace-relay.mjs', 'owned-workspace-worker.mjs', 'friends-mobile-push.mjs']) {
    build.serverFiles[file] = digest(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  for (const file of ['agent-call-permissions.mjs', 'friend-agent-roster.mjs', 'federated-agent-directory.mjs', 'federated-agent-host.mjs', 'federated-agent-utility.mjs', 'caller-project-result.mjs', 'pi-isolation.mjs', 'federated-agent-artifacts.mjs', 'federated-workspace-edits.mjs', 'matrix-own-agent.mjs']) build.serverFiles[file] = digest(await readFile(new URL(file, import.meta.url), 'utf8'));
  const dataDir = resolve(options.dataDir || process.env.PERSONAL_DATA_DIR || join(repoDir, '.local/personal'));
  const host = options.host || '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('Personal workspace must bind to a loopback address');
  const port = options.port ?? Number(process.env.PERSONAL_PORT || 18740);
  let mobileConfig, mobileStatus = 'disabled';
  try {
    mobileConfig = options.mobileCompanion === undefined ? await readMobileCompanionConfig(dataDir) : options.mobileCompanion;
    if (mobileConfig) {
      mobileStatus = 'starting';
      if (options.workspaceDiscovery && mobileConfig.allowWebChats === undefined) mobileConfig = { ...mobileConfig, allowWebChats: true };
    }
  } catch { mobileStatus = 'invalid_configuration'; }
  const store = new PersonalStore(dataDir);
  const friendCardSetting = 'friend-profile-agent-source';
  const friendCardId = (source, contactId) => digest(JSON.stringify([source, contactId]));
  const canPublishFriendCard = contact => contact.kind === 'agent' && !contact.systemRole && !contact.externalGuest &&
    !contact.groupLegacy && (contact.added !== false || contact.availability !== 'not_installed');
  const localFriendState = result => {
    if (!Array.isArray(result.profileAgents)) return result;
    const { profileAgents, ...state } = result;
    const source = store.get('setting', friendCardSetting)?.source;
    const local = new Map(source ? store.list('contact').filter(canPublishFriendCard)
      .map(contact => [friendCardId(source, contact.id), contact.id]) : []);
    return { ...state, localProfileAgents: profileAgents.flatMap(agent => local.has(agent.id) ? [{ id: local.get(agent.id), name: agent.name }] : []),
      otherProfileAgents: profileAgents.filter(agent => !local.has(agent.id)) };
  };
  const friendWatch = new AbortController();
  const publicConnection = connection => ({ ...connectionView({ ...connection, nango: store.get('nango_connection', connection.id) }),
    ...(nativeSource(store, connection) ? { nativeService: true } : {}) });
  const unread = new UnreadMessages(store);
  store.recover();
  try { await sweepGuestHomes(join(dataDir, 'workspaces'), /^run_[A-Za-z0-9_-]+$/); } catch (error) { store.close(); throw error; }
  // Adopt existing populated workspaces without interrupting their normal entry.
  if (!store.get('setting', 'workspace-onboarding') && (store.list('thread').length || store.list('connection').length || store.list('memory').length || store.list('contact').some(contact => contact.id !== 'self' && !contact.discovered))) {
    store.put('setting', { id: 'workspace-onboarding', completed: true, adoptedAt: now() });
  }
  let creation, guide, playrooms;
  const a2aPresence = new A2APresence({
    connections: () => store.list('connection').filter(connection => connection.type === 'a2a' && connection.agentCardURL && !connection.node && !nativeSource(store, connection)),
    probe: async (connection, signal) => probeA2APresence(connection, { signal,
      token: store.vault.authorization(connection).Authorization?.slice(7), fetch: options.integrationFetch }),
  });
  const messenger = new Messenger(store, { validateInput: (input, threadId) => validateInput(store, input, threadId), onGroupChanged: threadId => { creation?.reconcileMembership(threadId); playrooms?.reconcile(threadId); },
    onSync: detected => guide?.sync(detected), guideContext: () => guideContext(store), a2aPresence: connection => a2aPresence.state(connection) });
  guide = new WorkspaceGuide(store, messenger);
  const remoteNodes = new RemoteNodes(store, publicConnection);
  const clients = new Set();
  let mobileCompanion;
  let scheduleRoomie = () => {};
  const notify = (event = {}) => {
    queueMicrotask(() => playrooms?.kick());
    scheduleRoomie();
    if (!event.progressOnly) mobileCompanion?.changed(event.agentCardPending === true);
    if (event.threadId && !event.progressOnly) mobileCompanion?.scheduleThreadIndex();
    options.onChange?.(event);
    for (const response of clients) response.write(`event: invalidation\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const commands = Object.fromEntries(['codex', 'claude', 'pi', 'gemini', 'opencode'].map(agent => [agent, process.env[`AGENTSTUDIO_${agent.toUpperCase()}_BIN`] || agent]));
  commands.codex = options.codexCommand || commands.codex;
  const localAgentDeps = {
    ...options.localAgentDeps,
    get env() {
      return options.localAgentDeps?.env ?? assistantEnvironment(process.env, options.localAgentDeps?.home ?? undefined);
    },
    commands: { ...commands, ...options.localAgentDeps?.commands }
  };
  Object.assign(messenger.workspaces.options, { deps: localAgentDeps, bindingIdentity: options.roomieBindingIdentity });
  const friends = new FriendsClient(store, {
    origin: options.friendsOrigin ?? process.env.AGENTROOM_FRIENDS_URL, fetch: options.friendsFetch,
    onSessionChanged: () => {
      agentCardHost.kick();
      friendsAgentHost.accountChanged();
      mobileCompanion?.recheckPairingSession();
      if (friends.session) {
        mobileCompanion?.publish();
        publishWorkspaceDiscovery();
      }
      notify({ agentCardInbox: true, friendsAccountChanged: true });
    },
  });
  const prepareContactPortrait = options.prepareContactPortrait ?? nativeContactPhoto;
  const friendsAgentHost = new FriendsAgentHost(store, friends, messenger, localAgentDeps, prepareContactPortrait);
  const agentCardHost = new AgentCardHost(store, friends, messenger, { deps: localAgentDeps, notify,
    ...(options.agentCardExecutor && { executor: options.agentCardExecutor, resolveBinding: options.agentCardBinding }) });
  const isolatedCatalog = Boolean(options.discoverLocalAgents || options.localAgentDeps?.spawn || process.env.AGENTROOM_AUTOMATION_MODE);
  const assistants = options.assistantManager === false ? null : options.assistantManager || (options.discoverLocalAgents ? null : new AssistantManager({ dataDir, home: localAgentDeps.home, env: localAgentDeps.env, commands: localAgentDeps.commands,
    fetch: options.assistantFetch || (isolatedCatalog ? async () => { throw new Error('Synthetic catalog offline'); } : fetch), notify: () => notify({ kind: 'assistant_management' }) }));
  localAgentDeps.assistantManager = assistants;
  const onboarding = new AgentOnboarding(store, messenger, { execute: options.executeLocalAgent, deps: localAgentDeps, notify });
  onboarding.recover();
  const roomie = new Roomie(store, messenger, { bindingIdentity: options.roomieBindingIdentity, execute: options.executeLocalAgent, deps: localAgentDeps, notify });
  const projects = new ProjectResources(store, { deps: localAgentDeps, bindingIdentity: options.roomieBindingIdentity });
  const executionProjects = new AgentExecutionProjects(store, projects, options.localExecutionProjects === true);
  projects.options.executionProjects = executionProjects;
  roomie.recover();
  const worker = new PersonalWorker(store, { ...options, localAgentDeps, executeOnboarding: (thread, run, signal) => thread.roomieJobId ? roomie.execute(thread, run, signal) : onboarding.execute(thread, run, signal) }, notify);
  worker.options.agentWorkspaces = messenger.workspaces;
  worker.options.executionProjects = executionProjects;
  const assertSharedAgentRun = (thread, run) => {
    if (worker.options.assertDeviceRun(thread, run) !== 'shared') throw new APIError(403, 'shared_agent_revoked', '这次 Agent 共享授权已撤销');
  };
  creation = new CreationService(store, { ...options, localAgentDeps, notify, assertSharedAgentRun, cancelRun: (threadId, runId) => worker.cancel(threadId, runId) });
  worker.options.creationService = creation;
  messenger.options.prepareArtifactHandoff = (thread, input) => creation.prepareArtifactHandoff(thread, input);
  const federatedAgentHost = options.federatedAgentCalls && new FederatedAgentHost(store, worker, { ...options.federatedAgentCalls, messenger, localAgentDeps,
    artifacts: creation.artifacts, onChange: notify });
  worker.options.federatedAgentHost = federatedAgentHost;
  creation.options.projects = projects;
  creation.artifacts.recover(); creation.runtime.recover();
  const artifactAPI = new ArtifactAPI(creation, () => worker.kick());
  const materialAPI = new MaterialAPI(creation);
  const providerApprovals = new ProviderApprovals(store, messenger, notify, () => worker.kick(), options.providerApprovals);
  const decisions = worker.decisions;
  const mcpAccess = new MCPAccess(store, { discover: async (connection, signal) => {
    let binding; const catalog = await discoverMCP(store, connection, signal, value => { binding = value; });
    return { ...catalog, binding };
  }, validateAction: validatedPlannedAction,
    notify, assertSharedAgentRun, kick: () => worker.kick(), canPublish: (threadId, runId) => creation.canPublishConversation(threadId, runId),
    authorizeFederated: (jobId, phase) => federatedAgentHost?.authorizeMCP(jobId, phase) });
  if (federatedAgentHost) federatedAgentHost.options.mcpAccess = mcpAccess;
  worker.options.mcpAccess = mcpAccess; creation.runtime.options.mcpAccess = mcpAccess;
  decisions.options.assertMCPRequest = (thread, run) => mcpAccess.assertRequest(thread, run, true);
  const chatTools = new ChatTools(store, messenger, { creation, notify, assertSharedAgentRun });
  Object.assign(roomie.options, { chatTools, kick: () => worker.kick(), canSchedule: () => !shuttingDown && !switchPrepared,
    cancelObservation: job => worker.cancel(job.threadId, store.require('thread', job.threadId).runs[0].id) });
  worker.options.chatTools = chatTools; creation.runtime.options.chatTools = chatTools; decisions.options.chatTools = chatTools; creation.options.chatTools = chatTools;
  const nango = new NangoConnections(store, { saveConnection, ...(options.nangoFetch ? { fetch: options.nangoFetch } : {}) });
  Object.assign(decisions.options, { provider: providerApprovals, messenger });
  const codex = codexAvailable(options.codexCommand);
  const localAgents = assistantInventory({ manager: assistants, deps: localAgentDeps, discover: options.discoverLocalAgents || discoverLocalAgents });
  let discoveryTask, discoveryTimer, discoveryMatrix;
  let discoveryQueued = false;
  const discoveryStop = new AbortController();
  function publishWorkspaceDiscovery() {
    const session = friends.session;
    if (!options.workspaceDiscovery || !session?.profileCode || discoveryStop.signal.aborted) return;
    const actorCode = session.profileCode;
    if (mobileConfig && actorCode !== mobileConfig.ownerCode) return;
    if (discoveryTask) { discoveryQueued = true; return; }
    const key = 'account-workspace-discovery';
    const previous = store.get('setting', key);
    if (previous && previous.owner !== actorCode) return;
    discoveryTask = (async () => {
      const state = await friends.state();
      if (!state.mobileSourceDiscovery || state.profile?.code !== actorCode || !state.auth?.signedIn ||
          friends.session?.credentialRef !== session.credentialRef) return;
      const detected = await localAgents();
      if (discoveryStop.signal.aborted || friends.session?.credentialRef !== session.credentialRef || switchPrepared) return;
      messenger.sync(detected);
      const source = previous ?? { id: key, owner: actorCode, sourceId: 'mac-' + randomUUID() };
      if (!previous) store.put('setting', source);
      const sourceName = hostname().replace(/\.local$/i, '').slice(0, 80) || 'Mac';
      if (state.accountWorkspaceAccess === true) startAccountWorkspace(actorCode, sourceName);
      const agents = store.list('contact').filter(contact => canPublishFriendCard(contact) && contact.binding &&
        (contact.added !== false || contact.binding.type === 'local' && contact.availability === 'ready'))
        .map(contact => messenger.publicContact(contact))
        .filter(contact => /^[A-Za-z0-9_-]{1,128}$/.test(contact.id) && contact.name?.trim())
        .slice(0, 100)
        .map(contact => ({ id: contact.id, name: contact.name.trim().slice(0, 80), description: '',
          status: (contact.availability || 'unknown').slice(0, 40),
          ...(state.avatarAppearances === true && { appearance: sharedAppearance(contact) }) }));
      const receipt = await friends.act({ action: 'mobile-source-discover', actorCode, sourceId: source.sourceId,
        sourceName, agents,
        ...(discoveryMatrix && { matrix: discoveryMatrix }) }, discoveryStop.signal);
      publishWorkspacePortraits(source.sourceId, agents, receipt?.missingPhotoAgentIds, actorCode);
    })().catch(() => {}).finally(() => {
      discoveryTask = null;
      if (discoveryQueued || friends.session && friends.session.credentialRef !== session.credentialRef) {
        discoveryQueued = false;
        publishWorkspaceDiscovery();
      }
    });
  }

  // Injected CLI inventories are synthetic; never supplement them with real account metadata.
  const ccSwitch = () => (options.discoverCcSwitch || (options.discoverLocalAgents && !localAgentDeps.home ? ccSwitchNotFound : readCcSwitch))({ home: localAgentDeps.home });
  roomie.options.discover = () => localAgents(true);
  let roomieMonitoring = false, roomieDebounce, roomieTask = Promise.resolve();
  const checkRoomie = (periodic = false) => {
    const settings = store.get('setting', 'roomie');
    if (shuttingDown || switchPrepared || roomieMonitoring || !(settings?.monitor || settings?.proactive)) return;
    // Progress/invalidation notifications must not force another CLI inventory while a model is working or cooling down.
    // The periodic check still refreshes environment metadata once per minute, including changes outside the application.
    if (!periodic && (!settings.proactive || settings.proactiveAttemptAt && Date.now() - settings.proactiveAttemptAt < 300000
      || store.list('roomie_job').some(job => ['queued', 'probing', 'analyzing'].includes(job.status)))) return;
    roomieMonitoring = true;
    roomieTask = localAgents(periodic).then(detected => { messenger.sync(detected); roomie.observe(detected); return roomie.recommend(detected); })
      .catch(error => { if (!shuttingDown && store.get('setting', 'roomie')?.proactive) roomie.save({ proactiveError: store.vault.redactString(error.message) }); })
      .finally(() => { roomieMonitoring = false; });
  };
  scheduleRoomie = () => {
    if (roomieDebounce || shuttingDown || switchPrepared) return;
    roomieDebounce = setTimeout(() => { roomieDebounce = null; checkRoomie(); }, 1000);
    roomieDebounce.unref();
  };
  const roomieTimer = setInterval(() => checkRoomie(true), options.roomieTickMs ?? 60000);
  roomieTimer.unref();
  const sharing = new DesktopSharing(store, messenger, { refresh: async () => {
    const detected = await localAgents();
    if (!shuttingDown && !switchPrepared) messenger.sync(detected);
  }, validateInput: input => validateInput(store, input), kick: () => worker.kick(), notify, addresses: options.sharingAddresses, port: options.sharingPort });
  Object.assign(friendsAgentHost, { worker, validateInput: input => validateInput(store, input) });
  worker.options.friendsAgentCanDispatch = thread => friendsAgentHost.canDispatch(thread);
  worker.options.assertDeviceRun = (thread, run) => thread.friendAgentGrant ? friendsAgentHost.assertRun(thread, run) : sharing.assertRun(thread, run);
  worker.options.revalidateSharedAgentRun = (thread, run) => thread.friendAgentGrant ? friendsAgentHost.revalidate(thread, run) : sharing.assertRun(thread, run);
  const friendsReplyFiles = {
    tools: (threadId, runId) => friendsAgentHost.sourceReplyFileTools(threadId, runId),
    call: (threadId, runId, args, callId) => friendsAgentHost.stageSourceReplyFile(threadId, runId, args, callId),
  };
  worker.options.friendsReplyFiles = friendsReplyFiles;
  creation.runtime.options.friendsReplyFiles = friendsReplyFiles;
  const playExecutor = createPlayExecutor(store, { deps: localAgentDeps, authorize: job => {
    const room = store.require('play_room', job.roomId); playrooms.active(room);
    if (!room.participants.some(p => p.id === job.actorId && !p.removedAt)) throw new APIError(403, 'guest_removed', '访客已经离开房间');
  } });
  const guestStaticDir = options.guestStaticDir || (options.staticDir?.endsWith(`${sep}personal`) ? resolve(options.staticDir, '..') : options.staticDir || join(appDir, 'dist'));
  playrooms = new GroupSharing(store, { messenger, creation, worker, chatTools, validateInput: input => validateInput(store, input), kick: () => worker.kick(), notify, staticDir: guestStaticDir, port: options.playPort });
  creation.options.groupSharing = playrooms;
  creation.options.groupTools = new GroupTools(playrooms);
  playrooms.artifacts = new GroupArtifacts(playrooms, creation); playrooms.artifacts.migrate();
  const playNetwork = new PlayNetwork(playrooms, { ...options.playNetwork, notify });
  playrooms.options.networkStatus = () => playNetwork.status();
  if (options.autoGroupNetwork !== false && process.env.AGENTROOM_AUTO_GROUP_NETWORK !== '0') playrooms.options.openNetwork = () => playNetwork.start();
  const scheduler = new AgentScheduler(store, messenger, { clock: options.schedulerNow, validateInput: input => validateInput(store, input),
    refresh: async () => messenger.sync(await localAgents()), kick: () => worker.kick(), notify });
  worker.options.agentScheduler = scheduler;
  scheduler.recover();
  const acceptedLocalInput = (body, detected) => {
    if (Object.hasOwn(body, 'artifactHandoff')) throw new APIError(403, 'artifact_share_scope', '请从自己的普通聊天发送作品修改请求');
    const input = validateInput(store, body);
    const agent = detected?.agents.find(item => item.id === input.localAgentId);
    // Historical missing-CLI runs retain their blocked/recovery behavior. A
    // server-owned custom executor is used only by isolated test harnesses.
    if (input.mode !== 'codex' || !agent?.installed || (input.localAgentId === 'codex' && options.codexArgs)) return input;
    try { return { ...input, executionSnapshot: resolveExecution(agent.profile) }; }
    catch (error) { throw new APIError(400, 'configuration_required', error.message); }
  };
  const stopProfileWatch = options.discoverLocalAgents ? () => {} : watchAgentProfiles(() => notify({ kind: 'agent_configuration' }), localAgentDeps);
  const presets = options.toolPresets || TOOL_PRESETS;
  const previews = connectionPreview({ fetch: options.integrationFetch, inspectMCP: (url, token, signal) => inspectMCPEndpoint(store, url, token, signal) });
  const integrationRequests = new Map();
  const agentInfoRequests = new Map();
  const usageRequests = new Map();
  let shuttingDown = false;
  const json = (response, status, body) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(store.vault.redact(body)));
  };

  async function saveConnection(body, { verifyTools = false, mcpSession, checkedAt, presetId, agentInfo, agentCardURL, a2aTransport, a2aCard, avatarDataUrl, extendedUnavailable } = {}) {
    const name = textValue(body.name, '连接名称', 100), urlValue = endpointURL(body.url);
    if (!['a2a', 'mcp'].includes(body.type)) invalid('连接类型必须是 a2a 或 mcp');
    if (body.headers !== undefined || body.authorization !== undefined || body.authHeader !== undefined) invalid('连接仅支持可选 Bearer token，不支持自定义认证头');
    const token = validateBearerToken(body.token);
    const fingerprint = token ? store.vault.fingerprint(token, body.type, urlValue) : null;
    const matching = () => store.list('connection').find(item => item.url === urlValue && item.type === body.type &&
      (token ? item.credentialFingerprint === fingerprint : !item.credentialRef));
    const project = connection => ({ ...publicConnection(connection),
      ...(mcpSession && { quickBinding: quickMCPBinding(connection) }) });
    const existing = matching();
    // A preview opens its own discovery session. Reusing a saved connection
    // must preserve the session that its existing approvals bind to.
    if (existing && mcpSession) return project(existing);
    let candidate = existing || { id: id('con'), name, url: urlValue, type: body.type, createdAt: now(), credentialVersion: token ? 1 : 0 };
    try {
      if (!existing && token) candidate = { ...candidate, credentialRef: store.vault.create(token, candidate), credentialFingerprint: fingerprint };
      if (candidate.type === 'mcp') {
        if (mcpSession) candidate = { ...candidate, ...mcpSession };
        else if (verifyTools) {
          const checked = await readMCPCatalog(store, candidate, undefined, false);
          candidate = checked.connection;
          checkedAt = now();
        } else candidate = await initializeMCP(store, candidate, undefined, false);
      }
      const make = () => {
        const current = matching();
        // Accepted messages and approvals bind to this connection ID.
        if (current?.type === 'a2a' && !sameA2ABinding(current.a2aTransport, a2aTransport)) {
          throw new APIError(409, 'a2a_binding_conflict', '此地址和账号已连接到另一 A2A 接口。请核对原连接和服务提供的地址。');
        }
        const retainProfile = extendedUnavailable && current?.a2aCard;
        return store.put('connection', { ...candidate, ...(current || {}),
          ...(candidate.type === 'mcp' ? { protocolVersion: candidate.protocolVersion, sessionId: candidate.sessionId, initializedAt: candidate.initializedAt } : {}),
          ...(!retainProfile && agentInfo ? { agentInfo } : {}), ...(agentCardURL ? { agentCardURL } : {}),
          ...(!retainProfile && a2aCard ? { a2aCard, avatarDataUrl } : {}),
          ...(!current && a2aTransport ? { a2aTransport } : {}),
          ...(!retainProfile && checkedAt ? { checkedAt } : {}), ...(presetId ? { presetId } : {}) });
      };
      const safeInput = token ? { ...body, token: undefined, authFingerprint: fingerprint } : body;
      const connection = body.clientId ? store.idempotent('connections:create', body.clientId, safeInput, make) : store.transaction(make);
      if (!existing && connection.id !== candidate.id) store.vault.removeForConnection(candidate.id);
      notify(); return project(connection);
    } catch (error) {
      if (!existing && !store.get('connection', candidate.id)) store.vault.removeForConnection(candidate.id);
      throw error;
    }
  }

  function saveDiscoveredAgent(card, cardURL, credentials, name = card.name) {
    return saveConnection({ name, type: 'a2a', url: card.url, ...credentials }, {
      checkedAt: card.discovery.checkedAt, agentInfo: card.agentInfo, agentCardURL: cardURL, a2aTransport: card.a2aTransport,
      a2aCard: card.a2aCard, avatarDataUrl: card.avatarDataUrl, extendedUnavailable: card.discovery.extendedUnavailable,
    });
  }

  let switchPrepared = false, activeMutations = 0, switchGeneration = 0;
  const matrixOwnAgent = federatedAgentHost && new MatrixOwnAgentRuns(store, worker, {
    isSuspended: () => switchPrepared || shuttingDown, deps: localAgentDeps, execute: options.executeLocalAgent,
  });
  worker.options.matrixOwnAgent = matrixOwnAgent;
  const blockingRuns = () => {
    const threads = store.list('thread');
    store.reconcileMatrixOwnAgentStops(threads);
    return (assistants?.hasPendingOperations?.() ? 1 : 0) + threads.flatMap(thread => thread.runs || []).filter(run =>
      ['queued', 'running', 'verifying', 'needs_input', 'unknown'].includes(run.status) || run.cancelPending || run.stopUnconfirmed || run.requiresReconciliation).length + artifactAPI.blockers() + threads.flatMap(thread => thread.decisions || []).filter(decision => decision.kind === 'provider_approval' && ['pending','sending','unknown'].includes(decision.state)).length + store.list('play_job').filter(j => ['queued', 'running', 'stopping', 'unknown'].includes(j.status)).length;
  };
  const workspaceBlockers = () => blockingRuns() + Number(Boolean(friendsAgentHost.running)) + Number(Boolean(agentCardHost.task));
  const cancelWorkspaceSwitch = () => {
    if (!switchPrepared || shuttingDown) return;
    sharing.suspended = false; playrooms.suspended = false; friendsAgentHost.suspended = false; agentCardHost.suspended = false;
    switchGeneration++;
    switchPrepared = false; scheduler.closed = false; scheduler.start(options.schedulerTickMs ?? 30_000);
    if (federatedAgentHost) { federatedAgentHost.suspended = false; federatedAgentHost.authorityChanged(); }
  };
  const appendChatMessage = (thread, body, acceptedOptions) => {
    const threadId = thread.id;
    const binary = Array.isArray(body.attachments) && body.attachments.some(item => item && Object.hasOwn(item, 'mediaId'));
    if (binary && (thread.purpose || playrooms.current(threadId)?.state === 'published')) {
      throw new APIError(409, 'attachment_chat_scope', '这段会话仅接受文本资料');
    }
    const result = messenger.appendMessage(thread, body, input => validateInput(store, input, threadId), 'self', acceptedOptions);
    if (binary) bindChatAttachments(store, threadId, result.messages.findLast(message => message.role === 'user'));
    return result;
  };
  const localTextSendReceipt = 'local_text_send_receipt';
  const recordChatSend = (result, originalLength, clientId) => {
    const message = result.messages.slice(originalLength).find(item => item.role === 'user');
    if (message && typeof clientId === 'string') {
      const links = store.get(localTextSendReceipt, result.id)?.byMessage ?? {};
      store.put(localTextSendReceipt, { id: result.id, byMessage: { ...links, [message.id]: clientId } });
    }
    return result;
  };
  const captureCompanionSession = ownerCode => {
    const current = friends.session;
    if (!current?.credentialRef || current.profileCode !== ownerCode) return null;
    return { id: current.credentialRef,
      current: () => friends.session?.credentialRef === current.credentialRef && friends.session.profileCode === current.profileCode };
  };
  const activePortraitPublications = new Set();
  function publishWorkspacePortraits(sourceId, agents, missingIDs, ownerCode) {
    const account = friends.session;
    const key = JSON.stringify([account?.credentialRef, sourceId]);
    if (!account || account.profileCode !== ownerCode || activePortraitPublications.has(key)) return;
    const missing = new Set(Array.isArray(missingIDs) ? missingIDs : []);
    const photos = agents.filter(agent => agent.appearance?.photo && missing.has(agent.id));
    if (!photos.length) return;
    activePortraitPublications.add(key);
    void (async () => {
      for (const agent of photos) {
        if (shuttingDown || switchPrepared || friends.session?.credentialRef !== account.credentialRef) return;
        const revision = agent.appearance.photo;
        const contact = store.get('contact', agent.id);
        if (!contact) continue;
        const info = messenger.publicContact(contact);
        if (sharedAppearance(info).photo !== revision) continue;
        const portraitPng = await prepareContactPortrait(contactPhoto(info));
        if (!portraitPng || shuttingDown || switchPrepared || friends.session?.credentialRef !== account.credentialRef) continue;
        try {
          await friends.act({ action: 'mobile-source-photo-publish', actorCode: ownerCode, sourceId, agentId: agent.id,
            revision, portraitPng });
        } catch {
          // The next directory publication retries photos the service has not accepted.
        }
      }
    })().catch(() => {}).finally(() => activePortraitPublications.delete(key));
  }

  function makeMobileCompanion(config, accountWorkspace) {
    const { ownerCode } = config ?? accountWorkspace;
    const captureSession = () => captureCompanionSession(ownerCode);
    return createMobileCompanion({
      config, accountWorkspace, store, messenger, decisions, prepareContactPortrait,
      verifyOwner: config && ((proof, owner, sourceId) => verifyCompanionOwner(friends, proof, owner, config.publicOrigin, sourceId)),
      onPairingPrompt: config ? options.onMobilePairingPrompt : undefined,
      appendMessage: appendChatMessage,
      refreshAgents: async () => { const detected = await localAgents(); if (!switchPrepared && !shuttingDown) messenger.sync(detected); },
      onThreadChanged: (threadId, send) => { notify({ threadId }); if (send) worker.kick(); },
      afterDecision: () => { void providerApprovals.tick(); },
      guardRequest: () => {
        if (switchPrepared || shuttingDown) throw new APIError(409, 'workspace_switching', '工作区正在切换，没有接受新的操作');
      },
      beginMutation: () => { activeMutations++; return () => { activeMutations--; }; },
      canPublishCatalog: () => friends.session?.profileCode === ownerCode,
      async publishCatalog(catalog, ownerCode) {
        const result = await friends.actForProfile(state => ({
          action: 'mobile-source-publish', ...catalog,
          agents: state.avatarAppearances === true ? catalog.agents : catalog.agents.map(({ appearance, ...agent }) => agent),
        }), ownerCode);
        publishWorkspacePortraits(catalog.sourceId, catalog.agents, result?.missingPhotoAgentIds, ownerCode);
        return result;
      },
      publishThreadIndex: (index, ownerCode) => friends.actForProfile({ action: 'mobile-source-thread-index', actorCode: ownerCode, ...index }, ownerCode),
      onThreadIndexChanged: () => notify({ workspaceIndexChanged: true }),
      ownedWorkspaceRelay: {
        captureSession,
        send: (input, signal) => friends.act({ ...input, actorCode: ownerCode }, signal),
      },
      activityRelay: config && {
        captureSession,
        send(input, session) {
          if (!session.current()) throw new APIError(409, 'friend_login_changed', '好友账号已变化，请刷新后重试');
          return friends.liveActivity({ ...input, actorCode: ownerCode });
        },
      },
      publishNotice: (notice, ownerCode) => {
        if (friends.session?.profileCode !== ownerCode) throw new APIError(409, 'friend_login_changed', '好友账号已变化，请刷新后重试');
        return friends.act({ action: 'mobile-push-event', ...notice });
      },
      groupSharing: friendsAgentHost,
      sharing: {
        create: (input, authorizeSource) => agentCardHost.create(input, authorizeSource),
        async list() {
          try { return await friends.act({ action: 'card-list', management: true }); }
          catch (error) {
            if (!(error instanceof APIError) || error.code !== 'invalid_input') throw error;
            return friends.act({ action: 'card-list' });
          }
        },
        inbox: () => friends.act({ action: 'card-inbox' }),
        async renew(input, mobileSource) {
          const result = await friends.act({ action: 'card-renew', ...input, mobileSource });
          notify({ agentCardInbox: true });
          return result;
        },
        async revoke(cardId, localAgentId, mobileSource) {
          await friends.act({ action: 'card-revoke', cardId, localAgentId, ...(mobileSource && { mobileSource }) });
          agentCardHost.kick();
          notify({ agentCardInbox: true });
        },
        async decide(input, mobileSource) {
          await friends.act({ action: 'card-decide', ...input, ...(mobileSource && { mobileSource }) });
          agentCardHost.kick();
          notify({ agentCardInbox: true });
        },
      },
    });
  }
  function startAccountWorkspace(ownerCode, sourceName) {
    if (mobileCompanion || mobileStatus !== 'disabled') return;
    const key = 'account-owned-workspace';
    const prior = store.get('setting', key);
    if (prior && (prior.ownerCode !== ownerCode || prior.origin !== friends.origin)) return;
    const { sourceId } = prior ?? store.put('setting', { id: key, sourceId: randomUUID(), ownerCode, origin: friends.origin });
    mobileCompanion = makeMobileCompanion(null, { sourceId, sourceName, ownerCode });
    void mobileCompanion.listen();
  }
  try {
    mobileCompanion = mobileConfig ? makeMobileCompanion(mobileConfig) : null;
  } catch { mobileStatus = 'invalid_configuration'; }
  const configuredMobileCompanion = mobileCompanion;
  const ownedWorkspaceActions = new Set(['owned-agent-sources', 'owned-agent-thread-index', 'owned-workspace-submit', 'owned-workspace-result']);
  const server = http.createServer(async (request, response) => {
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.url !== '/api/friends/watch';
    if (mutating) activeMutations++;
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      if (switchPrepared && mutating) throw new APIError(409, 'workspace_switching', '工作区正在切换，没有接受新的操作');
      const boundPort = server.address()?.port || port;
      const allowedHosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);
      if (!allowedHosts.has(request.headers.host)) throw new APIError(403, 'forbidden_host', '仅允许本机访问');
      const origin = request.headers.origin;
      if (origin && ![`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`, `http://[::1]:${boundPort}`, 'http://127.0.0.1:18741', 'http://localhost:18741'].includes(origin)) {
        throw new APIError(403, 'forbidden_origin', '不允许此网页访问本机资料');
      }
      if (request.headers['sec-fetch-site'] === 'cross-site') throw new APIError(403, 'forbidden_origin', '不允许跨站访问');
      const url = new URL(request.url, `http://${request.headers.host}`);
      const path = url.pathname;
      const threadRoute = path.match(/^\/api\/(?:threads|chats)\/([^/]+)(?:\/|$)/);
      if (threadRoute && store.get('thread', threadRoute[1])?.purpose === matrixOwnAgentPurpose) throw new APIError(404, 'not_found', '找不到这条记录');
      const method = request.method;
      let match;
      if (path === '/api/friends') {
        if (method === 'GET') {
          const state = await friends.state();
          const localOwnedWorkspaceId = state.auth?.signedIn ? mobileCompanion?.ownedSourceId() : undefined;
          return json(response, 200, localFriendState({ ...state, localOwnedWorkspaceId }));
        }
        if (method === 'POST') {
          const { expectedProfileCode, ...body } = await readJSON(request);
          if (ownedWorkspaceActions.has(body.action)) {
            if (expectedProfileCode !== undefined && body.actorCode !== expectedProfileCode) invalid('无效的工作区账号请求');
            return json(response, 200, await friends.act(body));
          }
          if (body.action === 'set-local-profile-agent' || body.action === 'hide-published-profile-agent') {
            if (!friends.session) throw new APIError(401, 'friend_login_required', '请先登录 Pile In 账号');
            if (expectedProfileCode === undefined && body.profileCode !== friends.session.profileCode) throw new APIError(409, 'friend_state_changed', '账号已切换，请刷新后重试');
            const act = input => expectedProfileCode === undefined
              ? friends.act(input) : friends.actForProfile(input, expectedProfileCode);
            if (expectedProfileCode !== undefined && typeof expectedProfileCode !== 'string') invalid('无效的名片设置');
            if (body.action === 'hide-published-profile-agent') {
              if (Object.keys(body).some(key => !['action', 'agentId', 'profileCode'].includes(key))) invalid('无效的名片设置');
              const result = await act({ action: 'profile-agent-visibility', agentId: body.agentId, visible: false });
              return json(response, 200, localFriendState(result));
            }
            if (Object.keys(body).some(key => !['action', 'contactId', 'visible', 'profileCode'].includes(key)) ||
                typeof body.contactId !== 'string' || typeof body.visible !== 'boolean') invalid('无效的名片设置');
            const contact = store.require('contact', body.contactId);
            if (!canPublishFriendCard(contact)) invalid('只能展示自己的 Agent');
            const setting = store.get('setting', friendCardSetting) ||
              store.put('setting', { id: friendCardSetting, source: id('profile') });
            const result = await act({
              action: 'profile-agent-visibility', agentId: friendCardId(setting.source, contact.id), visible: body.visible,
              ...(body.visible && { name: contact.name }),
            });
            return json(response, 200, localFriendState(result));
          }
          if (body.action === 'profile-agent-visibility') invalid('请从本机 Agent 列表更改名片可见性');
          if (expectedProfileCode !== undefined && (typeof expectedProfileCode !== 'string' ||
              !((body.action === 'respond' && ['accept', 'decline', 'withdraw'].includes(body.decision)) ||
                (body.action === 'group-answer' && ['join', 'decline'].includes(body.decision)) ||
                ['send', 'group-send', 'auth-logout', 'invite', 'revoke', 'lookup', 'request', 'join', 'lookup-email', 'set-email-discovery', 'contact-preferences-set', 'card-list', 'card-revoke', 'card-renew']
                  .includes(body.action)))) invalid('无效的好友账号请求');

          if (['watch', 'group-agent-add', 'group-agent-remove', 'group-agent-appearance', 'group-work', 'group-claim', 'group-finish', 'group-reply-status', 'group-dining-search', 'group-share-excerpt'].includes(body.action)) invalid('请通过好友群的本机授权操作');
          if (body.action === 'group-answer' && body.decision === 'leave') friendsAgentHost.leaveGroup(body.groupId);
          const readsContactShares = body.action === 'card-owned-shares' && typeof body.recipientCode === 'string';
          if (String(body.action).startsWith('card-') && !readsContactShares && !['card-create', 'card-list', 'card-inbox', 'card-decide', 'card-revoke', 'card-renew',
            'card-received', 'card-received-answer', 'card-sent-requests', 'card-sent-request-open', 'card-sent-request-withdraw'].includes(body.action)) invalid('此操作只能在共享名片或来源后台使用');
          const result = body.action === 'card-create' ? await agentCardHost.create(body) : expectedProfileCode === undefined ? await friends.act(body) : await friends.actForProfile(body, expectedProfileCode);
          if (['card-decide', 'card-revoke'].includes(body.action)) {
            agentCardHost.kick();
            notify({ agentCardInbox: true });
          }
          if (body.action === 'card-renew') notify({ agentCardInbox: true });
          return json(response, 200, localFriendState(result));
        }
      }
      if (path === directImagePath && !url.search && method === 'POST') {
        const closed = new AbortController();
        response.once('close', () => closed.abort());
        const body = await readJSON(request, directImageBodyLimit);
        const result = await friends.directImage(body, AbortSignal.any([closed.signal, friendWatch.signal]));
        if (!response.destroyed) return json(response, 200, result);
        return;
      }
      if (path === '/api/friends/watch' && method === 'POST') {
        const body = await readJSON(request);
        if (Object.keys(body).some(key => key !== 'revision')) invalid('无效好友订阅请求');
        const closed = new AbortController();
        response.once('close', () => closed.abort());
        const state = await friends.act({ action: 'watch', revision: body.revision }, AbortSignal.any([closed.signal, friendWatch.signal]));
        if (!response.destroyed) return json(response, 200, state);
        return;
      }
      if (path === '/api/friends/group-codex' && method === 'POST') {
        return json(response, 200, await friendsAgentHost.act(await readJSON(request)));
      }
      if (path === '/api/play-network') {
        if (method === 'GET') return json(response, 200, playNetwork.status());
        if (method === 'POST') {
          const body = await readJSON(request);
          if (Object.keys(body).some(k => k !== 'action') || !['start', 'stop'].includes(body.action)) invalid('请选择开启或停止网页邀请');
          if (body.action === 'stop') await playNetwork.stop();
          else void playNetwork.start().catch(() => {});
          return json(response, 202, playNetwork.status());
        }
      }
      if ((match = path.match(/^\/api\/chats\/([A-Za-z0-9_-]+)\/artifacts$/))) {
        if (method === 'GET') return json(response, 200, { artifacts: playrooms.artifacts.list(match[1], 'self') });
        if (method === 'POST') {
          const { action, ...body } = await readJSON(request);
          const result = action === 'create' ? playrooms.artifacts.create(match[1], 'self', body) : action === 'edit' ? playrooms.artifacts.editNote(match[1], 'self', body) : action === 'act' ? playrooms.artifacts.act(match[1], 'self', body) : invalid('请选择作品操作');
          return json(response, 200, result);
        }
      }
      if (path === '/api/group-rules') {
        if (method === 'GET') return json(response, 200, creation.options.groupTools.rules());
        if (method === 'POST') { const result = creation.options.groupTools.saveRules(await readJSON(request)); notify(); return json(response, 200, result); }
      }
      if ((match = path.match(/^\/api\/chats\/([A-Za-z0-9_-]+)\/sharing$/))) {
        if (method === 'GET') return json(response, 200, playrooms.info(match[1]));
        if (method === 'POST') {
          const { action, ...body } = await readJSON(request);
          const result = action === 'acknowledge-run' ? playrooms.acknowledgeRun(match[1], body) : action === 'prepare' ? playrooms.prepare(match[1], body) : action === 'publish' ? playrooms.publish(match[1], body) : action === 'close' || action === 'remove' ? playrooms.action(playrooms.info(match[1]).id, 'self', { ...body, type: action }) : invalid('请选择群邀请操作');
          notify({ threadId: match[1] }); return json(response, 200, result);
        }
      }
      if (method === 'GET' && path === '/api/playrooms') return json(response, 200, { rooms: playrooms.list() });
      if (method === 'POST' && path === '/api/playrooms') {
        const body = await readJSON(request), replay = store.replay('play:create', body.clientId, body);
        if (replay.found) return json(response, 201, playrooms.owner(replay.value.id));
        const detected = await localAgents(); messenger.sync(detected);
        const contact = store.require('contact', body.contactId), agent = detected.agents.find(a => a.id === contact.binding?.localAgentId);
        if (!options.playExecute && !agent?.installed) throw new APIError(409, 'agent_unavailable', '先连接一位本机 Codex 或 Pi，再开启房间');
        let executionSnapshot;
        if (agent?.profile) { try { executionSnapshot = resolveExecution(agent.profile, contact.configuration || {}); } catch (error) { throw new APIError(409, 'configuration_required', error.message); } }
        if (!options.playExecute && contact.binding?.localAgentId === 'codex' && (executionSnapshot?.provider !== 'openai' || agent?.profile?.guestCompatible === false)) throw new APIError(409, 'guest_configuration_unsupported', '访客模式暂支持 Codex 内置 OpenAI 配置或 Pi；当前自定义提供商没有被切换，请选择兼容的本机 Agent');
        return json(response, 201, playrooms.create(body, { ...contact, executionSnapshot }));
      }
      if ((match = path.match(/^\/api\/playrooms\/(pr_[A-Za-z0-9_-]+)(?:\/(invite|actions))?$/))) {
        if (method === 'GET' && !match[2]) return json(response, 200, playrooms.owner(match[1]));
        if (method === 'POST' && match[2] === 'actions') return json(response, 200, playrooms.action(match[1], 'self', await readJSON(request)));
        if (method === 'POST' && match[2] === 'invite') {
          const body = await readJSON(request); if (Object.keys(body).length) invalid('邀请不接受其他参数');
          await playrooms.listen();
          response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(playrooms.invitation(match[1]))); return;
        }
      }
      const materialResult = await materialAPI.route(method, path, () => readJSON(request, 8192));
      if (materialResult !== undefined) return json(response, 200, materialResult);
      const artifactResult = await artifactAPI.route(method, path, () => readJSON(request));
      if (artifactResult !== undefined) return json(response, 200, artifactResult);
      if (method === 'GET' && path === '/api/workspace/status') {
        return json(response, 200, { mobileCompanion: mobileStatus, blockingRuns: workspaceBlockers() });
      }
      if (method === 'POST' && path === '/api/workspace/onboarding') {
        const body = await readJSON(request);
        if (Object.keys(body).some(key => !['action', 'name', 'clientId'].includes(key)) || !['complete', 'restart'].includes(body.action)) invalid('请选择完成或重新查看引导');
        const name = body.action === 'complete' ? textValue(body.name, '名称', 80) : null;
        const result = store.idempotent('workspace:onboarding', body.clientId, body, () => {
          if (name) {
            const owner = store.require('contact', 'self');
            store.put('contact', { ...owner, name, version: owner.version + 1, updatedAt: now() });
          }
          return store.put('setting', { id: 'workspace-onboarding', completed: body.action === 'complete', updatedAt: now() });
        });
        notify(); return json(response, 200, result);
      }
      if (method === 'GET' && path === '/api/health') return json(response, 200, { ok: true, service: 'agentstudio-personal', durableQueue: true, build });
      if (method === 'GET' && path === '/api/im/settings') return json(response, 200, messenger.settings());
      if (method === 'POST' && path === '/api/im/settings') {
        const body = await readJSON(request);
        const result = store.idempotent('im:settings', body.clientId, body, () => messenger.saveSettings(body));
        notify(); return json(response, 200, result);
      }
      if (method === 'POST' && (match = path.match(/^\/api\/threads\/([A-Za-z0-9_-]+)\/reactions$/))) {
        const body = await readJSON(request);
        const result = store.idempotent(`reaction:${match[1]}`, body.clientId, body, () => messenger.react(match[1], body));
        notify({ threadId: match[1] }); return json(response, 200, result);
      }
      if (method === 'GET' && path === '/api/sharing') { messenger.sync(await localAgents()); return json(response, 200, sharing.status()); }
      if (method === 'POST' && path === '/api/sharing') return json(response, 200, await sharing.save(await readJSON(request)));
      if (method === 'POST' && path === '/api/sharing/invite') {
        const body = await readJSON(request);
        // Explicit, trusted local reveal: ordinary responses always redact secrets.
        const invitation = sharing.invitation(body);
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(invitation)); return;
      }
      if (request.url === '/api/contact-labels') {
        if (method === 'GET') return json(response, 200, readContactLabels(store));
        if (method === 'POST') {
          const { state, changed } = changeContactLabels(store, await readJSON(request));
          if (changed) notify();
          return json(response, 200, state);
        }
      }
      if (method === 'GET' && path === '/api/contacts') return json(response, 200, { contacts: messenger.sync(await localAgents()) });
      if (method === 'GET' && (match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/workspace\/soul$/))) {
        return json(response, 200, { file: messenger.workspaces.readSoul(match[1]) });
      }
      if (method === 'POST' && (match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/workspace\/share-excerpt$/))) {
        return json(response, 200, await messenger.workspaces.shareExcerpt(match[1], await readJSON(request), friends));
      }
      if ((match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/workspace$/))) {
        const contactId = match[1];
        if (method === 'GET') return json(response, 200, messenger.workspaces.get(contactId));
        if (method === 'POST') {
          const body = await readJSON(request);
          if (Object.keys(body).some(key => !['clientId', 'path', 'text', 'expectedRevision'].includes(key))) invalid('工作区编辑包含不支持的字段');
          const result = store.idempotent(`contacts:${contactId}:workspace`, body.clientId, body, () => messenger.workspaces.save(contactId, body));
          notify({ contactId }); return json(response, 200, result);
        }
      }
      if (method === 'GET' && (match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/workspace\/proposals$/))) {
        return json(response, 200, { proposals: messenger.workspaces.proposals(match[1]) });
      }
      if (method === 'GET' && (match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/workspace\/index$/))) {
        return json(response, 200, { files: messenger.workspaces.index(match[1]) });
      }
      if ((match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/workspace\/(lifecycle|bootstrap|heartbeat)$/))) {
        const [, contactId, action] = match;
        if (method === 'GET' && action === 'lifecycle') return json(response, 200, messenger.workspaces.lifecycle(contactId));
        if (method === 'POST' && action !== 'lifecycle') {
          const body = await readJSON(request), fields = action === 'bootstrap' ? ['clientId'] : ['clientId', 'version', 'enabled', 'intervalMinutes'];
          if (Object.keys(body).some(key => !fields.includes(key))) invalid('工作区调度包含不支持的字段');
          const route = `contacts:${contactId}:workspace:${action}`, status = action === 'bootstrap' ? 202 : 200;
          const replay = store.replay(route, body.clientId, body);
          if (replay.found) return json(response, status, replay.value);
          let identity;
          if ((action === 'bootstrap' && !store.get('agent_workspace_bootstrap', contactId)) || (action === 'heartbeat' && body.enabled === true)) {
            messenger.sync(await localAgents());
            identity = await messenger.workspaces.lifecycleIdentity(contactId);
          }
          const result = store.idempotent(route, body.clientId, body, () => {
            if (action === 'bootstrap') return messenger.workspaces.bootstrap(contactId, (agentId, trigger) => messenger.appendWorkspaceRun(agentId, trigger, input => validateInput(store, input)), identity);
            messenger.workspaces.configureHeartbeat(contactId, body, scheduler.clock(), identity);
            return messenger.workspaces.lifecycle(contactId);
          });
          notify({ contactId }); worker.kick(); return json(response, status, result);
        }
      }
      if (method === 'POST' && (match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/workspace\/proposals\/([a-f0-9]{64})$/))) {
        const [, contactId, proposalId] = match, body = await readJSON(request);
        if (Object.keys(body).some(key => !['clientId', 'choice', 'version'].includes(key))) invalid('身份提案决定包含不支持的字段');
        const result = store.idempotent(`contacts:${contactId}:workspace:proposals:${proposalId}`, body.clientId, body, () => messenger.workspaces.decide(contactId, proposalId, body));
        notify({ contactId }); return json(response, 200, result);
      }
      if (method === 'GET' && (match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/usage$/))) {
        const contact = messenger.publicContact(store.require('contact', match[1]));
        const expectedBinding = store.get('contact', 'agent_codex')?.quota?.binding;
        if (!contact.localCodexAccount?.historyAvailable || !expectedBinding || contact.availability !== 'ready') {
          throw new APIError(404, 'agent_usage_unavailable', '这位联系人没有可读取的本机 Codex 用量');
        }
        if (!usageRequests.has(expectedBinding)) {
          const pending = readLocalCodexUsage({ deps: localAgentDeps, runtime: contact.profile?.runtime, expectedBinding })
            .finally(() => usageRequests.delete(expectedBinding));
          usageRequests.set(expectedBinding, pending);
        }
        const usage = await usageRequests.get(expectedBinding);
        const current = messenger.publicContact(store.require('contact', match[1]));
        if (!usage || !current.localCodexAccount?.historyAvailable || store.get('contact', 'agent_codex')?.quota?.binding !== expectedBinding) {
          throw new APIError(409, 'agent_usage_unavailable', '请先刷新账户额度，再读取 Codex 用量');
        }
        return json(response, 200, usage);
      }
      if (method === 'POST' && (match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/info$/))) {
        const body = await readJSON(request), contactId = match[1];
        if (Object.keys(body).length) invalid('重新读取不接受模型、地址或凭据参数');
        if (!agentInfoRequests.has(contactId)) agentInfoRequests.set(contactId, (async () => {
          const contact = store.require('contact', contactId);
          const connection = contact.binding?.type === 'connection' ? store.get('connection', contact.binding.connectionId) : null;
          if (contact.binding?.type === 'local' || connection?.type === 'mcp' && contact.chatBackend?.type === 'local') messenger.sync(await localAgents(true, true));
          else if (connection?.node) await remoteNodes.check(connection.node.id);
          else if (connection?.type === 'a2a' && !nativeSource(store, connection)) {
            const card = await inspectAgentCard(connection.agentCardURL || connection.url, { token: store.vault.authorization(connection).Authorization?.slice(7), ...(options.integrationFetch ? { fetch: options.integrationFetch } : {}) });
            if (!card || card.discovery.extendedUnavailable || card.url !== connection.url || (connection.a2aTransport && !sameA2ABinding(connection.a2aTransport, card.a2aTransport))) {
              throw new APIError(502, 'agent_info_unavailable', '服务没有返回此连接的最新信息，保留上次读取结果');
            }
            // Never revive a removed/replaced connection after network I/O.
            const latest = store.get('connection', connection.id);
            if (!latest || latest.credentialRef !== connection.credentialRef) throw new APIError(409, 'connection_changed', '连接已经变化，请重新打开联系人');
            store.put('connection', { ...latest, agentInfo: card.agentInfo, a2aCard: card.a2aCard, avatarDataUrl: card.avatarDataUrl, checkedAt: card.discovery.checkedAt });
          }
          return messenger.publicContact(store.require('contact', contactId));
        })());
        try { return json(response, 200, await agentInfoRequests.get(contactId)); }
        finally { agentInfoRequests.delete(contactId); notify(); }
      }
      if ((method === 'GET' || method === 'POST') &&
          (match = path.match(/^\/api\/(contacts|threads)\/([A-Za-z0-9_-]+)\/working-directory$/))) {
        const [, scope, id] = match;
        if (method === 'GET') return json(response, 200, executionProjects.preference(scope, id));
        const body = await readJSON(request);
        if (!Object.hasOwn(body, 'selection') || Object.keys(body).some(key => !['selection', 'clientId'].includes(key))) {
          invalid('请选择已登记的项目目录或默认选项');
        }
        const result = store.idempotent(path, body.clientId, body, () => executionProjects.preference(scope, id, body));
        notify(scope === 'threads' ? { threadId: id } : {});
        return json(response, 200, result);
      }
      if (method === 'GET' && path === '/api/roomie') return json(response, 200, roomie.snapshot(await localAgents()));
      if (method === 'POST' && ['/api/roomie/projects', '/api/roomie/links'].includes(path)) {
        const body = await readJSON(request), project = path.endsWith('/projects');
        if (Object.keys(body).some(k => !(project ? ['clientId', 'path'] : ['clientId', 'url', 'label']).includes(k))) invalid('资料配置包含不支持的选项');
        const replay = store.replay(path, body.clientId, body); if (replay.found) return json(response, 200, replay.value);
        const resource = project ? await projects.add(body.path) : null;
        const result = store.idempotent(path, body.clientId, body, () => {
          roomie.ensure();
          if (project) { roomie.bindProject(resource.id); return resource; }
          const link = projects.addLink(body); roomie.save({ linkIds: [...new Set([...(roomie.settings().linkIds || []), link.id])] }); return link;
        });
        notify({ roomie: true }); return json(response, 200, result);
      }
      if (method === 'POST' && ['/api/roomie/messages', '/api/roomie/actions'].includes(path)) {
        const body = await readJSON(request), detected = await localAgents();
        messenger.sync(detected);
        roomie.ensure();
        const selectedAgentId = body.agentId || store.get('contact', roomie.contactId)?.binding?.localAgentId;
        const targetJob = body.jobId ? store.get('roomie_job', body.jobId) : store.get('setting', 'roomie')?.currentJobId ? store.get('roomie_job', store.get('setting', 'roomie').currentJobId) : null;
        const identityAgent = ['add_role', 'create_group', 'apply_project'].includes(body.action) ? targetJob?.agentId : ['add_local', 'prepare'].includes(body.action) ? selectedAgentId : null;
        const bindingFingerprint = identityAgent ? await roomie.identity(identityAgent) : null;
        const allowed = path.endsWith('/messages') ? ['clientId', 'text', 'agentId', 'configuration'] : ['clientId', 'action', 'recommendationId', 'jobId', 'enabled', 'agentId', 'configuration'];
        if (Object.keys(body).some(k => !allowed.includes(k))) invalid('向导配置包含不支持的选项');
        const result = store.idempotent(path, body.clientId, body, () => path.endsWith('/messages') ? roomie.message(body, detected, input => validateInput(store, input))
          : body.action === 'add_local' ? roomie.start({ agentId: body.agentId, configuration: body.configuration, autoAdd: true }, detected, bindingFingerprint)
          : body.action === 'cancel' ? roomie.cancel(body.jobId) : roomie.action(body, detected, bindingFingerprint));
        if (body.action === 'cancel') { const job = store.require('roomie_job', body.jobId); const thread = store.require('thread', job.threadId); worker.cancel(thread.id, thread.runs[0].id); }
        notify({ roomie: true }); worker.kick(); return json(response, 200, result);
      }
      if (method === 'GET' && path === '/api/host/discovery') {
        const detected = await localAgents();
        return json(response, 200, collectHostDiscovery({ contacts: messenger.sync(detected), integrations: store.list('connection'), localAgents: detected }));
      }
      if (method === 'POST' && path === '/api/contacts/local') {
        const body = await readJSON(request);
        if (Object.keys(body).some(key => !['agentIds', 'clientId'].includes(key))) invalid('快速添加只接受本机助手选择');
        const detected = await localAgents(true);
        messenger.sync(detected);
        const result = store.idempotent('contacts:local:add', body.clientId, body, () => ({ contacts: messenger.addLocalAgents(body, detected) }));
        mobileCompanion?.publish();
        notify(); return json(response, 200, result);
      }
      if ((match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)\/(control|run)$/))) {
        const contactId = match[1], action = match[2];
        messenger.sync(await localAgents());
        if (method === 'GET' && action === 'control') return json(response, 200, scheduler.get(contactId));
        if (method === 'POST') {
          const body = await readJSON(request);
          if (Object.keys(body).some(key => !(action === 'control' ? ['version', 'clientId', 'goal', 'scheduler'] : ['version', 'clientId']).includes(key))) invalid('目标调度包含不支持的选项');
          const result = store.idempotent(`contacts:${contactId}:${action}`, body.clientId, body, () => action === 'control' ? scheduler.save(contactId, body) : scheduler.runNow(contactId, body));
          notify({ contactId }); worker.kick(); return json(response, action === 'run' ? 202 : 200, result);
        }
      }
      if (method === 'GET' && (match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)$/))) return json(response, 200, messenger.publicContact(store.require('contact', match[1])));
      if (method === 'POST' && (path === '/api/contacts' || (match = path.match(/^\/api\/contacts\/([A-Za-z0-9_-]+)$/)))) {
        const contactId = match?.[1], body = await readJSON(request);
        const result = store.idempotent(`contacts:${contactId || 'create'}`, body.clientId, body, () => messenger.saveContact(body, contactId));
        if (contactId && (body.federatedVisibility !== undefined || body.binding !== undefined || body.configuration !== undefined)) {
          try { federatedAgentHost?.authorityChanged(); } catch { /* The saved settings still fence admission and publication. */ }
        }
        if (result.kind === 'agent') mobileCompanion?.publish();
        notify(); return json(response, contactId ? 200 : 201, result);
      }
      if (method === 'GET' && path === '/api/agent-onboarding/context') return json(response, 200, onboarding.context());
      if (method === 'GET' && path === '/api/agent-onboarding') return json(response, 200, { jobs: store.list('agent_onboarding').slice(0, 20).map(j => onboarding.get(j.id)) });
      if (method === 'POST' && path === '/api/agent-onboarding') {
        const body = await readJSON(request), detected = await localAgents();
        messenger.sync(detected);
        const result = store.idempotent('agent-onboarding:create', body.clientId, body, () => onboarding.start(body, detected));
        notify({ onboardingId: result.id }); worker.kick(); return json(response, 202, onboarding.get(result.id));
      }
      if (method === 'GET' && (match = path.match(/^\/api\/agent-onboarding\/([A-Za-z0-9_-]+)$/))) return json(response, 200, onboarding.get(match[1]));
      if (method === 'POST' && (match = path.match(/^\/api\/agent-onboarding\/([A-Za-z0-9_-]+)\/(adopt|cancel)$/))) {
        const jobId = match[1], action = match[2], body = await readJSON(request);
        if (Object.keys(body).some(k => !['clientId', 'suggestionId'].includes(k))) invalid('角色操作包含不支持的选项');
        const result = store.idempotent(`agent-onboarding:${jobId}:${action}`, body.clientId, body, () => action === 'adopt' ? onboarding.adopt(jobId, body.suggestionId) : onboarding.cancel(jobId));
        if (action === 'cancel') { const job = onboarding.get(jobId), thread = store.require('thread', job.threadId); worker.cancel(thread.id, thread.runs[0].id); }
        if (action === 'adopt') mobileCompanion?.publish();
        notify({ onboardingId: jobId }); worker.kick(); return json(response, 200, result);
      }
      if (method === 'GET' && path === '/api/approvals') return json(response, 200, { approvals: decisions.read(), collaboration: creation.approvalInbox() });
      if (method === 'POST' && (match = path.match(/^\/api\/chats\/([A-Za-z0-9_-]+)\/(task-team|finish-task-team|acknowledge-task-team-stop)$/))) {
        const [, threadId, action] = match, body = await readJSON(request);
        const start = action === 'task-team', acknowledge = action === 'acknowledge-task-team-stop';
        const fields = start ? ['clientId', 'title', 'text', 'steps', 'sourceMessageId', 'attachmentIds'] : acknowledge ? ['clientId', 'runId'] : ['clientId'];
        if (Object.keys(body).some(field => !fields.includes(field)) || (acknowledge && typeof body.runId !== 'string')) invalid('临时组队包含不支持的选项');
        if (start) messenger.sync(await localAgents());
        const result = store.idempotent(`chats:${threadId}:${action}`, body.clientId, body, () => {
          if (start) return messenger.createTaskTeam(store.require('thread', threadId), body);
          if (acknowledge) return messenger.acknowledgeTaskTeamStop(threadId, body.runId);
          return messenger.finishTaskTeam(threadId);
        });
        notify({ threadId }); notify({ threadId: result.id }); worker.kick();
        return json(response, start ? 201 : 200, result);
      }
      if (method === 'POST' && (path === '/api/chats' || (match = path.match(/^\/api\/chats\/([A-Za-z0-9_-]+)$/)))) {
        const threadId = match?.[1], body = await readJSON(request);
        const result = store.idempotent(`chats:${threadId || 'create'}`, body.clientId, body, () => threadId ? messenger.updateChat(threadId, body) : messenger.createChat(body));
        notify({ threadId: result.id }); return json(response, threadId ? 200 : 201, result);
      }
      if ((method === 'GET' && path === '/api/assistants') || (method === 'POST' && path === '/api/assistants/refresh')) {
        if (method === 'POST') { const body = await readJSON(request); if (Object.keys(body).length) invalid('刷新目录不接受命令、地址或凭据'); }
        const result = assistants ? await assistants.snapshot({ refresh: method === 'POST' }) : { checkedAt: new Date().toISOString(), source: { status: 'unavailable', checkedAt: null, error: '隔离验收未连接助手目录' }, entries: [], operations: [] };
        return json(response, 200, result);
      }
      if (method === 'POST' && path === '/api/assistants/install') {
        const body = await readJSON(request);
        if (Object.keys(body).some(key => !['agentId', 'action', 'clientId', 'expectedVersion'].includes(key))) invalid('安装操作只接受目录项目、目标版本和请求标识');
        if (!assistants) throw new APIError(503, 'assistant_manager_unavailable', '这个隔离工作区没有启用助手安装');
        if (typeof body.expectedVersion !== 'string' || !body.expectedVersion) invalid('请先刷新目录并选择目标版本');
        const result = await assistants.start(body);
        notify({ kind: 'assistant_management' });
        return json(response, 202, result);
      }
      if ((method === 'GET' && path === '/api/integrations') || (method === 'POST' && path === '/api/integrations/refresh')) {
        if (method === 'POST') await readJSON(request);
        const detected = await localAgents(method === 'POST', method === 'POST');
        const agents = detected.agents.map(({ quota, ...agent }) => ({ ...agent,
          ...(quota ? { quota: publicAgentInfo({ quota }).quota } : {}) }));
        return json(response, 200, { ...detected, agents, hostPlatform: process.platform,
          runnerSetupUrl: friends.origin && new URL('/app?view=agents&setup=runner', friends.origin).href, ccSwitch: await ccSwitch(), nodes: remoteNodes.list(), selectedLocalAgentId: store.get('setting', 'local-agent')?.agentId || 'codex',
          presets: presets.map(({ id: presetId, name, description, account, url: endpoint }) => ({ id: presetId, name, description, account,
            connectionId: store.list('connection').find(item => item.type === 'mcp' && item.url === endpoint)?.id || null })) });
      }
      if (method === 'POST' && path === '/api/nodes/preview') return json(response, 200, await remoteNodes.preview(await readJSON(request, 20_000)));
      if (method === 'POST' && path === '/api/nodes/connect') {
        const result = await remoteNodes.connect(await readJSON(request));
        messenger.sync(await localAgents()); notify(); return json(response, 201, result);
      }
      if (method === 'POST' && (match = path.match(/^\/api\/nodes\/([A-Za-z0-9_-]+)\/check$/))) {
        await readJSON(request);
        try { return json(response, 200, await remoteNodes.check(match[1])); }
        finally { notify(); }
      }
      if (method === 'POST' && (match = path.match(/^\/api\/integrations\/local\/(codex|claude|pi)$/))) {
        await readJSON(request);
        const detected = await localAgents(true), agent = detected.agents.find(item => item.id === match[1]);
        if (!agent?.installed || !agent.execution.supported) throw new APIError(409, 'local_agent_unavailable', '尚未找到可执行的本机助手，请先安装后重新检查');
        if (agent.auth.status !== 'configured') throw new APIError(409, 'local_agent_login_required', '请先完成或重新检查本机助手登录，再点击使用');
        store.put('setting', { id: 'local-agent', agentId: agent.id, selectedAt: now() });
        notify(); return json(response, 200, { selectedLocalAgentId: agent.id });
      }
      if (method === 'POST' && path === '/api/integrations/preview') {
        const body = await readJSON(request, 20_000);
        if (Object.keys(body).some(key => !['url', 'token'].includes(key)) || typeof body.url !== 'string') invalid('连接预览只接受地址和访问令牌');
        const token = validateBearerToken(body.token);
        const { info, previewKey } = await previews.inspect(body.url, token);
        const { type, name, url: endpoint, skills, requiresAuth, paymentDeclared } = info;
        const candidates = store.list('connection').filter(connection => connection.type === type && connection.url === endpoint);
        const fingerprint = token && candidates.some(connection => connection.credentialFingerprint) && store.vault.keyExists()
          ? store.vault.fingerprint(token, type, endpoint) : null;
        const existing = candidates.find(connection => token ? fingerprint && connection.credentialFingerprint === fingerprint : !connection.credentialRef);
        if (existing?.type === 'a2a' && !sameA2ABinding(existing.a2aTransport, info.a2aTransport)) {
          throw new APIError(409, 'a2a_binding_conflict', '此地址和账号已连接到另一 A2A 接口。请核对原连接和服务提供的地址。');
        }
        const description = info.a2aCard?.description;
        const { protocolBinding, protocolVersion, tenant } = info.a2aTransport || {};
        const routing = protocolBinding && { protocolBinding, protocolVersion, ...(tenant && { tenant }) };
        return json(response, 200, { type, name, url: endpoint, ...(description && { description }), skills, requiresAuth, paymentDeclared, previewKey,
          ...(routing && { routing }), ...(existing && { connectionId: existing.id,
            ...(type === 'mcp' && { quickBinding: quickMCPBinding(existing) }) }) });
      }
      if (method === 'POST' && path === '/api/integrations/connect') {
        const body = await readJSON(request);
        if (Object.keys(body).some(key => !['presetId', 'url', 'token', 'clientId', 'expectedType', 'name', 'previewKey'].includes(key))) invalid('连接入口不接受自定义命令或协议参数');
        if (body.previewKey !== undefined && (body.presetId !== undefined || body.expectedType !== undefined || body.name !== undefined || typeof body.url !== 'string')) {
          invalid('确认预览只接受原地址、访问令牌、预览凭据和请求标识');
        }
        const typedA2A = body.expectedType === 'a2a';
        if (body.expectedType !== undefined && !typedA2A || body.name !== undefined && !typedA2A || typedA2A && body.presetId) invalid('连接类型不受支持');
        const name = typedA2A && body.name !== undefined && body.name !== '' ? textValue(body.name, '名称', 100) : undefined;
        const token = validateBearerToken(body.token);
        const original = { ...body, token: undefined, ...(token ? { authFingerprint: store.vault.fingerprint(token, 'auto', String(body.url)) } : {}) };
        if (body.clientId) {
          const receipt = store.replay('integrations:create', body.clientId, original);
          if (receipt.found) return json(response, 201, receipt.value);
          const pending = integrationRequests.get(body.clientId);
          if (pending) {
            if (pending.fingerprint !== digest(JSON.stringify(original))) throw new APIError(409, 'idempotency_conflict', '相同 clientId 的请求内容不同');
            return json(response, 201, await pending.promise);
          }
        }
        const promise = (async () => {
          let connection;
          if (body.previewKey !== undefined) {
            const { url, info } = await previews.verify(body.url, token, body.previewKey);
            const credentials = token ? { token } : {};
            connection = info.type === 'a2a' ? await saveDiscoveredAgent(info, url, credentials)
              : await saveConnection({ name: info.name, type: 'mcp', url: info.url, ...credentials }, { checkedAt: now(), mcpSession: info.session });
          } else if (body.presetId) {
            if (body.url || body.token) invalid('预设连接不接受另外的地址或凭据');
            const preset = presetConnection(body.presetId, presets);
            connection = await saveConnection(preset, { verifyTools: true, presetId: preset.presetId });
          } else {
            const urlValue = integrationURL(body.url);
            const card = await inspectAgentCard(urlValue, { token, ...(options.integrationFetch ? { fetch: options.integrationFetch } : {}) });
            const credentials = token ? { token } : {};
            if (card) {
              connection = await saveDiscoveredAgent(card, urlValue, credentials, name || card.name);
            } else if (typedA2A) {
              if (new URL(urlValue).pathname.endsWith('.json')) throw new APIError(400, 'agent_card_unavailable', '无法读取这个 Agent Card，请核对地址或访问令牌');
              connection = await saveConnection({ name: name || new URL(urlValue).hostname, type: 'a2a', url: urlValue, ...credentials });
            } else {
              const host = new URL(urlValue).hostname;
              connection = await saveConnection({ name: host === 'localhost' ? '本机工具' : `${host} 的工具`, type: 'mcp', url: urlValue, ...credentials }, { verifyTools: true });
            }
          }
          return body.clientId ? store.idempotent('integrations:create', body.clientId, original, () => connection) : connection;
        })();
        if (body.clientId) integrationRequests.set(body.clientId, { fingerprint: digest(JSON.stringify(original)), promise });
        try { return json(response, 201, await promise); }
        finally { if (body.clientId) integrationRequests.delete(body.clientId); }
      }
      const visibleThread = thread => !['agent_onboarding', 'device_request', matrixOwnAgentPurpose].includes(thread.purpose);
      const attentionFor = (thread, incoming = []) => notificationItems(thread, incoming, decisions.clock(), id => store.get('agent_control', id));
      if (method === 'GET' && path === '/api/workspace/notification-snapshot') {
        return json(response, 200, { threads: store.list('thread').filter(visibleThread)
          .map(thread => attentionFor(thread, unread.incoming(thread))).filter(thread => thread.attention.length || thread.results.length) });
      }
      if (method === 'GET' && path === '/api/bootstrap') {
        const onboardingCompleted = Boolean(store.get('setting', 'workspace-onboarding')?.completed);
        if (url.search !== '?discover=0' || !onboardingCompleted) messenger.sync(await localAgents());
        return json(response, 200, {
          friendsAccountReady: Boolean(friends.session),
          workspace: { onboardingCompleted: Boolean(store.get('setting', 'workspace-onboarding')?.completed), displayName: store.get('contact', 'self')?.name || '你', guide: guide.state(), guideContactId: roomie.contactId },
          threads: store.list('thread').filter(visibleThread).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(thread => { const { id: threadId, title, status, summary, updatedAt, kind, memberIds, version, groupAvatar, messages, decisions } = thread;
            const last = messages.at(-1);
            return { id: threadId, title, status, summary, updatedAt,
            conversationPreferenceKey: mobileCompanion?.conversationPreferenceKey(thread),
            conversationPreferenceReady: mobileCompanion?.conversationPreferenceReady(threadId),
            ...(kind ? { kind, memberIds, version } : {}), ...(kind === 'group' ? { groupAvatar: groupAvatar ?? null } : {}), ...(thread.taskTeam ? { taskTeam: thread.taskTeam } : {}), lastMessage: last ? { text: (last.text || (last.attachments || []).map(file => file.name).join('、')).slice(0, 160), contactId: last.contactId } : null,
            pendingApprovals: decisions.filter(d => d.state === 'pending').length, attentionKind: attentionFor(thread).attention[0]?.kind ?? null, ...unread.projection(thread) }; }),
          connections: store.list('connection').map(publicConnection), memories: store.list('memory'),
          settings: { im: messenger.settings(), defaultMode: 'codex', codexAvailable: codex.available, codexVersion: codex.version,
            localAgentId: store.get('setting', 'local-agent')?.agentId || 'codex' },
          runtime: { localOnly: true, database: 'SQLite WAL', queue: 'single-process', localMode: '本地统计与摘录，无需模型',
            codexBoundary: '继承本机 Codex 提供商配置，shell 使用 read-only；独立 cwd 不是文件系统隔离，CLI 已配置工具仍遵守其自身权限。结果仅证明文档已保存。',
            connectionBoundary: 'A2A message/send 与 tasks/get；MCP 2025 握手、会话 ID、JSON/SSE 响应、tools/list 与精确批准后的 tools/call。可选本机加密保存的 Bearer；无任意认证头、OAuth、反向请求、2026 新协议或远端回调。' },
        });
      }
      if (method === 'GET' && path === '/api/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        response.write('retry: 2000\nevent: invalidation\ndata: {}\n\n');
        clients.add(response);
        const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), 20_000);
        heartbeat.unref();
        request.on('close', () => { clearInterval(heartbeat); clients.delete(response); });
        return;
      }
      if (method === 'POST' && path === '/api/integrations/local/pi/identity') {
        await readJSON(request);
        return json(response, 200, await readPiIdentity(localAgentDeps));
      }
      if (method === 'POST' && path === '/api/threads') {
        const body = await readJSON(request);
        const detected = body.mode && body.mode !== 'codex' ? null : await localAgents();
        const thread = store.idempotent('threads:create', body.clientId, body, () => store.createThread(acceptedLocalInput(body, detected)));
        notify({ threadId: thread.id }); worker.kick();
        return json(response, 201, thread);
      }
      if (method === 'GET' && (match = path.match(/^\/api\/threads\/([^/]+)$/))) {
        const thread = store.require('thread', match[1]);
        const { attention } = attentionFor(thread);
        const links = store.get(localTextSendReceipt, thread.id)?.byMessage;
        const localTextSendClientIds = links && thread.messages.flatMap(message => links[message.id] ? [links[message.id]] : []);
        return json(response, 200, { ...decisionThread(store, thread, decisions.clock), ...unread.projection(thread),
          attentionKind: attention[0]?.kind ?? null, attentionTargets: attention, creation: creation.forThread(match[1]),
          ...(localTextSendClientIds?.length && { localTextSendClientIds }) });
      }
      if (method === 'POST' && (match = path.match(/^\/api\/threads\/([^/]+)\/read$/))) {
        const body = await readJSON(request);
        const { changed, ...state } = unread.markRead(match[1], body.messageId);
        if (changed) notify({ threadId: match[1] });
        return json(response, 200, state);
      }
      if ((match = path.match(/^\/api\/threads\/([^/]+)\/attachments(?:\/([a-zA-Z0-9_-]{16,100}))?$/))) {
        const [, threadId, attachmentId] = match;
        const thread = store.require('thread', threadId);
        if (!thread.kind || thread.purpose || thread.federatedAgentScope || !thread.memberIds?.includes('self')) {
          throw new APIError(409, 'attachment_chat_scope', '附件可用于普通工作区聊天');
        }
        if (method === 'POST' && !attachmentId) {
          const body = await readJSON(request, Math.ceil(chatAttachmentLimit / 3) * 4 + 4096);
          if (Object.keys(body).some(key => !['name', 'mime', 'data', 'uploadId'].includes(key))) invalid('附件包含不支持的字段');
          if (playrooms.current(threadId)?.state === 'published') throw new APIError(409, 'attachment_chat_scope', '公开群聊请使用文本资料');
          return json(response, 201, stageChatAttachment(store, threadId, body));
        }
        if (method === 'GET' && attachmentId) {
          const { bytes, ...attachment } = readChatAttachment(store, threadId, attachmentId);
          return json(response, 200, { ...attachment, data: bytes.toString('base64') });
        }
        if (method === 'DELETE' && attachmentId) {
          removeDraftChatAttachment(store, threadId, attachmentId);
          return json(response, 200, { ok: true });
        }
      }
      if (method === 'POST' && (match = path.match(/^\/api\/threads\/([^/]+)\/messages$/))) {
        const threadId = match[1], body = await readJSON(request);
        if (store.require('thread', threadId).federatedAgentScope) throw new APIError(409, 'federated_call_thread', '请从联邦会话发起新的调用');
        if (store.require('thread', threadId).purpose === 'agent_onboarding') throw new APIError(409, 'onboarding_thread', '角色准备请使用专用进度和取消入口');
        const detected = await localAgents();
        if (store.require('thread', threadId).kind) messenger.sync(detected);
        const result = store.idempotent(`threads:${threadId}:messages`, body.clientId, body, () => {
          const thread = store.require('thread', threadId);
          const originalLength = thread.messages.length;
          if (thread.kind) {
            const workingProject = Object.hasOwn(body, 'workingProjectId') ? executionProjects.accept(thread, body.workingProjectId) : null;
            return recordChatSend(appendChatMessage(thread, body, { workingProject, ownerArtifactHandoff: true }), originalLength, body.clientId);
          }
          const input = acceptedLocalInput(body, detected);
          store.appendRun(thread, input);
          return recordChatSend(store.put('thread', thread), originalLength, body.clientId);
        });
        notify({ threadId }); worker.kick();
        return json(response, 200, result.ownedMessageId ? store.require('thread', threadId) : result);
      }
      if (method === 'POST' && (match = path.match(/^\/api\/threads\/([^/]+)\/(retry|reconcile|cancel)$/))) {
        const threadId = match[1], action = match[2], body = await readJSON(request);
        if (store.require('thread', threadId).federatedAgentScope) throw new APIError(409, 'federated_call_thread', '请从联邦调用的许可入口处理这项运行');
        if (store.require('thread', threadId).purpose === 'agent_onboarding') throw new APIError(409, 'onboarding_thread', '角色准备请使用专用进度和取消入口');
        const record = store.idempotent(`threads:${threadId}:${action}`, body.clientId, body, () => {
          const thread = store.require('thread', threadId);
          const run = body.runId ? thread.runs.find((item) => item.id === body.runId) : action === 'cancel'
            ? thread.runs.find((item) => ['running', 'verifying'].includes(item.status)) || thread.runs.find((item) => item.status === 'needs_input') || thread.runs.find((item) => item.status === 'queued') || thread.runs.find((item) => store.unresolved(item)) || thread.runs.at(-1)
            : thread.runs.find((item) => store.unresolved(item)) || thread.runs.at(-1);
          if (!run) invalid('没有可以处理的运行记录');
          if (action !== 'cancel' && run.status === 'completed' &&
              thread.messages.some(message => message.runId === run.id && message.tormieNoteSaved)) {
            return { thread, runId: run.id };
          }
          if (thread.taskTeam?.finishedAt) throw new APIError(409, 'task_team_finished', '这次任务已经结束');
          if (thread.taskTeam && action === 'reconcile' && !store.unresolved(run) && !run.requiresReconciliation) {
            throw new APIError(409, 'task_team_run_resolved', '此步骤没有需要核查的远端结果');
          }
          if (action === 'retry' && run.tormieNoteDismissedAt) return { thread, runId: run.id };
          if (action === 'retry' && (run.sharedGroup || playrooms.current(threadId)?.state === 'published')) throw new APIError(409, 'shared_retry_message', '公开群聊请重新发一条消息，按当前公开范围和次数执行');
          if (action === 'retry' && thread.taskTeam && run.groupTask) {
            if (!body.runId) invalid('请选择要继续的原步骤');
            return { thread: messenger.retryTaskTeamStep(thread, run), runId: run.id };
          }
          if (action === 'retry' && run.groupTask) throw new APIError(409, 'group_task_retry_message', '请核对已完成的步骤，再在原群聊发送新的分工。');
          if (run.collaboration) throw new APIError(409, 'collaboration_control_required', '共创步骤请从作品卡片处理，不能作为普通聊天重复派工');
          if (action === 'cancel') {
            if (run.mode === 'codex' && (run.status === 'unknown' || run.stopUnconfirmed)) {
              run.status = 'unknown'; run.requiresReconciliation = true;
              thread.summary = '原执行结果或停止状态尚未确认；不会通过取消重新开放派工';
              store.refreshThread(thread); store.put('thread', thread); return { thread, runId: run.id };
            }
            const dismissNote = run.tormieNoteAction && run.externalTaskId && terminal.includes(run.status) && store.unresolved(run);
            if (!dismissNote && terminal.includes(run.status) && run.status !== 'unknown' && run.status !== 'blocked') return { thread, runId: run.id };
            const localStopping = run.mode === 'codex' && ['running', 'verifying'].includes(run.status);
            const uncertain = run.mode === 'connection' && ['sending', 'delivered', 'unknown'].includes(run.deliveryState);
            run.status = 'cancelled'; run.finishedAt = now(); thread.status = 'cancelled';
            thread.summary = uncertain ? '已停止本机等待；远端执行未获取消确认，请在远端核查' : '任务已取消';
            run.requiresReconciliation = !dismissNote && uncertain;
            if (dismissNote) {
              run.tormieNoteDismissedAt = run.finishedAt;
              run.verificationState = 'not_provided';
              delete run.tormieNoteReview;
              thread.summary = '已结束等待；Tormie 原任务的保存结果仍未确认。';
            }
            if (localStopping) { run.cancelPending = true; thread.summary = '已请求停止，正在确认本机助手退出'; }
            if (uncertain || dismissNote) run.error = thread.summary;
            for (const decision of thread.decisions.filter((item) => item.runId === run.id && item.state === 'pending')) {
              decision.state = 'cancelled'; decision.version += 1;
            }
            store.event(thread, 'cancelled', thread.summary, { runId: run.id });
          } else {
            if (!terminal.includes(run.status)) throw new APIError(409, 'active_run', '任务仍在进行中');
            if (action === 'retry' && store.get('mcp_request', run.id)) throw new APIError(409, 'mcp_request_retry_requires_discovery', '这是伙伴提出的工具申请，请回到聊天让伙伴重新搜索并申请；不会复制旧授权');
            if (run.agentSchedule && action === 'retry' && !run.externalTaskId) throw new APIError(409, 'goal_retry_policy', '目标运行请从 Agent 设置中点击立即运行，按当前目标和每日次数重新安排');
            if (run.workspaceTrigger && action === 'retry') throw new APIError(409, 'workspace_trigger_retry', '工作区触发使用原执行记录，不能从聊天重复发起');
            const conversation=store.get('conversation_input',run.id);
            if (conversation?.state==='cancelled') throw new APIError(409,'conversation_cancelled','原本机会话已停止，请发送一条新消息。');
            if(conversation && !['prepared','not_sent'].includes(conversation.state)) {
              if(action!=='reconcile' || run.stopUnconfirmed || run.cancelPending)throw new APIError(409,'conversation_reconcile_required','请核查原会话，不能重复提交或绕过未确认的进程');
              run.status='queued';run.phase='conversation_reconcile';delete run.error;delete run.finishedAt;thread.summary='已排队核查原会话，不会重新发送';
            } else if (run.mode === 'connection' && run.externalTaskId) {
              run.status = 'queued'; run.phase = 'reconcile'; delete run.error; delete run.finishedAt;
              thread.status = 'queued'; thread.summary = '已排队核查原远端任务，不会重新提交';
              store.event(thread, 'queued', thread.summary, { runId: run.id });
            } else {
              if (action === 'reconcile') throw new APIError(409, 'no_remote_task', '没有远端 taskId，无法自动核查；请检查远端记录');
              if (run.status === 'unknown' || ['sending', 'delivered', 'unknown'].includes(run.deliveryState)) throw new APIError(409, 'unknown_execution', '上次执行结果未知，不能重复提交；请先人工核查');
              const message = thread.messages.find((item) => item.id === run.messageId);
              if (run.artifactHandoff) creation.assertArtifactHandoffRun(thread, run);
              const retry = store.appendRun(thread, { ...message, mode: run.mode, localAgentId: run.localAgentId || 'codex', connectionId: run.connectionId, action: run.action, memoryIds: run.memoryIds, reuseMessageId: message.id,
                executionSnapshot: run.executionSnapshot, workingProject: run.workingProject, contactId: run.contactId, contactSnapshot: run.contactSnapshot, participantSnapshot: run.participantSnapshot, conversationSnapshot: run.conversationSnapshot,
                visibleAfterMessageId: run.visibleAfterMessageId, responsePolicy: run.responsePolicy, imPolicy: run.imPolicy, participantMemberships: run.participantMemberships, connectionIdentityId: run.id });
              if (run.artifactHandoff) retry.artifactHandoff = run.artifactHandoff;
              messenger.workspaces.copySnapshot(thread, run, retry);
            }
          }
          store.refreshThread(thread);
          thread.updatedAt = now(); store.put('thread', thread);
          return { thread, runId: run.id };
        });
        // Older persisted idempotency records contained only the thread snapshot.
        const result = record.thread || record;
        if (action === 'cancel') worker.cancel(threadId, record.runId || result.runs.at(-1)?.id);
        if (action === 'cancel') scheduler.afterRun(threadId, record.runId || result.runs.at(-1)?.id);
        notify({ threadId }); worker.kick(); return json(response, 200, result);
      }
      if (method === 'POST' && (match = path.match(/^\/api\/decisions\/([^/]+)$/))) {
        const decisionId = match[1], body = await readJSON(request);
        const result = decisions.respond(decisionId, body, { type: 'owner' });
        void providerApprovals.tick(); worker.kick(); return json(response, 200, result);
      }
      if (method === 'GET' && (match = path.match(/^\/api\/artifacts\/([^/]+)(\/download)?$/))) {
        const artifact = store.require('artifact', match[1]);
        if (digest(artifact.body) !== artifact.sha256) throw new APIError(500, 'artifact_corrupted', '成果哈希校验失败，无法作为已验证结果返回');
        if (!match[2]) return json(response, 200, artifact);
        response.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        response.setHeader('Content-Disposition', `attachment; filename="${artifact.id}.md"`);
        response.end(artifact.body); return;
      }
      if (method === 'GET' && path === '/api/memories') return json(response, 200, { memories: store.list('memory') });
      if (method === 'POST' && path === '/api/memories') {
        const body = await readJSON(request), text = textValue(body.text, '记忆', 5000);
        const memory = store.idempotent('memories:create', body.clientId, body, () => store.put('memory', { id: id('mem'), text, createdAt: now(), source: 'explicit_user' }));
        notify(); return json(response, 201, memory);
      }
      if (method === 'DELETE' && (match = path.match(/^\/api\/memories\/([^/]+)$/))) {
        store.delete('memory', match[1]); notify(); return json(response, 200, { ok: true });
      }
      if (method === 'GET' && path === '/api/mcp/access') return json(response, 200, mcpAccess.read());
      if (method === 'GET' && path === '/api/integrations/nango/recovery') return json(response, 200, { records: nango.readRecovery() });
      if (method === 'POST' && (match = path.match(/^\/api\/integrations\/nango\/recovery\/([^/]+)\/retire$/))) {
        const result = await nango.retireRecovery(match[1], await readJSON(request)); notify(); return json(response, 200, result);
      }
      if (method === 'POST' && (match = path.match(/^\/api\/mcp\/access\/([^/]+)\/agent\/([^/]+)$/))) {
        return json(response, 200, mcpAccess.saveAgent(match[1], match[2], await readJSON(request)));
      }
      if (method === 'POST' && (match = path.match(/^\/api\/mcp\/access\/([^/]+)\/thread\/([^/]+)$/))) {
        return json(response, 200, mcpAccess.attachThread(match[1], match[2], await readJSON(request)));
      }
      if (method === 'POST' && (match = path.match(/^\/api\/mcp\/access\/([^/]+)$/))) {
        const body = await readJSON(request);
        const result = mcpAccess.save(match[1], body);
        return json(response, 200, result);
      }
      if (method === 'POST' && path === '/api/integrations/nango') {
        const result = await nango.connect(await readJSON(request)); notify(); return json(response, 201, result);
      }
      if (method === 'POST' && (match = path.match(/^\/api\/integrations\/nango\/([^/]+)\/renew$/))) {
        const result = await nango.renew(match[1], await readJSON(request)); notify(); return json(response, 200, result);
      }
      if (method === 'GET' && path === '/api/connections') return json(response, 200, { connections: store.list('connection').map(publicConnection) });
      if (method === 'POST' && path === '/api/connections') return json(response, 201, await saveConnection(await readJSON(request)));
      if (method === 'DELETE' && (match = path.match(/^\/api\/connections\/([^/]+)$/))) {
        const connectionId = match[1];
        if (store.list('thread').some(thread => thread.decisions.some(decision => decision.kind === 'provider_approval' && decision.providerConnectionId === connectionId && ['pending','sending','unknown'].includes(decision.state))) || store.list('provider_answer').some(answer => answer.connectionId === connectionId && ['queued','sending','unknown'].includes(answer.state))) throw new APIError(409, 'connection_in_use', '此连接仍有审批或待核查的选择，请先在原服务处理');
        if (store.list('thread').some((thread) => thread.runs.some((run) => run.connectionId === connectionId &&
          (!['completed', 'failed', 'cancelled'].includes(run.status) || (run.status === 'cancelled' && !run.ownerConfirmedRemoteStopAt && ['sending', 'delivered', 'unknown'].includes(run.deliveryState) && !['canceled', 'cancelled'].includes(run.remoteStatus)))))) {
          throw new APIError(409, 'connection_in_use', '此连接仍有进行中或待核查任务，请先处理任务');
        }
        remoteNodes.suppress(store.get('connection', connectionId));
        if (nango.activeConnections.has(connectionId)) throw new APIError(409, 'nango_connection_busy', 'Nango 连接正在更新，请稍后核对');
        store.delete('connection', connectionId);
        const nangoResult = await nango.disconnect(connectionId);
        store.delete('mcp_access', connectionId);
        store.vault.removeForConnection(connectionId);
        notify(); return json(response, 200, { ok: true, ...nangoResult });
      }
      if (method === 'GET' && (match = path.match(/^\/api\/connections\/([^/]+)\/tools$/))) {
        const connection = store.require('connection', match[1]);
        if (connection.type !== 'mcp') invalid('仅 MCP 连接支持工具发现');
        return json(response, 200, await discoverMCP(store, connection));
      }
      if (path.startsWith('/api/')) throw new APIError(404, 'not_found', '找不到这个 API');
      if (method !== 'GET' && method !== 'HEAD') throw new APIError(405, 'method_not_allowed', '不支持此请求方法');
      const distDir = options.staticDir || join(appDir, 'dist');
      let decoded;
      try { decoded = decodeURIComponent(path); } catch { invalid('路径编码无效'); }
      let filename = resolve(distDir, `.${decoded}`);
      if (filename !== distDir && !filename.startsWith(`${distDir}${sep}`)) throw new APIError(403, 'forbidden', '路径不允许');
      if (options.staticAssetsDir && /^\/assets\/[A-Za-z0-9_.-]+$/.test(path)) {
        // Packaged HTML uses ../assets while the personal UI has a narrow root.
        // Map only flat resource names, never the renderer parent or its pages.
        try {
          const assets = await realpath(options.staticAssetsDir);
          filename = await realpath(join(assets, path.slice('/assets/'.length)));
          if (!filename.startsWith(`${assets}${sep}`) || !(await stat(filename)).isFile()) throw new Error();
        } catch { throw new APIError(404, 'asset_not_found', '找不到这个界面资源'); }
      } else {
        try { if (!(await stat(filename)).isFile()) filename = join(distDir, 'index.html'); }
        catch { filename = join(distDir, 'index.html'); }
      }
      let content;
      try { content = await readFile(filename); } catch { throw new APIError(503, 'ui_not_built', '请先构建 personal 前端，API 已启动'); }
      const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
      response.setHeader('Content-Type', `${mime[extname(filename)] || 'application/octet-stream'}${['.html', '.js', '.css'].includes(extname(filename)) ? '; charset=utf-8' : ''}`);
      response.end(method === 'HEAD' ? undefined : content);
    } catch (error) {
      if (response.headersSent) { response.end(); return; }
      const expected = error instanceof APIError || error instanceof AssistantManagerError;
      json(response, expected ? error.status : 500, { error: {
        code: expected ? error.code : 'internal_error',
        message: expected ? error.message : '本机服务遇到错误，任务状态已保留，请刷新核查',
        ...(expected && error.requestId && { requestId: error.requestId }),
        ...(expected && error.rayId && { rayId: error.rayId }),
        ...(expected && error.serviceOrigin && { serviceOrigin: error.serviceOrigin }),
      } });
    } finally { if (mutating) activeMutations--; }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  remoteNodes.start(notify, options.nodePollMs);
  a2aPresence.start(notify, options.a2aPollMs);
  sharing.start();
  federatedAgentHost?.start();
  worker.start();
  providerApprovals.start();
  friendsAgentHost.start();
  agentCardHost.start();
  scheduler.start(options.schedulerTickMs ?? 30_000);
  return {
    server, store, worker, scheduler, creation, providerApprovals, sharing, playrooms, playNetwork, federatedAgentHost, matrixOwnAgent, mobileCompanion: configuredMobileCompanion, agentWorkspaces: messenger.workspaces,
    updateWorkspaceMatrixConnection(value) {
      const connection = value?.origin && value?.userId ? { origin: value.origin, userId: value.userId } : undefined;
      if (connection?.origin === discoveryMatrix?.origin && connection?.userId === discoveryMatrix?.userId) return;
      discoveryMatrix = connection;
      publishWorkspaceDiscovery();
    },
    registerExecutionProject: async (path, assertAccountCurrent = () => {}) => {
      const project = await executionProjects.register(path, () => {
        if (switchPrepared || shuttingDown) throw new APIError(409, 'workspace_switching', '工作区正在切换，请重新选择');
        assertAccountCurrent();
      });
      notify();
      return project;
    },
    managedMatrixAccount: () => ({ accountKey: friends.managedMatrixAccount() }),
    openManagedMatrix: deviceId => friends.openManagedMatrix(deviceId),
    openReceivedAgentCard: input => {
      if (switchPrepared || shuttingDown) throw new APIError(409, 'workspace_switching', '工作区正在切换，没有接受新的操作');
      return friends.openReceivedCard(input);
    },
    createAgentFromTemplate: input => messenger.createAgentFromTemplate(input),
    registerNativeSource: (source) => providerApprovals.register(source),
    syncNativeServices: (snapshot) => { const catalog = syncNativeServices(store, snapshot, notify); worker.kick(); return catalog; },
    cancelWorkspaceSwitch,
    async prepareWorkspaceSwitch() {
      if (switchPrepared || shuttingDown) throw new Error('Workspace is already switching');
      const currentBlockers = workspaceBlockers();
      if (currentBlockers) return { blockingRuns: currentBlockers };
      const generation = ++switchGeneration;
      const ensurePrepared = () => {
        if (generation !== switchGeneration || shuttingDown) throw new Error('Workspace switch was cancelled');
      };
      switchPrepared = true; sharing.suspended = true; playrooms.suspended = true; friendsAgentHost.suspended = true; agentCardHost.suspended = true;
      if (federatedAgentHost) federatedAgentHost.suspended = true;
      try {
        await roomieTask;
        ensurePrepared();
        await scheduler.close();
        ensurePrepared();
        const deadline = Date.now() + 5000;
        while (activeMutations) {
          if (Date.now() > deadline) throw new Error('Workspace still has pending requests');
          await new Promise(resolveWait => setTimeout(resolveWait, 10));
          ensurePrepared();
        }
        const count = workspaceBlockers();
        if (count) cancelWorkspaceSwitch();
        return { blockingRuns: count };
      } catch (error) {
        if (generation === switchGeneration) cancelWorkspaceSwitch();
        throw error;
      }
    },
    async listen() {
      const address = await new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.removeListener('error', reject); resolveListen(server.address()); });
      });
      if (options.workspaceDiscovery && !discoveryTimer) {
        publishWorkspaceDiscovery();
        discoveryTimer = setInterval(publishWorkspaceDiscovery, 45_000);
        discoveryTimer.unref();
      }
      if (configuredMobileCompanion) {
        try {
          await configuredMobileCompanion.listen();
          mobileStatus = 'listening';
        } catch { mobileStatus = 'listener_unavailable'; }
      }
      return address;
    },
    address: () => server.address(),
    async close() {
      if (shuttingDown) return;
      shuttingDown = true;
      agentCardHost.suspended = true;
      if (federatedAgentHost) federatedAgentHost.suspended = true;
      friendWatch.abort();
      discoveryStop.abort();
      clearInterval(discoveryTimer);
      clearInterval(roomieTimer);
      clearTimeout(roomieDebounce);
      for (const client of clients) {
        clients.delete(client);
        client.end();
      }
      const stopped = server.listening ? new Promise((resolveClose) => server.close(resolveClose)) : Promise.resolve();
      server.closeIdleConnections();
      await mobileCompanion?.close();
      await discoveryTask;
      await roomieTask;
      await playNetwork.stop(); await playrooms.close(); await playExecutor.close(); await friendsAgentHost.close(); await agentCardHost.close();
      await sharing.close(); await remoteNodes.close(); await a2aPresence.close();
      stopProfileWatch();
      let assistantStopError;
      try { await assistants?.close(); } catch (error) { assistantStopError = error; }
      await providerApprovals.close(); await scheduler.close(); await worker.close(); await federatedAgentHost?.close(); await roomie.close(); await creation.close(); await mcpAccess.close(); await chatTools.close(); artifactAPI.close(); await stopped; store.close();
      if (assistantStopError) throw assistantStopError;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const app = await createPersonalServer();
  try {
    const address = await app.listen();
    console.log(`Pile In personal: http://127.0.0.1:${address.port}`);
  } catch (error) { await app.close(); throw error; }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
}
