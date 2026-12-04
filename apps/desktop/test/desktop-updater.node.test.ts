import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopUpdate } from "@agentstudio/personal/desktop-contract";
import { DesktopUpdater } from "../src/main/desktop-updater";
import { fetchMacUpdate, saveMacUpdate } from "../src/main/macos-update";
import { downloadUpdate, findUpdate, legacyReleasesPage, releasesAPI, releasesPage, selectUpdate } from "../src/main/update-release";

vi.mock("electron", () => ({ autoUpdater: {} }));

function published(version: string, options: { arch?: string; signed?: boolean; draft?: boolean; url?: string; page?: string; prefix?: string } = {}) {
  const { arch = "arm64", signed = true, draft = false, url, page = releasesPage, prefix = "AgentRoom" } = options;
  const name = `${prefix}-${version}-macOS-${arch}${signed ? "-update" : ""}.zip`;
  return {
    tag_name: "v" + version, draft, prerelease: version.includes("-"),
    assets: [{
      name, state: "uploaded",
      browser_download_url: url ?? `${page}/download/v${version}/${name}`,
      size: 123, digest: "sha256:" + "a".repeat(64),
    }],
  };
}

describe("Pile In release selection", () => {
  it("reads the same repository by ID and accepts both verified release paths", async () => {
    const oldRelease = published("0.2.1", { page: legacyReleasesPage });
    const newRelease = published("0.2.2", { prefix: "Pile-In" });
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify([oldRelease, newRelease])));
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(findUpdate("0.2.0", "arm64", true)).resolves.toMatchObject({
        archive: { url: newRelease.assets[0]!.browser_download_url },
      });
      expect(fetch).toHaveBeenCalledWith(releasesAPI, expect.objectContaining({ redirect: "error" }));
      expect(releasesAPI).toMatch(/https:\/\/api\.github\.com\/repositories\/1454990006\/releases/);
      expect(selectUpdate([oldRelease], "0.2.0", "arm64", true)?.archive.url).toBe(oldRelease.assets[0]!.browser_download_url);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("selects the newest compatible published build and compares alpha numbers numerically", () => {
    const versions = [published("0.2.0-alpha.9"), published("0.2.0-alpha.11", { arch: "x64" }),
      published("0.2.0-alpha.12", { draft: true }), published("0.2.0-alpha.10"), published("0.2.0-alpha.4")];
    expect(selectUpdate(versions, "0.2.0-alpha.4", "arm64", true)?.version).toBe("0.2.0-alpha.10");
    expect(selectUpdate(versions, "0.2.0", "arm64", true)).toBeUndefined();
    expect(selectUpdate([published("0.3.0-alpha.1")], "0.2.0", "arm64", true)).toBeUndefined();
    expect(selectUpdate([published("0.2.0")], "0.2.0-alpha.10", "arm64", true)?.version).toBe("0.2.0");
  });

  it("never selects unsigned packages or a different download origin for installation", () => {
    const legacy = published("0.2.1", { signed: false });
    expect(selectUpdate([legacy], "0.2.0", "arm64", true)).toBeUndefined();
    expect(selectUpdate([legacy], "0.2.0", "arm64", false)).toMatchObject({
      version: "0.2.1", manual: true, archive: { url: legacy.assets[0]!.browser_download_url },
    });
    expect(selectUpdate([published("0.2.2", { url: "https://elsewhere.invalid/zip" })], "0.2.0", "arm64", true)).toBeUndefined();
  });

  it("selects the newest verified package for an older development-signed install", () => {
    const latest = published("0.2.0-alpha.10");
    const wrongOrigin = published("0.2.0-alpha.11", { url: "https://elsewhere.invalid/zip" });
    const missingDigest = published("0.2.0-alpha.12", { signed: false });
    missingDigest.assets[0]!.digest = "";
    const notesOnly = published("0.2.0-alpha.13");
    notesOnly.assets[0]!.name = "release.md";
    const releases = [notesOnly, published("0.2.0-alpha.9"), wrongOrigin, missingDigest, latest];
    expect(selectUpdate(releases, "0.2.0-alpha.6", "arm64", false)).toMatchObject({
      version: "0.2.0-alpha.10", manual: true, archive: { url: latest.assets[0]!.browser_download_url },
    });
  });
});

const candidate = selectUpdate([published("0.2.1")], "0.2.0", "arm64", true)!;

function fixture() {
  const discard = vi.fn();
  const file = { path: "/local/verified.zip", discard };
  const options = {
    version: "0.2.0", enabled: true, waitMs: 100,
    find: vi.fn(async () => candidate),
    download: vi.fn(async () => file),
    install: vi.fn<ConstructorParameters<typeof DesktopUpdater>[0]["install"]>(async (_release, _file, _signal, preparing) => {
      preparing();
      return "installing";
    }),
    saveDownload: vi.fn(async () => {}),
    changed: vi.fn<(state: DesktopUpdate) => void>(),
  };
  const updater = new DesktopUpdater(options);
  return { updater, options, file };
}

describe("one-click update", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("checks quietly and downloads only after a click, then installs once without a waiting state", async () => {
    const { updater, options } = fixture();
    const check = updater.check();
    expect(updater.check()).toBe(check);
    await check;
    expect(updater.snapshot().phase).toBe("available");
    expect(options.download).not.toHaveBeenCalled();
    updater.action("0.2.0");
    expect(options.download).not.toHaveBeenCalled();
    updater.action(candidate.version);
    updater.action(candidate.version);
    await vi.advanceTimersByTimeAsync(0);
    expect(options.download).toHaveBeenCalledTimes(1);
    expect(options.install).toHaveBeenCalledTimes(1);
    expect(options.changed.mock.calls.map(([state]) => state.phase)).toEqual(["available", "downloading", "preparing", "installing"]);
    updater.close();
  });

  it("reminds once while work is running, then installs automatically with the same ZIP", async () => {
    const { updater, options } = fixture();
    options.install.mockResolvedValueOnce("busy").mockResolvedValueOnce("busy");
    await updater.check();
    updater.action(candidate.version);
    await vi.advanceTimersByTimeAsync(100);
    expect(updater.snapshot().phase).toBe("waiting");
    expect(options.changed.mock.calls.filter(([state]) => state.phase === "waiting")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(updater.snapshot().phase).toBe("installing");
    expect(options.download).toHaveBeenCalledTimes(1);
    updater.close();
  });

  it("postponing cancels the restart and reuses a verified download when the user clicks again", async () => {
    const { updater, options, file } = fixture();
    options.install.mockResolvedValueOnce("busy");
    await updater.check();
    updater.action(candidate.version);
    await vi.advanceTimersByTimeAsync(0);
    await updater.postpone(candidate.version);
    await vi.advanceTimersByTimeAsync(300);
    expect(updater.snapshot().phase).toBe("available");
    expect(options.install).toHaveBeenCalledTimes(1);
    updater.action(candidate.version);
    await vi.advanceTimersByTimeAsync(0);
    expect(updater.snapshot().phase).toBe("installing");
    expect(options.download).toHaveBeenCalledTimes(1);
    expect(file.discard).not.toHaveBeenCalled();
    updater.close();
    expect(file.discard).toHaveBeenCalledOnce();
  });

  it("keeps the running application when a download fails and allows retry", async () => {
    const { updater, options } = fixture();
    options.download.mockRejectedValueOnce(new Error("HTTP unavailable"));
    await updater.check();
    updater.action(candidate.version);
    await vi.advanceTimersByTimeAsync(0);
    expect(updater.snapshot()).toMatchObject({ phase: "error", targetVersion: candidate.version });
    expect(options.install).not.toHaveBeenCalled();
    updater.action(candidate.version);
    await vi.advanceTimersByTimeAsync(0);
    expect(updater.snapshot().phase).toBe("installing");
    updater.close();
  });

  it("downloads the matched archive once without opening the release page or restarting", async () => {
    const { updater, options } = fixture();
    const manual = { ...candidate, manual: true };
    options.find.mockResolvedValue(manual);
    options.saveDownload.mockRejectedValueOnce(new Error("Downloads unavailable"));
    await updater.check();
    expect(updater.snapshot()).toMatchObject({ phase: "available", manual: true });
    expect(options.saveDownload).not.toHaveBeenCalled();

    updater.action(manual.version);
    await vi.advanceTimersByTimeAsync(0);
    expect(updater.snapshot().phase).toBe("error");
    updater.action(manual.version);
    updater.action(manual.version);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await updater.check();
    expect(updater.snapshot()).toMatchObject({ phase: "downloaded", targetVersion: manual.version });
    updater.action(manual.version);
    expect(options.saveDownload).toHaveBeenCalledTimes(2);
    expect(options.saveDownload).toHaveBeenLastCalledWith(manual, expect.any(AbortSignal));
    expect(options.download).not.toHaveBeenCalled();
    expect(options.install).not.toHaveBeenCalled();
    await updater.check(true);
    expect(updater.snapshot().phase).toBe("available");
    updater.close();
  });
});

it.runIf(process.platform === "darwin")("publishes only verified ZIPs to Downloads and preserves any existing ZIP", async () => {
  const downloads = await mkdtemp(join(tmpdir(), "agentroom-update-test-"));
  const content = Buffer.from("synthetic update contents");
  const archive = { ...candidate.archive, size: content.length, sha256: createHash("sha256").update(content).digest("hex") };
  const original = basename(new URL(archive.url).pathname);
  const saved = original.replace(/\.zip$/, " (1).zip");
  const fetch = vi.fn().mockResolvedValueOnce(new Response("x".repeat(content.length))).mockResolvedValueOnce(new Response(content));
  vi.stubGlobal("fetch", fetch);
  try {
    await writeFile(join(downloads, original), "existing update");
    const release = { ...candidate, manual: true, archive };
    const { signal } = new AbortController();
    await expect(saveMacUpdate(release, downloads, signal)).rejects.toThrow("Update verification failed");
    expect(await readdir(downloads)).toEqual([original]);

    await saveMacUpdate(release, downloads, signal);
    expect((await readdir(downloads)).sort()).toEqual([original, saved].sort());
    expect(await readFile(join(downloads, original), "utf8")).toBe("existing update");
    expect(await readFile(join(downloads, saved))).toEqual(content);
    expect(execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", join(downloads, saved)], { encoding: "utf8" })).toContain(";Pile In;");
  } finally {
    vi.unstubAllGlobals();
    await rm(downloads, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")("validates an update containing exactly one legacy or branded app bundle", async () => {
  const folder = await mkdtemp(join(tmpdir(), "pile-in-update-layout-"));
  const bundleNames = ["AgentRoom.app", "Pile In.app"];
  const previous = Object.getOwnPropertyDescriptor(process, "getSystemVersion");
  Object.defineProperty(process, "getSystemVersion", { configurable: true, value: () => "99.0" });
  const plist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>com.cubxxw.agentstudio</string>
    <key>CFBundleShortVersionString</key><string>${candidate.version}</string>
    <key>AgentRoomUpdateArchitecture</key><string>${process.arch}</string>
    <key>LSMinimumSystemVersion</key><string>15.0</string>
    </dict></plist>`;
  const prepareDownload = async (index: number, bundles: string[]) => {
    const filename = join(folder, `fixture-${index}.zip`);
    execFileSync("/usr/bin/zip", ["-qr", filename, ...bundles], { cwd: folder });
    const bytes = await readFile(filename);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(bytes))));
    return { ...candidate, archive: { ...candidate.archive, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } };
  };
  try {
    for (const name of bundleNames) {
      const contents = join(folder, name, "Contents");
      await mkdir(contents, { recursive: true });
      await writeFile(join(contents, "Info.plist"), plist);
    }
    const { signal } = new AbortController();
    for (const [index, name] of bundleNames.entries()) {
      const release = await prepareDownload(index, [name]);
      const result = await fetchMacUpdate(release, folder, signal);
      expect((await stat(result.path)).size).toBe(release.archive.size);
      result.discard();
    }
    const ambiguous = await prepareDownload(2, bundleNames);
    await expect(fetchMacUpdate(ambiguous, folder, signal)).rejects.toThrow("Incompatible update bundle layout");
  } finally {
    vi.unstubAllGlobals();
    if (previous) Object.defineProperty(process, "getSystemVersion", previous);
    else Reflect.deleteProperty(process, "getSystemVersion");
    await rm(folder, { recursive: true, force: true });
  }
});

it("interrupts a download request that makes no progress", async () => {
  vi.useFakeTimers();
  const cancel = new AbortController();
  let requestSignal: AbortSignal | undefined;
  vi.stubGlobal("fetch", vi.fn((_url, options: { signal: AbortSignal }) => {
    requestSignal = options.signal;
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
  }));
  const failed = downloadUpdate(candidate.archive, "/unused.zip", cancel.signal).catch(error => error);
  try {
    await vi.advanceTimersByTimeAsync(119_999);
    expect(requestSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(requestSignal?.aborted).toBe(true);
    expect(await failed).toMatchObject({ message: "Update download stalled" });
  } finally {
    cancel.abort();
    await failed;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("keeps a slow download alive while bytes continue arriving", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agentroom-slow-update-test-"));
  const path = join(directory, "update.zip");
  const content = Buffer.from([1, 2, 3]);
  const archive = { ...candidate.archive, size: content.length, sha256: createHash("sha256").update(content).digest("hex") };
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }));
  const cancel = new AbortController();
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => response));
  const done = downloadUpdate(archive, path, cancel.signal);
  void done.catch(() => {});
  try {
    for (const [index, byte] of content.entries()) {
      await vi.advanceTimersByTimeAsync(90_000);
      stream.enqueue(Uint8Array.of(byte));
      await vi.waitFor(async () => expect((await stat(path)).size).toBe(index + 1));
    }
    stream.close();
    await done;
    expect(await readFile(path)).toEqual(content);
  } finally {
    cancel.abort();
    await done.catch(() => {});
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});
