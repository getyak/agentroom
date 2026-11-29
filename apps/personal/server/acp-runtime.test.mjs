import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeManagedACP } from './acp-runtime.mjs';

const fixture = fileURLToPath(new URL('../../../dev/fixtures/acp-agent.mjs', import.meta.url));

async function workspace(testCase) {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-acpx-'));
  const work = join(directory, 'work');
  await mkdir(work);
  testCase.after(() => rm(directory, { recursive: true, force: true }));
  return { workspace: work, directory, sessionKey: 'owned-session' };
}

const launch = (agentId, mode) => ({ command: process.execPath, args: [fixture, mode], agentId, version: '2.1.0' });

test('ACPX resumes the exact session after disposing of the original runtime', async t => {
  const scope = await workspace(t);
  const input = { ...scope, launch: launch('opencode', 'acpx-persistent') };
  const first = await executeManagedACP({ ...input, prompt: 'first' });
  assert.equal(first.markdown, 'turn 1: first');
  assert.ok(first.conversationReceipt.resumable);
  const second = await executeManagedACP({ ...input, prompt: 'second', previous: first.conversationReceipt });
  assert.equal(second.markdown, 'turn 2: second');
  assert.equal(second.conversationReceipt.agentSessionId, first.conversationReceipt.agentSessionId);
  await assert.rejects(executeManagedACP({ ...input, prompt: 'never dispatch', previous: { ...first.conversationReceipt, agentSessionId: 'wrong-session' } }), { code: 'acp_resume_failed' });
});

test('ACPX uses the host decision for one exact turn across arbitrary Registry ids', async t => {
  const scope = await workspace(t);
  const input = { ...scope, launch: launch('acp_arbitrary_registry_id', 'permissions'), prompt: 'synthetic' };
  const checked = [];
  const result = await executeManagedACP({ ...input, requestPermission: async request => {
    checked.push(request.toolCall.toolCallId);
    return request.options.find(option => option.kind === 'allow_once').optionId;
  } });
  assert.deepEqual(checked, ['write']);
  assert.equal(result.markdown, 'BAD_PERMISSION');
  assert.equal(result.verification.permissionsDenied, 0);

  const denied = await executeManagedACP({ ...input, sessionKey: 'denied-turn' });
  assert.equal(denied.markdown, '权限已拒绝');
  assert.equal(denied.verification.permissionsDenied, 1);
});

test('ambiguous native option ids cannot turn a denial into an approval', async t => {
  const scope = await workspace(t);
  const result = await executeManagedACP({ ...scope, launch: launch('opencode', 'acpx-ambiguous'), prompt: 'fixture',
    requestPermission: () => assert.fail('ambiguous option IDs must not render an approval') });
  assert.equal(result.markdown, '权限已拒绝');
  assert.equal(result.verification.permissionsDenied, 1);
});
