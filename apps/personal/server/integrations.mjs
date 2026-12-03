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

async function extendedCard(endpoint, a2aTransport, request) {
  const tenant = a2aTransport.tenant ? '/' + encodeURIComponent(a2aTransport.tenant) : '';
  try {
    const response = await request(endpoint.href.replace(/\/+$/, '') + tenant + '/extendedAgentCard', 'application/json');
    if (response.ok) return await readA2AJSON(response, 128_000);
    await response.body?.cancel();
  } catch { /* Keep the connection usable from its public card. */ }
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
export async function inspectAgentCard(value, { token, fetch: fetcher = fetch, timeoutMs = 1800 } = {}) {
  const input = new URL(integrationURL(value));
  assertNoRoutingCredential(token, input.href);
  if (/\/(mcp|sse)\/?$/.test(input.pathname)) return null;
  const paths = input.pathname.endsWith('.json') ? [input.href] : [
    new URL('/.well-known/agent-card.json', input).href,
    new URL('/.well-known/agent.json', input).href,
  ];
  const request = (url, accept) => fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: accept, 'A2A-Version': '1.0', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  for (const path of paths) {
    let card;
    try {
      const response = await request(path, 'application/json');
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      card = await readA2AJSON(response, 128_000);
    } catch { continue; } // Absence or a bounded read failure can still be a valid MCP endpoint.
    const publicProfile = cardProfile(card, token);
    if (!publicProfile || (typeof card.url !== 'string' && !Array.isArray(card.supportedInterfaces))) continue;
    const { url, ...a2aTransport } = selectA2AInterface(card);
    let endpoint;
    try { endpoint = new URL(url, input); }
    catch { throw new APIError(400, 'invalid_connection_url', '服务提供了无效的 A2A 接口地址'); }
    if (endpoint.origin !== input.origin) throw new APIError(400, 'cross_origin_agent_card', '服务提供了另一个网站的地址。请向服务方核对后，直接粘贴那个连接地址');
    assertNoRoutingCredential(token, endpoint.href, a2aTransport.tenant);
    const checkedAt = new Date().toISOString();
    const safeEndpoint = integrationURL(endpoint.href);
    const useExtended = token && a2aTransport.capabilities.extendedAgentCard
      && a2aTransport.protocolBinding === 'HTTP+JSON' && a2aTransport.protocolVersion === '1.0';
    const extended = useExtended ? await extendedCard(endpoint, a2aTransport, request) : null;
    const authorizedProfile = cardProfile(extended, token);
    const a2aCard = authorizedProfile || publicProfile;
    if (authorizedProfile && advertisesTormieNoteActions(endpoint, extended)) a2aCard.noteActions = true;
    const avatarDataUrl = authorizedProfile ? await cardAvatar(extended.iconUrl, endpoint, token, request) : null;
    return { type: 'a2a', name: a2aCard.name, url: safeEndpoint, a2aTransport, a2aCard, avatarDataUrl,
      agentInfo: publicAgentInfo(authorizedProfile && extended.agentInfo || card.agentInfo, { checkedAt }),
      discovery: { kind: 'agent_card', checkedAt, identityVerified: false, extendedUnavailable: Boolean(useExtended && !authorizedProfile) } };
  }
  return null;
}

export function presetConnection(id, presets = TOOL_PRESETS) {
  const item = presets.find(preset => preset.id === id);
  if (!item) throw new APIError(400, 'unknown_integration', '这个连接入口不可用，请刷新列表');
  return { name: item.name, type: item.type, url: integrationURL(item.url), presetId: item.id };
}
