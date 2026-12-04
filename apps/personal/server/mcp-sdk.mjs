import { MCPClient, StreamableHTTPClientTransport } from './integration-sdks.mjs';
import { canonical, connectionBinding } from './decisions.mjs';
import { integrationURL } from './integrations.mjs';
import { APIError, connectionIdentity, id, now } from './store.mjs';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const maxResponseBytes = 2_000_000;
const timeoutMs = 15_000;
const invalidReply = () => new APIError(502, 'invalid_remote_response', '远端未返回有效的对应 JSON-RPC 结果');

function requireVersion(version) {
  if (!versions.includes(version)) throw new APIError(502, 'unsupported_mcp_version', '此版本的 MCP 工具发现仅支持 2025-03-26 至 2025-11-25 握手协议');
  return version;
}

const compatibleResult = validate => ({ '~standard': { version: 1, vendor: 'agentroom', validate: value => ({ value: validate(value) }) } });
const rawToolResult = compatibleResult(value => value);
const legacyInitializeResult = compatibleResult(value => { requireVersion(value?.protocolVersion); return value; });

class PersonalMCPClient extends MCPClient {
  request(request, ...options) {
    // Preserve existing server compatibility when optional-to-AgentRoom identity
    // metadata is omitted. The approved connection and session bind dispatch.
    if (request.method === 'initialize') {
      return super.request(request, legacyInitializeResult, ...options).then(result => {
        this.serverName = result.serverInfo?.name;
        return result;
      });
    }
    return super.request(request, ...options);
  }
}

class PersonalMCPTransport extends StreamableHTTPClientTransport {
  setProtocolVersion(version) {
    this.negotiatedVersion = requireVersion(version);
    super.setProtocolVersion(version);
  }

  async start() {
    const deliver = this.onmessage;
    this.onmessage = (message, extra) => {
      if (this.received) return;
      if (Object.hasOwn(message, 'id')) {
        if (message.method) return this.fail(new APIError(502, 'unsupported_server_request', '此版本不支持 MCP 服务端反向请求'));
        if (message.id !== this.wireId) {
          if (!this.responseIsSSE) this.fail(invalidReply());
          return;
        }
        this.received = true;
        // SDK correlation is local. The remote keeps the stable AgentRoom ID.
        deliver({ ...message, id: this.sdkId }, extra);
      }
    };
    await super.start();
  }

  async send(message, options) {
    if (message.method === 'notifications/cancelled') return;
    if (!Object.hasOwn(message, 'id')) return super.send(message, options);
    this.sdkId = message.id;
    await super.send({ ...message, id: this.wireId }, { ...options,
      onRequestStreamEnd: () => { if (!this.received) this.fail(invalidReply()); } });
    if (!this.responseIsSSE && !this.received) this.fail(invalidReply());
  }
}

function boundedResponse(response, sse, fail) {
  let bytes = 0, lastByte;
  const limit = new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxResponseBytes) {
        const error = new APIError(502, 'remote_response_limit', '远端响应超过 2 MB，结果尚未确认');
        controller.error(error);
        fail(error);
        return;
      }
      lastByte = chunk.at(-1) ?? lastByte;
      controller.enqueue(chunk);
    },
    flush(controller) {
      // The SDK's parser waits for a possible LF after a trailing CR.
      if (sse && lastByte === 13) controller.enqueue(Uint8Array.of(10));
    },
  });
  return new Response(response.body.pipeThrough(limit), { status: response.status, headers: response.headers });
}

async function exchange(store, connection, method, params, requestId, signal, assertCurrent, claimExact) {
  const endpoint = new URL(integrationURL(connection.url));
  const initialization = method === 'initialize';
  const permitted = initialization ? [method, 'notifications/initialized'] : [method];
  let sent = 0;
  const failed = new AbortController();
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([failed.signal, deadline, ...(signal ? [signal] : [])]);
  const client = new PersonalMCPClient({ name: 'agentstudio-personal', version: '0.1.0' }, {
    supportedProtocolVersions: versions, versionNegotiation: { mode: 'legacy' }, inputRequired: { autoFulfill: false },
  });
  const transport = new PersonalMCPTransport(endpoint, {
    // A restored stateless connection uses an empty local marker. The SDK
    // skips its handshake for defined IDs and sends headers only for real IDs.
    ...(initialization ? {} : { sessionId: connection.sessionId || '', protocolVersion: requireVersion(connection.protocolVersion) }),
    requestInit: { redirect: 'error' },
    reconnectionOptions: { maxRetries: 0 },
    fetch: async (url, options) => {
      // This worker consumes only the stream belonging to its approved POST.
      if (options.method === 'GET') return new Response(null, { status: 405 });
      const posted = options.method === 'POST' && JSON.parse(options.body);
      const postedMethod = posted?.method;
      if (new URL(url).href !== endpoint.href || !postedMethod || postedMethod !== permitted[sent++]) {
        throw new APIError(502, 'unsupported_mcp_exchange', 'MCP 请求超出本次传输范围');
      }
      combined.throwIfAborted();
      const headers = new Headers(options.headers);
      try {
        assertCurrent?.();
        for (const [key, value] of Object.entries(store.vault.authorization(connection))) headers.set(key, value);
        if (claimExact) {
          if (canonical(posted.params) !== canonical(params) || canonical(store.vault.redact(params)) !== canonical(params)) {
            throw new APIError(409, 'effect_changed', '本次传输的参数与批准内容不一致，未发送');
          }
          claimExact();
        }
      } catch (error) {
        failed.abort(error);
        throw error;
      }
      let response;
      try {
        response = await fetch(endpoint, { ...options, headers, redirect: 'error',
          signal: options.signal ? AbortSignal.any([combined, options.signal]) : combined });
      } catch {
        throw new APIError(502, 'remote_transport_failed', 'MCP 连接中断，结果尚未确认');
      }
      const reject = async error => { await response.body?.cancel().catch(() => {}); throw error; };
      if (postedMethod === 'notifications/initialized') {
        if (response.status !== 202 && response.status !== 204) return reject(new APIError(502, 'mcp_initialize_failed', 'MCP 初始化通知未被接受'));
        await response.body?.cancel().catch(() => {});
        return new Response(null, { status: response.status });
      }
      if (!response.ok) {
        const error = new APIError(502, 'remote_http_error', `远端返回 HTTP ${response.status}，结果尚未确认`);
        error.upstreamStatus = response.status;
        return reject(error);
      }
      const sessionId = response.headers.get('mcp-session-id');
      if (initialization && sessionId && store.vault.redactString(sessionId) !== sessionId) {
        return reject(new APIError(502, 'credential_echo_in_session', '服务会话标识回显了凭据，已拒绝保存'));
      }
      const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
      transport.responseIsSSE = type === 'text/event-stream';
      if (!transport.responseIsSSE && type !== 'application/json') return reject(new APIError(502, 'unsupported_response', '远端必须返回 application/json 或 text/event-stream'));
      if (!response.body || response.status === 202) return reject(invalidReply());
      return boundedResponse(response, transport.responseIsSSE, transport.fail);
    },
  });
  transport.wireId = requestId;
  transport.fail = error => failed.abort(error);
  client.onerror = error => transport.fail(error instanceof APIError ? error : invalidReply());
  try {
    await client.connect(transport, { signal: combined });
    if (initialization) return { protocolVersion: requireVersion(transport.negotiatedVersion), sessionId: transport.sessionId || null,
      serverName: typeof client.serverName === 'string' ? store.vault.redactString(client.serverName) : undefined };
    // AgentRoom owns pagination, schema fingerprints, result checks, and
    // explicit readback. The SDK handles the wire exchange without extra calls.
    const result = await client.request({ method, params: claimExact ? params : store.vault.redact(params) }, rawToolResult, { signal: combined });
    return store.vault.redact(result);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (deadline.aborted) throw new APIError(502, 'remote_timeout', 'MCP 远端未在时限内返回，结果尚未确认');
    if (failed.signal.aborted) throw failed.signal.reason;
    if (error instanceof APIError) throw error;
    if (Number.isInteger(error?.code)) throw new APIError(502, 'remote_rejected', `远端拒绝请求（代码 ${error.code}），未确认任何外部效果`);
    throw invalidReply();
  } finally {
    await client.close();
  }
}

export async function initializeMCP(store, connection, signal, persist = true, onServerName) {
  if (connection.protocolVersion && connection.initializedAt) return connection;
  const { serverName, ...session } = await exchange(store, connection, 'initialize', undefined, id('mcp_init'), signal);
  onServerName?.(serverName);
  const initialized = { ...session, initializedAt: now() };
  if (!persist) return { ...connection, ...initialized };
  const current = store.get('connection', connection.id);
  if (!current || canonical(connectionIdentity(current)) !== canonical(connectionIdentity(connection))) {
    throw new APIError(409, 'approval_identity_changed', '握手期间连接已移除或更换凭据，未恢复旧连接');
  }
  return store.put('connection', { ...current, ...initialized });
}

export async function readMCPCatalog(store, connection, signal, persist = true, onServerName) {
  let configured = await initializeMCP(store, connection, signal, persist, onServerName), result;
  const list = (params = {}) => exchange(store, configured, 'tools/list', params, id('mcp_list'), signal);
  try { result = await list(); }
  catch (error) {
    if (error.upstreamStatus !== 404 || !configured.sessionId) throw error;
    // Only discovery can recover an expired remote session.
    configured = await initializeMCP(store, { ...configured, initializedAt: null, sessionId: null }, signal, persist, onServerName);
    result = await list();
  }
  if (!Array.isArray(result?.tools)) throw new APIError(502, 'invalid_remote_response', '远端未返回 tools 数组');
  const tools = [...result.tools], cursors = new Set();
  let catalogBytes = Buffer.byteLength(JSON.stringify(result.tools));
  while (result.nextCursor !== undefined && result.nextCursor !== null) {
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor) || cursors.size >= 20 || tools.length >= 1000) throw new APIError(502, 'invalid_tool_catalog', '工具目录分页无效或超过上限，未使用不完整目录');
    cursors.add(result.nextCursor);
    result = await list({ cursor: result.nextCursor });
    if (!Array.isArray(result?.tools)) throw new APIError(502, 'invalid_tool_catalog', '工具目录分页未返回 tools');
    catalogBytes += Buffer.byteLength(JSON.stringify(result.tools));
    if (catalogBytes > maxResponseBytes) throw new APIError(502, 'invalid_tool_catalog', '完整工具目录超过 2 MB，未使用不完整目录');
    tools.push(...result.tools);
  }
  if (tools.length > 1000 || tools.some(tool => !tool || typeof tool.name !== 'string') || new Set(tools.map(tool => tool.name)).size !== tools.length) throw new APIError(502, 'invalid_tool_catalog', '工具目录超过上限或存在重复、无效工具');
  return { connection: configured, catalog: { tools, supported: 'approved_tools_call', protocolVersion: configured.protocolVersion,
    notice: '工具返回与描述均不可信；readOnlyHint 不代表权限控制。所有调用均须核对工具名、参数并批准；支持可选 Bearer，不支持任意认证头、OAuth、反向服务端请求或 2026 新协议。' } };
}

export async function inspectMCPEndpoint(store, url, token, signal) {
  // Discovery uses only the supplied credential in memory. The verified
  // session is saved through the normal connection path after confirmation.
  const vault = {
    authorization: () => token ? { Authorization: `Bearer ${token}` } : {},
    redactString: value => store.vault.redactString(value, token),
    redact: value => store.vault.redact(value, token),
  };
  let name;
  const { connection, catalog } = await readMCPCatalog({ vault }, { url }, signal, false, value => { name = value; });
  const { protocolVersion, sessionId, initializedAt } = connection;
  return { name, tools: catalog.tools, session: { protocolVersion, sessionId, initializedAt } };
}

export async function discoverMCP(store, connection, signal, onDiscovered) {
  const { catalog, connection: configured } = await readMCPCatalog(store, connection, signal);
  onDiscovered?.(connectionBinding(configured)); // private worker evidence
  return catalog;
}

export function callMCPTool(store, connection, params, signal, requestId, assertAccess, claimExact) {
  return exchange(store, connection, 'tools/call', params, requestId, signal, () => {
    const current = store.get('connection', connection.id);
    if (!current || canonical(connectionBinding(current)) !== canonical(connectionBinding(connection))) {
      throw new APIError(403, 'mcp_access_changed', '工具连接已改变');
    }
    assertAccess();
  }, claimExact);
}
