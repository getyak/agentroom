import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopUpdate } from "@agentstudio/personal/desktop-contract";
import { DesktopUpdater } from "../src/main/desktop-updater";
import { releasesPage, selectUpdate } from "../src/main/update-release";

function published(version: string, options: { arch?: string; signed?: boolean; draft?: boolean; url?: string } = {}) {
  const { arch = "arm64", signed = true, draft = false, url } = options;
  const name = `AgentRoom-${version}-macOS-${arch}${signed ? "-update" : ""}.zip`;
  return {
    tag_name: "v" + version, draft, prerelease: version.includes("-"),
    assets: [{
      name, state: "uploaded",
      browser_download_url: url ?? `${releasesPage}/download/v${version}/${name}`,
      size: 123, digest: "sha256:" + "a".repeat(64),
    }],
  };
}

describe("AgentRoom release selection", () => {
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
    expect(selectUpdate([legacy], "0.2.0", "arm64", false)).toEqual({ version: "0.2.1", page: releasesPage + "/tag/v0.2.1" });
    expect(selectUpdate([published("0.2.2", { url: "https://elsewhere.invalid/zip" })], "0.2.0", "arm64", true)).toBeUndefined();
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
    openRelease: vi.fn(async () => {}),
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
});
