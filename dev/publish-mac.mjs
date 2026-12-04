import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { legacyReleasesPage, releaseRepositoryId, releasesAPI, releasesPage, selectUpdate } from '../apps/desktop/src/main/update-release.ts';

const repository = process.env.GITHUB_REPOSITORY;
const architecture = 'arm64';
const maxArchive = 512 * 1024 * 1024;
const metadataNames = ['release.json', 'SHA256SUMS.txt'];
const versionTag = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-(alpha|beta|rc)\.(0|[1-9]\d{0,8}))?$/;

export function macRelease(tag, version) {
  if (!versionTag.test(tag) || tag !== 'v' + version) {
    throw new Error('The release tag must match the desktop package version, including any alpha, beta or rc suffix.');
  }
  return { tag, version, prerelease: version.includes('-'), asset: `AgentRoom-${version}-macOS-${architecture}-update.zip` };
}

async function describeFile(path, name, maximum) {
  const details = await stat(path);
  if (!details.isFile() || details.size < 1 || details.size > maximum) throw new Error(`Invalid size for ${name}.`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { name, size: details.size, sha256: hash.digest('hex') };
}

async function readProvenance(folder, target, revision, asset, forUpdate) {
  const files = await Promise.all(metadataNames.map(name => describeFile(join(folder, name), name, 16 * 1024)));
  const [manifest, checksums] = await Promise.all(metadataNames.map(name => readFile(join(folder, name), 'utf8')));
  const info = JSON.parse(manifest);
  if (!/^[a-f0-9]{40}$/.test(revision) || info.sourceRef !== revision || info.version !== target.version ||
      info.architecture !== architecture || info.asset !== asset || !/^[a-f0-9]{64}$/.test(info.sha256) ||
      info.signing !== (forUpdate ? 'certificate' : 'ad-hoc') || info.notarized !== forUpdate || info.hardenedRuntime !== forUpdate) {
    throw new Error('The archive provenance does not match the tagged source and required signing mode.');
  }
  if (checksums !== `${info.sha256}  ${asset}\n`) throw new Error('The release checksum file does not match its provenance.');
  return { files, sha256: info.sha256 };
}

export async function verifyReleaseFiles(folder, target, revision, { forUpdate = true } = {}) {
  const name = forUpdate ? target.asset : target.asset.replace(/-update\.zip$/, '.zip');
  const { files, sha256 } = await readProvenance(folder, target, revision, name, forUpdate);
  const archive = await describeFile(join(folder, name), name, maxArchive);
  if (archive.sha256 !== sha256) throw new Error('The locally built archive checksum does not match its provenance.');
  return [archive, ...files];
}

export function verifyGitHubAssets(release, target, files, draft) {
  if (release.tag_name !== target.tag || release.prerelease !== target.prerelease || release.draft !== draft) {
    throw new Error('Unexpected GitHub release metadata.');
  }
  if (release.assets.length !== files.length || !files.every(file => release.assets.some(asset =>
    asset.name === file.name && asset.state === 'uploaded' && asset.size === file.size &&
    asset.digest === 'sha256:' + file.sha256 && (draft || [releasesPage, legacyReleasesPage].some(page =>
      asset.browser_download_url === `${page}/download/${target.tag}/${file.name}`))))) {
    throw new Error('GitHub release assets do not match the verified size, SHA-256 and download URL.');
  }
  if (!draft) {
    const previous = target.prerelease ? '0.0.0-alpha.0' : '0.0.0';
    const selected = selectUpdate([release], previous, architecture, true);
    if (selected?.version !== target.version || !selected.archive) throw new Error('The desktop updater could not select the published archive.');
  }
}

const gh = args => execFileSync('gh', args, { encoding: 'utf8', timeout: 300_000, maxBuffer: 8 * 1024 * 1024 });
const api = endpoint => JSON.parse(gh(['api', `repos/${repository}/${endpoint}`]));
const readRelease = id => api(`releases/${id}`);

function verifyTagSource(target, revision) {
  let { object } = api(`git/ref/tags/${target.tag}`);
  if (object.type === 'tag') ({ object } = api(`git/tags/${object.sha}`));
  if (object.type !== 'commit' || object.sha !== revision) throw new Error('The remote tag no longer points to the verified source.');
}

function existingRelease(target) {
  const pages = JSON.parse(gh(['api', '--paginate', '--slurp', '--header', 'Cache-Control: no-cache',
    `repos/${repository}/releases?per_page=100`]));
  const matches = pages.flat().filter(item => item.tag_name === target.tag);
  if (matches.length > 1) throw new Error('Multiple GitHub releases exist for this tag.');
  return matches[0];
}

export async function waitForCreatedRelease(find, pause = delay) {
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt > 0) await pause(2000);
    const release = find();
    if (release) return release;
  }
}

async function verifyExistingRelease(release, target, revision) {
  const folder = await mkdtemp(join(tmpdir(), 'agentroom-published-release-'));
  try {
    gh(['release', 'download', target.tag, '--repo', repository, '--dir', folder,
      '--pattern', metadataNames[0], '--pattern', metadataNames[1]]);
    const { files, sha256 } = await readProvenance(folder, target, revision, target.asset, true);
    const size = release.assets.find(asset => asset.name === target.asset)?.size;
    if (!Number.isSafeInteger(size) || size < 1 || size > maxArchive) throw new Error('Invalid published update archive size.');
    const published = [{ name: target.asset, size, sha256 }, ...files];
    verifyGitHubAssets(release, target, published, false);
    return published;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function verifyPublicRelease(target, files) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const response = await fetch(releasesAPI, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Pile-In-Desktop' },
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Public GitHub Releases returned HTTP ${response.status}.`);
      const listing = await response.json();
      const release = Array.isArray(listing) && listing.find(item => item.tag_name === target.tag);
      if (!release) throw new Error('The public update feed does not yet contain this tag.');
      verifyGitHubAssets(release, target, files, false);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 5) await delay(5000);
    }
  }
  throw lastError;
}

async function publish(folder, target, revision) {
  if (process.env.GITHUB_REPOSITORY_ID !== releaseRepositoryId ||
      (repository !== 'getyak/agentroom' && repository !== 'getyak/pile-in')) {
    throw new Error('Publish only from the canonical repository.');
  }
  if (String(JSON.parse(gh(['api', `repos/${repository}`])).id) !== releaseRepositoryId) {
    throw new Error('The release repository no longer points to the canonical project.');
  }
  const publicPage = repository === 'getyak/pile-in' ? releasesPage : legacyReleasesPage;
  verifyTagSource(target, revision);
  let release = existingRelease(target);
  if (release && !release.draft) {
    const files = await verifyExistingRelease(release, target, revision);
    await verifyPublicRelease(target, files);
    console.log(`Existing signed release verified: ${publicPage}/tag/${target.tag}`);
    return;
  }

  const files = await verifyReleaseFiles(folder, target, revision);
  const channel = target.prerelease ? ['--prerelease', '--latest=false'] : [];
  if (!release) {
    const notesPath = new URL(`../docs/releases/${target.version}.md`, import.meta.url);
    const notes = await readFile(notesPath, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    let createError;
    try {
      gh(['release', 'create', target.tag, '--repo', repository, '--verify-tag', '--draft',
        '--title', `Pile In ${target.version} for macOS`, ...(notes ? ['--notes', notes] : ['--generate-notes']), ...channel]);
    } catch (error) {
      createError = error;
    }
    // The authenticated listing can lag creation, including after a timed-out create.
    release = await waitForCreatedRelease(() => existingRelease(target));
    if (!release) {
      if (createError) throw createError;
      throw new Error('GitHub did not expose the newly created release draft.');
    }
  }
  if (!release?.draft || release.prerelease !== target.prerelease ||
      release.assets.some(asset => !files.some(file => file.name === asset.name))) {
    throw new Error('The existing draft has an unexpected channel or asset.');
  }
  gh(['release', 'upload', target.tag, '--repo', repository, '--clobber',
    ...files.map(file => join(folder, file.name))]);
  verifyGitHubAssets(readRelease(release.id), target, files, true);
  verifyTagSource(target, revision);
  gh(['release', 'edit', target.tag, '--repo', repository, '--draft=false', ...channel]);
  await verifyPublicRelease(target, files);
  console.log(`Published and verified: ${publicPage}/tag/${target.tag}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, tag, revision, folder] = process.argv.slice(2);
  const { version } = JSON.parse(await readFile(new URL('../apps/desktop/package.json', import.meta.url), 'utf8'));
  if (command === 'check-tag') {
    if (revision === '--format-only') {
      if (!versionTag.test(tag)) throw new Error('Expected a valid macOS version tag.');
    } else {
      console.log(macRelease(tag, revision ?? version).version);
    }
  } else {
    const target = macRelease(tag, version);
    if (command === 'check-preview') await verifyReleaseFiles(folder, target, revision, { forUpdate: false });
    else if (command === 'check-update') await verifyReleaseFiles(folder, target, revision);
    else if (command === 'publish') await publish(folder, target, revision);
    else throw new Error('Expected check-tag, check-preview, check-update or publish.');
  }
}
