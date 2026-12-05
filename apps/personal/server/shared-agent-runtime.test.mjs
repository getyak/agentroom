import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createPersonalServer } from './index.mjs';

test('source worker uses chat tools in its shared conversation without local reply files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-agent-runtime-'));
  const calls = [];
  const app = await createPersonalServer({
    dataDir: root, port: 0, nodePollMs: 0, autoGroupNetwork: false,
    sharingAddresses: () => ['127.0.0.1'], sharingPort: 0,
    discoverLocalAgents: async () => ({ agents: [{ id: 'pi', name: 'Pi', installed: true, auth: { status: 'configured' }, execution: { supported: true } }] }),
    executeLocalAgent: async input => {
      const session = input.toolSession;
      let catalog = [];
      const results = {};
      if (session) {
        const headers = { Authorization: 'Bearer ' + session.token, 'Content-Type': 'application/json' };
        const listing = await fetch(session.endpoint, { headers });
        catalog = (await listing.json()).tools.map(tool => tool.name).sort();
        const tool = async (name, args, callId) => {
          const response = await fetch(session.endpoint, {
            method: 'POST', headers, body: JSON.stringify({ name, arguments: args, callId }),
          });
          return { status: response.status, body: await response.json() };
        };
        if (input.assertDeviceAccess) {
          results.read = await tool('read_messages', {}, 'read-current');
          results.other = await tool('read_messages', { roomId: privateThread }, 'read-private');
          results.contacts = await tool('list_contacts', {}, 'contacts');
          results.file = await tool('reply_with_files', { files: [{ name: 'test.md', text: '# Test' }] }, 'local-reply-file');
        }
      }
      calls.push({ catalog, results, shared: Boolean(input.assertDeviceAccess), deviceAccess: input.deviceAccess });
      return { markdown: 'reply from source' };
    },
  });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  await app.listen();
  const api = async (path, input) => {
    const response = await fetch('http://127.0.0.1:' + app.address().port + '/api' + path, input === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.ok(response.ok, path + ' ' + response.status);
    return response.json();
  };
  await api('/contacts');
  const contact = await api('/contacts', { kind: 'agent', name: 'Pi Test', handle: 'pitest', binding: { type: 'local', localAgentId: 'pi' }, clientId: 'shared-agent-contact' });
  await api('/contacts', { kind: 'human', name: 'Private Contact', handle: 'privatecontact', clientId: 'private-contact' });
  const direct = await api('/chats', { kind: 'direct', memberIds: [contact.id], clientId: 'local-chat' });
  const privateThread = direct.id;
  await api('/threads/' + direct.id + '/messages', { text: 'Private direct message', clientId: 'local-message' });
  await waitFor(() => calls.length === 1);
  const configured = await api('/sharing', { enabled: true, host: '127.0.0.1', name: 'Source', contactIds: [contact.id] });
  const invite = await api('/sharing/invite', { recipientAddress: '127.0.0.1', contactIds: [contact.id] });
  const posted = await fetch(configured.url + '/agents/' + contact.id, {
    method: 'POST', headers: { Authorization: 'Bearer ' + invite.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'rpc', method: 'message/send', params: {
      message: { role: 'user', kind: 'message', messageId: 'test-shared-request', parts: [{ kind: 'text', text: 'Shared request' }] },
    } }),
  });
  assert.equal(posted.status, 200);
  const task = app.store.list('shared_task')[0];
  await waitFor(() => calls.length === 2 || app.store.require('thread', task.threadId).runs[0].status === 'blocked');
  assert.ok(calls[0].catalog.includes('reply_with_files'));
  assert.deepEqual(calls[1]?.catalog, calls[0].catalog.filter(name => name !== 'reply_with_files'));
  assert.ok(calls[1].catalog.includes('mcp_search'));
  assert.equal(calls[1].deviceAccess, undefined);
  assert.equal(calls[1].results.read.status, 200);
  assert.equal(calls[1].results.other.status, 403);
  assert.equal(calls[1].results.file.status, 403);
  assert.equal(calls[1].results.contacts.body.result.contacts.some(entry => entry.handle === 'privatecontact'), false);
  await waitFor(() => app.store.require('thread', task.threadId).runs[0].status === 'completed');
});

async function waitFor(condition) {
  const limit = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < limit, 'The source worker did not settle');
    await delay(20);
  }
}
