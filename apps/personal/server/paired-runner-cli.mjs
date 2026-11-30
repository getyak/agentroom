#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { createPairedRunnerClient, pairedRunnerOrigin, runPairedRunner } from './paired-runner-worker.mjs';

const usage = `AgentRoom 后台运行器（macOS / Linux，Node.js 22.13+）
  node apps/personal/server/paired-runner-cli.mjs pair --origin https://<好友服务域名> --harness codex
  node apps/personal/server/paired-runner-cli.mjs run

选项
  --harness codex|pi     选择当前设备已经配置的本机助手
  --name NAME            网页显示名（可选）
  --state-dir PATH       独立运行器配置目录（可选）
`;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const versions = { codex: '0.163.0', pi: '0.85.1' };
const harnessNames = { codex: 'Codex', pi: 'Pi' };
class RunnerSetupError extends Error {}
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
  if (!agent.installed || agent.version !== versions[harness]) {
    throw new RunnerSetupError(`本机需要 ${harnessNames[harness]} ${versions[harness]} 才能启用受限网页对话`);
  }
  let execution;
  try { execution = resolveExecution(agent.profile); }
  catch { throw new RunnerSetupError('请在本机助手中保存默认模型和所需的思考深度'); }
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
  catch { throw new RunnerSetupError('本机助手的认证或提供商暂不支持隔离运行，请检查本机配置'); }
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

async function pair(path, configPath, values) {
  let origin;
  try { origin = pairedRunnerOrigin(values.origin); }
  catch { throw new RunnerSetupError('请用 --origin 指定 AgentRoom 好友服务的 HTTPS 源站地址'); }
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
  const name = values.name || `${process.platform === 'darwin' ? 'Mac' : 'Linux'} · ${harnessNames[values.harness]}`;
  const { runner, token } = await createPairedRunnerClient(origin).act('pair', {
    code, name, harness: values.harness, platform: process.platform,
  });
  if (!uuidPattern.test(runner?.id || '') || !tokenPattern.test(token || '')) throw new RunnerSetupError('配对服务返回无效的运行器信息');
  await writeConfig(path, configPath, { origin, token, id: runner.id, harness: values.harness, fingerprint });
  process.stdout.write('配对成功，运行 run 子命令启动后台进程。\n');
}

async function run(path, configPath) {
  let config;
  try { config = await ownerPath(configPath, false); }
  catch (error) { if (error.code !== 'ENOENT') throw error; else throw new RunnerSetupError('先运行 pair 子命令完成配对'); }
  if (!config || !tokenPattern.test(config.token || '') || !uuidPattern.test(config.id || '') || !Object.hasOwn(versions, config.harness)) {
    throw new RunnerSetupError('运行器配对信息无效，请重新配对');
  }
  const client = createPairedRunnerClient(config.origin, config.token);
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
    const { deps, execution, piBinding, binding, fingerprint } = await prepareHarness(config.harness);
    if (fingerprint !== config.fingerprint) throw new RunnerSetupError('本机助手的认证或配置已变化，请重新配对');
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
    process.stdout.write('AgentRoom 运行器已停止。\n');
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
      'state-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || positionals.length === 0) { process.stdout.write(usage); return; }
  if (positionals.length !== 1 || !['pair', 'run'].includes(positionals[0])) throw new RunnerSetupError('使用 pair、run 或 --help');
  if (!['darwin', 'linux'].includes(process.platform)) throw new RunnerSetupError('运行器支持 macOS 和 Linux');
  const path = resolve(values['state-dir'] || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'agentroom', 'runner'));
  await mkdir(path, { mode: 0o700, recursive: true });
  await ownerPath(path, true);
  const configPath = join(path, 'pairing.json');
  if (positionals[0] === 'pair') await pair(path, configPath, values);
  else await run(path, configPath);
}

main().catch(error => {
  let message = '运行器暂时无法启动或连接，请检查本机状态和好友服务。';
  if (error instanceof RunnerSetupError) message = error.message;
  else if (error?.status === 401 || error?.status === 403) message = '运行器的访问权已经失效，请在浏览器里重新配对。';
  else if (error?.status === 404) message = '配对码已过期或使用过，请在浏览器里生成新码。';
  else if (error?.code === 'ERR_MODULE_NOT_FOUND') message = '未找到运行器依赖，请在仓库根目录安装工作区依赖。';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});
