import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory, RestTransportFactory, Role, TaskState } from './integration-sdks.mjs';
import { APIError, id } from './store.mjs';

const legacyCompat = { enabled: true };
const cardResolver = new DefaultAgentCardResolver({ legacyCompat });
const dotSegment = value => value === '.' || value === '..';
const states = {
  [TaskState.TASK_STATE_UNSPECIFIED]: 'unknown',
  [TaskState.TASK_STATE_SUBMITTED]: 'submitted',
  [TaskState.TASK_STATE_WORKING]: 'working',
  [TaskState.TASK_STATE_COMPLETED]: 'completed',
  [TaskState.TASK_STATE_FAILED]: 'failed',
  [TaskState.TASK_STATE_CANCELED]: 'canceled',
  [TaskState.TASK_STATE_REJECTED]: 'rejected',
  [TaskState.TASK_STATE_INPUT_REQUIRED]: 'input-required',
  [TaskState.TASK_STATE_AUTH_REQUIRED]: 'auth-required',
};

function binding(value) {
  const name = typeof value === 'string' ? value.toUpperCase() : '';
  return name === 'JSON-RPC' ? 'JSONRPC' : name;
}

export function selectA2AInterface(rawCard) {
  const capabilities = {
    streaming: rawCard.capabilities?.streaming === true,
    pushNotifications: rawCard.capabilities?.pushNotifications === true,
    extendedAgentCard: rawCard.capabilities?.extendedAgentCard === true || rawCard.supportsAuthenticatedExtendedCard === true,
  };
  if (Array.isArray(rawCard.capabilities?.extensions) && rawCard.capabilities.extensions.some(item => item?.required === true)) {
    throw new APIError(400, 'unsupported_a2a_extension', '该 Agent 要求当前客户端不支持的 A2A 扩展');
  }
  // Some older cards published only a name and URL. Fill in the legacy
  // fields that the SDK requires for normalization, without persisting them.
  const card = Array.isArray(rawCard.supportedInterfaces) && rawCard.supportedInterfaces.length
    ? { supportedInterfaces: rawCard.supportedInterfaces.map(item => ({
      url: item?.url, protocolBinding: binding(item?.protocolBinding ?? item?.transport),
      protocolVersion: item?.protocolVersion ?? (item?.transport ? '0.3' : undefined), tenant: item?.tenant,
    })) }
    : { url: rawCard.url, preferredTransport: binding(rawCard.preferredTransport ?? 'JSONRPC'),
      protocolVersion: rawCard.protocolVersion ?? '0.3', capabilities, defaultInputModes: [], defaultOutputModes: [], skills: [],
      additionalInterfaces: Array.isArray(rawCard.additionalInterfaces)
        ? rawCard.additionalInterfaces.map(item => ({ url: item?.url, transport: binding(item?.transport) })) : [] };
  const supported = cardResolver.normalizeAgentCard(card).supportedInterfaces?.filter(item =>
    typeof item.url === 'string' && item.url.trim() && ['JSONRPC', 'HTTP+JSON'].includes(item.protocolBinding)
    && typeof item.protocolVersion === 'string' && /^(0\.3|1\.0)(?:\.\d+)?$/.test(item.protocolVersion)
    && (!item.protocolVersion.startsWith('0.3') || !item.tenant));
  const preferred = supported?.[0];
  if (!preferred) throw new APIError(400, 'unsupported_a2a_binding', '该 Agent 没有可用的 A2A 1.0 或 0.3 JSON-RPC / HTTP+JSON 接口');
  const selected = supported.find(item => item.protocolBinding === preferred.protocolBinding && item.protocolVersion.startsWith('1.0')) ?? preferred;
  const tenant = selected.tenant ?? '';
  if (typeof tenant !== 'string' || tenant.length > 256 || /[\u0000-\u0020\u007f]/.test(tenant) || dotSegment(tenant)) {
    throw new APIError(400, 'invalid_a2a_tenant', '该 Agent 提供的租户标识无效');
  }
  const protocolVersion = selected.protocolVersion.startsWith('1.0') ? '1.0' : '0.3';
  return { url: selected.url, protocolBinding: selected.protocolBinding, protocolVersion, tenant, capabilities };
}

export function a2aSendTarget(connection, transport) {
  const v1 = transport?.protocolVersion === '1.0';
  if (transport?.protocolBinding !== 'HTTP+JSON') return { endpoint: connection.url, method: v1 ? 'SendMessage' : 'message/send' };
  const versionPrefix = v1 ? '' : '/v1';
  const tenantPrefix = v1 && transport.tenant ? `/${encodeURIComponent(transport.tenant)}` : '';
  return { endpoint: connection.url.replace(/\/+$/, '') + `${versionPrefix}${tenantPrefix}/message:send`, method: 'POST' };
}

export async function readA2AJSON(response, limit) {
  if (!/\bjson\b/i.test(response.headers.get('content-type') || '') || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new APIError(502, 'unsupported_response', 'A2A 服务必须返回 JSON');
  }
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new APIError(502, 'remote_response_limit', 'A2A 响应超过大小限制，结果尚未确认');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function noteStatistics(value, endpoint, vault) {
  if (value?.type !== 'tormie.note-count' || value.version !== 1 || value.scope !== 'active_notes'
    || !Number.isSafeInteger(value.count) || value.count < 0 || typeof value.asOf !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value.asOf)) return null;
  const timestamp = Date.parse(value.asOf);
  const { label, url } = value.citation || {};
  if (!Number.isFinite(timestamp) || typeof label !== 'string' || !label.trim() || label.length > 100
    || /[\u0000-\u001f\u007f]/.test(label) || typeof url !== 'string' || url.length > 512
    || vault.redactString(url) !== url) return null;
  let source;
  try { source = new URL(url); } catch { return null; }
  if ((source.origin !== endpoint.origin && source.origin !== 'https://api.tormie.com')
    || source.pathname !== '/api/v1/records/share-stats' || source.username || source.password
    || source.href !== source.origin + source.pathname) return null;
  return { type: value.type, version: value.version, count: value.count, asOf: new Date(timestamp).toISOString(),
    scope: value.scope, citation: { label: label.trim(), url: source.href } };
}

const tormieApiOrigin = 'https://api.tormie.com';
const tormieAppOrigin = 'https://app.tormie.com';
const tormieNoteActionsSkill = 'tormie_note_actions';
const uuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const uuid = new RegExp('^' + uuidPattern + '$');
const updateNoteCommand = new RegExp('^/tormie update (' + uuidPattern + ') ([1-9][0-9]*)$');

function noteActionOrigins(endpoint) {
  if (endpoint.origin === tormieApiOrigin) return { review: [tormieAppOrigin, tormieApiOrigin], saved: [tormieAppOrigin] };
  if (['http:', 'https:'].includes(endpoint.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    return { review: [tormieAppOrigin, tormieApiOrigin, endpoint.origin], saved: [tormieAppOrigin, endpoint.origin] };
  }
  return null;
}

export function advertisesTormieNoteActions(endpoint, authenticatedCard) {
  return Boolean(noteActionOrigins(endpoint) && Array.isArray(authenticatedCard?.skills) &&
    authenticatedCard.skills.slice(0, 12).some(skill => skill?.id === tormieNoteActionsSkill));
}

export function hasTormieNoteActions(connection) {
  return connection?.type === 'a2a' && !connection.node && Boolean(connection.credentialRef &&
    connection.a2aCard?.noteActions && connection.a2aTransport?.protocolVersion === '1.0' &&
    noteActionOrigins(new URL(connection.url)));
}

export function isTormieNoteCommand(text) {
  return /^\/tormie(?=\s|$)/.test(text);
}

export function parseTormieNoteCommand(text) {
  const newline = text.indexOf('\n');
  if (newline < 0 || !text.slice(newline + 1).trim()) return null;
  const header = text.slice(0, newline).replace(/\r$/, '');
  if (header === '/tormie create') return { action: 'create' };
  const match = updateNoteCommand.exec(header);
  if (!match) return null;
  const recordVersion = Number(match[2]);
  if (!Number.isSafeInteger(recordVersion + 1)) return null;
  return { action: 'update', recordId: match[1], recordVersion };
}

export function tormieOwnerChat(thread) {
  return thread.kind === 'direct' && thread.memberIds?.length === 2 && thread.memberIds.includes('self') &&
    !thread.purpose && !thread.federatedAgentScope && !thread.sharedAgent;
}

function noteActionPart(value, origins, vault) {
  if (!origins || value?.version !== 1 || !['create', 'update'].includes(value.action)) return null;
  const { type, action, url, requestId, recordId, recordVersion } = value;
  if (typeof requestId !== 'string' || !uuid.test(requestId) || typeof url !== 'string' || url.length > 512 ||
      vault.redactString(url) !== url) return null;
  if (type === 'tormie.note-review' &&
      origins.review.some(origin => url === origin + '/api/v1/note-action-requests/' + requestId + '/review')) {
    return { type, version: 1, action, requestId, url };
  }
  if (type === 'tormie.note-saved' && typeof recordId === 'string' && uuid.test(recordId) &&
      Number.isSafeInteger(recordVersion) && recordVersion > 0 &&
      origins.saved.some(origin => url === origin + '/?record=' + recordId + '&version=' + recordVersion)) {
    return { type, version: 1, action, requestId, recordId, recordVersion, url };
  }
  return null;
}

function partView(part, endpoint, vault, noteOrigins) {
  const kind = part?.content?.$case || 'unknown';
  if (kind === 'text') return { kind, text: part.content.value };
  if (kind === 'data' && part.mediaType === 'application/json') {
    const data = noteStatistics(part.content.value, endpoint, vault) || noteActionPart(part.content.value, noteOrigins, vault);
    if (data) return { kind, data };
  }
  return { kind };
}

function messageView(message, viewPart) {
  return { kind: 'message', messageId: message.messageId, role: message.role === Role.ROLE_AGENT ? 'agent' : undefined,
    parts: message.parts?.map(viewPart) };
}

function taskView(task, viewPart) {
  return { kind: 'task', id: task.id,
    status: task.status && { state: states[task.status.state], ...(task.status.message ? { message: messageView(task.status.message, viewPart) } : {}) },
    artifacts: task.artifacts?.map(artifact => ({ parts: artifact.parts?.map(viewPart) })),
    ...(task.metadata?.uncertain === true ? { metadata: { uncertain: true } } : {}) };
}

function validateWireIdentity(payload, protocolBinding, method, vault) {
  const result = protocolBinding === 'JSONRPC' ? payload?.result : payload;
  const task = method === 'tasks/get' || method === 'tasks/cancel' ? result : result?.task ?? (result?.kind === 'task' ? result : null);
  const message = result?.message ?? result?.msg ?? (result?.kind === 'message' ? result : null);
  const value = task ?? message;
  if (!value) return; // The SDK handles protocol errors and missing payloads.
  const identifier = task ? value.id : value.messageId ?? value.message_id;
  if (typeof identifier !== 'string' || !identifier.trim() || identifier.length > 512 || /[\u0000-\u001f\u007f]/.test(identifier) ||
      (task && protocolBinding === 'HTTP+JSON' && dotSegment(identifier)) || vault.redactString(identifier) !== identifier) {
    throw new APIError(502, 'invalid_a2a_identity', '远端返回的标识无效，结果尚未确认');
  }
  const parts = task ? [task.status?.message?.parts, ...(Array.isArray(task.artifacts) ? task.artifacts.map(item => item?.parts) : [])] : [value.parts];
  if (parts.some(items => items != null && (!Array.isArray(items) || items.some(part =>
    !part || typeof part !== 'object' || ((part.kind === 'text' || Object.hasOwn(part, 'text')) && typeof part.text !== 'string'))))) {
    throw new APIError(502, 'invalid_remote_response', '远端返回的 A2A 内容格式无效，结果尚未确认');
  }
}

export async function callStandardA2A(connection, method, params, signal, vault, requestId = id('rpc')) {
  const { protocolBinding, protocolVersion, tenant } = connection.a2aTransport;
  const endpoint = new URL(connection.url);
  const authorization = vault.authorization(connection);
  const noteOrigins = hasTormieNoteActions(connection) ? noteActionOrigins(endpoint) : null;
  const viewPart = part => partView(part, endpoint, vault, noteOrigins);
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    if (url.origin !== endpoint.origin || url.username || url.password) throw new APIError(400, 'cross_origin_agent_card', 'A2A 接口的来源与连接地址不一致');
    const headers = new Headers(init.headers);
    for (const [key, value] of Object.entries(authorization)) headers.set(key, value);
    const timeout = AbortSignal.timeout(15_000);
    // Keep the stored dispatch ID on the wire. The SDK counter is local to
    // this client, and its response parser expects its own counter back.
    const sdkRequest = protocolBinding === 'JSONRPC' ? JSON.parse(init.body) : null;
    const body = sdkRequest ? JSON.stringify({ ...sdkRequest, id: requestId }) : init.body;
    const response = await fetch(url, { ...init, body, headers, redirect: 'error', signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new APIError(502, 'remote_http_error', `远端返回 HTTP ${response.status}，结果尚未确认`);
    }
    const payload = await readA2AJSON(response, 2_000_000);
    if (sdkRequest && (payload?.jsonrpc !== '2.0' || payload?.id !== requestId)) {
      throw new APIError(502, 'invalid_remote_response', '远端 JSON-RPC 响应标识不匹配');
    }
    validateWireIdentity(payload, protocolBinding, method, vault);
    return Response.json(sdkRequest ? { ...payload, id: sdkRequest.id } : payload);
  };
  const factory = new ClientFactory({ transports: [new JsonRpcTransportFactory({ fetchImpl, legacyCompat }),
    new RestTransportFactory({ fetchImpl, legacyCompat })], clientConfig: { polling: true } });
  try {
    const client = await factory.createFromAgentCard({ name: connection.name,
      supportedInterfaces: [{ url: endpoint.href, protocolBinding, protocolVersion, tenant }] });
    if (method === 'tasks/get' || method === 'tasks/cancel') {
      if (protocolBinding === 'HTTP+JSON' && dotSegment(params.id)) throw new APIError(502, 'invalid_a2a_identity', '远端返回的任务标识不能用于操作');
      const args = { id: params.id };
      const task = method === 'tasks/get' ? await client.getTask(args, { signal }) : await client.cancelTask(args, { signal });
      return vault.redact(taskView(task, viewPart));
    }
    const message = vault.redact(params.message);
    const result = await client.sendMessage({ message: { messageId: message.messageId, role: Role.ROLE_USER,
      parts: message.parts.map(part => part.kind === 'file'
        ? { content: { $case: 'raw', value: Buffer.from(part.file.bytes, 'base64') }, filename: part.file.name, mediaType: part.file.mimeType }
        : { content: { $case: 'text', value: part.text } }) } }, { signal });
    return vault.redact('messageId' in result ? messageView(result, viewPart) : taskView(result, viewPart));
  } catch (error) {
    if (error instanceof APIError) throw error;
    // SDK errors can contain raw upstream response bodies.
    throw new APIError(502, 'invalid_a2a_response', 'A2A 服务没有返回可确认的结果');
  }
}
