#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { createPairedRunnerClient, pairedRunnerOrigin, pairedRunnerPlatform, runPairedRunner } from './paired-runner-worker.mjs';

const usage = `AgentRoom 后台运行器（Linux / WSL 2 / macOS，Node.js 22.13+）
  node runner.mjs doctor
  node runner.mjs pair --origin https://<AgentRoom 域名> --harness codex
  node runner.mjs run

选项
  --harness codex|pi     选择当前设备已经配置的本机助手
  --name NAME            网页显示名（可选）
  --state-dir PATH       独立运行器配置目录（可选）
  --json                 doctor 输出 JSON
`;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const versions = { codex: '0.163.0', pi: '0.85.1' };
const harnessNames = { codex: 'Codex', pi: 'Pi' };
const platformNames = { darwin: 'Mac', linux: 'Linux', wsl2: 'Windows (WSL 2)' };
const blockingExecutionErrors = new Set(['not_installed', 'unsupported_cli_version', 'authentication_required', 'authentication_unknown',
  'guest_configuration_unsupported', 'model_unavailable', 'provider_authentication_failed']);
class RunnerSetupError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}
const executions = 'paired_runner_execution';
const executionKey = 'current';
const stopUnconfirmed = () => Object.assign(new RunnerSetupError('原助手进程的停止状态尚未确认。请在本机检查后，再用同一目录启动运行器。'), { code: 'stop_unconfirmed' });

function processAbsent(pid) {
  if (!Number.isInteger(pid) || pid < 2) return false;
  return [pid, -pid].every(target => {
    try { process.kill(target, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  });
}

async function ownerPath(path, directory) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const descriptor = await open(path, flags);
  try {
    const info = await descriptor.stat();
    if (!(directory ? info.isDirectory() : info.isFile()) || (info.mode & 0o077) || info.uid !== process.getuid() ||
        (!directory && info.size > 8192)) {
      throw new RunnerSetupError('运行器配置必须是当前用户拥有的私有文件和目录');
    }
    if (!directory) return JSON.parse(await descriptor.readFile('utf8'));
  } finally {
    await descriptor.close();
  }
}

async function prepareHarness(harness) {
  if (!Object.hasOwn(versions, harness)) throw new RunnerSetupError('请选择本机 Codex 或 Pi');
  const [
    { LOCAL_AGENT_IDS, discoverLocalAgents },
    { readAgentProfile, resolveExecution },
    { codexAuthSource },
    { piGuestBindings },
    { agentBindingIdentity },
  ] = await Promise.all([
    import('./local-agents.mjs'),
    import('./agent-profiles.mjs'),
    import('./codex-isolation.mjs'),
    import('./pi-isolation.mjs'),
    import('./agent-binding-identity.mjs'),
  ]);
  const deps = {
    home: homedir(), env: process.env,
    commands: Object.fromEntries(LOCAL_AGENT_IDS.filter(id => id !== harness).map(id => [id, null])),
  };
  const { agents } = await discoverLocalAgents({ force: true, deps });
  const agent = agents.find(agent => agent.id === harness);
  if (!agent.installed) throw new RunnerSetupError(`在本机 PATH 中找不到 ${harnessNames[harness]}`, 'not_installed');
  if (agent.version !== versions[harness]) throw new RunnerSetupError(`受限网页对话需要 ${harnessNames[harness]} ${versions[harness]}`, 'unsupported_version');
  if (agent.auth.status !== 'configured') throw new RunnerSetupError(`请在本机检查 ${harnessNames[harness]} 登录和模型配置`, 'configuration_required');
  let execution;
  try { execution = resolveExecution(agent.profile); }
  catch { throw new RunnerSetupError('请在本机助手中保存默认模型和所需的思考深度', 'configuration_required'); }
  const binding = async () => {
    if (harness === 'codex') {
      if (execution.provider !== 'openai') throw new Error();
      await codexAuthSource(deps);
      return { fingerprint: await agentBindingIdentity(harness, deps) };
    }
    const piBinding = (await piGuestBindings(deps)).get(execution.provider);
    if (!piBinding) throw new Error();
    const profile = await readAgentProfile(harness, deps);
    const fingerprint = createHash('sha256').update(JSON.stringify([profile.version, piBinding])).digest('hex');
    return { fingerprint, piBinding };
  };
  try { return { deps, execution, binding, ...await binding() }; }
  catch { throw new RunnerSetupError('本机助手的认证或提供商暂不支持隔离运行，请检查本机配置', 'configuration_required'); }
}

async function readConfig(path, configPath) {
  try { await ownerPath(path, true); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let config;
  try { config = await ownerPath(configPath, false); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!config || !tokenPattern.test(config.token || '') || !uuidPattern.test(config.id || '') ||
      !Object.hasOwn(versions, config.harness) || !/^[a-f0-9]{64}$/.test(config.fingerprint || '')) {
    throw new RunnerSetupError('运行器配对信息无效，请重新配对');
  }
  try { pairedRunnerOrigin(config.origin); }
  catch { throw new RunnerSetupError('运行器配置中的源站无效，请重新配对'); }
  return config;
}

async function doctor(path, configPath, platform, values) {
  const config = await readConfig(path, configPath);
  if (values.harness && !Object.hasOwn(versions, values.harness)) throw new RunnerSetupError('请选择本机 Codex 或 Pi');
  const candidates = new Map();
  const harnesses = await Promise.all((values.harness ? [values.harness] : Object.keys(versions)).map(async id => {
    try {
      const checked = await prepareHarness(id);
      candidates.set(id, checked.fingerprint);
      return { id, requiredVersion: versions[id], status: 'ready' };
    } catch (error) {
      const status = error instanceof RunnerSetupError ? error.code : 'check_failed';
      const message = error instanceof RunnerSetupError ? error.message : '无法读取本机助手状态';
      return { id, requiredVersion: versions[id], status, message };
    }
  }));
  let pairing = { status: 'unpaired' };
  if (config) {
    const client = createPairedRunnerClient(config.origin, config.token);
    try {
      const { runner } = await client.act('probe');
      const checkedBinding = !values.harness || values.harness === config.harness;
      const changed = checkedBinding && candidates.get(config.harness) !== config.fingerprint;
      pairing = { status: changed ? 'configuration_changed' : 'paired', harness: config.harness, runnerStatus: runner.status };
    } catch (error) {
      pairing = { status: [401, 403].includes(error?.status) ? 'revoked' : 'service_unreachable', harness: config.harness };
    }
  }
  if (values.json) {
    process.stdout.write(JSON.stringify({ platform, node: process.versions.node, harnesses, pairing }) + '\n');
    return;
  }
  process.stdout.write(`${platformNames[platform]} · Node.js ${process.versions.node}\n`);
  for (const harness of harnesses) process.stdout.write(`${harnessNames[harness.id]} ${harness.requiredVersion}  ${harness.message || '本机配置可用'}\n`);
  const labels = { unpaired: '尚未配对', paired: '源站已验证配对凭据', configuration_changed: '本机配置已变化，请重新配对',
    revoked: '配对已撤销', service_unreachable: '暂时无法验证 AgentRoom 源站' };
  const statuses = { waiting: '等待首次启动', ready: '运行器在线且就绪', offline: '运行器离线', stopped: '运行器已停止',
    configuration_changed: '运行器配置待检查', stop_unconfirmed: '本机进程停止未确认' };
  process.stdout.write([labels[pairing.status], statuses[pairing.runnerStatus]].filter(Boolean).join(' · ') + '\n');
}

async function writeConfig(path, configPath, config) {
  const temporary = join(path, '.pair-' + randomUUID());
  const descriptor = await open(temporary, 'wx', 0o600);
  try {
    try {
      await descriptor.writeFile(JSON.stringify(config));
      await descriptor.sync();
    } finally {
      await descriptor.close();
    }
    await link(temporary, configPath);
  } finally {
    await unlink(temporary);
  }
}

async function pair(path, configPath, values, platform) {
  let origin;
  try { origin = pairedRunnerOrigin(values.origin); }
  catch { throw new RunnerSetupError('请用 --origin 指定 AgentRoom 的 HTTPS 源站地址'); }
  const { fingerprint } = await prepareHarness(values.harness);
  try {
    await ownerPath(configPath, false);
    throw new RunnerSetupError('这个目录已有配对。可从网页撤销后使用另一个私有配置目录。');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  let code;
  try {
    code = (await reader.question('将网页上显示的一次性配对码粘贴到这里，按回车继续\n> ')).trim();
  } finally {
    reader.close();
  }
  if (!/^[A-Za-z0-9_-]{16}$/.test(code)) throw new RunnerSetupError('请检查一次性配对码');
  const name = values.name || `${platformNames[platform]} · ${harnessNames[values.harness]}`;
  const { runner, token } = await createPairedRunnerClient(origin).act('pair', {
    code, name, harness: values.harness, platform,
  });
  if (!uuidPattern.test(runner?.id || '') || !tokenPattern.test(token || '')) throw new RunnerSetupError('配对服务返回无效的运行器信息');
  await writeConfig(path, configPath, { origin, token, id: runner.id, harness: values.harness, fingerprint });
  process.stdout.write('配对成功，运行 run 子命令启动后台进程。\n');
}

async function run(path, configPath) {
  const config = await readConfig(path, configPath);
  if (!config) throw new RunnerSetupError('先运行 pair 子命令完成配对');
  const client = createPairedRunnerClient(config.origin, config.token);
  const report = status => client.act('report', { status }, AbortSignal.timeout(2500)).catch(() => {});
  const [{ PersonalStore }, { createPlayExecutor }, { executeLocalAgent }] = await Promise.all([
    import('./store.mjs'), import('./play-executor.mjs'), import('./local-agents.mjs'),
  ]);
  const store = new PersonalStore(join(path, 'worker-private'));
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  let executor;
  let bindingChanged = false;
  try {
    const previous = store.get(executions, executionKey);
    if (previous && !processAbsent(previous.pid)) throw stopUnconfirmed();
    if (previous) store.delete(executions, executionKey);
    const prepared = await prepareHarness(config.harness).catch(async error => {
      await report('configuration_changed');
      throw error;
    });
    const { deps, execution, piBinding, binding, fingerprint } = prepared;
    if (fingerprint !== config.fingerprint) {
      bindingChanged = true;
      throw new RunnerSetupError('本机助手的认证或配置已变化，请重新配对');
    }
    const assertBinding = async () => {
      const current = await binding().catch(() => null);
      if (current?.fingerprint === fingerprint) return;
      bindingChanged = true;
      stop.abort();
      throw new Error('当前本机配置已变化');
    };
    executor = createPlayExecutor(store, { deps, folder: 'paired-chat', directoryPattern: /^runner_[0-9a-f-]{36}$/,
      execute: params => executeLocalAgent({ ...params,
        beforeDispatch: async () => {
          await assertBinding();
          params.signal.throwIfAborted();
          if (store.get(executions, executionKey)) throw stopUnconfirmed();
          store.put(executions, { id: executionKey });
        },
        onProcess: ({ pid }) => store.put(executions, { id: executionKey, pid }),
      }),
    });
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    await runPairedRunner({
      client, signal: stop.signal,
      beforePoll: assertBinding,
      onConnectionState: online => process.stdout.write(online ? 'AgentRoom 运行器已连接。\n' : '连接中断，等待重连。\n'),
      execute: async ({ id, messages }, signal) => {
        await assertBinding();
        if (!messages.length || messages.length > 17 || messages.some(message =>
          !message || !['user', 'assistant'].includes(message.role) || typeof message.text !== 'string' ||
          !message.text.trim() || message.text.length > (message.role === 'user' ? 4000 : 12000))) {
          throw new Error('对话内容无效');
        }
        let failure;
        try {
          const result = await executor.execute({ agentName: harnessNames[config.harness], messages }, signal, {
            roomId: 'runner_' + config.id, id, backend: config.harness, executionSnapshot: execution, bindingFingerprint: piBinding,
          });
          return result.markdown;
        } catch (error) {
          failure = error;
          if (blockingExecutionErrors.has(error?.code)) {
            bindingChanged = true;
            stop.abort();
          }
          throw error;
        } finally {
          const dispatched = store.get(executions, executionKey);
          if (dispatched) {
            const noChild = dispatched.pid === undefined && ['cancelled', 'spawn_failed'].includes(failure?.code);
            if (failure?.code === 'stop_unconfirmed' || !noChild && !processAbsent(dispatched.pid)) throw stopUnconfirmed();
            store.delete(executions, executionKey);
          }
        }
      },
    });
    if (bindingChanged) throw new RunnerSetupError('本机助手的认证或配置已变化，请重新配对');
    await report('stopped');
    process.stdout.write('AgentRoom 运行器已停止。\n');
  } catch (error) {
    if (error?.code === 'stop_unconfirmed') await report('stop_unconfirmed');
    else if (bindingChanged) await report('configuration_changed');
    throw error;
  } finally {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    try { await executor?.close(); } finally { store.close(); }
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: {
      origin: { type: 'string' }, harness: { type: 'string' }, name: { type: 'string' },
      'state-dir': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || positionals.length === 0) { process.stdout.write(usage); return; }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 13) throw new RunnerSetupError('运行器需要 Node.js 22.13 或更新版本');
  const [command] = positionals;
  if (positionals.length !== 1 || !['doctor', 'pair', 'run'].includes(command)) throw new RunnerSetupError('使用 doctor、pair、run 或 --help');
  const platform = pairedRunnerPlatform();
  if (!platform) throw new RunnerSetupError('运行器支持 Linux、Windows WSL 2 和 macOS。Windows 用户请在 WSL 2 内运行。');
  const path = resolve(values['state-dir'] || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'agentroom', 'runner'));
  const configPath = join(path, 'pairing.json');
  if (command === 'doctor') await doctor(path, configPath, platform, values);
  else if (command === 'pair') {
    await mkdir(path, { mode: 0o700, recursive: true });
    await ownerPath(path, true);
    await pair(path, configPath, values, platform);
  }
  else await run(path, configPath);
}

main().catch(error => {
  let message = '运行器暂时无法启动或连接，请运行 doctor 检查本机状态。';
  if (error instanceof RunnerSetupError) message = error.message;
  else if (error?.status === 401 || error?.status === 403) message = '运行器的访问权已经失效，请在浏览器里重新配对。';
  else if (error?.code === 'runner_pair_target_mismatch') message = '配对码与当前系统或助手不一致，请核对网页选择与 doctor 输出。';
  else if (error?.status === 404) message = '配对码已过期或使用过，请在浏览器里生成新码。';
  else if (error?.code === 'ERR_MODULE_NOT_FOUND') message = '运行器文件缺失，请重新下载并完整解压。';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});
