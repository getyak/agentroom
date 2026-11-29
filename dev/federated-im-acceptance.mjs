import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, openSync, closeSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { launchDesktopTest } from './desktop-test-env.mjs';

const root = resolve(import.meta.dirname, '..');
const requireDesktop = createRequire(join(root, 'apps/desktop/package.json'));
const playTest = createRequire(requireDesktop.resolve('@playwright/test'));
const { _electron } = playTest('playwright');
const artifact = process.env.AGENTROOM_EVIDENCE_DIR;
const python = process.env.AGENTROOM_SYNAPSE_PYTHON;
assert(artifact && python, 'Set AGENTROOM_EVIDENCE_DIR and AGENTROOM_SYNAPSE_PYTHON');
const appRoot = resolve(process.env.AGENTROOM_MATRIX_APP_ROOT || join(root, 'apps/desktop'));
const runtimePath = process.env.AGENTROOM_ELECTRON_EXECUTABLE;
const children = [];

async function port() {
  const socket = createServer();
  await new Promise((accept, reject) => socket.once('error', reject).listen(0, '127.0.0.1', accept));
  const address = socket.address().port;
  await new Promise((accept, reject) => socket.close(error => error ? reject(error) : accept()));
  return address;
}

async function waitForServer(endpoint, process) {
  for (let retry = 0; retry < 80; retry++) {
    assert.equal(process.exitCode, null, 'Synapse exited before serving requests');
    try {
      const response = await fetch(`${endpoint}/_matrix/client/versions`, { signal: AbortSignal.timeout(750) });
      if (response.ok) return;
    } catch { /* Startup may still be binding the socket. */ }
    await delay(200);
  }
  throw new Error('Synapse did not become ready');
}

async function homeserver(label) {
  const dir = join(artifact, label);
  mkdirSync(dir, { mode: 0o700 });
  const clientPort = await port(), federationPort = await port();
  const serverName = `127.0.0.1:${federationPort}`;
  const endpoint = `http://127.0.0.1:${clientPort}`;
  const config = join(dir, 'homeserver.yaml');
  const cert = join(dir, 'tls.crt'), key = join(dir, 'tls.key');
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  writeFileSync(config, JSON.stringify({
    server_name: serverName, public_baseurl: `${endpoint}/`, report_stats: false,
    pid_file: join(dir, 'synapse.pid'), signing_key_path: join(dir, 'signing.key'), media_store_path: join(dir, 'media'),
    tls_certificate_path: cert, tls_private_key_path: key,
    suppress_key_server_warning: true, trusted_key_servers: [],
    enable_registration: true, enable_registration_without_verification: true,
    federation_verify_certificates: false, ip_range_blacklist: [],
    database: { name: 'sqlite3', args: { database: join(dir, 'synapse.sqlite') } },
    listeners: [
      { type: 'http', port: clientPort, bind_addresses: ['127.0.0.1'], tls: false, resources: [{ names: ['client'] }] },
      { type: 'http', port: federationPort, bind_addresses: ['127.0.0.1'], tls: true, resources: [{ names: ['federation'] }] },
    ],
  }), { mode: 0o600 });
  execFileSync(python, ['-m', 'synapse.app.homeserver', '--config-path', config, '--generate-keys'], { cwd: dir, stdio: 'ignore' });
  const logs = openSync(join(dir, 'synapse.log'), 'w', 0o600);
  const child = spawn(python, ['-m', 'synapse.app.homeserver', '--config-path', config], {
    cwd: dir, stdio: ['ignore', logs, logs],
  });
  closeSync(logs);
  children.push(child);
  await waitForServer(endpoint, child);
  return { endpoint, account: username => ({ endpoint, username, password: randomBytes(24).toString('base64url'), mxid: `@${username}:${serverName}` }) };
}

async function desktop(label, callback) {
  const profile = join(artifact, `profile-${label}`);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const app = await launchDesktopTest(_electron, {
    args: [appRoot],
    env: { ...process.env, AGENTSTUDIO_USER_DATA_DIR: profile, AGENTSTUDIO_MOCK_KEYCHAIN: '1' },
  }, { runtimePath });
  try {
    let page;
    for (let attempts = 0; attempts < 80 && !page; attempts++) {
      page = app.windows().find(window => window.url().endsWith('/personal/index.html'));
      if (!page) await delay(250);
    }
    assert(page, 'The personal desktop window was not available');
    await page.getByTestId('im-app').waitFor({ timeout: 20_000 });
    try { await callback(page); }
    catch (error) {
      const status = await page.evaluate(() => window.agentStudioPersonal?.matrix({ action: 'status' })).catch(() => null);
      console.error('Matrix desktop fixture', label, JSON.stringify({
        state: status?.state,
        rooms: status?.rooms.map(({ kind, membership, accepted, peerMembership }) => ({ kind, membership, accepted, peerMembership })),
      }));
      throw error;
    }
  } finally { await app.close(); }
}

async function matrixAccount(page, credentials) {
  await page.getByTestId('im-nav-contacts').click();
  await page.getByTestId('matrix-open').click();
  if (credentials) {
    await page.getByTestId('matrix-register-toggle').click();
    await page.getByTestId('matrix-homeserver').fill(credentials.endpoint);
    await page.getByTestId('matrix-username').fill(credentials.username);
    await page.getByTestId('matrix-password').fill(credentials.password).catch(() => { throw new Error('The Matrix password field is unavailable'); });
    await page.getByTestId('matrix-login-submit').click();
  }
  await page.getByTestId('matrix-account').waitFor({ timeout: 25_000 });
}

async function assertMessage(page, text) {
  await page.getByTestId('matrix-message').filter({ hasText: text }).waitFor({ timeout: 30_000 });
}

try {
  const aHome = await homeserver('server-a'), bHome = await homeserver('server-b');
  const a = aHome.account('alice'), b = bHome.account('bob');
  assert.notEqual(a.mxid.split(':').at(-1), b.mxid.split(':').at(-1));
  await desktop('alice', async page => {
    await matrixAccount(page, a);
    await page.getByTestId('matrix-friend-input').fill(b.mxid);
    await page.getByTestId('matrix-friend-send').click();
    await page.getByTestId('matrix-outgoing').waitFor({ timeout: 20_000 });
  });
  await desktop('bob', async page => {
    await matrixAccount(page, b);
    await page.getByTestId('matrix-invitation').filter({ hasText: a.mxid }).getByTestId('matrix-accept').click({ timeout: 30_000 });
    await page.getByTestId('matrix-composer').fill('Federated encrypted reply from Bob', { timeout: 30_000 });
    await page.getByTestId('matrix-send').click();
    await assertMessage(page, 'Federated encrypted reply from Bob');
  });
  await desktop('alice', async page => {
    await matrixAccount(page);
    await page.getByTestId('personal-modal').getByTestId('matrix-room-row').filter({ hasText: b.mxid }).click({ timeout: 30_000 });
    await assertMessage(page, 'Federated encrypted reply from Bob');
    await page.getByTestId('matrix-composer').fill('Federated encrypted reply after Alice restart');
    await page.getByTestId('matrix-send').click();
    await assertMessage(page, 'Federated encrypted reply after Alice restart');
  });
  await desktop('bob', async page => {
    await matrixAccount(page);
    await page.getByTestId('personal-modal').getByTestId('matrix-room-row').filter({ hasText: a.mxid }).click({ timeout: 30_000 });
    await assertMessage(page, 'Federated encrypted reply after Alice restart');
  });
  console.log('Cross-homeserver encrypted friend request, approval, messages and restart verified on one host');
} finally {
  await Promise.all(children.map(server => {
    if (server.exitCode !== null || server.signalCode !== null) return;
    return new Promise(accept => { server.once('exit', accept); server.kill('SIGTERM'); });
  }));
}
