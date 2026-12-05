import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readlink, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APIError, PersonalStore } from './store.mjs';
import { createPlayExecutor, guestCodexSession } from './play-executor.mjs';
import { spawn } from 'node:child_process';

test('guest execution supplies exactly one room read tool and closes its authority after completion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'play-executor-')); const store = new PersonalStore(dir);
  await mkdir(join(dir, '.codex')); await writeFile(join(dir, '.codex/auth.json'), JSON.stringify({ OPENAI_API_KEY: 'synthetic-local-only' }), { mode: 0o600 });
  let accepted, calls = 0, permitted = true;
  const executor = createPlayExecutor(store, { deps: { home: dir, env: { PATH: process.env.PATH } }, authorize: () => { assert.ok(permitted); }, execute: async input => {
    accepted = input; calls++;
    assert.deepEqual(input.toolSession.toolNames, ['room_read']);
    assert.equal(input.isolateUserContext, true);
    const headers = { authorization: `Bearer ${input.toolSession.token}`, 'content-type': 'application/json' };
    const good = await fetch(input.toolSession.endpoint, { method: 'POST', headers, body: JSON.stringify({ name: 'room_read', arguments: {}, callId: 'read-accepted' }) });
    assert.equal(good.status, 200); assert.ok(JSON.stringify(await good.json()).includes('PUBLIC_BRIEF'));
    const forbidden = await fetch(input.toolSession.endpoint, { method: 'POST', headers, body: JSON.stringify({ name: 'shell', arguments: {}, callId: 'forbidden' }) });
    assert.equal(forbidden.status, 403);
    return { markdown: '一份共同草稿' };
  } });
  t.after(async () => { await executor.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  store.put('memory', { id: 'private', text: 'PRIVATE_MEMORY' });
  const result = await executor.execute({ title: '项目', brief: 'PUBLIC_BRIEF', persona: 'AI分身', messages: [], board: {} }, new AbortController().signal, { id: 'pj_test', roomId: 'pr_test', backend: 'codex', executionSnapshot: { model: 'accepted-model' } });
  assert.equal(result.markdown, '一份共同草稿'); assert.equal(calls, 1);
  assert.equal(accepted.executionSnapshot.model, 'accepted-model'); assert.ok(!accepted.prompt.includes('PRIVATE_MEMORY'));
  assert.ok(!accepted.prompt.includes(accepted.toolSession.token));
  assert.equal((await fetch(accepted.toolSession.endpoint, { headers: { authorization: `Bearer ${accepted.toolSession.token}` } })).status, 401);
});

test('approved workspace tool rechecks permission and closes on abort before a detached process exits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'play-workspace-'));
  const store = new PersonalStore(dir);
  const controller = new AbortController();
  const file = { path: 'docs/brief.md', revision: 1 };
  const { promise: started, resolve: reading } = Promise.withResolvers();
  const { promise: paused, resolve: release } = Promise.withResolvers();
  let permitted = true, reads = 0;
  const executor = createPlayExecutor(store, {
    authorize: () => { if (!permitted) throw new APIError(403, 'approval_required', 'Grant is no longer active'); },
    readWorkspaceFile: async (_job, args) => {
      assert.deepEqual(args, file);
      if (++reads === 2) { reading(); await paused; }
      return { ...file, text: 'exact-approved-text' };
    },
    execute: async ({ toolSession }) => {
      assert.deepEqual(toolSession.toolNames, ['room_read', 'workspace_read']);
      const headers = { authorization: `Bearer ${toolSession.token}`, 'content-type': 'application/json' };
      const read = () => fetch(toolSession.endpoint, { method: 'POST', headers,
        body: JSON.stringify({ name: 'workspace_read', arguments: file, callId: 'read-brief' }) });
      const initial = await read();
      assert.equal(initial.status, 200);
      assert.deepEqual((await initial.json()).result, { ...file, text: 'exact-approved-text' });
      permitted = false;
      assert.equal((await read()).status, 403);
      permitted = true;
      const inFlight = read();
      await started;
      controller.abort();
      try { assert.equal((await read()).status, 401); }
      finally { release(); }
      assert.equal((await inFlight).status, 401);
      return { markdown: 'process exited' };
    },
  });
  t.after(async () => { await executor.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  await executor.execute({ workspaceFiles: [file] }, controller.signal, { id: 'pj_workspace', roomId: 'pr_workspace', backend: 'unsupported' });
  assert.equal(reads, 2);
});

test('isolated auth keeps one private owner file, rejects conflicting sources, and sweeps a killed session without following its link', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'play-auth-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source'), root = join(dir, 'workspace'), room = join(root, 'play-work/pr_fixture');
  await mkdir(source); await mkdir(room, { recursive: true });
  const auth = join(source, 'auth.json'), original = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'SYNTHETIC_OWNER_AUTH' });
  await writeFile(auth, original, { mode: 0o600 });
  const deps = { env: { PATH: process.env.PATH, CODEX_HOME: source, PRIVATE_CONTEXT: 'private', CODEX_LOG_DIR: 'private-path' } };
  await assert.rejects(guestCodexSession(room, { env: { ...deps.env, CODEX_API_KEY: 'OTHER_ACCOUNT' } }), /其他账号/);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import{guestCodexSession}from ${JSON.stringify(new URL('./play-executor.mjs', import.meta.url).href)}; const s=await guestCodexSession(${JSON.stringify(room)},${JSON.stringify(deps)});console.log(s.deps.env.CODEX_HOME);setInterval(()=>{},1000);`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let home = ''; await new Promise((resolve, reject) => { child.stdout.once('data', bytes => { home = bytes.toString().trim(); resolve(); }); child.once('error', reject); });
  child.kill('SIGKILL'); await new Promise(resolve => child.once('close', resolve));
  assert.ok((await lstat(join(home, 'auth.json'))).isSymbolicLink()); assert.equal(await readlink(join(home, 'auth.json')), auth);
  assert.equal(await readFile(auth, 'utf8'), original);
  const store = new PersonalStore(root), executor = createPlayExecutor(store); await executor.execute({}, new AbortController().signal, { backend: 'unsupported', roomId: 'pr_unused' }).catch(() => {});
  await executor.close(); store.close(); await assert.rejects(lstat(home), { code: 'ENOENT' }); assert.equal(await readFile(auth, 'utf8'), original);
  const session = await guestCodexSession(room, deps); assert.equal(session.deps.env.PRIVATE_CONTEXT, undefined); assert.equal(session.deps.env.CODEX_LOG_DIR, undefined); await session.close();
  await writeFile(auth, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'SYNTHETIC_OWNER_AUTH', tokens: { access_token: 'a', id_token: 'i', account_id: 'c' } }));
  await assert.rejects(guestCodexSession(room, deps), /认证存储/);
});

test('a Friends group execution stages a generated text attachment within the active tool grant', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'play-group-file-'));
  const store = new PersonalStore(dir);
  let attachmentScope = true;
  const executor = createPlayExecutor(store, {
    groupReplyFiles: true,
    authorize() {
      if (!attachmentScope) throw new APIError(403, 'group_access_denied', 'The group grant changed');
    },
    async execute({ toolSession }) {
      assert.deepEqual(toolSession.toolNames, ['room_read', 'group_reply_file']);
      const send = (name, text, callId) => fetch(toolSession.endpoint, {
        method: 'POST', headers: { authorization: 'Bearer ' + toolSession.token, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'group_reply_file', arguments: { name, text }, callId }),
      });
      assert.equal((await send('../private.txt', 'Do not stage paths', 'bad-path')).status, 400);
      for (let attempt = 0; attempt < 2; attempt++) {
        const staged = await send('Workshop notes.md', '# Summary\nCollect the agreed examples.', 'generated-text');
        assert.equal(staged.status, 200);
        assert.deepEqual((await staged.json()).result, { staged: true, name: 'Workshop notes.md' });
      }
      attachmentScope = false;
      assert.equal((await send('No longer allowed.txt', 'This is outside the grant.', 'revoked')).status, 403);
      return { markdown: 'Here are the workshop notes.' };
    },
  });
  t.after(async () => { await executor.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const result = await executor.execute({ acceptsReplyFiles: true }, new AbortController().signal,
    { id: 'job_file', roomId: 'pr_file', backend: 'fixture' });
  assert.deepEqual(result, { markdown: 'Here are the workshop notes.',
    replyFiles: [{ name: 'Workshop notes.md', text: '# Summary\nCollect the agreed examples.' }] });
});
