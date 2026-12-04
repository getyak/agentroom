import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { launchDesktopTest } from './desktop-test-env.mjs';

const dir = process.env.BRIDGE_DIR;
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
const workspace = join(homedir(), 'Library/Application Support/AgentStudio');
assert.equal(existsSync(workspace), false, 'Expected a clean hosted user');
const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { _electron } = require('@playwright/test');
const oldBundle = join(dir, 'alpha.16', 'AgentRoom.app');
const oldBinary = join(oldBundle, 'Contents/MacOS/AgentRoom');
const built = bundle => JSON.parse(readFileSync(join(bundle, 'Contents/Resources/app/out/main/build-info.json'), 'utf8'));
const version = bundle => execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(bundle, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
const receipt = { oldBuild: built(oldBundle).revision, oldVersion: version(oldBundle) };
assert.equal(receipt.oldVersion, '0.2.0-alpha.16');
const releasedBridge = built(join(dir, 'alpha.17', 'AgentRoom.app')).revision;

// The usual helper still validates the signed executable revision and holds the
// host lock. Use the runner's otherwise-empty real profile because production
// updater code intentionally disables itself for testing profiles and modes.
const normalHostedLaunch = {
  async launch(options) {
    const env = { ...options.env };
    delete env.AGENTROOM_AUTOMATION_MODE;
    delete env.AGENTROOM_EXPECTED_BUILD_REF;
    delete env.AGENTSTUDIO_USER_DATA_DIR;
    return _electron.launch({ ...options, env, timeout: 45000 });
  },
};
const env = { ...process.env, AGENTSTUDIO_USER_DATA_DIR: join(dir, 'unused-test-profile'), AGENTROOM_EXPECTED_BUILD_REF: receipt.oldBuild };
const app = await launchDesktopTest(normalHostedLaunch, { executablePath: oldBinary, env }, { runtimePath: oldBinary });
const waitFor = async (fn, maxMs) => {
  const limit = Date.now() + maxMs;
  while (Date.now() < limit) {
    try { const result = await fn(); if (result) return result; } catch {}
    await delay(1000);
  }
  throw new Error('Timed out awaiting signed bridge readback');
};
try {
  const page = await app.firstWindow();
  await page.getByTestId('im-list-panel').waitFor({ state: 'visible', timeout: 45000 });
  const clientId = 'bridge-qa-welcome-20261204';
  const saved = await page.evaluate(async clientId => {
    return window.agentStudioPersonal.request({ path: '/api/workspace/onboarding', method: 'POST', body: { action: 'complete', name: 'Signed bridge QA', clientId } });
  }, clientId);
  assert.equal(saved.status, 200);
  const update = await waitFor(async () => {
    const state = await page.evaluate(() => window.agentStudioPersonal.update({ kind: 'state' }));
    if (state?.phase === 'available') return state;
    if (state?.phase === 'unsupported') throw new Error('Updater disabled');
  }, 60000);
  assert.equal(update.targetVersion, '0.2.0-alpha.17');
  assert.equal(update.manual, false);
  receipt.updaterCandidate = update;
  await page.evaluate(target => window.agentStudioPersonal.update({ kind: 'apply', version: target }), update.targetVersion).catch(() => {});
  await waitFor(() => version(oldBundle) === update.targetVersion, 360000);
  assert.equal(built(oldBundle).revision, releasedBridge);
  execFileSync('codesign', ['--verify', '--deep', '--strict', oldBundle]);
  execFileSync('xcrun', ['stapler', 'validate', oldBundle]);
  receipt.installed = { version: version(oldBundle), revision: built(oldBundle).revision };
  receipt.preservedWorkspace = existsSync(join(workspace, 'personal'));
  assert.equal(receipt.preservedWorkspace, true);
  console.log(JSON.stringify(receipt));
} finally {
  writeFileSync(join(dir, 'upgrade-receipt.json'), JSON.stringify(receipt, null, 2));
  await app.close().catch(() => {});
}
