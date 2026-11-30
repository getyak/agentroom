import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { autoUpdater } from "electron";
import { downloadUpdate, type UpdateRelease } from "./update-release";

const exec = promisify(execFile);
const bundleId = "com.cubxxw.agentstudio";
const plistOptions = { timeout: 5000, maxBuffer: 64 * 1024 };
let nativeStagePending = false;

export async function checkWritableBundle(bundle: string) {
  const path = await realpath(bundle);
  await Promise.all([access(path, constants.W_OK), access(dirname(path), constants.W_OK)]);
}

export async function supportsMacUpdate(bundle: string) {
  try {
    await checkWritableBundle(bundle);
    const { stderr } = await exec("/usr/bin/codesign", ["-dvv", bundle], plistOptions);
    return /^Authority=Developer ID Application: /m.test(stderr) && /^TeamIdentifier=[A-Z0-9]{10}$/m.test(stderr);
  } catch { return false; }
}

export async function fetchMacUpdate(release: UpdateRelease, tempDir: string, signal: AbortSignal) {
  if (!release.archive) throw new Error("Missing update archive");
  const directory = await mkdtemp(join(tempDir, "agentroom-update-"));
  const path = join(directory, "AgentRoom.zip");
  const discard = () => { void rm(directory, { recursive: true, force: true }).catch(() => {}); };
  try {
    await downloadUpdate(release.archive, path, signal);
    const { stdout: xml } = await exec("/usr/bin/unzip", ["-p", path, "AgentRoom.app/Contents/Info.plist"], { ...plistOptions, signal });
    const info = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const plist = execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], { ...plistOptions, signal }, (error, json) => {
        if (error) { reject(error); return; }
        try { resolve(JSON.parse(json)); } catch (invalid) { reject(invalid); }
      });
      plist.stdin!.on("error", reject).end(xml);
    });
    const parseOS = (version: unknown) => typeof version === "string" && /^\d+(\.\d+){0,2}$/.test(version) ?
      version.split(".").reduce((result, part, index) => result + Number(part) * 1000 ** (2 - index), 0) : NaN;
    if (info.CFBundleIdentifier !== bundleId || info.CFBundleShortVersionString !== release.version ||
        info.AgentRoomUpdateArchitecture !== process.arch ||
        !(parseOS(info.LSMinimumSystemVersion) <= parseOS(process.getSystemVersion()))) {
      throw new Error("Incompatible update bundle");
    }
    return { path, discard };
  } catch (error) {
    discard();
    throw error;
  }
}

/** Squirrel verifies the staged app against the running app's designated requirement. */
export async function stageMacUpdate(release: UpdateRelease, path: string) {
  if (nativeStagePending) throw new Error("The previous native update check is still pending");
  const archive = release.archive;
  if (!archive) throw new Error("Missing update archive");
  // Expose only this verified ZIP on an unguessable, short-lived loopback route.
  const route = "/" + randomUUID();
  let base: string;
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === route) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ url: base + route + "/archive", name: release.version, sha256: archive.sha256, size: archive.size }));
    } else if (request.method === "GET" && request.url === route + "/archive") {
      response.writeHead(200, { "Content-Type": "application/zip", "Content-Length": archive.size });
      const file = createReadStream(path);
      file.once("error", () => response.destroy());
      response.once("close", () => file.destroy());
      file.pipe(response);
    } else {
      response.writeHead(404).end();
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Update staging listener unavailable");
    base = `http://127.0.0.1:${address.port}`;
    await new Promise<void>((resolve, reject) => {
      nativeStagePending = true;
      // Native checks cannot be cancelled. If staging stalls, unblock the
      // workspace but keep ownership of native events until this check ends.
      const deadline = setTimeout(() => reject(new Error("Native staging timed out")), 90_000);
      const complete = (error?: Error) => {
        nativeStagePending = false;
        clearTimeout(deadline);
        autoUpdater.off("update-downloaded", downloaded);
        autoUpdater.off("update-not-available", unavailable);
        autoUpdater.off("error", failed);
        if (error) reject(error);
        else resolve();
      };
      const downloaded = () => complete();
      const unavailable = () => complete(new Error("Update archive was not staged"));
      const failed = (error: Error) => complete(error);
      autoUpdater.once("update-downloaded", downloaded);
      autoUpdater.once("update-not-available", unavailable);
      autoUpdater.once("error", failed);
      try {
        autoUpdater.setFeedURL({ url: base + route });
        autoUpdater.checkForUpdates();
      } catch (error) { complete(error instanceof Error ? error : new Error("Unable to stage update")); }
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
