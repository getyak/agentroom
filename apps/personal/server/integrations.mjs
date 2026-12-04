import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { publicAgentInfo } from './agent-info.mjs';
import { advertisesTormieNoteActions, readA2AJSON, selectA2AInterface } from './a2a-transport.mjs';
import { APIError } from './store.mjs';
import { validateGroupAvatar } from './group-avatar.mjs';

// Fixed first-party documented endpoints; adding one performs discovery only.
export const TOOL_PRESETS = Object.freeze([
  { id: 'deepwiki', name: 'DeepWiki', description: '查阅公开代码仓库的文档', type: 'mcp', url: 'https://mcp.deepwiki.com/mcp', account: '公开服务，无需登录', website: 'https://docs.devin.ai/work-with-devin/deepwiki-mcp' },
  { id: 'exa', name: 'Exa 搜索', description: '搜索公开网页与技术资料', type: 'mcp', url: 'https://mcp.exa.ai/mcp', account: '公开入口，无需填写密钥', website: 'https://exa.ai/mcp' },
]);

export function integrationURL(value) {
  let url;
  try { url = new URL(value); } catch { throw new APIError(400, 'invalid_connection_url', '请粘贴服务提供的连接地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new APIError(400, 'invalid_connection_url', '使用不含密码或查询参数的 HTTP(S) 连接地址；访问令牌请单独填写');
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new APIError(400, 'invalid_connection_url', '远程服务需要 HTTPS；本机服务可以使用回环地址');
  }
  return url.href;
}

function cardText(value, limit, token) {
  if (typeof value !== 'string') return '';
  const safe = token ? value.replaceAll(token, '[REDACTED]') : value;
  return safe.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit);
}

function previewSkills(values, token) {
  return (Array.isArray(values) ? values : []).slice(0, 12).flatMap(skill => {
    const name = cardText(skill?.name, 100, token);
    if (!name) return [];
    const description = cardText(skill.description, 400, token);
    return [{ name, ...(description && { description }) }];
  });
}

const paymentExtensions = new Set([
  'https://github.com/google-a2a/a2a-x402/v0.1',
  'https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2',
]);

function declaresPayment(extension) {
  if (paymentExtensions.has(extension?.uri)) return true;
  if (extension?.uri !== 'https://a2a-registry.org/extensions/registry/v1') return false;
  const payment = extension.params?.payment;
  return Boolean(payment && payment.model !== 'free' && (['paid', 'freemium'].includes(payment.model) ||
    (Array.isArray(payment.protocols) && payment.protocols.some(protocol => typeof protocol === 'string' && protocol.trim()))));
}

const objectMap = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const declaredSchemes = card => card?.securitySchemes ?? card?.security_schemes;
const unsupportedCardAuth = () => new APIError(400, 'unsupported_a2a_auth', '该 Agent 要求当前客户端不支持的认证方式。可以连接公开或使用 HTTP Bearer 令牌的接口');

function isBearerScheme(definition) {
  const scheme = definition?.httpAuthSecurityScheme ?? definition?.http_auth_security_scheme;
  const value = scheme?.scheme ?? (definition?.type === 'http' ? definition.scheme : undefined);
  return typeof value === 'string' && value.toLowerCase() === 'bearer';
}

function requiresCardBearer(card, fallbackSchemes) {
  const requirements = card?.securityRequirements ?? card?.security_requirements ?? card?.security;
  if (requirements === undefined) return false;
  if (!Array.isArray(requirements)) throw unsupportedCardAuth();
  if (!requirements.length) return false;

  const schemes = declaredSchemes(card) ?? fallbackSchemes;
  let supportsBearer = false;
  for (const alternative of requirements) {
    if (!objectMap(alternative)) continue;
    const required = Object.hasOwn(alternative, 'schemes') ? alternative.schemes : alternative;
    if (!objectMap(required)) continue;
    const names = Object.keys(required);
    if (!names.length) return false;
    // One request can carry one HTTP Authorization value. The other
    // declared alternatives may require a separate or additional credential.
    if (names.length === 1 && objectMap(schemes) && Object.hasOwn(schemes, names[0]) && isBearerScheme(schemes[names[0]])) {
      supportsBearer = true;
    }
  }
  if (!supportsBearer) throw unsupportedCardAuth();
  return true;
}

function cardBoundary(card, fallbackSchemes) {
  return {
    requiresAuth: requiresCardBearer(card, fallbackSchemes),
    paymentDeclared: ['paid', 'freemium'].includes(card?.metadata?.registryPaymentModel) ||
      (Array.isArray(card?.capabilities?.extensions) && card.capabilities.extensions.some(declaresPayment)),
  };
}

function authRequired() {
  return new APIError(401, 'integration_auth_required', '这个服务需要访问令牌，请填写后重新预览');
}

function discoveryChallenge(status, token) {
  if ([401, 403].includes(status)) {
    return token ? new APIError(401, 'integration_auth_rejected', '服务没有接受这个访问令牌，请核对后重新预览') : authRequired();
  }
  if (status === 402) return new APIError(402, 'integration_payment_required', '此服务的连接信息需要付费才能读取');
}

function cardProfile(card, token) {
  const name = cardText(card?.name, 100, token);
  if (!name) return null;
  const description = cardText(card.description, 800, token);
  const skills = (Array.isArray(card.skills) ? card.skills : []).slice(0, 12).flatMap(skill => {
    const name = cardText(skill?.name, 100, token);
    if (!name) return [];
    const description = cardText(skill.description, 400, token);
    const examples = (Array.isArray(skill.examples) ? skill.examples : []).slice(0, 4)
      .map(value => cardText(value, 240, token)).filter(Boolean);
    return [{ name, description, examples }];
  });
  return { name, description, skills };
}

function assertNoRoutingCredential(token, ...values) {
  if (!token) return;
  for (const value of values) {
    let decoded = value;
    try { decoded = decodeURIComponent(value); } catch { /* Check the raw value below. */ }
    if (value.includes(token) || decoded.includes(token)) {
      throw new APIError(400, 'invalid_connection_url', 'A2A 的地址和租户标识不能包含连接令牌');
    }
  }
}

async function extendedCard(endpoint, a2aTransport, request, token, preview) {
  const tenant = a2aTransport.tenant ? '/' + encodeURIComponent(a2aTransport.tenant) : '';
  let challenge;
  try {
    const response = await request(endpoint.href.replace(/\/+$/, '') + tenant + '/extendedAgentCard', 'application/json');
    if (response.ok) return await readA2AJSON(response, 128_000);
    if (preview) challenge = discoveryChallenge(response.status, token);
    await response.body?.cancel();
  } catch { /* Keep the connection usable from its public card. */ }
  if (challenge) throw challenge;
  return null;
}

async function cardAvatar(value, endpoint, token, request) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return null;
  try {
    const icon = new URL(value, endpoint);
    if (icon.origin !== endpoint.origin) return null;
    const url = integrationURL(icon.href);
    assertNoRoutingCredential(token, url);
    const response = await request(url, 'image/png');
    if (!response.ok || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'image/png' || !response.body) {
      await response.body?.cancel();
      return null;
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 96 * 1024) return null;
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.includes(Buffer.from(token))) return null;
    return validateGroupAvatar({ kind: 'image', dataUrl: 'data:image/png;base64,' + bytes.toString('base64') }).dataUrl;
  } catch { return null; }
}

/** Agent cards are metadata, never identity proof or permission to cross origins. */
export async function inspectAgentCard(value, { token, fetch: fetcher = fetch, timeoutMs = 1800, signal, preview = false, verifyRoute } = {}) {
  const input = new URL(integrationURL(value));
  assertNoRoutingCredential(token, input.href);
  if (/\/(mcp|sse)\/?$/.test(input.pathname)) return null;
  const explicitCard = input.pathname.endsWith('.json');
  const paths = explicitCard ? [input.href] : [
    new URL('/.well-known/agent-card.json', input).href,
    new URL('/.well-known/agent.json', input).href,
  ];
  const request = (url, accept) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetcher(url, { redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { Accept: accept, 'A2A-Version': '1.0', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  };
  let challenge;
  for (const path of paths) {
    let card;
    try {
      const response = await request(path, 'application/json');
      if (!response.ok) {
        if (preview) challenge ??= discoveryChallenge(response.status, token);
        await response.body?.cancel().catch(() => {});
        continue;
      }
      card = await readA2AJSON(response, 128_000);
    } catch { continue; }
    const publicProfile = cardProfile(card, token);
    if (!publicProfile || (typeof card.url !== 'string' && !Array.isArray(card.supportedInterfaces))) {
      if (preview && (explicitCard || Array.isArray(card?.supportedInterfaces) || typeof card?.protocolVersion === 'string')) {
        throw new APIError(400, 'invalid_agent_card', '这个地址返回的 Agent Card 缺少名称或协议地址');
      }
      continue;
    }
    const { url, ...a2aTransport } = selectA2AInterface(card);
    let endpoint;
    try { endpoint = new URL(url, input); }
    catch { throw new APIError(400, 'invalid_connection_url', '服务提供了无效的 A2A 接口地址'); }
    if (endpoint.origin !== input.origin) throw new APIError(400, 'cross_origin_agent_card', '服务提供了另一个网站的地址。请向服务方核对后，直接粘贴那个连接地址');
    assertNoRoutingCredential(token, endpoint.href, a2aTransport.tenant);
    const safeEndpoint = integrationURL(endpoint.href);
    verifyRoute?.(safeEndpoint, a2aTransport);
    const publicBoundary = preview && cardBoundary(card);
    const checkedAt = new Date().toISOString();
    const useExtended = token && a2aTransport.capabilities.extendedAgentCard
      && a2aTransport.protocolBinding === 'HTTP+JSON' && a2aTransport.protocolVersion === '1.0';
    const extended = useExtended ? await extendedCard(endpoint, a2aTransport, request, token, preview) : null;
    const authorizedProfile = cardProfile(extended, token);
    const a2aCard = authorizedProfile || publicProfile;
    if (authorizedProfile && advertisesTormieNoteActions(endpoint, extended)) a2aCard.noteActions = true;
    const extendedExtensions = extended?.capabilities?.extensions;
    if (preview && authorizedProfile && Array.isArray(extendedExtensions) && extendedExtensions.some(item => item?.required === true)) {
      throw new APIError(400, 'unsupported_a2a_extension', '该 Agent 要求当前客户端不支持的 A2A 扩展');
    }
    const extendedBoundary = preview && cardBoundary(extended, declaredSchemes(card));
    const loadAvatar = authorizedProfile ? () => cardAvatar(extended.iconUrl, endpoint, token, request) : null;
    const avatarDataUrl = !preview && loadAvatar ? await loadAvatar() : null;
    return { type: 'a2a', name: a2aCard.name, url: safeEndpoint, a2aTransport, a2aCard, avatarDataUrl,
      ...(preview && { requiresAuth: publicBoundary.requiresAuth || extendedBoundary.requiresAuth,
        paymentDeclared: publicBoundary.paymentDeclared || extendedBoundary.paymentDeclared,
        ...(verifyRoute && loadAvatar && { loadAvatar }) }),
      agentInfo: publicAgentInfo(authorizedProfile && extended.agentInfo || card.agentInfo, { checkedAt }),
      discovery: { kind: 'agent_card', checkedAt, identityVerified: false, extendedUnavailable: Boolean(useExtended && !authorizedProfile) } };
  }
  if (challenge) throw challenge;
  return null;
}

export const previewChanged = () => new APIError(409, 'integration_preview_changed', '连接信息已变化或预览已过期，请重新检查后确认');

export function connectionPreview({ fetch: fetcher, inspectMCP }) {
  const secret = randomBytes(32);
  const sign = (...values) => createHmac('sha256', secret).update(JSON.stringify(values)).digest('base64url');
  const matches = (left, right) => timingSafeEqual(Buffer.from(left), Buffer.from(right));
  const routing = (url, transport) => transport ? [url, transport.protocolBinding, transport.protocolVersion, transport.tenant] : [url];
  const binding = info => [info.requiresAuth, info.paymentDeclared, info.session?.protocolVersion ?? null];
  const input = (url, token) => {
    const normalized = integrationURL(url);
    if (normalized.length > 2048) throw new APIError(400, 'invalid_connection_url', '连接地址过长');
    assertNoRoutingCredential(token, normalized);
    return normalized;
  };
  const discover = async (url, token, type, verifyRoute) => {
    const signal = AbortSignal.timeout(12_000);
    if (type !== 'mcp') {
      const card = await inspectAgentCard(url, { token, fetch: fetcher, signal, preview: true, verifyRoute });
      if (card) return { ...card, skills: previewSkills(card.a2aCard.skills, token) };
      if (type === 'a2a') throw previewChanged();
      if (new URL(url).pathname.endsWith('.json')) {
        throw new APIError(400, 'agent_card_unavailable', '无法读取这个 Agent Card，请核对地址或访问令牌');
      }
    }
    let inspected;
    try { inspected = await inspectMCP(url, token, signal); }
    catch (error) {
      if (signal.aborted) throw new APIError(502, 'remote_timeout', '服务未在时限内返回连接信息，请稍后重新预览');
      throw discoveryChallenge(error.upstreamStatus, token) ?? error;
    }
    const host = new URL(url).hostname;
    return { type: 'mcp', url, name: cardText(inspected.name, 100, token) || (host === 'localhost' ? '本机工具' : `${host} 的工具`).slice(0, 100),
      skills: previewSkills(inspected.tools, token), requiresAuth: Boolean(token), paymentDeclared: false, session: inspected.session };
  };
  return {
    async inspect(value, token) {
      const url = input(value, token), info = await discover(url, token);
      const expires = Date.now() + 5 * 60_000;
      const scope = [info.type, expires, url, token];
      const previewKey = [info.type, expires, sign('input', ...scope), sign('routing', ...scope, routing(info.url, info.a2aTransport)),
        sign('binding', ...scope, binding(info))].join('.');
      return { info, previewKey };
    },
    async verify(value, token, key) {
      const url = input(value, token);
      const parts = typeof key === 'string' && /^(a2a|mcp)\.(\d{13})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(key);
      if (!parts) throw previewChanged();
      const [, type, expiry, inputProof, routingProof, bindingProof] = parts;
      const expires = Number(expiry), scope = [type, expires, url, token];
      if (expires <= Date.now() || !matches(inputProof, sign('input', ...scope))) throw previewChanged();
      const verifyRoute = (resolved, transport) => {
        if (!matches(routingProof, sign('routing', ...scope, routing(resolved, transport)))) throw previewChanged();
      };
      if (type === 'mcp') verifyRoute(url);
      const info = await discover(url, token, type, verifyRoute);
      if (!matches(bindingProof, sign('binding', ...scope, binding(info)))) throw previewChanged();
      if (!token && info.requiresAuth) throw authRequired();
      if (info.loadAvatar) info.avatarDataUrl = await info.loadAvatar();
      return { url, info };
    },
  };
}

export function presetConnection(id, presets = TOOL_PRESETS) {
  const item = presets.find(preset => preset.id === id);
  if (!item) throw new APIError(400, 'unknown_integration', '这个连接入口不可用，请刷新列表');
  return { name: item.name, type: item.type, url: integrationURL(item.url), presetId: item.id };
}
