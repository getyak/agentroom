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
  commands: Array<{ id: string; action: MatrixRuntimeCommand["action"]; command: MatrixRuntimeCommand }> = [];
  cancellations: string[] = [];
  readonly webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: "agentroom-matrix://runtime/matrix/index.html" }, setWindowOpenHandler() {},
    send: (channel: string, id: string, command: MatrixRuntimeCommand) => {
      if (channel === MATRIX_IPC.cancel) { this.cancellations.push(id); return; }
      this.commands.push({ id, action: command.action, command });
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
  result(id: string, result: MatrixRuntimeResult | { error: string }) { electron.ipc?.emit(MATRIX_IPC.result, this.trusted(), id, result); }
  invalidate() { electron.ipc?.emit(MATRIX_IPC.authorityChanged, this.trusted(), "rooms"); }
  timelineChanged() { electron.ipc?.emit(MATRIX_IPC.signal, this.trusted()); }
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
  const visibility = vi.fn(async ({ action }: { action: string }) =>
    action === "directory" ? { version: 1, revision: 1, cards: [] } : undefined);
  const agentAction = visibility as unknown as ConstructorParameters<typeof MatrixHost>[5];
  const { host, win, pending, reply } = await fixture(async () => {}, agentAction);
  reply(pending.id);
  await vi.advanceTimersByTimeAsync(0);
  const delivery = win.commands.find(command => command.action === "agent-device-send")!;
  expect(delivery).toBeDefined();
  expect(visibility.mock.calls.map(([command]) => command.action)).toEqual(["profile-list", "directory", "directory"]);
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
  expect(visibility.mock.calls.map(([command]) => command.action)).toEqual(["profile-list", "directory", "directory"]);
  finish();
  await write;
});


const privateScope = { roomId: "!private:fixture.test", ownerMxid: owner.ownerMxid, peerMxid: "@friend:fixture.test",
  deviceId: owner.sourceDeviceId, membership: "a".repeat(64) };
const ownAgentAsk = { action: "own-agent-ask", roomId: privateScope.roomId, agentId: "agent_codex", text: "One question", transactionId: "unique-mention-001" };
const receipt = { eventId: "$mention", ownerName: "Owner", peerName: "Friend",
  history: [{ id: "$previous", speaker: "peer" as const, text: "Earlier message" }] };

it("dispatches the selected local Agent after the encrypted human event is acknowledged", async () => {
  const utility = vi.fn(async ({ action }: { action: string }) =>
    action === "matrix-dm-prepare" ? { humanText: "@Codex One question" } : { accepted: true });
  const { host, win } = await fixture(async () => {}, utility as unknown as ConstructorParameters<typeof MatrixHost>[5]);
  const request = host.request(ownAgentAsk);
  await vi.advanceTimersByTimeAsync(0);
  const context = win.commands.find(command => command.action === "own-agent-context")!;
  win.result(context.id, { snapshot: signedIn, ownAgentScope: privateScope });
  await vi.advanceTimersByTimeAsync(0);
  expect(utility).toHaveBeenCalledTimes(1);
  const send = win.commands.find(command => command.action === "own-agent-message")!;
  expect(send.command).toEqual({ action: "own-agent-message", scope: privateScope, text: "@Codex One question", transactionId: ownAgentAsk.transactionId });
  win.result(send.id, { snapshot: signedIn, ownAgentScope: privateScope });
  await vi.advanceTimersByTimeAsync(0);
  expect(utility).toHaveBeenCalledTimes(1);
  const confirm = win.commands.find(command => command.action === "own-agent-confirm")!;
  win.result(confirm.id, { snapshot: signedIn, ownAgentScope: privateScope, ownAgentReceipt: receipt });
  await expect(request).resolves.toEqual(signedIn);
  expect(utility).toHaveBeenLastCalledWith({ action: "matrix-dm-dispatch", scope: privateScope, requestId: ownAgentAsk.transactionId, receipt });
});

it("does not dispatch the Agent on a failed Matrix send", async () => {
  const utility = vi.fn(async () => ({ humanText: "@Codex One question" }));
  const { host, win } = await fixture(async () => {}, utility as unknown as ConstructorParameters<typeof MatrixHost>[5]);
  const request = host.request(ownAgentAsk);
  const failed = expect(request).rejects.toThrow("offline");
  await vi.advanceTimersByTimeAsync(0);
  const context = win.commands.find(command => command.action === "own-agent-context")!;
  win.result(context.id, { snapshot: signedIn, ownAgentScope: privateScope });
  await vi.advanceTimersByTimeAsync(0);
  const send = win.commands.find(command => command.action === "own-agent-message")!;
  win.result(send.id, { error: "offline" });
  await failed;
  expect(utility.mock.calls).toHaveLength(1);
});

it("retires a completed local Agent reply when the accepted private membership changes", async () => {
  const utility = vi.fn(async ({action}: {action: string}) => action === "matrix-dm-replies" ? {
    pending: true, replies: [{ scope: privateScope, requestId: ownAgentAsk.transactionId, name: "Codex", runtime: "codex", text: "Result" }],
  } : { accepted: true });
  const { win } = await fixture(async () => {}, utility as unknown as ConstructorParameters<typeof MatrixHost>[5]);
  await vi.advanceTimersByTimeAsync(1000);
  const context = win.commands.find(command => command.action === "own-agent-context")!;
  win.result(context.id, { snapshot: signedIn, ownAgentScope: {...privateScope, membership: "b".repeat(64)} });
  await vi.advanceTimersByTimeAsync(0);
  expect(win.commands.some(command => command.action === "own-agent-message")).toBe(false);
  expect(utility).toHaveBeenLastCalledWith({ action: "matrix-dm-finish", scope: privateScope, requestId: ownAgentAsk.transactionId });
});


it("rechecks an unqueued mention when a delayed Matrix acknowledgement appears", async () => {
  const utility = vi.fn(async ({action}: {action: string}) => action === "matrix-dm-replies" ? {
    pending: false, replies: [], prepared: [{ scope: privateScope, requestId: ownAgentAsk.transactionId, humanTextHash: "b".repeat(64) }],
  } : { accepted: true });
  const { win } = await fixture(async () => {}, utility as unknown as ConstructorParameters<typeof MatrixHost>[5]);
  await vi.advanceTimersByTimeAsync(1000);
  const first = win.commands.find(command => command.action === "own-agent-confirm")!;
  win.result(first.id, { snapshot: signedIn, ownAgentScope: privateScope });
  await vi.advanceTimersByTimeAsync(0);
  expect(utility).toHaveBeenCalledTimes(1);
  win.timelineChanged();
  await vi.advanceTimersByTimeAsync(500);
  const second = win.commands.findLast(command => command.action === "own-agent-confirm")!;
  expect(second.id).not.toBe(first.id);
  win.result(second.id, { snapshot: signedIn, ownAgentScope: privateScope, ownAgentReceipt: receipt });
  await vi.advanceTimersByTimeAsync(0);
  expect(utility).toHaveBeenLastCalledWith({ action: "matrix-dm-dispatch", scope: privateScope, requestId: ownAgentAsk.transactionId, receipt });
});
