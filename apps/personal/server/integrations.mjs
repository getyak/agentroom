import { publicAgentInfo } from './agent-info.mjs';
import { readA2AJSON, selectA2AInterface } from './a2a-transport.mjs';
import { APIError } from './store.mjs';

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

function safeName(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) : '';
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

/** Agent cards are metadata, never identity proof or permission to cross origins. */
export async function inspectAgentCard(value, { token, fetch: fetcher = fetch, timeoutMs = 1800 } = {}) {
  const input = new URL(integrationURL(value));
  assertNoRoutingCredential(token, input.href);
  if (/\/(mcp|sse)\/?$/.test(input.pathname)) return null;
  const paths = input.pathname.endsWith('.json') ? [input.href] : [
    new URL('/.well-known/agent-card.json', input).href,
    new URL('/.well-known/agent.json', input).href,
  ];
  for (const path of paths) {
    let card;
    try {
      const response = await fetcher(path, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { Accept: 'application/json', 'A2A-Version': '1.0', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      card = await readA2AJSON(response, 128_000);
    } catch { continue; } // Absence or a bounded read failure can still be a valid MCP endpoint.
    if (!card || typeof card !== 'object' || !safeName(card.name) ||
        (typeof card.url !== 'string' && !Array.isArray(card.supportedInterfaces))) continue;
    const { url, ...a2aTransport } = selectA2AInterface(card);
    let endpoint;
    try { endpoint = new URL(url, input); }
    catch { throw new APIError(400, 'invalid_connection_url', '服务提供了无效的 A2A 接口地址'); }
    if (endpoint.origin !== input.origin) throw new APIError(400, 'cross_origin_agent_card', '服务提供了另一个网站的地址。请向服务方核对后，直接粘贴那个连接地址');
    assertNoRoutingCredential(token, endpoint.href, a2aTransport.tenant);
    const checkedAt = new Date().toISOString();
    return { type: 'a2a', name: safeName(card.name), url: integrationURL(endpoint.href), a2aTransport,
      agentInfo: publicAgentInfo(card.agentInfo, { checkedAt }),
      discovery: { kind: 'agent_card', checkedAt, identityVerified: false } };
  }
  return null;
}

export function presetConnection(id, presets = TOOL_PRESETS) {
  const item = presets.find(preset => preset.id === id);
  if (!item) throw new APIError(400, 'unknown_integration', '这个连接入口不可用，请刷新列表');
  return { name: item.name, type: item.type, url: integrationURL(item.url), presetId: item.id };
}
