import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { openMatrixFixture } from './agentroom-ios-matrix-fixture.mjs';

const python = process.env.AGENTROOM_SYNAPSE_PYTHON;
const artifactPath = process.env.DEV_ARTIFACT_DIR || process.env.AGENTROOM_EVIDENCE_DIR;
assert(python && isAbsolute(python), 'Set AGENTROOM_SYNAPSE_PYTHON to an existing absolute Synapse interpreter path.');
assert(artifactPath && isAbsolute(artifactPath), 'Set DEV_ARTIFACT_DIR to an existing private test directory.');
const artifact = await realpath(artifactPath);
const directoryInfo = await stat(artifact);
const owner = process.geteuid?.();
assert(directoryInfo.isDirectory() && (directoryInfo.mode & 0o777) === 0o700 &&
  (owner === undefined || directoryInfo.uid === owner), 'Use a private mode-0700 test directory owned by this user.');
process.umask(0o077);
const directory = await mkdtemp(join(artifact, 'matrix-outage-'));

async function allocatePort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

let fixture;
let lastCheckpoint = 'none';
const cancelled = new AbortController();
function stop() { cancelled.abort(); }
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  fixture = await openMatrixFixture(directory, python, allocatePort, { federated: true, federationOutage: true });
  cancelled.signal.throwIfAborted();
  const deadline = setTimeout(stop, 200_000);
  const interrupted = new Promise((_, reject) => {
    cancelled.signal.addEventListener('abort', () => reject(cancelled.signal.reason), { once: true });
  });
  try {
    const receipt = await Promise.race([interrupted, fixture.verifyFederationOutage(message => {
      lastCheckpoint = message;
      console.log('PASS ' + message);
    })]);
    const file = join(directory, 'receipt.json');
    await writeFile(file, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    console.log('PASS synthetic receipt written to ' + file);
  } finally {
    clearTimeout(deadline);
  }
} catch (error) {
  // Only assertions supplied by this synthetic fixture are safe to print. SDK errors can carry request data.
  const problem = error instanceof assert.AssertionError ? error.message.split('\n')[0] : error.name;
  console.error('FAIL ' + problem + ' after checkpoint ' + lastCheckpoint);
  process.exitCode = 1;
} finally {
  await fixture?.close();
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
// The Matrix JS SDK can leave crypto scheduler timers after both fixture clients and servers close.
process.exit(process.exitCode ?? 0);
