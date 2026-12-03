import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const releasesPage = "https://github.com/getyak/agentroom/releases";
export const releasesAPI = "https://api.github.com/repos/getyak/agentroom/releases?per_page=20";
const maxArchiveBytes = 512 * 1024 * 1024;
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-(alpha|beta|rc)\.(0|[1-9]\d{0,8}))?$/;
const channels = ["alpha", "beta", "rc", "stable"];

function versionParts(version: string) {
  const match = versionPattern.exec(version);
  return match && [Number(match[1]), Number(match[2]), Number(match[3]), channels.indexOf(match[4] ?? "stable"), Number(match[5] ?? 0)];
}

export type UpdateRelease = {
  version: string;
  page: string;
  archive?: { url: string; size: number; sha256: string };
};

type ReleaseAsset = { name?: unknown; state?: unknown; digest?: unknown; browser_download_url?: unknown; size?: unknown };

export function selectUpdate(value: unknown, current: string, arch: string, canInstall: boolean): UpdateRelease | undefined {
  const installed = versionParts(current);
  if (!installed || !["arm64", "x64"].includes(arch) || !Array.isArray(value)) return;
  let chosen: UpdateRelease | undefined;
  let highest = installed;
  for (const release of value.slice(0, 20)) {
    if (release?.draft !== false || typeof release.tag_name !== "string" || !Array.isArray(release.assets)) continue;
    const version = release.tag_name.slice(1);
    const parts = versionParts(version);
    if (release.tag_name !== "v" + version || !parts) continue;
    const prerelease = parts[3] !== 3;
    if (release.prerelease !== prerelease || (installed[3] === 3 && prerelease)) continue;
    const firstDifference = parts.findIndex((part, index) => part !== highest[index]);
    if (firstDifference < 0 || parts[firstDifference]! < highest[firstDifference]!) continue;

    const base = `AgentRoom-${version}-macOS-${arch}`;
    const asset = release.assets.find((asset: ReleaseAsset | null): asset is ReleaseAsset => asset?.state === "uploaded" && asset.name === base + "-update.zip");
    const manual = release.assets.some((asset: ReleaseAsset | null) => asset?.state === "uploaded" && asset.name === base + ".zip");
    const digest = typeof asset?.digest === "string" && /^sha256:([a-f0-9]{64})$/.exec(asset.digest);
    const url = `${releasesPage}/download/v${version}/${base}-update.zip`;
    const archive = asset && digest && asset.browser_download_url === url && typeof asset.size === "number" && Number.isSafeInteger(asset.size) &&
      asset.size > 0 && asset.size <= maxArchiveBytes ? { url, size: asset.size, sha256: digest[1]! } : undefined;
    // An installed release with automatic updates stays on the signed distribution.
    if (canInstall ? !archive : !manual && !archive) continue;
    highest = parts;
    chosen = { version, page: `${releasesPage}/tag/v${version}`, ...(canInstall && archive ? { archive } : {}) };
  }
  return chosen;
}

export async function findUpdate(current: string, arch: string, canInstall: boolean) {
  const response = await fetch(releasesAPI, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "AgentRoom-Desktop" },
    redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok || !response.body) throw new Error("Could not check releases");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new Error("Release response is too large");
    chunks.push(chunk);
  }
  const releases: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(releases)) throw new Error("Invalid releases response");
  return selectUpdate(releases, current, arch, canInstall);
}

export async function downloadUpdate(archive: NonNullable<UpdateRelease["archive"]>, path: string, cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(20 * 60_000)]);
  let url = new URL(archive.url);
  let response = await fetch(url, { redirect: "manual", signal });
  for (let hops = 0; response.status >= 300 && response.status < 400; hops++) {
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location || hops >= 2) throw new Error("Could not resolve update asset");
    url = new URL(location, url);
    if (url.protocol !== "https:" || url.host !== "release-assets.githubusercontent.com" || url.username || url.password) {
      throw new Error("Unexpected update download origin");
    }
    response = await fetch(url, { redirect: "manual", signal });
  }
  if (!response.ok || !response.body) throw new Error("Could not download update");

  const digest = createHash("sha256");
  let bytes = 0;
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > archive.size) { callback(new Error("Update exceeds expected size")); return; }
      digest.update(chunk);
      callback(null, chunk);
    },
  }), createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });
  if (bytes !== archive.size || digest.digest("hex") !== archive.sha256) throw new Error("Update verification failed");
}
