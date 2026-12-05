import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverLocalAgents, readLocalCodexUsage, executeLocalAgent, LocalAgentError, LOCAL_AGENT_IDS, windowsShellScript, windowsShellArgument, quoteWindowsArgument, windowsShellCommandLine, windowsShellSpawn } from './local-agents.mjs';
import { guestCodexSession } from './codex-isolation.mjs';
import { resolveExecution } from './agent-profiles.mjs';

const SECRET = 'SYNTHETIC_PRIVATE_VALUE_NEVER_RETURN_479';
const FAKE = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const id = path.basename(process.argv[1]), args = process.argv.slice(2);
const fixture = JSON.parse(process.env.LOCAL_AGENT_FIXTURE || '{}');
const mode = fixture.mode || 'success';
const secret = 'SYNTHETIC_PRIVATE_VALUE_NEVER_RETURN_479';
const write = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
const later = (fn) => setTimeout(fn, fixture.probeDelayMs || 0);
if (args[0] === '--version') later(() => {
  if (mode === 'probe-overflow') return write('x'.repeat(90000));
  write('Synthetic ' + id + ' ' + (fixture.version || '2.1.123') + '\n' + secret); process.exitCode = 0;
});
else if (args[0] === 'app-server') {
  let pending = '', initialized = false; process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    pending += chunk; let at;
    while ((at = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, at); pending = pending.slice(at + 1);
      const c = JSON.parse(line);
      if (!['initialize','initialized','model/list','account/read','account/rateLimits/read','account/usage/read'].includes(c.method)) throw new Error('Unexpected metadata method');
      if (c.method === 'initialize') write(JSON.stringify({id:c.id,result:{serverInfo:'synthetic'}}) + '\n');
      if (c.method === 'initialized') initialized = true;
      if (c.method === 'model/list') {
        if (!initialized || c.params.modelProvider !== 'openai') throw new Error('Unexpected model provider');
        if (fixture.modelCatalogUnavailable) { write(JSON.stringify({id:c.id,error:{message:secret}}) + '\n'); continue; }
        const data = [
          {model:'fixture-default',displayName:fixture.catalogLabel || 'Fixture Default',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'low'}],headers:{Authorization:secret}},
          {model:'fixture-light',displayName:'Fixture Light',supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'none'}]},
          {model:'fixture-hidden',hidden:true},
        ];
        write(JSON.stringify({id:c.id,result:{data}}) + '\n');
      }
      if (c.method === 'account/read') {
        if (!initialized) throw new Error('Missing initialized notification');
        write(JSON.stringify({ id: c.id, result: { account: { type: 'chatgpt', email: fixture.email || secret } } }) + '\n');
      }
      if (c.method === 'account/usage/read') {
        if (!initialized) throw new Error('Missing initialized notification');
        write(JSON.stringify({ id: c.id, result: { dailyUsageBuckets: [{ startDate: '2026-11-14', tokens: 12 }], threadUsage: [secret] } }) + '\n');
      }
      if (c.method === 'account/rateLimits/read') {
        if (!initialized) throw new Error('Missing initialized notification');
        if (fixture.quotaMode === 'timeout') { setInterval(() => {},1000); return; }
        if (fixture.quotaMode === 'error') { write(JSON.stringify({id:c.id,error:{message:secret}}) + '\n'); return; }
        write(JSON.stringify({id:c.id,result:{accountId:secret,rateLimits:{primary:{usedPercent:25,windowDurationMins:300,resetsAt:1800000000},credits:{balance:'12.50',unlimited:false}}}}) + '\n');
      }
    }
  });
}
else if (args.includes('rpc')) { process.stdin.setEncoding('utf8'); process.stdin.on('data', line => { const c = JSON.parse(line); write(JSON.stringify({ id:c.id, success:true, data:{models:[{provider:'synthetic',id:'model-a',reasoning:true}]} }) + '\n'); }); }
else if (args[0] === 'mcp' && args[1] === 'list') setTimeout(() => write(
  fixture.mcpServers || [{name:'unrelated-service',enabled:true},...(args.includes('--disable') && args.includes('apps') ? [] : [{name:'codex_app',enabled:true}])]
), fixture.mcpDelayMs || 0);
else if (args[0] === 'features' && args[1] === 'list') write(mode === 'missing-tool-control' ? 'shell_tool stable true' : 'apps browser_use browser_use_external computer_use view_image shell_tool unified_exec multi_agent plugins remote_plugin code_mode_host in_app_browser memories hooks skill_search skip_host_skill_discovery');
else if (args[0] === 'exec' && args.includes('--help')) write('--ignore-user-config --ignore-rules');
else if ((args[0] === 'login' || args[0] === 'auth') && args[1] === 'status') later(() => {
  if (mode === 'auth-timeout') { setInterval(() => {}, 1000); return; }
  if (id === 'codex') {
    process.stderr.write(mode === 'logged-out' ? 'Not logged in\n' + secret : 'Logged in ' + secret);
    process.exitCode = mode === 'logged-out' ? 1 : 0;
  } else {
    if (mode === 'malformed-auth') return write('not JSON ' + secret);
    write({ loggedIn: mode !== 'logged-out', authMethod: mode === 'malicious-auth' ? '<img src=' + secret + '>' : 'claude.ai', email: secret, accessToken: secret, accountId: secret });
    process.exitCode = mode === 'logged-out' ? 1 : 0;
  }
});
else if (args[0] === '--help') {
  setTimeout(() => write(mode === 'old-cli' ? '--print --output-format' : '--safe-mode --print --input-format --output-format --tools --strict-mcp-config --mcp-config --allowedTools --disallowedTools --permission-mode --disable-slash-commands --no-session-persistence --settings --setting-sources'), fixture.helpDelayMs || 0);
} else {
  let input = '';
  process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => input += chunk);
  process.stdin.on('end', () => {
    fs.writeFileSync(process.env.LOCAL_AGENT_TRACE, JSON.stringify({ args, input, cwd: process.cwd(), pid: process.pid }));
    if (mode === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); return; }
    if (mode === 'overflow') return write('x'.repeat(100000));
    if (mode === 'model-not-found') { write({ type: 'error', error: { code: 'model_not_found', message: secret } }); process.exitCode = 1; return; }
    if (mode === 'quota') { process.stderr.write('429 quota exceeded ' + secret); process.exitCode = 1; return; }
    if (mode === 'malicious-output') { write(JSON.stringify({ type: 'tool_result', text: secret })); process.stderr.write(secret); return; }
    const done = () => {
      if (mode === 'codex-transport-error') {
        write(JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected before completion: error sending request ' + secret } }) + '\n');
        process.exitCode = 1;
        return;
      }
      if (mode === 'codex-quota-stderr') {
        write(JSON.stringify({ type: 'turn.failed', error: { message: 'request failed' } }) + '\n');
        process.stderr.write('429 quota exceeded ' + secret);
        process.exitCode = 1;
        return;
      }
      if (mode === 'codex-empty-reply') {
        write(JSON.stringify({ type: 'turn.completed' }) + '\n');
        return;
      }
      if (id === 'claude') write({ type: 'result', subtype: 'success', is_error: mode === 'failed-event', result: '# 合成文档\n\nActual fixture result.' });
      else {
        if (mode === 'recovered-stream-error') write(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 ' + secret }) + '\n');
        write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '# 合成文档\n\nActual fixture result.' } }) + '\n');
        if (mode !== 'incomplete') write(JSON.stringify({ type: mode === 'failed-event' ? 'turn.failed' : 'turn.completed' }) + '\n');
        if (mode === 'terminal-stream-error') write(JSON.stringify({ type: 'error', message: secret }) + '\n');
      }
    };
    if (mode === 'delayed') setTimeout(done, 110); else done();
  });
}
`;

async function fixture(t, value = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'agentstudio-local-agent-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin'), workspace = join(directory, 'work');
  await mkdir(bin); await mkdir(workspace);
  const commands = {};
  for (const id of LOCAL_AGENT_IDS) {
    const path = join(bin, id);
    await writeFile(path, `#!${process.execPath}\n${FAKE}`, { mode: 0o700 }); commands[id] = path;
  }
  const trace = join(directory, 'trace.json');
  const calls = [], closed = new Set(); let active = 0, maximum = 0;
  const deps = {
    home: directory, commands, env: { ...process.env, PATH: bin, LOCAL_AGENT_FIXTURE: JSON.stringify(value), LOCAL_AGENT_TRACE: trace },
    spawn(command, args, options) {
      calls.push({ command, args, options }); active++; maximum = Math.max(active, maximum);
      // Execute synthetic scripts with the trusted interpreter. Fresh executable
      // shebang files can spend >3s in macOS launch checks before Node even starts;
      // that is unrelated to the adapter's bounded protocol probe being tested.
      const child = spawn(process.execPath, [command, ...args], { ...options, env: { ...options.env, LOCAL_AGENT_TRACE: trace, LOCAL_AGENT_FIXTURE: deps.env.LOCAL_AGENT_FIXTURE } });
      child.once('close', () => { active--; if (child.pid) closed.add(child.pid); }); return child;
    },
  };
  return { directory, bin, workspace, trace, deps, calls, closed, maxActive: () => maximum,
    setMode(mode) { deps.env.LOCAL_AGENT_FIXTURE = JSON.stringify({ ...value, mode }); },
    async execute(id = 'codex', more = {}) { return executeLocalAgent({ id, prompt: 'Only this synthetic prompt; $(not a shell command)', workspace, deps, ...more }); } };
}

function safeError(code) {
  return error => error instanceof LocalAgentError && error.code === code && !JSON.stringify(error).includes(SECRET) && !error.message.includes(SECRET);
}

test('local account history reads only its bounded metadata command and drops thread details', async (t) => {
  const f = await fixture(t);
  const checkedAt = '2026-11-14T08:00:00.000Z';
  const deps = { ...f.deps, now: () => Date.parse(checkedAt) };
  const codexHome = join(f.directory, '.codex');
  await mkdir(codexHome);
  await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'synthetic-account', access_token: 'fixture', id_token: 'fixture' } }), { mode: 0o600 });
  const { agents } = await discoverLocalAgents({ deps });
  const expectedBinding = agents.find(agent => agent.id === 'codex').quota.binding;
  assert.ok(expectedBinding);
  f.calls.length = 0;
  assert.deepEqual(await readLocalCodexUsage({ deps, expectedBinding }), {
    checkedAt, days: [{ date: '2026-11-14', tokens: 12 }],
  });
  assert.deepEqual(f.calls.map(call => call.args), [['login', 'status'], ['app-server']]);
  f.deps.env.LOCAL_AGENT_FIXTURE = JSON.stringify({ quotaMode: 'error' });
  const stale = (await discoverLocalAgents({ deps, force: true, forceQuota: true })).agents.find(agent => agent.id === 'codex').quota;
  assert.equal(stale.binding, expectedBinding);
  assert.equal(stale.stale, true);
  assert.equal(stale.checkedAt, checkedAt);
  f.deps.env.LOCAL_AGENT_FIXTURE = '{}';
  await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'other-synthetic-account', access_token: 'fixture', id_token: 'fixture' } }), { mode: 0o600 });
  assert.equal(await readLocalCodexUsage({ deps, expectedBinding }), null);
  const refreshed = await discoverLocalAgents({ deps });
  assert.notEqual(refreshed.agents.find(agent => agent.id === 'codex').quota.binding, expectedBinding);
  await writeFile(join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "keyring"');
  const unbound = await discoverLocalAgents({ deps, force: true, forceQuota: true });
  assert.equal(unbound.agents.find(agent => agent.id === 'codex').quota.binding, undefined);
  assert.equal(unbound.agents.find(agent => agent.id === 'codex').quota.status, 'available');
});

test('native tool mode disables inherited capabilities and passes the scoped credential only through child environment', async t => {
  const f = await fixture(t);
  const token = 'SYNTHETIC_SCOPED_SESSION_NEVER_IN_ARGUMENTS';
  const result = await f.execute('codex', { toolSession: { endpoint: 'http://127.0.0.1:12345/s/abcdef', token } });
  const call = f.calls.find(item => item.args[0] === 'exec');
  assert.ok(call.args.includes('mcp_servers={"unrelated-service"={enabled=false}}'));
  assert.ok(!call.args.some(arg => arg.startsWith('mcp_servers.codex_app.')));
  assert.ok(call.args.includes('shell_tool')); assert.ok(call.args.includes('apps'));
  assert.ok(!call.args.includes('code_mode_host'), 'the scoped MCP router must remain available');
  assert.ok(call.args.includes('mcp_servers.agentroom.default_tools_approval_mode="approve"'));
  assert.equal(call.options.env.AGENTROOM_TOOL_TOKEN, token);
  assert.ok(!JSON.stringify(call.args).includes(token)); assert.ok(!JSON.stringify(result).includes(token));
});

test('native tools isolate inherited MCP names containing spaces, dots, Unicode and TOML punctuation', async t => {
  const names = ['Design Service', 'service.with.dots', '中文 服务', 'quoted"name', 'back\\slash', 'x"={enabled=true},"injected'];
  const f = await fixture(t, { mcpServers: names.map(name => ({ name, enabled: true })) });
  await f.execute('codex', { toolSession: { endpoint: 'http://127.0.0.1:12345/s/abcdef', token: 'synthetic' } });
  const call = f.calls.find(item => item.args[0] === 'exec');
  const expected = 'mcp_servers={' + names.map(name => `${JSON.stringify(name)}={enabled=false}`).join(',') + '}';
  assert.ok(call.args.includes(expected));
  assert.ok(call.args.includes('mcp_servers.agentroom.enabled=true'));
  assert.ok(!call.args.some(arg => arg.startsWith('mcp_servers.service.with.dots.')));
});

test('a slow MCP inventory can complete beyond the general probe deadline', async t => {
  const f = await fixture(t, { mcpDelayMs: 900 });
  f.deps.probeTimeoutMs = 600;
  await f.execute('codex', { deviceAccess: 'chat' });
  const call = f.calls.find(item => item.args[0] === 'exec');
  assert.ok(call.args.includes('mcp_servers={"unrelated-service"={enabled=false}}'));
});

test('an MCP inventory timeout is reported before any model call', async t => {
  const f = await fixture(t, { mcpDelayMs: 900 });
  f.deps.mcpInventoryTimeoutMs = 600;
  await assert.rejects(f.execute('codex', { deviceAccess: 'chat' }), safeError('mcp_inventory_timeout'));
  assert.ok(!f.calls.some(item => item.args[0] === 'exec'));
});

test('unrepresentable MCP inventories fail before model execution with an isolation error', async t => {
  for (const mcpServers of [[{ name: 'bad\nname' }], [{ name: null }], { unexpected: true }]) {
    const f = await fixture(t, { mcpServers });
    await assert.rejects(f.execute('codex', { toolSession: { endpoint: 'http://127.0.0.1:12345/s/abcdef', token: 'synthetic' } }), safeError('mcp_isolation_failed'));
    assert.ok(!f.calls.some(item => item.args[0] === 'exec'));
  }
});

test('unsupported native tool control fails before execution instead of falling back to unrestricted chat', async t => {
  const f = await fixture(t, { mode: 'missing-tool-control' });
  await assert.rejects(f.execute('codex', { toolSession: { endpoint: 'http://127.0.0.1:12345/s/abcdef', token: 'synthetic' } }), safeError('unsupported_cli_version'));
  assert.ok(!f.calls.some(item => item.args[0] === 'exec'));
});
test('guest mode discards user customization and private environment while retaining exact model and auth home', async t => {
  const f = await fixture(t, { version: '0.163.0' }); f.deps.env.PRIVATE_OWNER_CONTEXT = SECRET;
  await f.execute('codex', { isolateUserContext: true, executionSnapshot: { model: 'model-a', provider: 'openai', thinking: 'medium' }, toolSession: { endpoint: 'http://127.0.0.1:12345/s/abcdef', token: 'synthetic' } });
  const call = f.calls.find(item => item.args[0] === 'exec' && !item.args.includes('--help'));
  assert.ok(call.args.includes('--ignore-user-config')); assert.ok(call.args.includes('--ignore-rules'));
  for (const name of ['memories', 'hooks', 'skill_search']) assert.ok(call.args.some((x, i) => x === '--disable' && call.args[i + 1] === name));
  assert.ok(call.args.some((x, i) => x === '--enable' && call.args[i + 1] === 'skip_host_skill_discovery'));
  assert.ok(call.args.includes('skills.include_instructions=false')); assert.ok(call.args.includes('--strict-config'));
  assert.equal(call.options.env.PRIVATE_OWNER_CONTEXT, undefined);
  assert.ok(call.args.includes('model-a'));
});

test('isolated Codex chat can run read-only without a tool session or its owning global instructions', async t => {
  const f = await fixture(t, { version: '0.163.0' });
  const ownerHome = join(f.directory, '.codex');
  await mkdir(ownerHome);
  await writeFile(join(ownerHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: SECRET }), { mode: 0o600 });
  await writeFile(join(ownerHome, 'AGENTS.md'), 'PRIVATE GLOBAL INSTRUCTIONS');
  const isolated = await guestCodexSession(f.workspace, f.deps);
  t.after(isolated.close);
  const executionSnapshot = { model: 'model-a', provider: 'openai', thinking: 'medium' };
  await f.execute('codex', { deviceAccess: 'chat', isolateUserContext: true, executionSnapshot, deps: isolated.deps });
  const call = f.calls.find(item => item.args[0] === 'exec' && !item.args.includes('--help'));
  assert.equal(call.args[call.args.indexOf('-s') + 1], 'read-only');
  assert.ok(call.args.includes('--ephemeral'));
  assert.ok(!call.args.some(arg => arg.startsWith('mcp_servers.agentroom.')));
  assert.equal(call.options.env.AGENTROOM_TOOL_TOKEN, undefined);
  assert.notEqual(call.options.env.CODEX_HOME, ownerHome);
  await assert.rejects(readFile(join(call.options.env.CODEX_HOME, 'AGENTS.md')), { code: 'ENOENT' });
});

async function until(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error('Synthetic condition did not arrive');
    await delay(5);
  }
}

test('discovery awaits subprocess close, bounds concurrency, deduplicates and caches only safe public records', async t => {
  const f = await fixture(t, { probeDelayMs: 25 }); let now = 1000; f.deps.now = () => now;
  const [a, b] = await Promise.all([discoverLocalAgents({ deps: f.deps }), discoverLocalAgents({ deps: f.deps })]);
  assert.equal(f.calls.length, 10); assert.ok(f.maxActive() <= 2); assert.equal(f.closed.size, 10);
  assert.deepEqual(a, b); assert.equal(a.agents.length, 5);
  assert.equal(a.agents[0].quota.status, 'available');
  assert.equal(a.agents[0].quota.windows[0].remainingPercent, 75);
  assert.equal(a.agents[0].quota.credits.balance, '12.50');
  assert.equal(a.agents[0].quota.checkedAt, new Date(now).toISOString());
  assert.equal(a.agents[0].version, '2.1.123'); assert.equal(a.agents[0].auth.status, 'configured');
  assert.deepEqual(a.agents[1].auth, { status: 'configured', method: 'claude.ai' });
  assert.equal(a.agents.find(x => x.id === 'pi').execution.supported, true);
  assert.ok(!JSON.stringify(a).includes(SECRET)); assert.ok(!JSON.stringify(a).includes(f.directory));
  assert.ok(!JSON.stringify(a).includes('email')); assert.ok(!JSON.stringify(a).includes('accessToken'));
  for (const { args, options } of f.calls) {
    assert.equal(options.shell, false);
    assert.ok(args[0] === '--version' || ['login', 'auth', '--mode', 'app-server'].includes(args[0]));
    assert.notDeepEqual(args, ['auth', 'status', '--json']);
  }
  a.agents[0].name = 'mutated';
  assert.equal((await discoverLocalAgents({ deps: f.deps })).agents[0].name, 'Codex'); assert.equal(f.calls.length, 10);
  await discoverLocalAgents({ force: true, deps: f.deps }); assert.equal(f.calls.length, 18);
  now += 16_000; await discoverLocalAgents({ deps: f.deps }); assert.equal(f.calls.length, 26);
  now += 61_000; await discoverLocalAgents({ deps: f.deps }); assert.equal(f.calls.length, 35);
});

test('Codex sends the default model at its lightest effort and honors per-Agent overrides', async t => {
  const f = await fixture(t);
  const { agents } = await discoverLocalAgents({ deps: f.deps });
  const { profile } = agents.find(item => item.id === 'codex');
  assert.deepEqual(profile.models.map(model => model.id), ['fixture-default', 'fixture-light']);
  assert.equal(profile.defaults.model, 'fixture-default');
  assert.equal(profile.defaults.thinking, 'low');
  assert.ok(!JSON.stringify(profile).includes(SECRET));
  const custom = { modelMode: 'fixed', provider: 'openai', model: 'fixture-light' };
  for (const [config, model, effort] of [
    [{}, 'fixture-default', 'low'],
    [custom, 'fixture-light', 'none'],
    [{ ...custom, thinking: 'medium' }, 'fixture-light', 'medium'],
    [{}, 'fixture-default', 'low'],
  ]) {
    await f.execute('codex', { executionSnapshot: resolveExecution(profile, config) });
    const { args } = JSON.parse(await readFile(f.trace, 'utf8'));
    assert.equal(args[args.indexOf('--model') + 1], model);
    assert.ok(args.includes(`model_reasoning_effort="${effort}"`));
  }
  assert.throws(() => resolveExecution(profile, { ...custom, thinking: 'high' }), /不支持/);
  await f.execute();
  const { args } = JSON.parse(await readFile(f.trace, 'utf8'));
  assert.ok(!args.includes('--model'));
  assert.ok(args.includes('model_reasoning_effort="low"'));
  f.deps.env.LOCAL_AGENT_FIXTURE = JSON.stringify({ catalogLabel: 'Renamed model' });
  const refreshProfile = async () => (await discoverLocalAgents({ deps: f.deps, force: true, forceQuota: true })).agents.find(item => item.id === 'codex').profile;
  const refreshed = await refreshProfile();
  assert.equal(refreshed.models[0].name, 'Renamed model');
  assert.deepEqual(resolveExecution(refreshed), resolveExecution(profile));
  f.deps.env.LOCAL_AGENT_FIXTURE = JSON.stringify({ modelCatalogUnavailable: true });
  assert.deepEqual(await refreshProfile(), refreshed);
  f.deps.env.CODEX_HOME = join(f.directory, 'another-codex-home');
  await mkdir(f.deps.env.CODEX_HOME);
  f.deps.env.LOCAL_AGENT_FIXTURE = JSON.stringify({ catalogLabel: 'Different Codex home' });
  const other = (await discoverLocalAgents({ deps: f.deps })).agents.find(item => item.id === 'codex').profile;
  assert.equal(other.models[0].name, 'Different Codex home');
});

test('missing trusted override never falls back to the host CLI; common user bin search needs no shell', async t => {
  const f = await fixture(t);
  for (const id of LOCAL_AGENT_IDS) f.deps.commands[id] = join(f.directory, `missing-${id}`);
  const absent = await discoverLocalAgents({ deps: f.deps });
  assert.ok(absent.agents.every(x => !x.installed && x.version === null && x.setupUrl.startsWith('https://')));
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.execute(), safeError('not_installed'));
  const local = join(f.directory, '.local/bin'); await mkdir(local, { recursive: true });
  await rm(join(f.bin, 'codex'));
  await writeFile(join(local, 'codex'), `#!${process.execPath}\n${FAKE}`, { mode: 0o700 });
  delete f.deps.commands.codex;
  assert.equal((await discoverLocalAgents({ force: true, deps: f.deps })).agents[0].installed, true);
  assert.equal(f.calls[0].command, join(local, 'codex'));
});

for (const quotaMode of ['error', 'timeout']) test(`quota ${quotaMode} preserves model metadata and reaps its owned probe`, async t => {
  const f = await fixture(t, { quotaMode }); f.deps.probeTimeoutMs = 300;
  const result = await discoverLocalAgents({ deps: f.deps });
  const codex = result.agents.find(agent => agent.id === 'codex');
  assert.equal(codex.quota.status, 'unavailable'); assert.equal(codex.quota.reason, 'read_failed');
  assert.equal(codex.auth.status, 'configured');
  assert.ok(!JSON.stringify(result).includes(SECRET));
  assert.equal(f.closed.size, f.calls.length); assert.ok(f.maxActive() <= 2);
});

test('version failure and authentication remain separate; malformed/overflow output never becomes auth or text', async t => {
  const f = await fixture(t, { mode: 'probe-overflow' });
  const state = await discoverLocalAgents({ deps: f.deps });
  assert.equal(state.agents[0].installed, true); assert.equal(state.agents[0].version, null);
  assert.equal(state.agents[0].auth.status, 'configured');
  f.setMode('malformed-auth');
  assert.equal((await discoverLocalAgents({ force: true, deps: f.deps })).agents[1].auth.status, 'unknown');
  await assert.rejects(f.execute('claude'), safeError('authentication_unknown'));
  assert.ok(!JSON.stringify(state).includes(SECRET));
});

test('Claude auth exports only loggedIn meaning and a fixed authMethod enum', async t => {
  const f = await fixture(t, { mode: 'malicious-auth' });
  const state = await discoverLocalAgents({ deps: f.deps });
  assert.deepEqual(state.agents[1].auth, { status: 'configured' });
  assert.ok(!JSON.stringify(state).includes(SECRET));
});

test('both logged-out agents stop before a prompt or login invocation', async t => {
  const f = await fixture(t, { mode: 'logged-out' });
  for (const id of ['codex', 'claude']) await assert.rejects(f.execute(id), safeError('authentication_required'));
  await assert.rejects(access(f.trace));
  assert.ok(f.calls.every(x => x.args[1] === 'status'));
});

test('Codex execution sends stdin without shell, awaits real completion, and parses only assistant plus completed-turn events', async t => {
  const f = await fixture(t, { mode: 'delayed' }), events = [], start = Date.now();
  const result = await f.execute('codex', { onEvent: event => events.push(event) });
  assert.ok(Date.now() - start >= 100); assert.equal(result.markdown, '# 合成文档\n\nActual fixture result.');
  assert.deepEqual(result.identity, { id: 'codex', name: 'Codex', version: '2.1.123', model: null, provider: 'openai', thinking: 'low', authentication: 'configured' });
  assert.equal(result.verification.externalEffectsVerified, false);
  const trace = JSON.parse(await readFile(f.trace));
  assert.equal(trace.input, 'Only this synthetic prompt; $(not a shell command)'); assert.equal(trace.cwd, await realpath(f.workspace));
  assert.deepEqual(trace.args, ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-C', f.workspace, '-', '-c', 'model_provider="openai"', '-c', 'model_reasoning_effort="low"']);
  assert.deepEqual(events, [{ type: 'started', agentId: 'codex' }, { type: 'progress', agentId: 'codex', phase: 'writing', text: result.markdown }, { type: 'completed', agentId: 'codex' }]);
  assert.ok(f.closed.has(trace.pid)); assert.equal(f.calls.at(-1).options.detached, process.platform !== 'win32');
});

test('Claude uses fixed no-tool/no-MCP noninteractive options without a model/provider override', async t => {
  const f = await fixture(t);
  const result = await f.execute('claude'); const { args, input } = JSON.parse(await readFile(f.trace));
  assert.equal(result.identity.authMethod, 'claude.ai'); assert.match(result.markdown, /Actual fixture result/);
  for (const flag of ['--safe-mode', '--print', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(args.includes(flag));
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(args[args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.equal(args[args.indexOf('--disallowedTools') + 1], 'mcp__*');
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
  assert.ok(!args.some(x => /bypass|dangerously|fallback|--model|--provider/.test(x)));
  assert.ok(input.includes('synthetic prompt'));
});

test('old Claude without required safety flags fails before any model invocation', async t => {
  const f = await fixture(t, { mode: 'old-cli' });
  await assert.rejects(f.execute('claude'), safeError('unsupported_cli_version'));
  await assert.rejects(access(f.trace));
});

test('Claude broker exposes only the scoped AgentRoom MCP without builtin tools or credentials in arguments', async t => {
  const f = await fixture(t);
  await f.execute('claude', { toolSession: { endpoint: 'http://127.0.0.1:12345/s/abcdef', token: 'synthetic-session-secret', toolNames: ['mcp_search', 'mcp_request'] } });
  const { args } = JSON.parse(await readFile(f.trace));
  const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  assert.deepEqual(Object.keys(config.mcpServers), ['agentroom']);
  assert.equal(args.includes('--safe-mode'), false, 'safe-mode disables even the explicitly supplied MCP server');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__agentroom__mcp_search,mcp__agentroom__mcp_request');
  assert.equal(args.includes('--disallowedTools'), false);
  assert.ok(!JSON.stringify(args).includes('synthetic-session-secret'));
  assert.ok(!JSON.stringify(config).includes('synthetic-session-secret'));
  assert.match(config.mcpServers.agentroom.args[0], /agentroom-tool-proxy\.mjs$/);
});

test('Codex accepts a completed response after a recoverable stream error', async t => {
  const f = await fixture(t, { mode: 'recovered-stream-error' });
  const result = await f.execute('codex');
  assert.match(result.markdown, /Actual fixture result/);
  assert.ok(!JSON.stringify(result).includes(SECRET));
});

test('Codex classifies a failed provider connection separately from an empty completed reply', async t => {
  const f = await fixture(t, { mode: 'codex-transport-error' });
  await assert.rejects(f.execute(), safeError('provider_unreachable'));
  f.setMode('codex-empty-reply');
  await assert.rejects(f.execute(), safeError('reply_missing'));
});

test('generic Codex failure events keep known provider errors from stderr', async t => {
  const f = await fixture(t, { mode: 'codex-quota-stderr' });
  await assert.rejects(f.execute(), safeError('provider_limit'));
});

test('malicious, incomplete, and failed structured output cannot turn stderr or tool results into a report', async t => {
  const f = await fixture(t);
  for (const mode of ['malicious-output', 'failed-event', 'incomplete', 'terminal-stream-error']) {
    f.setMode(mode);
    await assert.rejects(f.execute('codex'), safeError('execution_failed'));
  }
  f.setMode('failed-event'); await assert.rejects(f.execute('claude'), safeError('execution_failed'));
  f.setMode('quota'); await assert.rejects(f.execute(), safeError('provider_limit'));
});

test('oversized execution output stops its own child and never resolves as Markdown', async t => {
  const f = await fixture(t, { mode: 'overflow' }); f.deps.maxOutputBytes = 1024;
  await assert.rejects(f.execute(), safeError('output_limit'));
  const trace = JSON.parse(await readFile(f.trace)); assert.ok(f.closed.has(trace.pid));
});

test('execution timeout signals only its detached process group, escalates and awaits close', async t => {
  const f = await fixture(t, { mode: 'hang' });
  f.deps.executionTimeoutMs = 180; f.deps.killGraceMs = 20;
  const signals = [];
  f.deps.kill = (pid, kind) => { signals.push({ pid, kind }); return process.kill(pid, kind); };
  await assert.rejects(f.execute(), safeError('timeout'));
  const trace = JSON.parse(await readFile(f.trace));
  assert.deepEqual(signals.map(x => x.pid), [-trace.pid, -trace.pid]);
  assert.deepEqual(signals.map(x => x.kind), ['SIGTERM', 'SIGKILL']); assert.ok(f.closed.has(trace.pid));
});

test('cancellation before start spawns nothing; cancellation during execution awaits its own child exit', async t => {
  const f = await fixture(t, { mode: 'hang' });
  const before = new AbortController(); before.abort();
  await assert.rejects(f.execute('codex', { signal: before.signal }), safeError('cancelled')); assert.equal(f.calls.length, 0);
  const active = new AbortController();
  const execution = f.execute('codex', { signal: active.signal });
  await until(async () => { try { return Number.isInteger(JSON.parse(await readFile(f.trace)).pid); } catch { return false; } });
  active.abort(); await assert.rejects(execution, safeError('cancelled'));
  const trace = JSON.parse(await readFile(f.trace)); assert.ok(f.closed.has(trace.pid));
});

test('authentication probes have bounded time and unknown state, with no automatic login', async t => {
  const f = await fixture(t, { mode: 'auth-timeout' }); f.deps.probeTimeoutMs = 75; f.deps.killGraceMs = 20;
  const start = Date.now(); const state = await discoverLocalAgents({ deps: f.deps });
  assert.ok(Date.now() - start < 3000);
  assert.equal(state.agents[1].auth.status, 'unknown');
  assert.ok(f.calls.every(x => ['--version', 'auth', 'login', '--mode'].includes(x.args[0])));
  assert.ok(f.calls.filter(x => x.args[0] === 'auth' || x.args[0] === 'login').every(x => x.args[1] === 'status'));
});

test('fixed IDs and unsupported adapters cannot supply executables or arguments', async t => {
  const f = await fixture(t);
  for (const id of ['gemini', 'opencode']) await assert.rejects(f.execute(id), safeError('execution_unsupported'));
  await assert.rejects(f.execute('claude; touch injected'), safeError('unknown_agent'));
  await assert.rejects(f.execute('codex', { workspace: 'relative' }), safeError('invalid_input'));
  await assert.rejects(f.execute('codex', { prompt: '' }), safeError('invalid_input'));
  assert.equal(f.calls.length, 0);
});

test('spawn failures remain safe errors without leaking native stderr or executable paths', async t => {
  const f = await fixture(t);
  f.deps.spawn = () => { throw new Error(SECRET + f.directory); };
  const state = await discoverLocalAgents({ deps: f.deps });
  assert.equal(state.agents[0].installed, true); assert.equal(state.agents[0].auth.status, 'unknown');
  await assert.rejects(f.execute(), safeError('authentication_unknown'));
  assert.ok(!JSON.stringify(state).includes(SECRET));
});

test('a slow but bounded CLI help probe is not mistaken for an unsupported version', async t => {
  const f = await fixture(t, { helpDelayMs: 3000 });
  const result = await f.execute('claude'); assert.match(result.markdown, /Actual fixture result/);
});

test('Gemini discovery recognizes local login metadata without invoking a model or exposing credentials', async t => {
 const f = await fixture(t); await mkdir(join(f.directory, '.gemini'));
 await writeFile(join(f.directory, '.gemini/settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
 await writeFile(join(f.directory, '.gemini/oauth_creds.json'), 'SYNTHETIC_PRIVATE_CREDENTIAL');
 const found = await discoverLocalAgents({ deps: f.deps, force: true });
 assert.equal(found.agents.find(a => a.id === 'gemini').auth.status, 'configured');
 assert.equal(JSON.stringify(found).includes('SYNTHETIC_PRIVATE_CREDENTIAL'), false);
 assert.equal(f.calls.some(c => c.command.endsWith('/gemini') && !c.args.includes('--version')), false);
 await rm(join(f.directory, '.gemini/oauth_creds.json'));
 assert.equal((await discoverLocalAgents({ deps: f.deps, force: true })).agents.find(a => a.id === 'gemini').auth.status, 'required');
});

test('desktop requests only enable native shell when their grant allows tools', async t => {
  const f = await fixture(t);
  await f.execute('codex', { deviceAccess: 'chat' });
  const textOnly = f.calls.find(call => call.args[0] === 'exec').args;
  assert.equal(textOnly[textOnly.indexOf('-s') + 1], 'read-only');
  assert.ok(textOnly.includes('shell_tool') && textOnly.includes('unified_exec'));
  assert.ok(textOnly.includes('mcp_servers={"unrelated-service"={enabled=false}}'));

  await f.execute('codex', { deviceAccess: 'tools' });
  const trustedCodex = f.calls.filter(call => call.args[0] === 'exec').at(-1).args;
  assert.equal(trustedCodex[trustedCodex.indexOf('-s') + 1], 'workspace-write');
  assert.ok(!trustedCodex.includes('shell_tool'));
  assert.ok(trustedCodex.includes('mcp_servers={"unrelated-service"={enabled=false}}'));

  await f.execute('claude', { deviceAccess: 'tools' });
  const trustedClaude = f.calls.find(call => call.args.includes('--print')).args;
  assert.ok(trustedClaude[trustedClaude.indexOf('--tools') + 1].split(',').includes('Bash'));
  assert.equal(trustedClaude[trustedClaude.indexOf('--permission-mode') + 1], 'acceptEdits');
});

test('provider model rejection is reported without disclosing the provider response', async t => {
  const f = await fixture(t, { mode: 'model-not-found' });
  await assert.rejects(f.execute('codex', { deviceAccess: 'tools' }), safeError('model_unavailable'));
});

test('Codex project execution disables project config and inventories MCP from the actual directory', async t => {
  const f = await fixture(t, { mcpServers: [{ name: 'project-service', enabled: true }] });
  await f.execute('codex', { workingProject: true,
    toolSession: { endpoint: 'http://127.0.0.1:12345/s/abcdef', token: 'synthetic' } });
  const cwd = await realpath(f.workspace);
  const inventory = f.calls.find(call => call.args[0] === 'mcp');
  const execution = f.calls.find(call => call.args[0] === 'exec');
  const setting = `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`;
  assert.equal(inventory.options.cwd, cwd);
  assert.ok(inventory.args.includes(setting));
  assert.ok(execution.args.includes(setting));
  assert.ok(inventory.args.includes('project_root_markers=[]'));
  assert.ok(execution.args.includes('project_root_markers=[]'));
  assert.ok(execution.args.includes('--ignore-rules'));
  assert.ok(execution.args.includes('mcp_servers={"project-service"={enabled=false}}'));
  assert.ok(execution.args.some((arg, index) => arg === '--disable' && execution.args[index + 1] === 'hooks'));
});

test('Claude project execution retains user settings and excludes repository settings', async t => {
  const f = await fixture(t);
  await f.execute('claude', { workingProject: true,
    toolSession: { endpoint: 'http://127.0.0.1:12345/s/abcdef', token: 'synthetic', toolNames: ['project_read'] } });
  const call = f.calls.find(item => item.args.includes('--print'));
  assert.ok(call.args.some((arg, index) => arg === '--setting-sources' && call.args[index + 1] === 'user'));
  assert.ok(call.args.includes('--strict-mcp-config'));
  assert.ok(call.args.includes('{"disableAllHooks":true}'));
});

// Windows resolves a bare command name through PATHEXT and its PATH entries may be quoted, but
// Node cannot start a .cmd/.bat without a shell and Windows never prefers an extensionless file.
// The platform is injected so every branch runs on every host.
const SHIM_SCRIPT = '#!' + process.execPath + '\n' + FAKE;
async function shimFixture(t, platform, files, { quoted = false, override, folder = 'tools' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'agentstudio-local-agent-shim-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, folder);
  await mkdir(bin);
  for (const name of files) await writeFile(join(bin, name), SHIM_SCRIPT, { mode: 0o700 });
  const env = { PATH: quoted ? '"' + bin + '"' : bin, PATHEXT: '.COM;.EXE;.BAT;.CMD',
    LOCAL_AGENT_FIXTURE: JSON.stringify({ version: '0.163.0' }) };
  const calls = [];
  const deps = { home: directory, platform, env, ...(override ? { commands: { codex: join(bin, override) } } : {}),
    spawn(command, args, options) {
      calls.push({ command, args });
      return spawn(process.execPath, [command, ...args], { ...options, env: { ...options.env, LOCAL_AGENT_FIXTURE: env.LOCAL_AGENT_FIXTURE } });
    } };
  // What a probe actually references: on Windows a .cmd/.bat is started through cmd.exe, so the
  // selected path appears in the wrapper's arguments instead of in the spawn command itself.
  const referenced = () => calls.map(({ command, args }) => [command, ...(args || [])].join(' '));
  return { bin, calls, referenced, deps, detected: () => discoverLocalAgents({ force: true, deps }) };
}
const codexOf = (detected) => detected.agents.find(agent => agent.id === 'codex');

test('Windows discovery selects the PATHEXT executable over an extensionless shim', async t => {
  const f = await shimFixture(t, 'win32', ['codex', 'codex.exe', 'codex.ps1'], { quoted: true });
  const codex = codexOf(await f.detected());
  assert.equal(codex.installed, true);
  assert.equal(codex.version, '0.163.0');
  const referenced = f.referenced();
  assert.ok(referenced.length > 0);
  assert.ok(referenced.every(text => text.includes(join(f.bin, 'codex.exe'))), referenced.join(' | '));
  assert.ok(referenced.every(text => !text.split(/["\s]/).includes(join(f.bin, 'codex'))), referenced.join(' | '));
});

test('Windows discovery selects a .cmd shim and never the extensionless sibling', async t => {
  const f = await shimFixture(t, 'win32', ['codex', 'codex.cmd', 'codex.ps1']);
  assert.equal(codexOf(await f.detected()).installed, true);
  const referenced = f.referenced();
  assert.ok(referenced.length > 0);
  assert.ok(referenced.every(text => text.includes(join(f.bin, 'codex.cmd'))), referenced.join(' | '));
  assert.ok(referenced.every(text => !text.split(/["\s]/).includes(join(f.bin, 'codex'))), referenced.join(' | '));
});

test('POSIX discovery keeps exact command names and ignores PATHEXT shims', async t => {
  const f = await shimFixture(t, 'linux', ['codex.cmd']);
  assert.equal(codexOf(await f.detected()).installed, false);
});

test('POSIX discovery still rejects a quoted PATH entry', async t => {
  const f = await shimFixture(t, 'linux', ['codex'], { quoted: true });
  assert.equal(codexOf(await f.detected()).installed, false);
  assert.equal(f.calls.length, 0);
});

test('An explicit command override stays exact and is not expanded', async t => {
  const f = await shimFixture(t, 'win32', ['codex', 'codex.exe'], { override: 'codex' });
  assert.equal(codexOf(await f.detected()).installed, true);
  const referenced = f.referenced();
  assert.ok(referenced.length > 0);
  assert.ok(referenced.every(text => text.includes(join(f.bin, 'codex'))), referenced.join(' | '));
  assert.ok(referenced.every(text => !text.includes(join(f.bin, 'codex.exe'))), referenced.join(' | '));
});

test('Windows discovery skips a PATH .cmd whose path cmd.exe could rewrite', async t => {
  const f = await shimFixture(t, 'win32', ['codex.cmd'], { folder: 'tools%dir' });
  assert.equal(codexOf(await f.detected()).installed, false);
  assert.equal(f.calls.length, 0);
});

test('An explicit unsafe .cmd override is kept and fails with the refusal', async t => {
  const f = await shimFixture(t, 'win32', ['bad%name.cmd'], { override: 'bad%name.cmd' });
  const codex = codexOf(await f.detected());
  assert.equal(codex.installed, true);
  assert.equal(codex.version, null);
  assert.equal(f.calls.length, 0);
});

test('Windows shell-script helpers refuse what cmd.exe would rewrite', () => {
  assert.equal(windowsShellScript('C:\\tools\\codex.cmd', 'win32'), true);
  assert.equal(windowsShellScript('C:\\tools\\codex.BAT', 'win32'), true);
  assert.equal(windowsShellScript('C:\\tools\\codex.exe', 'win32'), false);
  assert.equal(windowsShellScript('/usr/bin/codex.cmd', 'linux'), false);
  for (const value of ['%PATH%', 'a%b%c', 'a"b', 'x" & echo PWNED & "y', 'a\nb', 'a\rb', 'a\tb', 'a\u0000b']) {
    assert.equal(windowsShellArgument(value), false, value);
    assert.throws(() => windowsShellSpawn('C:\\a b\\shim.cmd', [value], {}), { code: 'windows_shell_argument_unsupported' }, value);
  }
  assert.throws(() => windowsShellSpawn('C:\\a b\\shim.cmd', ['--version'], {}).args && windowsShellSpawn('bad%path.cmd', ['--version'], {}),
    { code: 'windows_shell_argument_unsupported' });
  assert.throws(() => windowsShellSpawn('C:\\a b\\shim.cmd', ['x'.repeat(9000)], {}), { code: 'windows_shell_argument_unsupported' });
  for (const value of ['plain', 'a b', 'a&b', 'a|b', 'a>b', 'a^b', 'a\\b', 'ünïcode', '--version']) assert.equal(windowsShellArgument(value), true, value);
  assert.equal(quoteWindowsArgument('plain'), '"plain"');
  assert.equal(quoteWindowsArgument('trailing\\'), '"trailing\\\\"');
  assert.equal(quoteWindowsArgument('back\\slash'), '"back\\slash"');
  assert.equal(windowsShellCommandLine('C:\\a b\\shim.cmd', ['--version']), '""C:\\a b\\shim.cmd" "--version""');
  const triple = windowsShellSpawn('C:\\a b\\shim.cmd', ['--version'], { ComSpec: 'C:\\Windows\\system32\\cmd.exe' });
  assert.equal(triple.command, 'C:\\Windows\\system32\\cmd.exe');
  assert.deepEqual(triple.args, ['/d', '/v:off', '/s', '/c', '""C:\\a b\\shim.cmd" "--version""']);
  assert.equal(triple.options.windowsVerbatimArguments, true);
  assert.equal(windowsShellSpawn('x.cmd', [], {}).command, 'cmd.exe');
});

test('a .cmd shim receives its arguments unchanged through cmd.exe', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentstudio-local-agent-cmdshim-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const shim = join(directory, 'shim.cmd');
  await writeFile(shim, '@ECHO off\r\nnode "%~dp0\\echo.js" %*\r\n');
  await writeFile(join(directory, 'echo.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const args = ['a b', 'a&b', 'a|b', 'a>b', 'a^b', 'back\\slash', 'ünïcode', '--version'];
  const shell = windowsShellSpawn(shim, args, process.env);
  const output = await new Promise((resolve, reject) => {
    const child = spawn(shell.command, shell.args, { ...shell.options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.once('error', reject);
    child.once('close', () => resolve(out));
  });
  assert.deepEqual(JSON.parse(output), args);
});
