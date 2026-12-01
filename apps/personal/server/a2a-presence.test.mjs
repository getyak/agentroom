import assert from 'node:assert/strict';
import test from 'node:test';
import { A2APresence, probeA2APresence } from './a2a-presence.mjs';
import { contactPresenceBadge } from '../src/contact-presence.ts';

const connection = { id: 'a2a', type: 'a2a', url: 'http://127.0.0.1:18100/a2a', agentCardURL: 'http://127.0.0.1:18100/a2a',
  credentialRef: 'ref', a2aTransport: { protocolVersion: '1.0', protocolBinding: 'HTTP+JSON', capabilities: { extendedAgentCard: true } } };

test('a2a presence stays blank initially, tolerates one failed check, and recovers after the next success', async () => {
  let outcome = 'online';
  const changes = [];
  const monitor = new A2APresence({ connections: () => [connection], probe: async () => outcome });
  assert.equal(monitor.state(connection), undefined);
  const tick = () => monitor.check(() => changes.push(monitor.state(connection)));
  await tick();
  outcome = 'offline';
  await tick();
  assert.equal(monitor.state(connection), 'online');
  await tick();
  assert.equal(monitor.state(connection), 'offline');
  outcome = 'online';
  await tick();
  outcome = undefined;
  await tick();
  assert.equal(monitor.state(connection), undefined);
  assert.deepEqual(changes, ['online', 'offline', 'online', undefined]);
  await monitor.close();
});

test('a late result for replaced credentials cannot make a different connection look online', async () => {
  let current = connection, deliver;
  const monitor = new A2APresence({ connections: () => [current], probe: () => new Promise(resolve => { deliver = resolve; }) });
  const pending = monitor.check();
  current = { ...current, credentialRef: 'replaced' };
  deliver('online');
  await pending;
  assert.equal(monitor.state(current), undefined);
  await monitor.close();
});

test('the A2A probe uses a single bounded discovery-card request and skips images and other origins', async () => {
  let requests = [];
  const fetch = async (url, options) => {
    requests.push([String(url), options]);
    return Response.json({ name: 'Fixture', iconUrl: 'https://image.example/never-request.png',
      supportedInterfaces: [{ url: connection.url, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }] });
  };
  assert.equal(await probeA2APresence(connection, { token: 'fixture-token', fetch }), 'online');
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], 'http://127.0.0.1:18100/.well-known/agent-card.json');
  assert.equal(requests[0][1].headers.Authorization, 'Bearer fixture-token');
  assert.equal(requests[0][1].redirect, 'error');
  requests = [];
  assert.equal(await probeA2APresence({ ...connection, agentCardURL: 'https://other.example/card.json' }, { token: 'fixture-token', fetch }), undefined);
  assert.deepEqual(requests, []);
});

test('permission and unrecognized cards hide presence while transport failures are measurable', async () => {
  const check = fetch => probeA2APresence(connection, { token: 'fixture-token', fetch });
  assert.equal(await check(async () => new Response(null, { status: 401 })), undefined);
  assert.equal(await check(async () => Response.json({ unmatched: true })), undefined);
  assert.equal(await check(async () => { throw new Error('unreachable'); }), 'offline');
});

test('people and agents show only evidenced presence', () => {
  for (const state of ['unknown', 'reconnecting', 'attention', 'hidden', undefined]) assert.equal(contactPresenceBadge(state), undefined);
  assert.deepEqual(contactPresenceBadge('online'), { state: 'online', label: '在线' });
  assert.deepEqual(contactPresenceBadge('offline'), { state: 'offline', label: '离线' });
});

test('relative interfaces in a discovered card use the registration document base', async () => {
  const saved = { ...connection, url: 'http://127.0.0.1:18100/directory/api/a2a', agentCardURL: 'http://127.0.0.1:18100/directory/card.json' };
  const result = await probeA2APresence(saved, { fetch: async () => Response.json({ name: 'Relative',
    supportedInterfaces: [{ url: 'api/a2a', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }] }) });
  assert.equal(result, 'online');
});
