import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { createPairedRunnerClient, runPairedRunner } from '../apps/personal/server/paired-runner-worker.mjs';

const evidence = process.env.AGENTROOM_EVIDENCE_DIR;
assert.ok(evidence, 'Set AGENTROOM_EVIDENCE_DIR to an isolated evidence directory');
await mkdir(evidence, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(evidence, 'runner-db-'));
const staticDir = resolve(process.env.AGENTROOM_AGENT_CARD_STATIC_DIR || 'apps/personal/dist');
const { chromium, expect } = createRequire(new URL('../apps/desktop/package.json', import.meta.url))('@playwright/test');

const email = 'runner-owner@example.test';
const prompt = '请帮我整理三个周末计划。';
const reply = '去公园散步、在家烤面包、读一本短篇集。';
const errors = [];
const finishedJobs = new Set();
const stop = new AbortController();
let service, browser, run, loginCode;
let executions = 0;

try {
  service = await openFriendsService({
    dataDir, staticDir,
    sendCode: async (recipient, code) => {
      assert.equal(recipient, email);
      loginCode = code;
    },
  });
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) });
  const page = await browser.newPage({ viewport: { width: 820, height: 920 } });
  page.on('pageerror', error => errors.push(error.message));
  const setupUrl = service.origin + '/app?view=agents&setup=runner';
  await page.goto(setupUrl);
  await expect(page.getByTestId('runner-setup')).toHaveCount(0);
  await page.getByTestId('friends-account-email').fill(email);
  await page.getByTestId('friends-account-start').click();
  await expect(page.getByTestId('friends-account-code')).toBeVisible();
  await page.getByTestId('friends-account-code').fill(loginCode);
  await page.getByTestId('friends-account-verify').click();

  const panel = page.getByTestId('runner-panel');
  await expect(page).toHaveURL(setupUrl);
  await expect(panel.getByTestId('runner-setup')).toBeVisible();
  await expect(panel.getByTestId('runner-platform')).toContainText('macOS');
  await expect(panel.getByTestId('runner-platform')).toContainText('Windows');
  await expect(panel.getByTestId('runner-platform')).toContainText('Linux');
  await expect(panel.getByTestId('runner-install-command')).toHaveCount(0);
  await page.screenshot({ path: join(evidence, 'runner-platforms.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  await panel.getByTestId('runner-platform-wsl2').check();
  await expect(panel.getByTestId('runner-wsl-help')).toContainText('wsl --list --verbose');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await panel.getByTestId('runner-setup').scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, 'runner-platform-windows-narrow.png') });
  await panel.getByTestId('runner-harness').selectOption('pi');
  await panel.getByTestId('runner-pair-start').click();
  const pairCommand = panel.getByTestId('runner-pair-command');
  await expect(pairCommand).toHaveValue(/--harness pi$/);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: service.origin });
  await panel.getByTestId('runner-pair-command-copy').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await pairCommand.inputValue());
  await page.setViewportSize({ width: 820, height: 920 });

  await page.goto(service.origin + '/friends');
  await expect(panel).toBeVisible();
  await panel.evaluate(details => { details.open = true; });
  await panel.getByTestId('runner-setup-open').click();
  await expect(panel.getByTestId('runner-pair-code')).toHaveCount(0);
  const mac = panel.getByTestId('runner-platform-darwin');
  await mac.press('Space');
  await expect(mac).toBeChecked();
  await expect(panel.getByTestId('runner-wsl-help')).toHaveCount(0);
  await mac.press('ArrowRight');
  await expect(panel.getByTestId('runner-platform-wsl2')).toBeChecked();
  await expect(panel.getByTestId('runner-wsl-help')).toContainText('wsl --list --verbose');
  await panel.getByTestId('runner-pair-start').click();
  const windowsCode = await panel.getByTestId('runner-pair-code').inputValue();
  await assert.rejects(createPairedRunnerClient(service.origin).act('pair', {
    code: windowsCode, name: 'Wrong platform', harness: 'codex', platform: 'linux',
  }), { status: 409, code: 'runner_pair_target_mismatch' });
  await panel.getByTestId('runner-platform-linux').check();
  await expect(panel.getByTestId('runner-wsl-help')).toHaveCount(0);
  await expect(panel.getByTestId('runner-pair-code')).toHaveCount(0);
  await panel.getByTestId('runner-pair-start').click();
  await expect(panel.getByTestId('runner-pair-code')).toBeVisible();
  await expect(panel.getByTestId('runner-pair-command')).toHaveValue(/runner\.mjs pair .* --harness codex$/);
  await expect(panel.getByTestId('runner-install-command')).toHaveValue(/\/downloads\/agentroom-runner\.tar\.gz/);
  await expect(panel.getByTestId('runner-download')).toHaveAttribute('href', '/downloads/agentroom-runner.tar.gz');
  const code = await panel.getByTestId('runner-pair-code').inputValue();
  const pair = await createPairedRunnerClient(service.origin).act('pair', { code, name: '书房运行器', harness: 'codex', platform: 'linux' });
  const workerClient = createPairedRunnerClient(service.origin, pair.token);
  run = runPairedRunner({
    client: {
      async act(action, fields, signal) {
        const result = await workerClient.act(action, fields, signal);
        if (action === 'finish') finishedJobs.add(fields.jobId);
        return result;
      },
    },
    signal: stop.signal, pollMs: 250,
    execute: async (job, signal) => {
      signal.throwIfAborted();
      executions++;
      assert.deepEqual(job.messages, [{ role: 'user', text: prompt }]);
      return `**${reply}**`;
    },
  }).then(() => null, error => error);
  const runner = panel.getByTestId(`runner-open-${pair.runner.id}`);
  await expect(runner).toContainText('Linux · Codex · 在线', { timeout: 12_000 });
  await runner.click();
  const chat = panel.getByTestId('runner-chat');
  await chat.getByTestId('runner-message').fill(prompt);
  await page.reload();
  await expect(panel).toBeVisible();
  await panel.evaluate(details => { details.open = true; });
  await runner.click();
  await expect(chat.getByTestId('runner-message')).toHaveValue(prompt);
  const held = Promise.withResolvers();
  const seen = Promise.withResolvers();
  const endpoint = service.origin + '/api/agent-runner';
  const hold = async route => {
    if (route.request().method() !== 'POST' || route.request().postDataJSON()?.action !== 'send') return route.fallback();
    seen.resolve();
    await held.promise;
    await route.continue();
  };
  await page.route(endpoint, hold);
  const receipt = page.waitForResponse(response => response.url() === endpoint &&
    response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'send');
  try {
    await chat.getByTestId('runner-send').click();
    await seen.promise;
    await expect(chat.getByTestId('runner-message')).toHaveValue('');
    await expect(chat.getByTestId('runner-pending-message')).toContainText(prompt);
    await chat.getByTestId('runner-message').fill('留给下一条消息的草稿');
  } finally {
    held.resolve();
  }
  const sent = await receipt;
  await page.unroute(endpoint, hold);
  assert.equal(sent.status(), 200);
  const { jobId } = await sent.json();
  assert.ok(jobId);
  await expect.poll(() => finishedJobs.has(jobId), { timeout: 12_000, message: 'Runner acknowledges the submitted job' }).toBe(true);
  // The browser may need another four-second polling cycle after the server records the reply.
  await expect(chat.getByTestId(`runner-reply-${jobId}`)).toHaveText(reply, { timeout: 10_000 });
  await expect(chat.getByTestId('runner-pending-message')).toHaveCount(0);
  await expect(chat.getByTestId('runner-message')).toHaveValue('留给下一条消息的草稿');
  assert.equal(executions, 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(evidence, 'runner-conversation.png'), mask: [panel.getByTestId('runner-pair-code')] });

  // The composer follows the revoke control in keyboard order.
  await chat.getByTestId('runner-message').focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await chat.getByTestId('runner-revoke').click();
  await expect(chat).toContainText('已撤销');
  await expect(chat.getByTestId('runner-send')).toHaveCount(0);
  assert.equal((await run)?.status, 401);
  assert.deepEqual(errors, []);
  console.log('PASS verified Friends browser sign-in, pairing, online state, harness reply, and revocation');
} finally {
  stop.abort();
  await run;
  await browser?.close();
  await service?.close();
  await rm(dataDir, { recursive: true, force: true });
}
