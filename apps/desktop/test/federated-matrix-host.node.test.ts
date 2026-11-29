import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MatrixHost } from "../src/main/matrix-host";
import { MATRIX_IPC, type MatrixRuntimeCommand, type MatrixRuntimeResult } from "../src/shared/federated-matrix";
import type { FederatedAuthoritySnapshot } from "../src/shared/matrix-agent-authority";

const electron = vi.hoisted(() => ({ windows: [] as FakeWindow[], ipc: null as EventEmitter | null }));
vi.mock("electron", () => {
  const ipcMain = new EventEmitter();
  electron.ipc = ipcMain;
  return {
    ipcMain, net: {}, BrowserWindow: class { constructor() { return new FakeWindow(); } },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: () => Buffer.from("fixture") },
    session: { fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
      protocol: { handle() {} }, webRequest: { onBeforeRequest() {}, onHeadersReceived() {} } }) },
  };
});

const signedIn = { state: "ready" as const, rooms: [] };
const signedOut = { state: "signed-out" as const, rooms: [] };
const owner = { ownerMxid: "@owner:fixture.test", sourceDeviceId: "DEVICE", sourceGeneration: "key" };

class FakeWindow extends EventEmitter {
  destroyed = false;
  commands: Array<{ id: string; action: MatrixRuntimeCommand["action"] }> = [];
  cancellations: string[] = [];
  readonly webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: "agentroom-matrix://runtime/matrix/index.html" }, setWindowOpenHandler() {},
    send: (channel: string, id: string, command: MatrixRuntimeCommand) => {
      if (channel === MATRIX_IPC.cancel) { this.cancellations.push(id); return; }
      this.commands.push({ id, action: command.action });
      if (command.action === "register") this.result(id, { snapshot: signedIn, session: { homeserver: command.homeserver,
        userId: owner.ownerMxid, deviceId: owner.sourceDeviceId, accessToken: "fixture", storagePassword: command.storagePassword } });
      else if (command.action === "logout") this.result(id, { snapshot: signedOut });
    },
  });

  constructor() { super(); electron.windows.push(this); }
  loadURL() { return Promise.resolve(); }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.emit("closed"); }
  private trusted() { return { sender: this.webContents, senderFrame: this.webContents.mainFrame }; }
  result(id: string, result: MatrixRuntimeResult) { electron.ipc?.emit(MATRIX_IPC.result, this.trusted(), id, result); }
  invalidate() { electron.ipc?.emit(MATRIX_IPC.authorityChanged, this.trusted(), "rooms"); }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  electron.windows.length = 0;
  vi.useRealTimers();
});

async function fixture(replaceAgentAuthority: (proof: FederatedAuthoritySnapshot) => Promise<unknown>, agentAction?: ConstructorParameters<typeof MatrixHost>[5]) {
  vi.useFakeTimers();
  const directory = await mkdtemp(join(tmpdir(), "agentroom-matrix-authority-host-"));
  const host = new MatrixHost(directory, undefined, () => {}, replaceAgentAuthority, undefined, agentAction);
  cleanups.push(async () => { host.stop(); await rm(directory, { recursive: true, force: true }); });
  await host.request({ action: "register", homeserver: "https://fixture.test", username: "owner", password: "synthetic" });
  const win = electron.windows[0]!;
  const reply = (id: string) => win.result(id, { snapshot: signedIn, agentAuthority: { owner, observedAt: Date.now(), validUntil: Date.now() + 30_000,
    channels: [{ state: "verified", roomId: "!contact", peerMxid: "@peer:fixture.test", peerIdentityKey: "peer-key", peerDeviceIds: ["PEER"],
      channelGeneration: "$accepted", membershipGeneration: "member-generation" }] } });
  await vi.advanceTimersByTimeAsync(150);
  const pending = win.commands.find(command => command.action === "agent-authority")!;
  return { host, win, pending, reply };
}

it("drops a proof scanned before a room-policy change", async () => {
  const replace = vi.fn(async () => {});
  const { win, pending, reply } = await fixture(replace);
  win.invalidate();
  reply(pending.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(replace).not.toHaveBeenCalled();
});

it("waits for the utility's owner fence before Matrix logout", async () => {
  let fence!: () => void;
  const confirmation = new Promise<void>(resolve => { fence = resolve; });
  const replace = vi.fn(async (proof: FederatedAuthoritySnapshot) => { if (!proof.owner) await confirmation; });
  const { host, win, pending, reply } = await fixture(replace);
  reply(pending.id);
  await vi.advanceTimersByTimeAsync(0);
  const logout = host.request({ action: "logout" });
  await vi.advanceTimersByTimeAsync(0);
  expect(replace).toHaveBeenLastCalledWith(expect.objectContaining({ owner: null, channels: [] }));
  expect(win.commands.some(command => command.action === "logout")).toBe(false);
  fence();
  await expect(logout).resolves.toEqual(signedOut);
});

it("cancels an in-flight directory before writing privacy and skips refreshes during the write", async () => {
  const visibility = vi.fn(async () => ({ version: 1, revision: 1, cards: [] }));
  const agentAction = visibility as unknown as ConstructorParameters<typeof MatrixHost>[5];
  const { host, win, pending, reply } = await fixture(async () => {}, agentAction);
  reply(pending.id);
  await vi.advanceTimersByTimeAsync(0);
  const delivery = win.commands.find(command => command.action === "agent-device-send")!;
  expect(delivery).toBeDefined();
  expect(visibility).toHaveBeenCalledTimes(2);
  let finish!: () => void;
  const persist = vi.fn(() => {
    expect(win.cancellations).toContain(delivery.id);
    return new Promise<void>(resolve => { finish = resolve; });
  });
  const write = host.changeAgentVisibility(persist);
  const fence = win.commands.find(command => command.action === "agent-directory-fence")!;
  expect(fence).toBeDefined();
  expect(persist).not.toHaveBeenCalled();
  win.result(fence.id, { snapshot: signedIn });
  await vi.advanceTimersByTimeAsync(0);
  expect(persist).toHaveBeenCalledOnce();
  host.recheckAgentAuthority();
  await vi.advanceTimersByTimeAsync(150);
  reply(win.commands.filter(command => command.action === "agent-authority").at(-1)!.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(visibility).toHaveBeenCalledTimes(2);
  finish();
  await write;
});
