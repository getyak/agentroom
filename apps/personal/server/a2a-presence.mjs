import { readA2AJSON, selectA2AInterface } from './a2a-transport.mjs';
import { integrationURL } from './integrations.mjs';

export const presenceIntervalMs = 30_000;

export async function probeA2APresence(connection, { token, fetch: request = fetch, signal } = {}) {
  if (!connection.agentCardURL) return undefined;
  let endpoint, discovery;
  try {
    endpoint = new URL(integrationURL(connection.url));
    discovery = new URL(integrationURL(connection.agentCardURL));
  } catch { return undefined; }
  if (discovery.origin !== endpoint.origin) return undefined;
  const transport = connection.a2aTransport;
  const urls = discovery.pathname.endsWith('.json') ? [discovery]
    : ['/.well-known/agent-card.json', '/.well-known/agent.json'].map(path => new URL(path, discovery));
  try {
    if (token && urls.some(url => url.href.includes(token) || decodeURIComponent(url.href).includes(token))) return undefined;
  } catch { return undefined; }

  for (const url of urls) {
    const deadline = AbortSignal.timeout(2500);
    let response;
    try {
      response = await request(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { Accept: 'application/json', 'A2A-Version': '1.0', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    } catch { return signal?.aborted ? undefined : 'offline'; }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 404 && urls.length > 1) continue;
      return response.status >= 500 ? 'offline' : undefined;
    }
    try {
      const card = await readA2AJSON(response, 128_000);
      if (typeof card?.name !== 'string' || !card.name.trim()) return undefined;
      const binding = selectA2AInterface(card);
      return new URL(binding.url, discovery).href === endpoint.href &&
        (!transport || (binding.protocolBinding === transport.protocolBinding && binding.protocolVersion === transport.protocolVersion &&
          (binding.tenant || '') === (transport.tenant || ''))) ? 'online' : undefined;
    } catch { return deadline.aborted && !signal?.aborted ? 'offline' : undefined; }
  }
  return undefined;
}

const identity = connection => JSON.stringify([connection.url, connection.agentCardURL, connection.credentialRef, connection.a2aTransport]);

export class A2APresence {
  constructor({ connections, probe }) {
    this.connections = connections;
    this.probe = probe;
    this.records = new Map();
    this.abort = new AbortController();
  }

  state(connection) {
    const record = this.records.get(connection?.id);
    return record && record.identity === identity(connection) ? record.state : undefined;
  }

  check(notify = () => {}) {
    if (!this.abort.signal.aborted) this.pending ??= this.sample(notify).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  async sample(notify) {
    const connections = this.connections();
    const ids = new Set(connections.map(connection => connection.id));
    for (const id of this.records.keys()) if (!ids.has(id)) this.records.delete(id);
    let changed = false;
    for (let offset = 0; offset < connections.length && !this.abort.signal.aborted; offset += 6) {
      const results = await Promise.all(connections.slice(offset, offset + 6).map(async connection => ({
        connection, outcome: await this.probe(connection, this.abort.signal).catch(() => undefined),
      })));
      if (this.abort.signal.aborted) return;
      const current = new Map(this.connections().map(connection => [connection.id, identity(connection)]));
      for (const { connection, outcome } of results) {
        const key = identity(connection);
        if (current.get(connection.id) !== key) continue;
        const before = this.state(connection);
        const record = this.records.get(connection.id);
        const failures = outcome === 'offline' ? (record?.identity === key ? record.failures : 0) + 1 : 0;
        const state = outcome === 'offline' && failures < 2 ? before : outcome;
        this.records.set(connection.id, { identity: key, failures, state });
        if (state !== before) changed = true;
      }
    }
    if (changed && !this.abort.signal.aborted) notify({ kind: 'a2a_presence' });
  }

  start(notify, interval = presenceIntervalMs) {
    if (interval === 0) return;
    this.timer = setInterval(() => { void this.check(notify); }, interval);
    this.timer.unref();
    void this.check(notify);
  }

  async close() {
    clearInterval(this.timer);
    this.abort.abort();
    await this.pending;
  }
}
