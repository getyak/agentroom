import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { openMatrixFixture } from './agentroom-ios-matrix-fixture.mjs';

const artifactPath = process.env.DEV_ARTIFACT_DIR;
const python = process.env.AGENTROOM_SYNAPSE_PYTHON;
assert.ok(artifactPath && isAbsolute(artifactPath) && python && isAbsolute(python), 'Use a private artifact and absolute Synapse interpreter path.');
const artifact = await realpath(artifactPath);
const privateDirectory = await stat(artifact);
assert.ok(privateDirectory.isDirectory() && privateDirectory.uid === process.getuid() && (privateDirectory.mode & 0o077) === 0,
  'The artifact must be owned by this process user and private.');
const directory = await mkdtemp(join(artifact, 'matrix-existing-device-'));

async function allocatePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

let fixture;
let checkpoint = 'start';
const interrupted = new AbortController();
const stop = () => interrupted.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
const passed = name => { checkpoint = name; console.log('PASS ' + name); };

try {
  fixture = await openMatrixFixture(directory, python, allocatePort, { existingDeviceLogin: true });
  const { homeserver, userId, password } = fixture.contract;
  const source = fixture.existingDeviceReceipt();
  const other = fixture.existingPeerIdentity();
  const pendingDevice = 'ARWEB_' + randomBytes(16).toString('hex');
  const path = '/_matrix/client';
  const userAuthentication = session => ({ type: 'm.login.password', session, identifier: { type: 'm.id.user', user: userId }, password });
  async function request(route, method, token, body) {
    const signal = AbortSignal.any([interrupted.signal, AbortSignal.timeout(6_000)]);
    const response = await fetch(homeserver + path + route, { method, signal, redirect: 'error',
      headers: { ...(token && { Authorization: 'Bearer ' + token }), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function isDevice(token, mxid, device) {
    const result = await request('/v3/account/whoami', 'GET', token);
    assert.equal(result.status, 200);
    assert.ok(result.body.user_id === mxid && result.body.device_id === device, 'Unexpected device identity in whoami.');
  }

  await isDevice(source.token, userId, source.device);
  await isDevice(other.token, other.mxid, other.device);
  const capabilities = await request('/v3/capabilities', 'GET', source.token);
  assert.equal(capabilities.status, 200);
  assert.equal(capabilities.body.capabilities?.['m.get_login_token']?.enabled, true);
  const unauthenticated = await request('/v1/login/get_token', 'POST', undefined, {});
  assert.equal(unauthenticated.status, 401);
  const interactive = await request('/v1/login/get_token', 'POST', source.token, {});
  assert.equal(interactive.status, 401);
  assert.ok(typeof interactive.body.session === 'string' && interactive.body.session.length > 0 &&
    interactive.body.flows?.some(flow => flow.stages?.includes('m.login.password')), 'Expected Matrix user-interactive authentication.');
  passed('the existing account advertises delegation and requires interactive authentication');

  const grant = await request('/v1/login/get_token', 'POST', source.token, { auth: userAuthentication(interactive.body.session) });
  assert.equal(grant.status, 200);
  assert.ok(typeof grant.body.login_token === 'string' && grant.body.login_token.length > 0, 'Missing one-use Matrix login token.');
  assert.equal(grant.body.expires_in_ms, 30_000);
  const login = { type: 'm.login.token', token: grant.body.login_token, device_id: pendingDevice };
  const newDevice = await request('/v3/login', 'POST', undefined, login);
  assert.equal(newDevice.status, 200);
  assert.ok(typeof newDevice.body.access_token === 'string' && newDevice.body.access_token.length > 0, 'Missing device access token.');
  await isDevice(newDevice.body.access_token, userId, pendingDevice);
  await isDevice(source.token, userId, source.device);
  passed('a one-use login token created the exact reserved device for the same Matrix account');

  const repeated = await request('/v3/login', 'POST', undefined, login);
  assert.equal(repeated.status, 403);
  assert.equal(typeof repeated.body.access_token, 'undefined');
  const target = '/v3/devices/' + encodeURIComponent(pendingDevice);
  assert.equal((await request(target, 'GET', other.token)).status, 404);
  passed('the consumed token cannot be redeemed again and a different account cannot inspect the device');

  const deletion = await request(target, 'DELETE', source.token, {});
  assert.equal(deletion.status, 401);
  assert.ok(typeof deletion.body.session === 'string' && deletion.body.session.length > 0, 'Expected interactive device retirement.');
  assert.equal((await request(target, 'DELETE', source.token, { auth: userAuthentication(deletion.body.session) })).status, 200);
  assert.equal((await request('/v3/account/whoami', 'GET', newDevice.body.access_token)).status, 401);
  await isDevice(source.token, userId, source.device);
  await isDevice(other.token, other.mxid, other.device);
  passed('the original account retired the exact device with UIA and retained both original sessions');
  await writeFile(join(directory, 'receipt.json'), JSON.stringify({ capabilities: true, loginUIA: true, exactDevice: true,
    secondRedemptionDenied: true, crossAccountReadDenied: true, deletionUIA: true, exactDeviceRetired: true }, null, 2) + '\n', { mode: 0o600 });
} catch (error) {
  console.error('FAIL after ' + checkpoint + ' [' + error.name + (error instanceof assert.AssertionError ? ': ' + error.message.split('\n')[0] : '') + ']');
  process.exitCode = 1;
} finally {
  await fixture?.close();
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
// The stock SDK can retain background timers after its fixture sessions and database are closed.
process.exit(process.exitCode ?? 0);
