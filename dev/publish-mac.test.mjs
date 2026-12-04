import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { macRelease, verifyReleaseFiles, verifyGitHubAssets, waitForCreatedRelease } from './publish-mac.mjs';
import { downloadUpdate, legacyReleasesPage, releasesPage } from '../apps/desktop/src/main/update-release.ts';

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
    browser_download_url: `${legacyReleasesPage}/download/${tag}/${file.name}` }));
  const release = { tag_name: tag, prerelease: true, draft: false, assets };
  assert.doesNotThrow(() => verifyGitHubAssets(release, target, files, false));
  const renamedAssets = assets.map(item => ({
    ...item, browser_download_url: `${releasesPage}/download/${tag}/${item.name}`,
  }));
  assert.doesNotThrow(() => verifyGitHubAssets({ ...release, assets: renamedAssets }, target, files, false));
  assert.doesNotThrow(() => verifyGitHubAssets({ ...release, draft: true }, target, files, true));
  assert.throws(() => verifyGitHubAssets({ ...release, assets: assets.slice(1) }, target, files, false), /assets/);
  assert.throws(() => verifyGitHubAssets({ ...release, draft: true }, target, files, false), /metadata/);
  for (const change of [{ size: 124 }, { digest: null }, { browser_download_url: 'https://example.invalid/file' }, { state: 'new' }]) {
    assert.throws(() => verifyGitHubAssets({ ...release, assets: [{ ...assets[0], ...change }, ...assets.slice(1)] }, target, files, false), /assets/);
  }
});

test('cached download metadata can follow the same tagged asset through the repository rename', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'pile-in-archive-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const payload = 'verified archive bytes';
  const resource = `/download/${tag}/${asset}`;
  const oldURL = legacyReleasesPage + resource;
  const newURL = releasesPage + resource;
  const signedURL = 'https://release-assets.githubusercontent.com/archive';
  let redirectURL = newURL;
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (String(url) === oldURL) return new Response(null, { status: 301, headers: { Location: redirectURL } });
    if (String(url) === newURL) return new Response(null, { status: 302, headers: { Location: signedURL } });
    assert.equal(String(url), signedURL);
    return new Response(payload);
  });
  const archive = { url: oldURL, size: Buffer.byteLength(payload), sha256: sha256(payload) };
  const { signal } = new AbortController();
  const destination = join(folder, 'archive.zip');
  await downloadUpdate(archive, destination, signal);
  assert.equal(await readFile(destination, 'utf8'), payload);
  assert.deepEqual(fetch.mock.calls.map(call => String(call.arguments[0])), [oldURL, newURL, signedURL]);

  redirectURL = newURL + '.different';
  await assert.rejects(downloadUpdate(archive, join(folder, 'unexpected.zip'), signal), /Unexpected update download origin/);
});

test('waits for the authenticated release listing to expose a just-created draft', async () => {
  const draft = { id: 42, draft: true, tag_name: tag };
  const responses = [undefined, undefined, draft];
  const waits = [];
  const actual = await waitForCreatedRelease(() => responses.shift(), async ms => { waits.push(ms); });
  assert.equal(actual, draft);
  assert.deepEqual(waits, [2000, 2000]);
});
