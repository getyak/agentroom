import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launchDesktopTest, requireDisposableUpgradeRunner } from './desktop-test-env.mjs';
import { macRelease, verifyGitHubAssets, verifyReleaseFiles } from './publish-mac.mjs';

const runnerTemp = requireDisposableUpgradeRunner();
const profile = join(homedir(), 'Library/Application Support/AgentStudio');
assert.equal(existsSync(profile), false, 'The runner default Pile In profile must not exist');
const previous = '0.2.0-alpha.16';
const target = '0.2.0-alpha.17';
assert.equal(process.argv[2], 'v' + target);
const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { expect } = require('@playwright/test');
const { _electron } = createRequire(require.resolve('@playwright/test'))('playwright');
const staged = await mkdtemp(join(runnerTemp, 'pile-in-bridge-'));
const run = (executable, args) => execFileSync(executable, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const plist = (bundle, key) => run('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, join(bundle, 'Contents/Info.plist')]);
const data = bundle => readFile(join(bundle, 'Contents/Resources/app/out/main/build-info.json'), 'utf8').then(JSON.parse);

function bundleSignature(bundle) {
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  const raw = spawnSync('/usr/bin/codesign', ['-dvv', bundle], { encoding: 'utf8' });
  assert.equal(raw.status, 0);
  assert.match(raw.stderr, /^Authority=Developer ID Application: /m);
  assert.match(raw.stderr, /flags=[^\n]*runtime/);
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(raw.stderr)?.[1];
  assert.ok(team, 'Missing Developer ID team identity');
  run('/usr/bin/xcrun', ['stapler', 'validate', bundle]);
  return team;
}

async function verifyBundle(bundle, version, revision) {
  assert.equal(plist(bundle, 'CFBundleIdentifier'), 'com.cubxxw.agentstudio');
  assert.equal(plist(bundle, 'AgentRoomUpdateArchitecture'), 'arm64');
  assert.equal(plist(bundle, 'CFBundleShortVersionString'), version);
  assert.equal((await data(bundle)).revision, revision);
  return bundleSignature(bundle);
}

async function release(version) {
  const tag = `v${version}`;
  const metadata = await fetch(`https://api.github.com/repos/getyak/agentroom/releases/tags/${tag}`, {
    redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Pile-In-Bridge-Acceptance' },
  });
  assert.ok(metadata.ok, `Unable to read the signed release ${tag} (${metadata.status})`);
  const revision = run('/usr/bin/git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]);
  const releaseTarget = macRelease(tag, version);
  const folder = join(runnerTemp, 'signed-bridge-assets', tag);
  const files = await verifyReleaseFiles(folder, releaseTarget, revision);
  verifyGitHubAssets(await metadata.json(), releaseTarget, files, false);
  const directory = join(staged, tag);
  await mkdir(directory);
  run('/usr/bin/ditto', ['-x', '-k', join(folder, releaseTarget.asset), directory]);
  const bundle = join(directory, 'AgentRoom.app');
  return { revision, bundle, team: await verifyBundle(bundle, version, revision) };
}

const old = await release(previous);
const current = await release(target);
assert.equal(old.team, current.team);
await rename(current.bundle, current.bundle.replace(/\.app$/, '.bundle'));
console.log('PASS Official archive metadata, digests, notarization, compatible Developer ID team and bundle identity');
const executable = join(old.bundle, 'Contents/MacOS/AgentRoom');
const ownerName = 'Pile In synthetic upgrade owner';
let app;
let relaunchedPID;

function stockLaunch(revision) {
  return launchDesktopTest(_electron, {
    executablePath: executable, args: [], env: { ...process.env, AGENTROOM_EXPECTED_BUILD_REF: revision }, timeout: 45000,
  }, { disposableSignedUpgrade: true });
}

function processAtTarget() {
  const lines = run('/bin/ps', ['-axww', '-o', 'pid=,command=']).split('\n');
  return lines.flatMap(line => {
    const [, pid, command] = /^\s*(\d+)\s+(.+)$/.exec(line) ?? [];
    return command === executable || command?.startsWith(executable + ' ') ? [Number(pid)] : [];
  });
}

async function api(page, path) {
  return page.evaluate(async path => {
    const result = await window.agentStudioPersonal.request({ method: 'GET', path });
    if (result.status !== 200) throw new Error(`Workspace request failed: ${result.status}`);
    return result.body;
  }, path);
}

try {
  app = await stockLaunch(old.revision);
  const oldPID = app.process().pid;
  let page = await app.firstWindow();
  await expect(page).toHaveTitle(/^AgentRoom/);
  await expect(page.getByTestId('workspace-guide')).toBeVisible();
  const before = await api(page, '/api/bootstrap');
  await page.getByTestId('workspace-owner-name').fill(ownerName);
  await page.getByTestId('workspace-guide-finish').click();
  await expect(page.getByTestId('workspace-guide-completed')).toBeVisible();
  await expect.poll(async () => (await api(page, '/api/bootstrap')).workspace.displayName).toBe(ownerName);
  const imported = await app.evaluate(({ app }) => ({ profile: app.getPath('userData'), version: app.getVersion() }));
  assert.deepEqual(imported, { profile, version: previous });

  // The public IPC can inspect scheduled checks and apply an available release.
  await expect.poll(async () => {
    const state = await page.evaluate(() => window.agentStudioPersonal.update({ kind: 'state' }));
    return { phase: state.phase, version: state.targetVersion, manual: state.manual };
  }, { timeout: 60000 }).toEqual({ phase: 'available', version: target, manual: false });
  console.log('PASS Stock previous release selected the signed bridge through GitHub');
  await expect(page.getByTestId('im-update')).toBeVisible();
  const closed = app.waitForEvent('close', { timeout: 480000 });
  await page.evaluate(version => window.agentStudioPersonal.update({ kind: 'apply', version }), target)
    .catch(error => { if (!/closed|destroyed/i.test(String(error))) throw error; });
  await closed;
  app = undefined;

  await expect.poll(async () => {
    try { return (await data(old.bundle)).revision; } catch { return null; }
  }, { timeout: 90000 }).toBe(current.revision);
  assert.equal(await verifyBundle(old.bundle, target, current.revision), current.team);
  assert.equal(plist(old.bundle, 'CFBundleDisplayName'), 'Pile In');
  await expect.poll(() => {
    relaunchedPID = processAtTarget().find(pid => pid !== oldPID);
    return Boolean(relaunchedPID);
  }, { timeout: 60000 }).toBe(true);
  console.log('PASS ShipIt replaced the same signed bundle and relaunched a new process');

  // ShipIt starts a fresh process without Playwright's inspector. Reopen only
  // our exact staged copy under the same verified disposable profile for readback.
  assert.ok(processAtTarget().includes(relaunchedPID));
  process.kill(relaunchedPID, 'SIGTERM');
  await expect.poll(() => processAtTarget()).toEqual([]);
  relaunchedPID = undefined;
  app = await stockLaunch(current.revision);
  page = await app.firstWindow();
  await expect(page).toHaveTitle(/^Pile In/);
  await expect.poll(async () => (await api(page, '/api/bootstrap')).workspace.displayName).toBe(ownerName);
  const after = await api(page, '/api/bootstrap');
  assert.equal(after.workspace.guide.contactId, before.workspace.guide.contactId);
  assert.equal(after.workspace.guide.threadId, before.workspace.guide.threadId);
  const { contacts } = await api(page, '/api/contacts');
  assert.equal(contacts.find(contact => contact.id === after.workspace.guide.contactId)?.name, 'Kit');
  console.log('PASS Upgraded Pile In preserved the synthetic owner and original guide thread and shows Kit');
} finally {
  await app?.close();
  if (relaunchedPID && processAtTarget().includes(relaunchedPID)) process.kill(relaunchedPID, 'SIGTERM');
}
