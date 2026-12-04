import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { APIError, digest, now } from './store.mjs';
import { assistantReadPosition } from './unread.mjs';
import { createWorkspaceAgentChats, projectWorkspaceAgentThread } from './workspace-agent-chats.mjs';
import { createOwnedWorkspaceWorker } from './owned-workspace-worker.mjs';
import { createOwnedRoomApprovals, originalOnly } from './owned-workspace-approval.mjs';
import { maximumOwnedApprovalPreviews } from './owned-workspace-relay.mjs';
import { normalizeEmail } from './friends-account.mjs';
import { createMobileRunActivityRelay } from './mobile-run-live-activity.mjs';
import { mobileThreadIndexBatchSize } from './friends-mobile-sources.mjs';
import { contactPhoto, sharedAppearance } from './peer-avatars.mjs';
import { nativeAgentCardPortrait, nativeContactPhoto } from './native-agent-card-portrait.mjs';
import { robotPortrait } from './agent-card-portrait.mjs';
import { friendGroupID } from './friends-groups.mjs';

const prefix = '/api/mobile/v1';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const identifierPattern = /^[A-Za-z0-9_-]{1,128}$/;
const sourceIdentifierPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const registrationPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const runActivityPath = /^\/threads\/([A-Za-z0-9_-]{1,128})\/runs\/([A-Za-z0-9_-]{1,128})\/live-activity$/;
const cardRequestPattern = /^card_([a-f0-9-]{36})$/;
const approvalConsentPattern = /^[a-f0-9]{64}$/;
const profilePattern = /^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/;
const accessKind = 'mobile_companion_device';
const enrollmentKind = 'mobile_companion_enrollment';
const pairingLifetime = 2 * 60_000;
const pairingAttempts = 5;
const shortCodePattern = /^\d{6}$/;
const sourceKey = 'mobile-companion-source';
const webEpochKey = 'owned-workspace-relay-epoch';
const terminalRunPhases = new Set(['completed', 'failed', 'blocked', 'cancelled']);
const textFileLimit = 8 * 1024;
const textFilesLimit = 16 * 1024;
const runStatuses = new Set(['queued', 'running', 'verifying', 'needs_input', 'unknown', ...terminalRunPhases]);
const defaultChoices = [
  { key: 'once', label: '允许本次对话' },
  { key: '1d', label: '允许 1 天' },
  { key: '7d', label: '允许 7 天' },
  { key: '30d', label: '允许 30 天' },
  { key: 'deny', label: '不允许' },
];

const invalid = () => new APIError(400, 'mobile_invalid_input', '请检查填写的内容');
const forbidden = () => new APIError(403, 'mobile_access_denied', '这个操作未获移动端授权');
const missing = () => new APIError(404, 'mobile_not_found', '找不到这条记录');
const expired = () => new APIError(409, 'mobile_enrollment_used', '配对码已经使用，请在来源 Mac 生成新配对码');
const pairingExpired = () => new APIError(409, 'mobile_pairing_expired', '这次配对已失效，请重新请求连接');
const pairingLimited = () => new APIError(429, 'mobile_pairing_limited', '配对请求过多，请稍后重试');
const invalidDevice = () => new APIError(401, 'mobile_device_required', '请重新配对此设备');
const invalidOwner = () => new APIError(401, 'mobile_owner_required', '请使用与来源 Mac 相同的 AgentRoom 账号');
const retiredSource = () => new APIError(403, 'mobile_source_retired', '此工作区的跨设备访问已撤回');
const upstreamUnavailable = () => new APIError(503, 'mobile_owner_unavailable', '暂时无法核对 AgentRoom 账号');
const invalidConfig = () => new APIError(500, 'mobile_config_invalid', '移动配对配置无效，请核对文件权限、来源账号和 Agent 范围');

function sourceOrigin(value) {
  try {
    const url = new URL(value);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (value === url.origin && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) return url.origin;
  } catch { /* Invalid origin. */ }
  throw invalidConfig();
}

function checkConfig(value, allowEphemeralPort = false) {
  const flags = ['allowApprovals', 'allowSharing', 'allowWebChats', 'allowWebApprovalPreview', 'allowWebApprovalDecisions'];
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['port', 'publicOrigin', 'ownerCode', 'pairingCodeHash', 'sourceName', 'sourceId', 'agentIds', ...flags, 'accessEpoch'].includes(key))
    || !Number.isInteger(value.port) || value.port < (allowEphemeralPort ? 0 : 1024) || value.port > 65_535
    || !profilePattern.test(value.ownerCode || '')
    || !/^[a-f0-9]{64}$/.test(value.pairingCodeHash || '')
    || typeof value.sourceName !== 'string' || !value.sourceName.trim() || value.sourceName.length > 80
    || Object.hasOwn(value, 'sourceId') && (typeof value.sourceId !== 'string' || !sourceIdentifierPattern.test(value.sourceId))
    || !Array.isArray(value.agentIds) || value.agentIds.length < 1 || value.agentIds.length > 100
    || value.agentIds.some(id => typeof id !== 'string' || !identifierPattern.test(id))
    || flags.some(key => Object.hasOwn(value, key) && typeof value[key] !== 'boolean')
    || value.allowWebApprovalPreview === true && value.allowWebChats !== true
    || value.allowWebApprovalDecisions === true && !(value.allowWebApprovalPreview === true && value.allowApprovals === true)
    || Object.hasOwn(value, 'accessEpoch') && (!Number.isSafeInteger(value.accessEpoch) || value.accessEpoch < 1)) throw invalidConfig();
  return { allowApprovals: false, allowSharing: false, allowWebChats: false, allowWebApprovalPreview: false, allowWebApprovalDecisions: false, accessEpoch: 1,
    ...value, publicOrigin: sourceOrigin(value.publicOrigin), sourceName: value.sourceName.trim(), agentIds: new Set(value.agentIds) };
}

export async function readMobileCompanionConfig(dataDir) {
  let file;
  try {
    file = await open(join(dataDir, 'mobile-companion.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.() || info.size > 16_384) throw invalidConfig();
    const parsed = JSON.parse(await file.readFile('utf8'));
    checkConfig(parsed);
    return parsed;
  } catch (error) {
    if (!file && error?.code === 'ENOENT') return null;
    throw invalidConfig();
  } finally {
    await file?.close();
  }
}

export async function verifyCompanionOwner(friends, proof, expectedCode, publicOrigin, sourceId) {
  const source = friends.session;
  const stillCurrent = () => friends.session?.credentialRef === source?.credentialRef && friends.session?.profileCode === expectedCode;
  if (!friends.endpoint || !source?.credentialRef || !stillCurrent()) throw invalidOwner();
  let sourceState, phoneState, retired = false;
  try {
    sourceState = await friends.state();
    const response = await friends.fetch(friends.endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + proof, 'Content-Type': 'application/json', Origin: friends.origin },
      body: JSON.stringify({ action: 'mobile-proof-check', sourceOrigin: publicOrigin,
        ...(sourceState.mobileSourceRetirement && sourceId && { sourceId }) }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) phoneState = await response.json();
    else if (response.status === 403) retired = (await response.json().catch(() => null))?.error?.code === 'mobile_source_retired';
    else if (response.status !== 401) throw upstreamUnavailable();
  } catch {
    throw upstreamUnavailable();
  }
  if (!stillCurrent() || sourceState.auth?.signedIn !== true || sourceState.profile?.code !== expectedCode) throw invalidOwner();
  if (retired) throw retiredSource();
  if (phoneState?.profile?.code !== expectedCode) throw invalidOwner();
  const pairingSession = /^[a-f0-9]{64}$/.test(phoneState?.pairingSession ?? '') ? phoneState.pairingSession : undefined;
  return { stillCurrent, pairingSession, cardScope: sourceState.mobileCardWriteScope && sourceId
    ? { sourceId, sourceOrigin: publicOrigin, proof } : undefined };
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(value));
}

async function body(request, keys) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw invalid();
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 130_000) throw new APIError(413, 'mobile_input_too_large', '请求内容过长');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))); } catch { throw invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw invalid();
  return value;
}

function field(value, max, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || !allowEmpty && !value.trim()) throw invalid();
  return value.trim();
}

function textAttachmentName(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\/\\\u0000-\u001F\u007F]/u.test(value)) return;
  const name = value.trim();
  if (!name || name === '.' || name === '..' || Buffer.byteLength(name) > 120) return;
  return name;
}

function phoneTextAttachments(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 3) throw invalid();
  let total = 0;
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 2) throw invalid();
    const name = textAttachmentName(item.name), text = item.text;
    if (!name || typeof text !== 'string' || !text.isWellFormed() || !text.trim() ||
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text)) throw invalid();
    const bytes = Buffer.byteLength(text);
    total += bytes;
    if (bytes > textFileLimit || total > textFilesLimit) throw invalid();
    return { name, text };
  });
}

function projectTextAttachments(message) {
  if (message?.role !== 'user' || !Array.isArray(message.attachments)) return [];
  return message.attachments.slice(0, 20).flatMap(file => {
    const name = textAttachmentName(file?.name);
    if (!name || file.media || typeof file.text !== 'string' || !file.text.length) return [];
    const byteSize = Number.isSafeInteger(file.size) ? file.size
      : file.text.length <= 65_536 ? Buffer.byteLength(file.text) : 0;
    return byteSize > 0 && byteSize <= 2_000_000 ? [{ name, byteSize }] : [];
  });
}

function clientId(value, min = 8, max = 160) {
  if (typeof value !== 'string' || value.length < min || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
  return value;
}

function runTime(value) {
  const time = typeof value === 'string' && Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function projectRunStatus(run, decisions = []) {
  if (!runStatuses.has(run.status)) return null;
  let phase = run.status;
  if (run.stopUnconfirmed || run.requiresReconciliation) phase = 'unknown';
  else if (run.cancelPending) phase = 'stopping';
  else if (phase === 'needs_input' || (phase === 'running' &&
      decisions.some(decision => decision.runId === run.id && decision.state === 'pending'))) phase = 'waiting_for_input';
  return {
    runId: run.id, phase, createdAt: runTime(run.createdAt), startedAt: runTime(run.startedAt),
    finishedAt: terminalRunPhases.has(phase) ? runTime(run.finishedAt) : undefined,
  };
}

function approvalCategory(decision) {
  switch (decision.kind) {
    case 'provider_approval': return 'provider';
    case 'acp_permission': return 'permission';
    case 'chat_action': return 'action';
    default:
      if (decision.kind !== undefined) return undefined;
      if (decision.operationType === 'mcp') return 'tool';
      if (decision.operationType === 'a2a') return 'agent';
      return undefined;
  }
}

function isPhoneDecision(decision) {
  return decision.kind !== 'provider_approval' && !originalOnly(decision)
    && (decision.state !== 'pending' || decision.choices?.length > 0);
}

function projectDecision(decision, thread) {
  const { id, version, state } = decision;
  return { id, threadId: thread.id, title: decision.title || thread.title, summary: decision.summary || '',
    ...(typeof decision.preview === 'string' && { preview: decision.preview }),
    version, state, originalAppOnly: false,
    choices: (decision.choices || []).map(({ key, label }) => ({ key, label })),
    ...(decision.facts && { facts: { response: decision.facts.response, execution: decision.facts.execution, verification: decision.facts.verification } }) };
}

function projectCardRequest(request) {
  return { id: 'card_' + request.requestId, threadId: '', title: '访客请求与 ' + request.agentName + ' 对话',
    cardAgentName: request.agentName, summary: request.nickname, preview: request.text, version: 1, state: request.status,
    originalAppOnly: false, choices: request.status === 'pending' ? defaultChoices : [] };
}

export function createMobileCompanion({
  config: input, accountWorkspace, store, messenger, decisions, verifyOwner, appendMessage, sharing, groupSharing,
  refreshAgents = async () => {}, onThreadChanged = () => {}, afterDecision = () => {},
  guardRequest = () => {}, beginMutation = () => () => {}, canPublishCatalog = () => true, publishCatalog, publishNotice, ownedWorkspaceRelay, activityRelay,
  publishThreadIndex, onThreadIndexChanged = () => {}, onPairingPrompt = () => {},
  prepareContactPortrait = nativeContactPhoto,
}) {
  const config = accountWorkspace ? { ...accountWorkspace, allowWebChats: true } : checkConfig(input, true);
  let approvalConsentKey;
  let pendingPairing, pairingTimer;
  let closing = false;
  let catalogTask, catalogTimer, catalogQueued = false, lastPublished, publishedAt = 0;
  let indexTimer, lastThreadIndex;
  let indexedThreads = new Set();
  let noticeTask, noticeTimer, noticeDirty = false, refreshCardNotices = false;
  const sentNotices = new Set();
  const source = () => {
    if (config.sourceId) return { sourceId: config.sourceId, sourceName: config.sourceName };
    const info = store.get('setting', sourceKey) || store.put('setting', { id: sourceKey, sourceId: randomUUID() });
    return { sourceId: info.sourceId, sourceName: config.sourceName };
  };
  function consentSigningKey({ sourceId }) {
    if (!approvalConsentKey) {
      try {
        approvalConsentKey = Buffer.from(store.vault.fingerprint(sourceId,
          'agentroom-mobile-approval-consent-key-v1', config.publicOrigin), 'hex');
      } catch { /* A source without an available private vault cannot attest a review. */ }
    }
    return approvalConsentKey;
  }
  function consentDigest(approval, sourceIdentity, deviceId, key) {
    if (approval.state !== 'pending' || approval.originalAppOnly || !approval.choices.length ||
        !Number.isSafeInteger(approval.version) || approval.version < 1) return undefined;
    const { sourceId, sourceName } = sourceIdentity;
    return createHmac('sha256', key).update(JSON.stringify([
      'agentroom-mobile-approval-consent-v1', sourceId, sourceName, config.ownerCode, config.accessEpoch, deviceId,
      approval.id, approval.threadId, approval.version, approval.title, approval.summary, approval.preview ?? null,
      approval.choices.map(({ key, label }) => [key, label]),
    ])).digest('hex');
  }
  const sessionScope = device => device?.ownerCode === config.ownerCode && (device.accessEpoch ?? 1) === config.accessEpoch &&
    (device.sourceId === undefined ? !config.sourceId : device.sourceId === source().sourceId);
  const selectedAgents = config.agentIds ?? {
    has(id) {
      const binding = store.get('contact', id)?.binding;
      if (binding?.type === 'local') return true;
      const connection = binding?.type === 'connection' && store.get('connection', binding.connectionId);
      return Boolean(connection && !connection.node);
    },
  };
  const chats = createWorkspaceAgentChats({ store, messenger, selectedAgents, appendMessage, onThreadChanged, missing });
  const { availableAgent, requireAgent, threadAgent, requireThread, threadDetail } = chats;
  const roomApprovals = config.allowWebApprovalDecisions
    ? createOwnedRoomApprovals({ store, decisions, availableAgent, threadAgent, afterDecision }) : undefined;
  const nextWebEpoch = () => store.transaction(() => {
    const epoch = Math.max(Date.now(), (store.get('setting', webEpochKey)?.epoch ?? 0) + 1);
    store.put('setting', { id: webEpochKey, epoch });
    return epoch;
  });
  const webChats = config.allowWebChats && ownedWorkspaceRelay ? createOwnedWorkspaceWorker({
    ...ownedWorkspaceRelay, source, nextEpoch: nextWebEpoch, authorize, refreshAgents, beginMutation, chats,
    approvalPreview: config.allowWebApprovalPreview ? ownedApprovalPreview : undefined, roomApprovals,
  }) : null;
  let withdrawalTask, withdrawnEpoch;

  function ownedApprovalPreview(mayDecide = false) {
    const approvals = store.list('thread').flatMap(thread => {
      const agentId = !thread.sharedAgent && threadAgent(thread);
      if (!agentId || !identifierPattern.test(thread.id)) return [];
      return (thread.decisions ?? []).flatMap(decision => {
        if (decision.state !== 'pending' || typeof decision.id !== 'string' || !identifierPattern.test(decision.id)) return [];
        const category = approvalCategory(decision);
        if (!category) return [];
        const createdAt = runTime(decision.createdAt);
        const canReview = mayDecide && category === 'action'
          && Boolean(roomApprovals?.detail({ decisionId: decision.id, threadId: thread.id, agentId }).approvalDetail);
        return [{ id: decision.id, threadId: thread.id, agentId, category, originalAppOnly: originalOnly(decision),
          ...(createdAt?.length === 24 && { createdAt }), ...(canReview && { canReview }) }];
      });
    });
    approvals.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.id.localeCompare(b.id));
    return { approvals: approvals.slice(0, maximumOwnedApprovalPreviews) };
  }

  function withdrawDisabledWebAccess() {
    if (config.allowWebChats || !ownedWorkspaceRelay || closing || withdrawalTask || !canPublishCatalog()) return;
    const epoch = store.get('setting', webEpochKey)?.epoch;
    if (!epoch || epoch === withdrawnEpoch) return;
    withdrawalTask = ownedWorkspaceRelay.send({ action: 'owned-workspace-withdraw', sourceId: source().sourceId, epoch })
      .then(() => { withdrawnEpoch = epoch; }).catch(() => {}).finally(() => { withdrawalTask = null; });
  }

  const ownedRunStatus = (thread, run, agentId, message) => {
    if (!run || thread.sharedAgent || run.contactId !== agentId || message?.role !== 'user' ||
        message.contactId !== 'self' || store.get('mcp_request', run.id)) return null;
    return projectRunStatus(run, thread.decisions);
  };
  const mobileThreadDetail = (thread, includeTrackedRuns = false, beforeMessageId) => {
    const { thread: detail } = threadDetail(thread, beforeMessageId);
    const visibleIds = new Set(detail.messages.map(message => message.id));
    const byId = new Map((thread.messages || []).filter(message => visibleIds.has(message.id)).map(message => [message.id, message]));
    const messages = detail.messages.map(message => {
      const textAttachments = projectTextAttachments(byId.get(message.id));
      return textAttachments.length ? { ...message, textAttachments } : message;
    });
    if (!includeTrackedRuns) return { thread: { ...detail, messages } };
    const runs = thread.runs || [], trackedRuns = [];
    for (let index = runs.length - 1; index >= 0 && trackedRuns.length < 20; index--) {
      const run = runs[index];
      const status = ownedRunStatus(thread, run, detail.agentId, byId.get(run.messageId));
      if (status) trackedRuns.push({ ...status, messageId: run.messageId });
    }
    return { thread: { ...detail, messages, trackedRuns } };
  };
  const runStatus = (threadId, runId) => {
    const thread = requireThread(threadId);
    const run = thread.runs?.find(item => item.id === runId);
    const message = run && thread.messages?.find(item => item.id === run.messageId);
    const status = ownedRunStatus(thread, run, threadAgent(thread), message);
    if (!status) throw missing();
    return status;
  };
  const activity = activityRelay && createMobileRunActivityRelay({ store, source, ownerCode: config.ownerCode,
    relay: { ...activityRelay, unavailable: forbidden }, readRun: runStatus, isTerminal: phase => terminalRunPhases.has(phase),
    enabledDevice: deviceId => sessionScope(store.get(accessKind, deviceId)), guard: guardRequest });

  function authorize(stillCurrent) {
    if (closing) throw new APIError(503, 'mobile_source_unavailable', '来源 Mac 暂时不可用');
    guardRequest();
    if (!stillCurrent()) throw invalidOwner();
  }

  function clearPairing() {
    clearTimeout(pairingTimer);
    pairingTimer = undefined;
    if (!pendingPairing) return;
    pendingPairing = undefined;
    onPairingPrompt(null);
  }

  function currentPairing() {
    if (pendingPairing && (Date.now() >= pendingPairing.expiresAt || !pendingPairing.stillCurrent())) clearPairing();
    return pendingPairing;
  }

  async function requestPairing(request, token) {
    const input = await body(request, ['deviceName', 'clientId', 'sourceId']);
    const identity = source();
    if (input.sourceId !== undefined && input.sourceId !== identity.sourceId) throw missing();
    const deviceName = field(input.deviceName, 80);
    const attempt = clientId(input.clientId);
    const { stillCurrent, pairingSession } = await verifyOwner(token, config.ownerCode, identity.sourceId);
    authorize(stillCurrent);
    if (!pairingSession) throw upstreamUnavailable();
    const current = currentPairing();
    if (current && (current.session !== pairingSession || current.deviceName !== deviceName || current.failures >= pairingAttempts)) {
      throw pairingLimited();
    }
    if (!current || (current.receipt && current.attempt !== attempt)) {
      clearPairing();
      const code = String(randomInt(1_000_000)).padStart(6, '0');
      const expiresAt = Date.now() + pairingLifetime;
      pendingPairing = { id: randomBytes(32).toString('base64url'), code, expiresAt, deviceName, attempt,
        session: pairingSession, stillCurrent, failures: 0 };
      pairingTimer = setTimeout(clearPairing, pairingLifetime);
      pairingTimer.unref();
      onPairingPrompt({ code, deviceName, expiresAt });
    } else if (!current.receipt && !current.shownAgain && current.attempt !== attempt) {
      current.shownAgain = true;
      onPairingPrompt({ code: current.code, deviceName, expiresAt: current.expiresAt });
    }
    return { requestId: pendingPairing.id, expiresAt: new Date(pendingPairing.expiresAt).toISOString(), ...identity };
  }

  function grantDevice(identity, name, deviceToken) {
    const id = digest(deviceToken);
    store.put(accessKind, { id, name, ownerCode: config.ownerCode, accessEpoch: config.accessEpoch, sourceId: identity.sourceId, pairedAt: now() });
  }

  async function pair(request, token) {
    const input = await body(request, ['pairingCode', 'deviceName', 'clientId', 'requestId']);
    const pairingCode = input.pairingCode;
    const name = field(input.deviceName, 80);
    const attempt = input.clientId === undefined ? null : clientId(input.clientId);
    const identity = source();
    if (input.requestId !== undefined) {
      if (!attempt || typeof input.requestId !== 'string' || !tokenPattern.test(input.requestId) ||
          typeof pairingCode !== 'string' || !shortCodePattern.test(pairingCode)) throw invalid();
      const { stillCurrent, pairingSession } = await verifyOwner(token, config.ownerCode, identity.sourceId);
      authorize(stillCurrent);
      const entry = currentPairing();
      if (!entry || entry.id !== input.requestId || entry.session !== pairingSession || entry.deviceName !== name) throw pairingExpired();
      if (entry.failures >= pairingAttempts) throw pairingLimited();
      if (!timingSafeEqual(Buffer.from(entry.code), Buffer.from(pairingCode))) {
        if (!entry.receipt && ++entry.failures >= pairingAttempts) {
          onPairingPrompt(null);
          throw pairingLimited();
        }
        throw new APIError(403, 'mobile_pairing_code_incorrect', '配对码不正确，请核对 Mac 上显示的数字');
      }
      if (entry.receipt) {
        if (entry.receipt.attempt !== attempt || !sessionScope(store.get(accessKind, digest(entry.receipt.deviceToken)))) throw pairingExpired();
        return { deviceToken: entry.receipt.deviceToken, ...identity };
      }
      const deviceToken = randomBytes(32).toString('base64url');
      grantDevice(identity, name, deviceToken);
      entry.receipt = { attempt, deviceToken };
      onPairingPrompt(null);
      return { deviceToken, ...identity };
    }
    if (typeof pairingCode !== 'string' || !tokenPattern.test(pairingCode)
      || !timingSafeEqual(Buffer.from(config.pairingCodeHash, 'hex'), Buffer.from(digest(pairingCode), 'hex'))) throw forbidden();
    const { stillCurrent } = await verifyOwner(token, config.ownerCode, identity.sourceId);
    authorize(stillCurrent);
    return store.transaction(() => {
      const key = config.pairingCodeHash;
      const existing = store.get(enrollmentKind, key);
      const deviceToken = attempt ? createHmac('sha256', pairingCode).update(JSON.stringify(['mobile-device-v1', attempt, name])).digest('base64url') : randomBytes(32).toString('base64url');
      const id = digest(deviceToken);
      if (existing) {
        if (!attempt || existing.deviceHash !== id || !sessionScope(store.get(accessKind, id))) throw expired();
      } else {
        grantDevice(identity, name, deviceToken);
        store.put(enrollmentKind, { id: key, deviceHash: id });
      }
      return { deviceToken, ...identity };
    });
  }

  const catalog = () => (config.agentIds ? [...config.agentIds] : store.list('contact').map(contact => contact.id))
    .map(availableAgent).filter(Boolean).slice(0, 100).map(contact => {
      const info = messenger.publicContact(contact);
      return { id: info.id, name: info.name, description: info.card?.description ?? (info.description || ''), status: info.availability || 'unknown',
        appearance: sharedAppearance(info),
        canShare: config.allowSharing && info.binding?.type === 'local' && ['codex', 'pi'].includes(info.binding.localAgentId),
        ...(config.allowSharing && groupSharing?.canShareMobile(contact) && { canShareToGroup: true }) };
    });

  function threadIndex(agents) {
    const published = new Set(agents.map(agent => agent.id));
    return store.list('thread').flatMap(thread => {
      const agentId = threadAgent(thread);
      if (!published.has(agentId) || !identifierPattern.test(thread.id)) return [];
      const { readSequence, readBaseline } = assistantReadPosition(store, thread);
      return [{ id: thread.id, agentId, title: (thread.title?.trim() || requireAgent(agentId).name).slice(0, 80),
        updatedAt: Date.parse(thread.updatedAt) || Date.parse(thread.createdAt) || 0, readSequence, readBaseline }];
    }).sort((first, second) => first.id.localeCompare(second.id));
  }

  async function uploadThreadIndex(sourceId, previous, threads, fingerprint) {
    if (!publishThreadIndex || previous === undefined ||
        lastThreadIndex?.generation === previous && lastThreadIndex.fingerprint === fingerprint) return;
    const generation = randomUUID();
    for (let offset = 0; offset < Math.max(1, threads.length); offset += mobileThreadIndexBatchSize) {
      if (closing) return;
      guardRequest();
      const next = offset + mobileThreadIndexBatchSize;
      await publishThreadIndex({ sourceId, generation, previous, batch: offset / mobileThreadIndexBatchSize,
        threads: threads.slice(offset, next), complete: next >= threads.length }, config.ownerCode);
    }
    lastThreadIndex = { generation, fingerprint };
    indexedThreads = new Set(threads.map(thread => thread.id));
    onThreadIndexChanged();
  }

  function scheduleThreadIndex() {
    if (closing || !publishThreadIndex || !canPublishCatalog() || indexTimer) return;
    indexTimer = setTimeout(() => {
      indexTimer = null;
      publish(catalog());
    }, 150);
    indexTimer.unref();
  }

  function publish(agents) {
    withdrawDisabledWebAccess();
    if (!publishCatalog || closing || !canPublishCatalog()) return;
    if (catalogTask) {
      catalogQueued = true;
      return;
    }
    catalogTask = (async () => {
      if (!agents) await refreshAgents();
      if (closing) return;
      guardRequest();
      const input = { ...source(), sourceOrigin: config.publicOrigin,
        agents: (agents || catalog()).map(({ id, name, description, status, appearance }) => ({ id, name: name.slice(0, 80), description: description.slice(0, 400),
          status: status.slice(0, 40), appearance })) };
      const threads = publishThreadIndex ? threadIndex(input.agents) : [];
      // The service stores the first baseline. Reading locally should not republish the index.
      const threadSnapshot = threads.map(({ readBaseline, ...thread }) => thread);
      const fingerprint = digest(JSON.stringify([input, threadSnapshot]));
      if (fingerprint === lastPublished && Date.now() - publishedAt < 30_000) return;
      const receipt = await publishCatalog(input, config.ownerCode);
      const publishedThreads = receipt?.threadReadSequences === true ? threads
        : threadSnapshot.map(({ readSequence, ...thread }) => thread);
      const publishedSnapshot = receipt?.threadReadSequences === true ? threadSnapshot : publishedThreads;
      await uploadThreadIndex(input.sourceId, receipt?.threadIndexGeneration, publishedThreads, digest(JSON.stringify(publishedSnapshot)));
      lastPublished = fingerprint;
      publishedAt = Date.now();
      changed(true);
    })().catch(() => {}).finally(() => {
      catalogTask = null;
      if (catalogQueued) {
        catalogQueued = false;
        publish();
      }
    });
  }

  function changed(withCardRequests = false) {
    activity?.wake();
    if (!config.allowApprovals || !publishNotice || closing) return;
    noticeDirty = true;
    refreshCardNotices ||= withCardRequests;
    if (noticeTimer || noticeTask) return;
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      noticeDirty = false;
      const readCards = refreshCardNotices;
      refreshCardNotices = false;
      noticeTask = notifyPending(readCards).catch(() => {}).finally(() => {
        noticeTask = null;
        if (noticeDirty) changed();
      });
    }, 250);
    noticeTimer.unref();
  }

  async function notifyPending(readCards) {
    guardRequest();
    const notices = store.list('thread').filter(threadAgent).flatMap(thread => thread.decisions
      .filter(decision => decision.state === 'pending' && isPhoneDecision(decision)).map(decision => decision.id));
    if (readCards && config.allowSharing && sharing) {
      const { requests } = await sharing.inbox().catch(() => ({ requests: [] }));
      notices.push(...requests.filter(request => request.status === 'pending' && availableAgent(request.localAgentId))
        .map(request => 'card_' + request.requestId));
    }
    const { sourceId } = source();
    for (const noticeId of notices) {
      if (closing) return;
      guardRequest();
      if (sentNotices.has(noticeId)) continue;
      await publishNotice({ sourceId, noticeId, kind: 'approval' }, config.ownerCode);
      sentNotices.add(noticeId);
    }
  }

  async function snapshot({ current, revalidate }, deviceId) {
    await refreshAgents();
    authorize(current);
    const agents = catalog();
    const threads = store.list('thread').flatMap(thread => {
      const agent = threadAgent(thread);
      return agent ? [projectWorkspaceAgentThread(store, thread, agent)] : [];
    }).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const allowedThreads = new Map(threads.map(thread => [thread.id, thread]));
    const sourceIdentity = source();
    const consentKey = config.allowApprovals && consentSigningKey(sourceIdentity);
    const approvals = config.allowApprovals ? decisions.read().filter(record => allowedThreads.has(record.threadId) && isPhoneDecision(record))
      .map(record => {
        const approval = projectDecision(record, allowedThreads.get(record.threadId));
        const review = consentKey && consentDigest(approval, sourceIdentity, deviceId, consentKey);
        return { ...approval, ...(review && { consentDigest: review }) };
      }) : [];
    if (config.allowApprovals && config.allowSharing && sharing) {
      try {
        const { requests } = await sharing.inbox();
        approvals.push(...requests.filter(item => availableAgent(item.localAgentId)).map(projectCardRequest));
      } catch (error) {
        if (![401, 429, 503].includes(error?.status)) throw error;
      }
    }
    await revalidate();
    publish(agents);
    changed();
    return { ...sourceIdentity, explicitShareAudience: true, shareExpiration: true, shareApproval: true, shareOnboarding: true, textAttachments: true,
      ...(config.allowSharing && groupSharing && { groupAgentSharing: true }),
      ...(activity && { liveActivityBinding: true }), ...(consentKey && { approvalConsentDigests: true, approvalConsentLegacyReplacement: true }),
      agents, threads, approvals,
      ...(lastThreadIndex && { indexedThreadIds: threads.filter(thread => indexedThreads.has(thread.id)).map(thread => thread.id) }) };
  }

  async function openAgent(request, id, { revalidate }) {
    const input = await body(request, ['clientId']);
    await refreshAgents();
    await revalidate();
    const result = chats.open(id, clientId(input.clientId));
    return mobileThreadDetail(requireThread(result.thread.id));
  }

  async function sendMessage(request, id, { revalidate }) {
    const input = await body(request, ['text', 'clientId', 'attachments']);
    const attachments = phoneTextAttachments(input.attachments);
    const command = { text: field(input.text, 30_000), clientId: clientId(input.clientId), ...(attachments.length && { attachments }) };
    await refreshAgents();
    await revalidate();
    if (attachments.length && requireThread(id).sharedAgent) throw missing();
    const accepted = chats.send(id, command);
    const { ownedMessageId } = accepted;
    const thread = requireThread(id);
    const detail = mobileThreadDetail(thread);
    if (accepted.thread.sentMessageId) detail.thread.sentMessageId = accepted.thread.sentMessageId;
    if (!attachments.length) return detail;
    const sent = thread.messages.find(message => message.id === ownedMessageId && message.contactId === 'self');
    const textAttachments = projectTextAttachments(sent);
    if (!sent || textAttachments.length !== attachments.length) throw missing();
    return { ...detail, sentMessage: { clientId: command.clientId, messageId: sent.id, textAttachments } };
  }

  async function cardApprovals(id, command, { current, revalidate }) {
    if (!config.allowSharing || !sharing) throw forbidden();
    const requestId = id.match(cardRequestPattern)[1];
    const { requests } = await sharing.inbox();
    const record = requests.find(item => item.requestId === requestId && availableAgent(item.localAgentId));
    if (!record) throw missing();
    if (command.version !== 1) throw new APIError(409, 'version_conflict', '确认卡已更新，请刷新后操作');
    if (!defaultChoices.some(choice => choice.key === command.choice)) throw invalid();
    const cardScope = await revalidate();
    await sharing.decide({ conversationId: record.id, requestId, decision: command.choice, expectedStatus: 'pending' }, cardScope);
    requireWriteReceipt(current);
    return { thread: null };
  }

  async function answerDecision(request, id, access, deviceId) {
    if (!config.allowApprovals) throw forbidden();
    const input = await body(request, ['choice', 'version', 'clientId', 'consentDigest', 'replacesLegacyClientId', 'replacesLegacyChoice']);
    if (!Number.isInteger(input.version) || input.version < 1) throw invalid();
    const review = input.consentDigest;
    if (review !== undefined && (typeof review !== 'string' || !approvalConsentPattern.test(review))) throw invalid();
    const requestId = clientId(input.clientId);
    const replacing = input.replacesLegacyClientId !== undefined || input.replacesLegacyChoice !== undefined;
    const legacy = replacing ? { choice: field(input.replacesLegacyChoice, 300), version: input.version,
      clientId: clientId(input.replacesLegacyClientId) } : undefined;
    if (legacy && (!review || legacy.clientId === requestId)) throw invalid();
    const command = { choice: field(input.choice, 300), version: input.version, clientId: requestId,
      ...(review && { consentDigest: review, consentDeviceId: deviceId }), ...(legacy && { replacesLegacy: legacy }) };
    if (cardRequestPattern.test(id)) {
      if (review) throw new APIError(400, 'mobile_approval_consent_unsupported', '访客请求不支持来源精确确认');
      return cardApprovals(id, command, access);
    }
    await access.revalidate();
    const thread = store.list('thread').find(row => row.decisions?.some(decision => decision.id === id) && threadAgent(row));
    if (!thread) throw missing();
    if (!isPhoneDecision(thread.decisions.find(record => record.id === id))) throw forbidden();
    decisions.respond(id, command, { type: 'owner' }, (currentThread, decision) => {
      authorize(access.current);
      if (!threadAgent(currentThread) || !isPhoneDecision(decision)) throw forbidden();
      if (!review) return;
      const approval = projectDecision(decision, currentThread);
      const sourceIdentity = source();
      const consentKey = consentSigningKey(sourceIdentity);
      const expected = consentKey && consentDigest(approval, sourceIdentity, deviceId, consentKey);
      if (!expected || !timingSafeEqual(Buffer.from(review, 'hex'), Buffer.from(expected, 'hex')) ||
          !approval.choices.some(choice => choice.key === command.choice)) {
        throw new APIError(409, 'mobile_approval_consent_changed', '请求详情或选项已变化，请重新核对');
      }
      if (legacy) {
        const route = `decisions:${id}`;
        if (store.replay(route, legacy.clientId, legacy).found) {
          throw new APIError(409, 'mobile_approval_legacy_attempt_recorded', '原审批请求已有回执，请查看最新状态');
        }
        // A different fingerprint under the old key blocks its delayed write in the same SQLite transaction.
        store.idempotent(route, legacy.clientId, { retiredMobileApproval: legacy }, () => ({ retired: true }));
      }
    });
    afterDecision();
    return mobileThreadDetail(requireThread(thread.id));
  }

  function requireSharing(agentId) {
    if (!config.allowSharing || !sharing) throw forbidden();
    return requireAgent(agentId);
  }

  function requireWriteReceipt(current) {
    try { authorize(current); } catch {
      // The upstream write may have completed before the local access changed.
      throw new APIError(503, 'mobile_receipt_unconfirmed', '授权状态已变化，请使用原请求核对结果');
    }
  }

  async function createShare(request, id, { current, revalidate }) {
    const input = await body(request, ['clientId', 'audience', 'recipient', 'name', 'description', 'shareDuration', 'requireApproval', 'onboarding']);
    await refreshAgents();
    authorize(current);
    const contact = requireSharing(id);
    const audience = input.audience === undefined ? (input.recipient === undefined ? 'public' : 'friend') : input.audience;
    let recipient;
    if (audience === 'friend') {
      recipient = field(input.recipient, 40);
      if (!profilePattern.test(recipient)) throw invalid();
    } else if (audience === 'email') {
      recipient = normalizeEmail(input.recipient);
    } else if (audience !== 'public' || input.recipient !== undefined) {
      throw invalid();
    }
    const name = input.name === undefined ? contact.name.slice(0, 64) : field(input.name, 80);
    const { shareDuration, requireApproval } = input;
    if (shareDuration !== undefined && !['1d', '7d', '30d'].includes(shareDuration)) throw invalid();
    if (requireApproval !== undefined && typeof requireApproval !== 'boolean') throw invalid();
    const result = await sharing.create({ action: 'card-create', localAgentId: id, clientId: clientId(input.clientId, 22, 80),
      name, description: input.description === undefined ? '' : field(input.description, 400, true),
      audience, ...(recipient && { recipient }), ...(shareDuration && { shareDuration }),
      ...(requireApproval !== undefined && { requireApproval }),
      ...(input.onboarding !== undefined && { onboarding: input.onboarding }) }, revalidate);
    requireWriteReceipt(current);
    return { url: result.url, cardId: result.card.id, ...(result.card.requiresApproval && { requiresApproval: true }),
      ...(result.card.onboarding && { onboarding: result.card.onboarding }),
      ...(result.card.expiresAt != null && { expiresAt: result.card.expiresAt, expired: result.card.expired }) };
  }

  async function listShares(id, { revalidate }) {
    requireSharing(id);
    const { cards } = await sharing.list();
    await revalidate();
    requireSharing(id);
    return cards.filter(card => card.localAgentId === id);
  }

  async function revokeShare(request, id, cardId, { current, revalidate }) {
    if (request.headers['content-type']) await body(request, []);
    const cardScope = await revalidate();
    requireSharing(id);
    await sharing.revoke(cardId, id, cardScope);
    authorize(current);
    return { ok: true };
  }

  async function renewShare(request, id, cardId, { current, revalidate }) {
    const input = await body(request, ['expectedExpiresAt', 'shareDuration', 'clientId']);
    const cardScope = await revalidate();
    requireSharing(id);
    const result = await sharing.renew({ ...input, cardId, localAgentId: id }, cardScope);
    requireWriteReceipt(current);
    return result;
  }

  async function groupShare(request, id, agentId, { current, revalidate }) {
    if (!config.allowSharing || !groupSharing) throw missing();
    requireAgent(id);
    if (request.method === 'GET') {
      await revalidate();
      requireAgent(id);
      const result = await groupSharing.listMobile(id);
      authorize(current);
      return result;
    }
    const input = await body(request, agentId ? ['groupId'] : ['groupId', 'audienceVersion', 'clientId']);
    if (typeof input.groupId !== 'string' || !friendGroupID.test(input.groupId)) throw invalid();
    if (agentId) {
      const scope = await revalidate();
      requireAgent(id);
      if (!scope) throw forbidden();
      const result = await groupSharing.revokeMobile(input.groupId, id, agentId, scope);
      requireWriteReceipt(current);
      return result;
    }
    const attempt = typeof input.clientId === 'string' ? input.clientId.toLowerCase() : '';
    if (!registrationPattern.test(attempt) || typeof input.audienceVersion !== 'string' ||
        !approvalConsentPattern.test(input.audienceVersion)) throw invalid();
    await refreshAgents();
    authorize(current);
    const result = await groupSharing.shareMobile(input.groupId, id, { clientId: attempt, audienceVersion: input.audienceVersion }, async () => {
      const scope = await revalidate();
      requireAgent(id);
      return scope;
    });
    requireWriteReceipt(current);
    return { agentId: result.agentId };
  }

  async function dispatch(request, path, token, deviceId, access) {
    const method = request.method;
    if (path === '/pair/request' && method === 'POST') return requestPairing(request, token);
    if (path === '/pair' && method === 'POST') return pair(request, token);
    if (path === '/state' && method === 'GET') return snapshot(access, deviceId);
    if (path === '/device' && method === 'DELETE') {
      store.delete(accessKind, deviceId);
      activity?.wake();
      return { ok: true };
    }
    const binding = method === 'POST' && path.match(runActivityPath);
    if (binding) {
      if (!activity) throw missing();
      const [, threadId, runId] = binding;
      const { registrationId, bindSecret } = await body(request, ['registrationId', 'bindSecret']);
      if (typeof registrationId !== 'string' || !registrationPattern.test(registrationId) ||
          typeof bindSecret !== 'string' || !tokenPattern.test(bindSecret)) throw invalid();
      await access.revalidate();
      if (terminalRunPhases.has(runStatus(threadId, runId).phase)) throw forbidden();
      return activity.bind({ registrationId, bindSecret, phoneProof: token, threadId, runId, deviceId,
        verifyCurrent: access.revalidate });
    }
    const historyPath = method === 'GET' && path.match(/^\/threads\/([A-Za-z0-9_-]{1,128})\/history\/([A-Za-z0-9_-]{1,128})$/);
    if (historyPath) return mobileThreadDetail(requireThread(historyPath[1]), false, historyPath[2]);
    const match = path.match(/^\/(agents|threads|decisions)\/([A-Za-z0-9_-]{1,128})(?:\/([A-Za-z0-9_/-]{1,128}))?$/);
    if (!match) throw missing();
    const [, type, id, suffix] = match;
    if (type === 'threads' && !suffix && method === 'GET') return mobileThreadDetail(requireThread(id), true);
    const runPath = type === 'threads' && method === 'GET' && suffix?.match(/^runs\/([A-Za-z0-9_-]+)$/);
    if (runPath) return runStatus(id, runPath[1]);
    if (type === 'threads' && suffix === 'messages' && method === 'POST') return sendMessage(request, id, access);
    if (type === 'decisions' && !suffix && method === 'POST') return answerDecision(request, id, access, deviceId);
    if (type === 'agents' && suffix === 'open' && method === 'POST') return openAgent(request, id, access);
    if (type === 'agents' && suffix === 'portrait' && method === 'GET') {
      const info = messenger.publicContact(requireAgent(id));
      const appearance = sharedAppearance(info);
      const portraitPng = appearance.photo ? await prepareContactPortrait(contactPhoto(info))
        : await nativeAgentCardPortrait(appearance.avatar);
      if (portraitPng) await access.revalidate();
      authorize(access.current);
      const current = sharedAppearance(messenger.publicContact(requireAgent(id)));
      return { ...(JSON.stringify(current) === JSON.stringify(appearance) && { portraitPng }) };
    }
    if (type === 'agents' && suffix === 'card' && method === 'GET') {
      const info = messenger.publicContact(requireAgent(id));
      if (!info.card) return { profile: null };
      const { harness, color, icon, avatar } = info.card;
      const portraitSvg = avatar ? Buffer.from(robotPortrait(avatar).toString()).toString('base64') : undefined;
      return { profile: { harness, color, icon, ...(portraitSvg && { portraitSvg }) } };
    }
    if (type === 'agents' && suffix === 'share' && method === 'POST') return createShare(request, id, access);
    if (type === 'agents' && suffix === 'group-shares' && ['GET', 'POST'].includes(method)) return groupShare(request, id, null, access);
    const groupRevocation = type === 'agents' && suffix?.match(/^group-shares\/([a-f0-9-]{36})\/revoke$/);
    if (groupRevocation && method === 'POST' && registrationPattern.test(groupRevocation[1])) return groupShare(request, id, groupRevocation[1], access);
    if (type === 'agents' && suffix === 'shares' && method === 'GET') {
      const cards = await listShares(id, access);
      return { shares: cards.map(({ id, url, name, audience, recipient, expiresAt, expired, requiresApproval, management, renewable }) => ({
        id, url, ...(audience && { audience }), ...(recipient && { recipient }), ...(expiresAt != null && { expiresAt, expired }),
        ...(name && { name }), ...(requiresApproval && { requiresApproval: true }), ...(management && { management }),
        ...(renewable === true && { renewable: true }),
      })) };
    }
    const renew = type === 'agents' && suffix?.match(/^shares\/([a-f0-9-]{36})\/renew$/);
    if (renew && method === 'POST') return renewShare(request, id, renew[1], access);
    const revoke = type === 'agents' && suffix?.match(/^shares\/([a-f0-9-]{36})\/revoke$/);
    if (revoke && method === 'POST') return revokeShare(request, id, revoke[1], access);
    throw missing();
  }

  const server = createServer(async (request, response) => {
    const finish = request.method === 'GET' ? null : beginMutation();
    try {
      if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) throw forbidden();
      if (typeof request.url !== 'string' || !request.url.startsWith(prefix + '/')) throw missing();
      const path = request.url.slice(prefix.length);
      const token = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : null;
      if (!token || !tokenPattern.test(token)) throw invalidOwner();
      let access, deviceId;
      if (!(request.method === 'POST' && (path === '/pair' || path === '/pair/request'))) {
        const credential = request.headers['x-agentroom-device'];
        if (typeof credential !== 'string' || !tokenPattern.test(credential)) throw invalidDevice();
        deviceId = digest(credential);
        if (!sessionScope(store.get(accessKind, deviceId))) throw invalidDevice();
        const verify = () => verifyOwner(token, config.ownerCode, source().sourceId);
        const { stillCurrent } = await verify();
        const current = () => {
          if (!sessionScope(store.get(accessKind, deviceId))) throw invalidDevice();
          return stillCurrent();
        };
        authorize(current);
        access = {
          current,
          async revalidate() {
            authorize(current);
            const latest = await verify();
            authorize(current);
            if (!latest.stillCurrent()) throw invalidOwner();
            return latest.cardScope;
          },
        };
      }
      const result = await dispatch(request, path, token, deviceId, access);
      if (!response.destroyed) json(response, 200, result);
    } catch (error) {
      // Internal failures may carry upstream URLs or private request details.
      if (!response.destroyed) {
        const problem = error instanceof APIError ? error : new APIError(500, 'mobile_source_unavailable', '来源 Mac 暂时无法处理请求');
        json(response, problem.status, { error: { code: problem.code, message: problem.message } });
      }
    } finally {
      finish?.();
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 5000;
  server.maxHeadersCount = 40;

  function startPublication() {
    publish();
    webChats?.start();
    activity?.start();
    if (publishCatalog) {
      catalogTimer = setInterval(() => publish(), 45_000);
      catalogTimer.unref();
    }
  }

  return {
    address: () => server.address(),
    ownedSourceId: () => canPublishCatalog() ? source().sourceId : undefined,
    conversationPreferenceKey: thread => canPublishCatalog() && threadAgent(thread)
      ? `workspace/${source().sourceId}/${thread.id}` : undefined,
    conversationPreferenceReady: threadId => indexedThreads.has(threadId),
    publish, changed, scheduleThreadIndex, recheckPairingSession: () => { currentPairing(); },
    async listen() {
      if (accountWorkspace) {
        startPublication();
        return null;
      }
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve(server.address());
          startPublication();
        });
      });
    },
    async close() {
      closing = true;
      clearPairing();
      clearInterval(catalogTimer);
      clearTimeout(indexTimer);
      await webChats?.stop();
      await activity?.close();
      clearTimeout(noticeTimer);
      if (server.listening) await new Promise(resolve => server.close(resolve));
      await Promise.all([catalogTask, noticeTask, withdrawalTask]);
    },
  };
}
