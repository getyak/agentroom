import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { welcomeContactCaption, welcomeMembershipQuery } from '../apps/desktop/src/shared/official-welcome.ts';
import { openMatrixFixture } from './agentroom-ios-matrix-fixture.mjs';

const python = process.env.AGENTROOM_SYNAPSE_PYTHON;
const artifactDir = process.env.DEV_ARTIFACT_DIR;
test('the marked welcome join federates and the account can see its leave', {
  skip: !python || !artifactDir, timeout: 90_000,
}, async t => {
  assert(isAbsolute(python) && isAbsolute(artifactDir));
  const info = await stat(artifactDir);
  assert(info.isDirectory() && (info.mode & 0o777) === 0o700);
  const root = await mkdtemp(join(artifactDir, 'official-welcome-'));
  const fixture = await openMatrixFixture(root, python, async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return port;
  }, { federated: true });
  t.after(() => fixture.close());
  await fixture.verifyWelcomeMembership(welcomeContactCaption, welcomeMembershipQuery);
});
