import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// fsyncSync is replaced by a spy so both branches are asserted on every host: a real
// directory fsync fails with EPERM on Windows, which is exactly the behaviour under test.
const { fsyncSync } = vi.hoisted(() => ({ fsyncSync: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fsyncSync };
});
vi.mock("electron", () => ({ shell: { openExternal: vi.fn() }, BrowserWindow: vi.fn(), app: { userAgentFallback: "Synthetic" } }));

import { syncDirectory } from "../src/main/personal-services";

const directory = () => mkdtemp(join(tmpdir(), "personal-services-sync-"));

describe("syncDirectory", () => {
  it("skips the directory fsync on Windows, where fsync on a directory handle fails with EPERM", async () => {
    const root = await directory();
    try {
      fsyncSync.mockClear();
      syncDirectory(root, "win32");
      expect(fsyncSync).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("keeps the POSIX durability step", async () => {
    const root = await directory();
    try {
      fsyncSync.mockClear();
      syncDirectory(root, "linux");
      expect(fsyncSync).toHaveBeenCalledTimes(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
