import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { macRelease, verifyReleaseFiles, verifyGitHubAssets, waitForCreatedRelease } from './publish-mac.mjs';

const revision = 'a'.repeat(40);
const version = '0.2.0-alpha.7';
const tag = `v${version}`;
const asset = `AgentRoom-${version}-macOS-arm64-update.zip`;
const sha256 = content => createHash('sha256').update(content).digest('hex');

function manifest(archive) {
  return { version, sourceRef: revision, asset, sha256: sha256(archive), architecture: 'arm64',
    signing: 'certificate', notarized: true, hardenedRuntime: true };
}

test('only a version tag matching the updater format and package version can release', () => {
  assert.deepEqual(macRelease(tag, version), { tag, version, prerelease: true, asset });
  assert.equal(macRelease('v1.2.3', '1.2.3').prerelease, false);
  for (const invalid of ['0.2.0-alpha.7', 'v00.2.0', 'v0.2.0-alpha.07', 'v0.2.0-dev.7', 'v0.2.0-alpha.8']) {
    assert.throws(() => macRelease(invalid, version), /version/);
  }
});

test('an update must match the tag source, name, size, digest, signature and notarization', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'agentroom-release-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const archive = Buffer.from('test archive');
  const info = manifest(archive);
  const checksums = `${info.sha256}  ${asset}\n`;
  await writeFile(join(folder, asset), archive);
  await writeFile(join(folder, 'SHA256SUMS.txt'), checksums);
  await writeFile(join(folder, 'release.json'), JSON.stringify(info));
  const target = macRelease(tag, version);
  const files = await verifyReleaseFiles(folder, target, revision);
  assert.deepEqual(files.map(file => file.name).sort(), ['SHA256SUMS.txt', asset, 'release.json'].sort());
  await assert.rejects(verifyReleaseFiles(folder, target, 'b'.repeat(40)), /provenance/);
  await writeFile(join(folder, 'release.json'), JSON.stringify({ ...info, notarized: false }));
  await assert.rejects(verifyReleaseFiles(folder, target, revision), /provenance/);
  await writeFile(join(folder, 'release.json'), JSON.stringify(info));
  await writeFile(join(folder, asset), 'different archive');
  await assert.rejects(verifyReleaseFiles(folder, target, revision), /checksum/);
});

test('GitHub must report all uploaded assets and the public update must be selectable', () => {
  const target = macRelease(tag, version);
  const files = [asset, 'release.json', 'SHA256SUMS.txt'].map(name => ({ name, size: 123, sha256: 'a'.repeat(64) }));
  const assets = files.map(file => ({ name: file.name, size: file.size, digest: `sha256:${file.sha256}`, state: 'uploaded',
    browser_download_url: `https://github.com/getyak/agentroom/releases/download/${tag}/${file.name}` }));
  const release = { tag_name: tag, prerelease: true, draft: false, assets };
  assert.doesNotThrow(() => verifyGitHubAssets(release, target, files, false));
  assert.doesNotThrow(() => verifyGitHubAssets({ ...release, draft: true }, target, files, true));
  assert.throws(() => verifyGitHubAssets({ ...release, assets: assets.slice(1) }, target, files, false), /assets/);
  assert.throws(() => verifyGitHubAssets({ ...release, draft: true }, target, files, false), /metadata/);
  for (const change of [{ size: 124 }, { digest: null }, { browser_download_url: 'https://example.invalid/file' }, { state: 'new' }]) {
    assert.throws(() => verifyGitHubAssets({ ...release, assets: [{ ...assets[0], ...change }, ...assets.slice(1)] }, target, files, false), /assets/);
  }
});

test('waits for the authenticated release listing to expose a just-created draft', async () => {
  const draft = { id: 42, draft: true, tag_name: tag };
  const responses = [undefined, undefined, draft];
  const waits = [];
  const actual = await waitForCreatedRelease(() => responses.shift(), async ms => { waits.push(ms); });
  assert.equal(actual, draft);
  assert.deepEqual(waits, [2000, 2000]);
});
