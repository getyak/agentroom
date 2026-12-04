import { dirname, isAbsolute, join, resolve } from 'node:path';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireDesktop = createRequire(join(sourceRoot, 'apps/desktop/package.json'));

function physicalPath(path) {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(physicalPath(parent), path.slice(parent.length + 1));
}

export function desktopSource(root = sourceRoot) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const head = git(['rev-parse', 'HEAD']).trim();
  const status = git(['status', '--porcelain', '--untracked-files=normal']);
  const hash = createHash('sha256').update(head).update(git(['diff', 'HEAD', '--binary']));
  for (const file of git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).sort()) hash.update(file).update(readFileSync(join(root, file)));
  return { revision: `${head}${status.trim() ? '-dirty' : ''}`, fingerprint: hash.digest('hex'), automation: 1 };
}

/** Native acceptance must never inherit a user's real workspace or mode. */
export function cleanDesktopTestEnv(env) {
  if (typeof env.AGENTSTUDIO_USER_DATA_DIR !== 'string' || !isAbsolute(env.AGENTSTUDIO_USER_DATA_DIR)) throw new Error('Native acceptance requires an explicit absolute test profile');
  for (const key of ['AGENTROOM_USER_DATA_DIR', 'AGENTROOM_PERSONAL_DATA_DIR', 'AGENTSTUDIO_PERSONAL_DATA_DIR', 'AGENTROOM_TEST_MODE', 'PERSONAL_DATA_DIR', 'ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE']) delete env[key];
  return env;
}

let disposableUpgrade;

export function requireDisposableUpgradeRunner() {
  const { GITHUB_ACTIONS, GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_REPOSITORY_ID, RUNNER_ENVIRONMENT, RUNNER_TEMP } = process.env;
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || GITHUB_ACTIONS !== 'true' ||
      GITHUB_EVENT_NAME !== 'workflow_dispatch' || GITHUB_REF !== 'refs/heads/codex/pile-in-upgrade-qa' ||
      GITHUB_REPOSITORY_ID !== '1454990006' || RUNNER_ENVIRONMENT !== 'github-hosted' ||
      !RUNNER_TEMP || !isAbsolute(RUNNER_TEMP)) {
    throw new Error('Signed upgrade acceptance requires the disposable GitHub-hosted Mac workflow');
  }
  return realpathSync(RUNNER_TEMP);
}

function checkDisposableSignedApp(executable, packaged, normal, expected, env) {
  const runnerTemp = requireDisposableUpgradeRunner();
  if (!packaged || !executable.startsWith(runnerTemp + '/') || !expected ||
      (disposableUpgrade ? disposableUpgrade.executable !== executable || disposableUpgrade.reopened || !existsSync(normal)
        : existsSync(normal) || physicalPath(normal) !== normal)) {
    throw new Error('Expected a verified signed bundle in RUNNER_TEMP and a fresh disposable default profile');
  }
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', packaged], { stdio: 'pipe' });
  const signature = spawnSync('/usr/bin/codesign', ['-dvv', packaged], { encoding: 'utf8' });
  if (signature.status !== 0 || !/^Authority=Developer ID Application: /m.test(signature.stderr) ||
      !/^TeamIdentifier=[A-Z0-9]{10}$/m.test(signature.stderr) || !/flags=[^\n]*runtime/.test(signature.stderr)) {
    throw new Error('Expected a hardened Developer ID bundle for signed update acceptance');
  }
  for (const key of Object.keys(env)) {
    if (/^(?:AGENTSTUDIO_|AGENTROOM_|PERSONAL_|ELECTRON_|GH_TOKEN$|GITHUB_TOKEN$)/.test(key)) delete env[key];
  }
  return () => { disposableUpgrade = { executable, reopened: Boolean(disposableUpgrade) }; };
}

/** Check the actual target before starting any executable; old bundles cannot opt in safely. */
export async function launchDesktopTest(electron, options, { lockPath = join(homedir(), '.local/state/agentroom-automation/desktop.lock'), runtimePath, disposableSignedUpgrade = false } = {}) {
  const env = disposableSignedUpgrade ? { ...options.env } : cleanDesktopTestEnv({ ...options.env });
  const normal = resolve(homedir(), 'Library/Application Support/AgentStudio');
  if (!disposableSignedUpgrade) {
    const profile = physicalPath(resolve(env.AGENTSTUDIO_USER_DATA_DIR));
    if (profile === normal || profile.startsWith(`${normal}/`)) throw new Error('Native acceptance cannot use the real workspace');
  }
  const electronRuntime = () => realpathSync(runtimePath || requireDesktop('electron'));
  let executable;
  try { executable = realpathSync(options.executablePath || electronRuntime()); }
  catch { throw new Error('Unknown native test executable; use the pinned Electron runtime or an explicit AgentRoom.app'); }
  const packaged = executable.match(/^(.*\.app)\/Contents\/MacOS\/AgentRoom$/)?.[1];
  if (!packaged && (disposableSignedUpgrade || executable !== electronRuntime())) throw new Error('Unknown native test executable; cannot verify the actual App');
  const appRoot = packaged ? join(packaged, 'Contents/Resources/app') : options.args?.[0];
  let info;
  try { info = JSON.parse(readFileSync(join(appRoot, 'out/main/build-info.json'), 'utf8')); }
  catch { throw new Error('Rebuild this App before native acceptance: build metadata is missing'); }
  if (info.automation !== 1) throw new Error('Rebuild this App with background automation support');
  const pinnedRevision = env.AGENTROOM_EXPECTED_BUILD_REF;
  if (pinnedRevision && !/^[a-f0-9]{40}$/.test(pinnedRevision)) throw new Error('An explicit expected build ref must be a full clean Git SHA; dirty builds require the current source fingerprint');
  const source = pinnedRevision ? undefined : desktopSource();
  const expected = pinnedRevision || source.revision;
  if (info.revision !== expected || (source && info.fingerprint !== source.fingerprint)) throw new Error(`Native automation build mismatch: expected ${expected}, actual ${info.revision}; rebuild the target`);
  const claimDisposableProfile = disposableSignedUpgrade ? checkDisposableSignedApp(executable, packaged, normal, pinnedRevision, env) : null;
  if (!disposableSignedUpgrade) {
    env.AGENTSTUDIO_TEST_NOTIFICATIONS = '1';
    env.AGENTROOM_EXPECTED_BUILD_REF = expected;
    env.AGENTROOM_AUTOMATION_MODE = env.AGENTROOM_AUTOMATION_VISIBLE === '1' ? 'visible' : 'background';
  }
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID(), revision: info.revision });
  let fd;
  try { fd = openSync(lockPath, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw new Error(`Another native test owns ${lockPath}. Wait for it to close; if its recorded PID has exited, remove only this stale lock.`); throw error; }
  try { writeFileSync(fd, owner); } finally { closeSync(fd); }
  const release = () => {
    try { if (readFileSync(lockPath, 'utf8') === owner) unlinkSync(lockPath); } catch { /* Another owner must never be removed. */ }
    process.removeListener('exit', release);
  };
  process.once('exit', release);
  try {
    claimDisposableProfile?.();
    const application = await electron.launch({ ...options, executablePath: executable, env });
    application.once('close', release);
    return application;
  } catch (error) { release(); throw error; }
}
