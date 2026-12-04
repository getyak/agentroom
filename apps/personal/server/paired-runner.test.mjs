import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { PairedRunnerService } from './paired-runner-service.mjs';
import { createPairedRunnerClient, pairedRunnerPlatform, runPairedRunner } from './paired-runner-worker.mjs';
import { pairedRunnerArchive } from './paired-runner-distribution.mjs';
import { openFriendsService } from './friends-service.mjs';
import { PersonalStore, digest } from './store.mjs';

const owner = { code: 'AR-0000-0000-0001' };
const other = { code: 'AR-0000-0000-0002' };
const clientId = () => randomUUID();
const claimKey = () => randomBytes(32).toString('base64url');
const rejected = (status, callback) => assert.throws(callback, error => error?.status === status);
const setup = t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = Date.now();
  let service = new PairedRunnerService(db, () => time);
  const web = (action, data = {}, session = owner) => service.act({ action, ...data }, { session });
  const cli = (action, data, token) => service.act({ action, ...data }, { authorization: token && 'Runner ' + token });
  const pair = (code = web('start-pair').code, platform = 'linux') => cli('pair', { code, name: 'Workshop', harness: 'codex', platform });
  return { db, web, cli, pair, advance: ms => { time += ms; }, restart: () => { service = new PairedRunnerService(db, () => time); } };
};

test('pairing is verified-account owned, expiring, role-bound, and single use', t => {
  const { web, cli, pair, advance } = setup(t);
  rejected(401, () => web('start-pair', {}, {}));
  const { code } = web('start-pair');
  const { runner, token } = pair(code);
  assert.equal(runner.platform, 'linux');
  assert.equal(token.length, 43);
  assert.equal('token' in web('state').runners[0], false);
  assert.deepEqual(web('state', {}, other).runners, []);
  rejected(404, () => web('chat', { runnerId: runner.id }, other));
  rejected(403, () => cli('state', {}, token));
  rejected(401, () => cli('poll', {}, claimKey()));
  rejected(404, () => pair(code));
  const expired = web('start-pair').code;
  advance(10 * 60_000);
  rejected(404, () => pair(expired));
});

test('targeted pairing survives restart and accepts only the selected runtime and harness', t => {
  const { web, cli, pair, restart } = setup(t);
  assert.throws(() => web('start-pair', { platform: 'wsl2' }), { status: 400 });
  assert.throws(() => web('start-pair', { platform: 'win32', harness: 'pi' }), { status: 400 });
  const { code } = web('start-pair', { platform: 'wsl2', harness: 'pi' });
  restart();
  assert.throws(() => cli('pair', { code, name: 'Windows', platform: 'linux', harness: 'pi' }),
    { status: 409, code: 'runner_pair_target_mismatch' });
  assert.throws(() => pair(code, 'wsl2'), { status: 409, code: 'runner_pair_target_mismatch' });
  assert.deepEqual(web('state').runners, []);
  const { runner } = cli('pair', { code, name: 'Windows', platform: 'wsl2', harness: 'pi' });
  assert.equal(runner.platform, 'wsl2');
  assert.equal(runner.harness, 'pi');
  assert.equal(runner.status, 'waiting');
  rejected(404, () => cli('pair', { code, name: 'Windows', platform: 'wsl2', harness: 'pi' }));
});

test('an older server can still issue legacy codes but cannot consume a scoped code', t => {
  const { db, web, pair } = setup(t);
  const { code } = web('start-pair', { platform: 'wsl2', harness: 'codex' });
  const legacyLookup = db.prepare('SELECT owner FROM runner_pair_codes WHERE code_hash=? AND expires_at>?');
  assert.equal(legacyLookup.get(digest(code), Date.now()), undefined);

  // The previous release uses a positional INSERT into the three-column table.
  const legacyCode = randomBytes(12).toString('base64url');
  db.prepare('DELETE FROM runner_pair_codes WHERE owner=?').run(owner.code);
  db.prepare('INSERT INTO runner_pair_codes VALUES (?,?,?)').run(digest(legacyCode), owner.code, Date.now() + 60_000);
  assert.equal(legacyLookup.get(digest(legacyCode), Date.now()).owner, owner.code);
  rejected(404, () => pair(code, 'wsl2'));
  assert.equal(pair(legacyCode).runner.platform, 'linux');
});

test('stale browser account pins cannot replace a pairing code or operate the active account’s runners', t => {
  const { pair, web, cli } = setup(t);
  const active = web('start-pair', { actorCode: other.code }, other);
  const rejectStale = (action, fields = {}) => assert.throws(
    () => web(action, { ...fields, actorCode: owner.code }, other), { status: 409, code: 'friend_login_changed' },
  );
  rejectStale('start-pair');
  const { runner, token } = pair(active.code);
  cli('poll', {}, token);
  const runnerId = runner.id;
  const send = { runnerId, clientId: clientId(), text: 'Current account only' };
  rejectStale('state');
  rejectStale('chat', { runnerId });
  rejectStale('send', send);
  const { jobId } = web('send', { ...send, actorCode: other.code }, other);
  rejectStale('cancel', { runnerId, jobId });
  rejectStale('revoke', { runnerId });
  assert.equal(cli('poll', {}, token).job.id, jobId);
  assert.equal(web('chat', { runnerId }, other).turns.length, 1);
  rejected(400, () => cli('poll', { actorCode: other.code }, token));
});

test('registration and diagnostic probes do not make an unstarted WSL2 runner available', t => {
  const { pair, web, cli, advance } = setup(t);
  const { runner, token } = pair(undefined, 'wsl2');
  assert.equal(runner.platform, 'wsl2');
  assert.equal(runner.status, 'waiting');
  assert.equal(runner.lastSeenAt, null);
  assert.equal(runner.online, false);
  const send = { runnerId: runner.id, clientId: clientId(), text: 'Hello' };
  cli('probe', {}, token);
  rejected(409, () => web('send', send));
  cli('poll', {}, token);
  assert.equal(web('state').runners[0].ready, true);
  advance(25_001);
  assert.equal(web('state').runners[0].status, 'offline');
  cli('report', { status: 'configuration_changed' }, token);
  assert.equal(web('state').runners[0].status, 'configuration_changed');
  assert.equal(web('state').runners[0].online, false);
  rejected(409, () => web('send', send));
});

test('owner cancels a claimed run and waits for the worker to confirm stop', async t => {
  const { pair, web, cli } = setup(t);
  const { runner, token } = pair();
  cli('poll', {}, token);
  const send = { runnerId: runner.id, clientId: clientId(), text: 'Run this' };
  const { jobId } = web('send', send);
  const shutdown = new AbortController();
  const started = Promise.withResolvers();
  t.after(() => shutdown.abort());
  const running = runPairedRunner({ client: { async act(action, fields = {}) {
    const result = cli(action, fields, token);
    if (action === 'finish') shutdown.abort();
    return result;
  } }, signal: shutdown.signal, pollMs: 1, execute: async (_job, signal) => {
    started.resolve();
    if (!signal.aborted) await once(signal, 'abort');
    return 'Must not be published';
  } });
  await started.promise;
  rejected(404, () => web('cancel', { runnerId: runner.id, jobId }, other));
  web('cancel', { runnerId: runner.id, jobId });
  assert.equal(web('chat', { runnerId: runner.id }).turns[0].status, 'cancelling');
  rejected(409, () => web('send', { ...send, clientId: clientId() }));
  await running;
  const [turn] = web('chat', { runnerId: runner.id }).turns;
  assert.equal(turn.status, 'cancelled');
  assert.equal(turn.reply, null);
  web('cancel', { runnerId: runner.id, jobId });
  const queued = web('send', { ...send, clientId: clientId() });
  web('cancel', { runnerId: runner.id, jobId: queued.jobId });
  assert.equal(cli('poll', {}, token).job, null);
  assert.equal(web('chat', { runnerId: runner.id }).turns.at(-1).status, 'cancelled');
});

test('an expired cancellation fences new sends until a fresh worker poll', t => {
  const { pair, web, cli, advance } = setup(t);
  const { runner, token } = pair();
  cli('poll', {}, token);
  const runnerId = runner.id;
  const { jobId } = web('send', { runnerId, clientId: clientId(), text: 'Original message' });
  const lease = { jobId, claim: claimKey() };
  cli('claim', lease, token);
  web('cancel', { runnerId, jobId });
  advance(119_000);
  assert.deepEqual(cli('heartbeat', lease, token), { cancel: true });
  advance(1001);
  const next = { runnerId, clientId: clientId(), text: 'Next message' };
  rejected(409, () => web('send', next));
  const { runner: current, turns: [expired] } = web('chat', { runnerId });
  assert.equal(expired.status, 'failed');
  assert.equal(expired.reason, 'stop_unconfirmed');
  assert.equal(current.status, 'stop_unconfirmed');
  rejected(409, () => cli('finish', { ...lease, text: 'Must not be published' }, token));
  assert.equal(cli('poll', {}, token).job, null);
  assert.equal(web('state').runners[0].ready, true);
  assert.ok(web('send', next).jobId);
});

test('history paginates across new turns with stable runner-owned cursors', t => {
  const { pair, web, cli } = setup(t);
  const { runner, token } = pair();
  const runnerId = runner.id;
  cli('poll', {}, token);
  const finish = text => {
    const { jobId } = web('send', { runnerId, clientId: clientId(), text });
    const lease = { jobId, claim: claimKey() };
    cli('claim', lease, token);
    cli('finish', { ...lease, text: 'OK' }, token);
    return jobId;
  };
  const old = ['one', 'two', 'three'].map(finish);
  const latest = web('chat', { runnerId, limit: 2 });
  assert.deepEqual(latest.turns.map(turn => turn.id), old.slice(1));
  finish('four');
  const previous = web('chat', { runnerId, before: latest.nextBefore, limit: 2 });
  assert.deepEqual(previous.turns.map(turn => turn.id), old.slice(0, 1));
  assert.equal(previous.nextBefore, null);
  rejected(404, () => web('chat', { runnerId: pair().runner.id, before: latest.nextBefore }));
});

test('browser sends idempotently and a restarted service does not dispatch a claimed run twice', t => {
  const { pair, web, cli, restart } = setup(t);
  const { runner, token } = pair(undefined, 'darwin');
  cli('poll', {}, token);
  const send = { runnerId: runner.id, clientId: clientId(), text: 'Hello' };
  const { jobId } = web('send', send);
  assert.equal(web('send', send).jobId, jobId);
  rejected(409, () => web('send', { ...send, text: 'Different text' }));
  assert.equal(cli('poll', {}, token).job.id, jobId);
  const claim = claimKey();
  assert.deepEqual(cli('claim', { jobId, claim }, token).messages, [{ role: 'user', text: 'Hello' }]);
  restart();
  assert.equal(cli('poll', {}, token).job, null);
  rejected(409, () => cli('claim', { jobId, claim: claimKey() }, token));
  assert.equal(cli('claim', { jobId, claim }, token).id, jobId);
  const payload = { jobId, claim, text: 'Hi' };
  cli('finish', payload, token);
  cli('finish', payload, token);
  assert.deepEqual(web('chat', { runnerId: runner.id }).turns.map(({ text, status, reply }) => ({ text, status, reply })), [{ text: 'Hello', status: 'completed', reply: 'Hi' }]);
  rejected(409, () => cli('finish', { ...payload, text: 'Changed outcome' }, token));
});

test('lease expiry prevents late results and revocation immediately disables runner authority', t => {
  const { pair, web, cli, advance } = setup(t);
  const { runner, token } = pair();
  cli('poll', {}, token);
  const { jobId } = web('send', { runnerId: runner.id, clientId: clientId(), text: 'Hello' });
  const claim = claimKey();
  cli('claim', { jobId, claim }, token);
  advance(150_000);
  assert.equal(web('state').runners[0].online, false);
  assert.equal(web('chat', { runnerId: runner.id }).turns[0].status, 'failed');
  rejected(409, () => cli('finish', { jobId, claim, text: 'too late' }, token));
  cli('poll', {}, token);
  const second = web('send', { runnerId: runner.id, clientId: clientId(), text: 'Next' });
  web('revoke', { runnerId: runner.id });
  assert.equal(web('chat', { runnerId: runner.id }).turns.find(turn => turn.id === second.jobId).status, 'failed');
  rejected(401, () => cli('poll', {}, token));
});

test('portable worker retries transport receipts while executing each job once', async t => {
  const { pair, web, cli } = setup(t);
  const { runner, token } = pair();
  cli('poll', {}, token);
  const { jobId } = web('send', { runnerId: runner.id, clientId: clientId(), text: 'Run this' });
  const shutdown = new AbortController();
  let claimFailures = 1;
  let finishFailures = 4;
  let executions = 0;
  const client = {
    async act(action, fields = {}) {
      const response = cli(action, fields, token);
      if (action === 'claim' && claimFailures-- > 0) throw new Error('connection lost after claim');
      if (action === 'finish') {
        if (finishFailures-- > 0) throw new Error('connection lost after finish');
        shutdown.abort();
      }
      return response;
    },
  };
  await runPairedRunner({ client, signal: shutdown.signal, pollMs: 1, retryMs: 1, execute: async (job, signal) => {
    signal.throwIfAborted();
    executions++;
    assert.equal(job.id, jobId);
    return 'Result';
  } });
  assert.equal(executions, 1);
  assert.equal(web('chat', { runnerId: runner.id }).turns[0].reply, 'Result');
});

test('revoking a runner stops an active local execution and prevents publication', async t => {
  const { pair, web, cli } = setup(t);
  const { runner, token } = pair();
  cli('poll', {}, token);
  web('send', { runnerId: runner.id, clientId: clientId(), text: 'Work in progress' });
  const shutdown = new AbortController();
  const started = Promise.withResolvers();
  t.after(() => shutdown.abort());
  let stopped = false;
  const process = runPairedRunner({
    client: { act: async (action, fields = {}) => cli(action, fields, token) },
    signal: shutdown.signal,
    pollMs: 1,
    execute: async (_job, signal) => {
      started.resolve();
      if (!signal.aborted) await once(signal, 'abort');
      stopped = true;
      return 'Must not be published';
    },
  });
  await started.promise;
  web('revoke', { runnerId: runner.id });
  await assert.rejects(process, { status: 401 });
  assert.equal(stopped, true);
  assert.equal(web('chat', { runnerId: runner.id }).turns[0].reply, null);
});

for (const shutdownRequested of [false, true]) test(`an unconfirmed stop acknowledges failure without claiming more work (shutdown=${shutdownRequested})`, async t => {
  const { pair, web, cli } = setup(t);
  const { runner, token } = pair();
  cli('poll', {}, token);
  web('send', { runnerId: runner.id, clientId: clientId(), text: 'First task' });
  const shutdown = new AbortController();
  t.after(() => shutdown.abort());
  let polls = 0;
  const client = { async act(action, fields = {}) {
    if (action === 'poll' && ++polls > 1) shutdown.abort();
    return cli(action, fields, token);
  } };
  await assert.rejects(runPairedRunner({ client, signal: shutdown.signal, pollMs: 1, retryMs: 1,
    execute: async () => {
      if (shutdownRequested) shutdown.abort();
      throw Object.assign(new Error('CLI still alive'), { code: 'stop_unconfirmed' });
    },
  }), { code: 'stop_unconfirmed' });
  assert.equal(polls, 1);
  assert.equal(web('chat', { runnerId: runner.id }).turns[0].status, 'failed');
});

test('runner distinguishes native Linux and WSL2 without assuming environment variables', () => {
  assert.equal(pairedRunnerPlatform('linux', '6.8.0-47-generic'), 'linux');
  assert.equal(pairedRunnerPlatform('linux', '6.6.87.2-microsoft-standard-WSL2'), 'wsl2');
  assert.equal(pairedRunnerPlatform('linux', '4.4.0-19041-Microsoft'), null);
  assert.equal(pairedRunnerPlatform('win32', '10.0.22631'), null);
});

test('worker sends credentials only to a validated origin with redirects disabled', async () => {
  assert.throws(() => createPairedRunnerClient('http://example.com', 'token'));
  assert.throws(() => createPairedRunnerClient('https://example.com/#hidden', 'token'));
  const client = createPairedRunnerClient('https://friends.example.com', 'token', async (url, options) => {
    assert.equal(url, 'https://friends.example.com/api/agent-runner');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Origin, 'https://friends.example.com');
    assert.equal(options.headers.Authorization, 'Runner token');
    return Response.json({ job: null });
  });
  assert.deepEqual(await client.act('poll'), { job: null });
});

const mockCodex = String.raw`
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('codex-cli 0.163.0');
else if (args[0] === 'login' && args[1] === 'status') console.log('Logged in');
else if (args[0] === 'mcp' && args[1] === 'list') console.log('[]');
else if (args[0] === 'features' && args[1] === 'list') console.log('apps browser_use browser_use_external computer_use view_image shell_tool unified_exec multi_agent plugins remote_plugin in_app_browser memories hooks skill_search skip_host_skill_discovery');
else if (args[0] === 'exec' && args.includes('--help')) console.log('--ignore-user-config --ignore-rules');
else if (args[0] === 'exec') {
  if (!args.includes('--ignore-user-config') || !args.includes('--ignore-rules') || !args.includes('read-only') ||
      !args.includes('shell_tool') || !args.includes('--ephemeral') ||
      !process.env.CODEX_HOME.includes('guest-home-') || process.env.ONLY_OWNER_KNOWS) process.exit(4);
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => text += chunk);
  process.stdin.on('end', () => {
    if (!text.includes('Synthetic runner hello')) process.exit(5);
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Synthetic runner reply' } }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
  });
}
`;

async function until(check, timeout = 15_000) {
  const expires = Date.now() + timeout;
  while (true) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= expires) throw new Error('Runner acceptance condition timed out');
    await wait(100);
  }
}

test('extracted download discovers the local CLI and pairs, chats, and revokes against the verified browser API', { timeout: 45_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'agentroom-runner-e2e-'));
  const bin = join(home, 'bin');
  const codexHome = join(home, '.codex');
  const stateDir = join(home, 'runner');
  const children = [];
  let service;
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'close');
    }
    await service?.close();
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(bin); await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(bin, 'codex'), '#!' + process.execPath + '\n' + mockCodex, { mode: 0o700 });
  await writeFile(join(codexHome, 'config.toml'), 'model="test-model"\nmodel_reasoning_effort="medium"\n', { mode: 0o600 });
  await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key' }), { mode: 0o600 });
  let loginCode;
  service = await openFriendsService({ dataDir: join(home, 'service'), sendCode: async (_email, code) => { loginCode = code; } });
  const archiveUrl = service.origin + '/downloads/agentroom-runner.tar.gz';
  const download = await fetch(archiveUrl);
  const archive = Buffer.from(await download.arrayBuffer());
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('Content-Type'), 'application/gzip');
  assert.equal(download.headers.get('Content-Disposition'), 'attachment; filename="agentroom-runner.tar.gz"');
  assert.deepEqual(archive, (await pairedRunnerArchive()).body);
  assert.ok(archive.length < 256 * 1024);
  const etag = download.headers.get('etag');
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  assert.equal((await fetch(archiveUrl, { headers: { 'If-None-Match': etag } })).status, 304);
  const head = await fetch(archiveUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('content-length')), archive.length);
  assert.equal(await head.text(), '');
  const currentArchive = await fetch(service.origin + '/downloads/pile-in-runner');
  const currentChecksum = await fetch(service.origin + '/downloads/pile-in-runner-checksum');
  assert.equal(currentArchive.headers.get('content-disposition'), 'attachment; filename="pile-in-runner.tar.gz"');
  assert.equal(currentChecksum.headers.get('content-disposition'), 'attachment; filename="pile-in-runner.sha256"');
  for (const response of [currentArchive, currentChecksum]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-cache');
  }
  assert.deepEqual(Buffer.from(await currentArchive.arrayBuffer()), archive);
  assert.equal(await currentChecksum.text(), `${etag.slice(1, -1)}  pile-in-runner.tar.gz\n`);
  const tarPath = join(home, 'agentroom-runner.tar.gz');
  await writeFile(tarPath, archive);
  execFileSync('tar', ['-xzf', tarPath, '-C', home]);
  const cli = (...args) => {
    const path = join(home, 'agentroom-runner', 'runner.mjs');
    const child = spawn(process.execPath, [path, ...args, '--state-dir', stateDir], {
      cwd: home,
      env: { HOME: home, PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), ONLY_OWNER_KNOWS: 'private test flag' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);
    return child;
  };
  async function post(path, action, fields = {}, options = {}) {
    const response = await fetch(service.origin + path, {
      method: 'POST', headers: { Origin: service.origin, 'Content-Type': 'application/json', ...options },
      body: JSON.stringify({ action, ...fields }),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  const api = '/api/agent-runner';
  assert.equal((await post(api, 'start-pair')).status, 401);
  const { body: authStart } = await post('/api/friends', 'auth-start', { email: 'runner@example.test' });
  const auth = await post('/api/friends', 'auth-verify', { challengeId: authStart.challengeId, code: loginCode, name: 'Runner Owner' });
  assert.equal(auth.status, 200);
  const browser = { Cookie: auth.headers.get('set-cookie').split(';')[0] };
  const actorCode = auth.body.profile.code;
  assert.equal((await post(api, 'start-pair', {}, { ...browser, Origin: 'https://wrong.example' })).status, 403);
  const stale = await post(api, 'start-pair', { actorCode: actorCode === other.code ? owner.code : other.code }, browser);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'friend_login_changed');
  const started = await post(api, 'start-pair', { actorCode }, browser);
  assert.equal(started.status, 200);
  const discover = cli('doctor', '--harness', 'codex', '--json');
  let diagnostics = '';
  discover.stdout.on('data', chunk => diagnostics += chunk);
  assert.deepEqual(await once(discover, 'close'), [0, null]);
  assert.deepEqual(JSON.parse(diagnostics).harnesses, [{ id: 'codex', requiredVersion: '0.163.0', status: 'ready' }]);
  assert.equal(JSON.parse(diagnostics).pairing.status, 'unpaired');
  const pairing = cli('pair', '--origin', service.origin, '--harness', 'codex');
  let pairingOutput = '';
  pairing.stderr.on('data', chunk => pairingOutput += chunk);
  pairing.stdout.on('data', chunk => pairingOutput += chunk);
  await until(() => pairingOutput.includes('一次性配对码') || pairing.exitCode !== null);
  assert.equal(pairing.exitCode, null, pairingOutput);
  pairing.stdin.end(started.body.code + '\n');
  assert.deepEqual(await once(pairing, 'close'), [0, null], pairingOutput);
  const configPath = join(stateDir, 'pairing.json');
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(config.harness, 'codex');
  assert.equal(config.token.length, 43);
  const pairedState = await post(api, 'state', {}, browser);
  assert.equal(pairedState.body.runners[0].status, 'waiting');
  assert.equal(pairedState.body.runners[0].lastSeenAt, null);
  const executionKind = 'paired_runner_execution';
  const privateDir = join(stateDir, 'worker-private');
  const writeExecution = pid => {
    const store = new PersonalStore(privateDir);
    try { store.put(executionKind, { id: 'current', pid }); }
    finally { store.close(); }
  };
  writeExecution(process.pid);
  const blocked = cli('run');
  let blockedOutput = '';
  blocked.stderr.on('data', chunk => blockedOutput += chunk);
  assert.deepEqual(await once(blocked, 'close'), [1, null]);
  assert.match(blockedOutput, /停止状态尚未确认/);
  writeExecution(pairing.pid);
  const running = cli('run');
  let output = '';
  running.stdout.on('data', chunk => output += chunk);
  running.stderr.on('data', chunk => output += chunk);
  await until(() => output.includes('已连接') || running.exitCode !== null);
  assert.equal(running.exitCode, null, output);
  const listed = await post(api, 'state', {}, browser);
  assert.equal(listed.body.runners[0].id, config.id);
  assert.equal(listed.body.runners[0].platform, pairedRunnerPlatform());
  assert.equal(listed.body.runners[0].online, true);
  assert.equal(JSON.stringify(listed.body).includes(config.token), false);
  const queued = await post(api, 'send', { runnerId: config.id, clientId: randomUUID(), text: 'Synthetic runner hello' }, browser);
  assert.equal(queued.status, 200);
  const turn = await until(async () => {
    const chat = await post(api, 'chat', { runnerId: config.id }, browser);
    const turn = chat.body.turns.at(-1);
    if (['completed', 'failed'].includes(turn?.status)) return turn;
  });
  assert.equal(turn.reply, 'Synthetic runner reply', output);
  assert.equal((await post(api, 'revoke', { runnerId: config.id }, browser)).status, 200);
  assert.deepEqual(await once(running, 'close'), [1, null], output);
  assert.match(output, /访问权已经失效/);
  const store = new PersonalStore(privateDir);
  try { assert.equal(store.get(executionKind, 'current'), null); }
  finally { store.close(); }
});
