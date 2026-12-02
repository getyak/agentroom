import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createAgentNode } from '../apps/personal/server/agent-node.mjs';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';

const [expectedPlatform, scratch, modelServer, modelFile] = process.argv.slice(2);
const kernel = release();
assert.equal(process.platform, 'linux');
assert.equal(expectedPlatform, /wsl2|microsoft-standard/i.test(kernel) ? 'wsl2' : 'linux');
const work = await mkdtemp(join(scratch, 'browser-journey-'));
const { chromium, expect } = createRequire(new URL('../apps/desktop/package.json', import.meta.url))('@playwright/test');
const exec = promisify(execFile);
const email = 'runner-owner@example.test';
const model = 'qwen2.5-0.5b-instruct';
const contextWindow = 32_768;
const generationLimit = 512;
const prompt = 'What is the English word for the number after three? Reply with just one word.';
const remotePrompt = 'The experiment record lists the label RIVER-26. What label does the experiment record list?';
const piConfig = join(work, 'pi');
const runnerPath = join(work, 'agentroom-runner', 'runner.mjs');
const stateDir = join(work, 'runner-state');
const friendsData = join(work, 'friends-db');
const children = [];
const modelRequests = [];

await mkdir(piConfig, { mode: 0o700 });

async function loopbackPort() {
  const socket = createServer();
  await new Promise((ok, fail) => {
    socket.once('error', fail);
    socket.listen(0, '127.0.0.1', ok);
  });
  const { port } = socket.address();
  await new Promise((ok, fail) => socket.close(error => error ? fail(error) : ok()));
  return port;
}

function start(command, args, options, onLine) {
  const child = spawn(command, args, { ...options, stdio: onLine ? ['ignore', 'pipe', 'pipe'] : 'ignore' });
  if (onLine) for (const input of [child.stdout, child.stderr]) createInterface({ input }).on('line', onLine);
  const finished = new Promise(done => {
    child.once('error', error => done(error.code));
    child.once('close', (code, signal) => done(code ?? signal));
  });
  children.push({ child, finished });
  return finished;
}

let completedModelRequests = 0;
function observeModelRequest(line) {
  const request = line.match(/\b(GET|POST) (\/health|\/v1\/chat\/completions) \S+ (\d{3})\b/);
  if (request) {
    const [, method, endpoint, status] = request;
    modelRequests.push({ method, endpoint, status: Number(status) });
    if (method === 'POST' && endpoint === '/v1/chat/completions' && status === '200') completedModelRequests++;
  }
  if (modelRequests.length > 12) modelRequests.shift();
}

async function verifyModel() {
  const response = await fetch(modelOrigin + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 32, temperature: 0 }),
  });
  const payload = await response.json().catch(() => null);
  const result = payload?.choices?.[0];
  const finishReason = ['stop', 'length'].includes(result?.finish_reason) ? result.finish_reason : null;
  const replyPresent = typeof result?.message?.content === 'string' && Boolean(result.message.content.trim());
  console.log('Local model preflight', JSON.stringify({ status: response.status, finishReason, replyPresent }));
  assert.ok(response.ok && finishReason && replyPresent, 'llama.cpp did not return a valid local model completion');
}

async function inspectDirectPi() {
  const command = exec('pi', ['--mode', 'json', '--print', '--no-session', '--no-tools', '--no-extensions', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline', '--provider', 'local-qwen',
    '--model', model, '--thinking', 'off'], { env: runnerEnv, cwd: work, timeout: 60_000 });
  command.child.stdin.on('error', () => {});
  command.child.stdin.end(prompt);
  const result = await command.catch(error => error);
  const events = String(result.stdout ?? '').split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; }
    catch { return []; }
  });
  const message = events.findLast(event => event?.type === 'message_end' && event.message?.role === 'assistant')?.message;
  const error = message?.errorMessage ?? '';
  const category = /connect|socket|fetch failed/i.test(error) ? 'connection' : /context|token limit/i.test(error) ? 'context_limit' :
    /unsupported|invalid|not recognized/i.test(error) ? 'incompatible_request' : error ? 'provider_error' : null;
  console.log('Direct Pi diagnostic', JSON.stringify({ exit: result instanceof Error ? result.code ?? null : 0, signal: result.signal ?? null,
    settled: events.some(event => event?.type === 'agent_settled'), ended: events.some(event => event?.type === 'agent_end'),
    stopReason: ['stop', 'length', 'error', 'aborted', 'toolUse'].includes(message?.stopReason) ? message.stopReason : null,
    providerStatus: error.match(/\b(400|401|403|404|429|500|503)\b/)?.[1], category,
    replyPresent: message?.content?.some(part => part.type === 'text' && part.text?.trim()) ?? false,
    modelRequests,
  }));
}

async function runCLI(args, input) {
  const command = exec(process.execPath, [runnerPath, ...args, '--state-dir', stateDir], {
    env: runnerEnv, cwd: dirname(runnerPath), timeout: 30_000,
  });
  command.child.stdin.on('error', () => {});
  command.child.stdin.end(input);
  return (await command).stdout;
}

async function verifyRunner(page, origin) {
  await page.getByTestId('web-nav-agents').click();
  const panel = page.getByTestId('runner-panel');
  const download = page.waitForEvent('download');
  await panel.getByTestId('runner-download').click();
  const archive = join(work, 'agentroom-runner.tar.gz');
  await (await download).saveAs(archive);
  await exec('tar', ['-xzf', archive, '-C', work]);
  const doctor = JSON.parse(await runCLI(['doctor', '--harness', 'pi', '--json']));
  assert.equal(doctor.platform, expectedPlatform);
  assert.deepEqual(doctor.harnesses, [{ id: 'pi', requiredVersion: '0.85.1', status: 'ready' }]);
  assert.equal(doctor.pairing.status, 'unpaired');

  await panel.getByTestId('runner-pair-start').click();
  await panel.getByTestId('runner-harness').selectOption('pi');
  const pairCode = await panel.getByTestId('runner-pair-code').inputValue();
  await runCLI(['pair', '--harness', 'pi', '--origin', origin, '--name', 'Real model runner'], pairCode + '\n');
  const runnerProcess = start(process.execPath, [runnerPath, 'run', '--state-dir', stateDir], { env: runnerEnv, cwd: dirname(runnerPath) });
  let runnerExit;
  void runnerProcess.then(code => { runnerExit = code; });
  const runner = panel.getByTestId(/^runner-open-/);
  await Promise.race([
    expect(runner).toContainText('Pi · 在线 · 就绪', { timeout: 30_000 }),
    runnerProcess.then(code => { throw new Error(`Pi runner exited before readiness (${code})`); }),
  ]);
  await runner.click();
  const chat = page.getByTestId('runner-chat');
  const requestCount = completedModelRequests;
  const runnerPrompt = 'Read this reference code back to me. The reference code is SUMMIT-48.';
  await chat.getByTestId('runner-message').fill(runnerPrompt);
  await chat.getByTestId('runner-send').click();
  const reply = chat.getByTestId(/^runner-reply-/);
  await expect(reply).toHaveCount(1, { timeout: 90_000 });
  const modelReply = (await reply.innerText()).trim();
  assert.ok(modelReply, 'The actual runner reply is empty');
  await expect.poll(() => completedModelRequests, { timeout: 15_000 }).toBeGreaterThan(requestCount);
  await expect(page).toHaveURL(/\?runner=/);
  await page.reload();
  await expect(chat.getByTestId('runner-messages')).toContainText(runnerPrompt);
  await expect(reply).toHaveText(modelReply, { useInnerText: true });
  assert.equal(runnerExit, undefined, 'The paired runner had already exited before revocation');
  await chat.getByTestId('runner-ask-revoke').click();
  await chat.getByTestId('runner-revoke').click();
  await expect(chat).toContainText('已撤销');
  await expect(chat.getByTestId('runner-send')).toHaveCount(0);
  await expect.poll(() => runnerExit, { timeout: 15_000, message: 'Wait for the revoked runner process to exit' }).toBe(1);
  const revoked = JSON.parse(await runCLI(['doctor', '--harness', 'pi', '--json']));
  assert.equal(revoked.pairing.status, 'revoked');
  console.log('PASS downloaded runner, pairing, real Pi model reply, reload persistence, and revocation with process exit');
}

async function verifyA2A(page) {
  await page.getByTestId('web-nav-agents').click();
  await page.getByTestId('web-agent-open').click();
  const remoteChat = page.getByTestId('web-agent-chat');
  await remoteChat.getByTestId('web-agent-input').fill(remotePrompt);
  await remoteChat.getByTestId('web-agent-send').click();
  const remoteTurn = remoteChat.getByTestId('web-agent-turn');
  await expect(remoteTurn.getByTestId('web-agent-message')).toHaveCount(2, { timeout: 90_000 });
  await expect(remoteTurn.getByTestId('web-agent-message').last()).toContainText(/\bRIVER-26\b/i);
  await expect(remoteTurn.getByTestId('web-agent-status')).toHaveCount(0);
  console.log('PASS real A2A Agent Node reply');
}

function acceptanceDiagnostics() {
  const db = new DatabaseSync(join(friendsData, 'friends.sqlite'), { readOnly: true });
  try {
    return {
      runner: db.prepare('SELECT status, failure_reason FROM paired_runner_turns').all(),
      remote: db.prepare('SELECT status, task_id IS NOT NULL AS has_task FROM web_agent_turns').all(),
      node: agentNode.store.list('node_task').map(task => ({
        state: task.state, errorCode: task.error?.match(/^Agent execution stopped \(([a-z_]{1,60})\)/)?.[1],
      })),
      modelRequests,
    };
  } finally { db.close(); }
}

const runnerEnv = { PATH: process.env.PATH, HOME: work, TMPDIR: process.env.TMPDIR, PI_CODING_AGENT_DIR: piConfig };
const modelPort = await loopbackPort();
const modelOrigin = `http://127.0.0.1:${modelPort}`;
await writeFile(join(piConfig, 'settings.json'), JSON.stringify({
  defaultProvider: 'local-qwen', defaultModel: model, defaultThinkingLevel: 'off',
}), { mode: 0o600 });
await writeFile(join(piConfig, 'models.json'), JSON.stringify({
  providers: {
    'local-qwen': {
      baseUrl: modelOrigin + '/v1', api: 'openai-completions', apiKey: 'loopback-model',
      models: [{ id: model, name: 'Qwen2.5 0.5B Instruct', reasoning: false, input: ['text'],
        contextWindow, maxTokens: generationLimit, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    },
  },
}), { mode: 0o600 });

let service, agentNode, browser, fixtureCode;
const pageErrors = [];
try {
  const modelProcess = start(modelServer, [
    '--host', '127.0.0.1', '--port', String(modelPort), '--model', modelFile, '--alias', model,
    '--threads', '2', '--ctx-size', String(contextWindow), '--parallel', '1', '--predict', String(generationLimit), '--temp', '0', '--log-verbosity', '4',
  ], { env: { ...runnerEnv, LD_LIBRARY_PATH: dirname(modelServer) } }, observeModelRequest);
  await Promise.race([
    expect.poll(async () => {
      try { return (await fetch(modelOrigin + '/health', { signal: AbortSignal.timeout(1_000) })).ok; }
      catch { return false; }
    }, { timeout: 60_000, message: 'Wait for the loopback llama.cpp model server' }).toBe(true),
    modelProcess.then(code => { throw new Error(`llama.cpp exited before readiness (${code})`); }),
  ]);
  console.log(`Ready ${expectedPlatform} (${kernel}) with llama.cpp and ${model}`);
  await verifyModel();

  const nodeToken = randomBytes(32).toString('base64url');
  agentNode = await createAgentNode({
    agents: ['pi'], token: nodeToken, dataDir: join(work, 'agent-node'), port: 0,
    localAgentDeps: { home: work, env: runnerEnv },
  });
  const { port: nodePort } = await agentNode.listen();
  service = await openFriendsService({
    dataDir: friendsData, staticDir: resolve('apps/personal/dist'),
    webAgents: [{ id: 'remote-pi', name: 'Remote Pi', url: `http://127.0.0.1:${nodePort}/agents/pi`,
      token: nodeToken, emails: [email] }],
    sendCode: async (recipient, code) => {
      assert.equal(recipient, email);
      fixtureCode = code;
    },
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(service.origin + '/app');
  await expect(page.getByTestId('web-sign-in')).toBeVisible();
  await page.getByTestId('friends-account-email').fill(email);
  await page.getByTestId('friends-account-start').click();
  const codeField = page.getByTestId('friends-account-code');
  await expect(codeField).toBeVisible();
  assert.match(fixtureCode, /^\d{6}$/);
  await codeField.fill(fixtureCode);
  await page.getByTestId('friends-account-verify').click();
  await expect(page.getByTestId('web-workspace')).toBeVisible();
  console.log('PASS browser sign-in with a generated fixture OTP');

  const failures = [];
  for (const [name, verify] of [['paired runner', verifyRunner], ['remote A2A', verifyA2A]]) {
    try { await verify(page, service.origin); }
    catch (error) {
      failures.push(error);
      console.error(`FAIL ${name}`, JSON.stringify(acceptanceDiagnostics()));
    }
  }
  if (failures.length) {
    await inspectDirectPi();
    throw new AggregateError(failures, 'Real model acceptance did not complete');
  }
  assert.deepEqual(pageErrors, []);
} finally {
  await browser?.close();
  await service?.close();
  await agentNode?.close();
  for (const { child, finished } of children.reverse()) {
    child.kill('SIGTERM');
    const stopped = await Promise.race([finished.then(() => true), delay(5_000, false, { ref: false })]);
    if (!stopped) { child.kill('SIGKILL'); await finished; }
  }
}
