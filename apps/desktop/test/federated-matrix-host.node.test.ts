import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { MatrixHost } from "../src/main/matrix-host";
import { MATRIX_IPC, type MatrixRuntimeCommand, type MatrixRuntimeResult } from "../src/shared/federated-matrix";
import type { FederatedAuthoritySnapshot } from "../src/shared/matrix-agent-authority";

const electron = vi.hoisted(() => ({ windows: [] as FakeWindow[], ipc: null as EventEmitter | null, fetch: vi.fn(), showOpenDialog: vi.fn(), restoreFailure: undefined as string | undefined }));
vi.mock("electron", () => {
  const ipcMain = new EventEmitter();
  electron.ipc = ipcMain;
  return {
    ipcMain, dialog: { showOpenDialog: electron.showOpenDialog }, net: { fetch: electron.fetch }, BrowserWindow: class { constructor() { return new FakeWindow(); } },
    safeStorage: { isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(Buffer.from(value).toString("base64")),
      decryptString: (value: Buffer) => Buffer.from(value.toString(), "base64").toString() },
    session: { fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
      protocol: { handle() {} }, webRequest: { onBeforeRequest() {}, onHeadersReceived() {} } }) },
  };
});

const signedIn = { state: "ready" as const, rooms: [] };
const signedOut = { state: "signed-out" as const, rooms: [] };
const owner = { ownerMxid: "@owner:fixture.test", sourceDeviceId: "DEVICE", sourceGeneration: "key" };

class FakeWindow extends EventEmitter {
  destroyed = false;
  account?: { mxid: string; homeserver: string };
  commands: Array<{ id: string; action: MatrixRuntimeCommand["action"]; command: MatrixRuntimeCommand }> = [];
  cancellations: string[] = [];
  readonly webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: "agentroom-matrix://runtime/matrix/index.html" }, setWindowOpenHandler() {},
    send: (channel: string, id: string, command: MatrixRuntimeCommand) => {
      if (channel === MATRIX_IPC.cancel) { this.cancellations.push(id); return; }
      this.commands.push({ id, action: command.action, command });
      if (command.action === "register") this.result(id, { snapshot: signedIn, session: { homeserver: command.homeserver,
        userId: owner.ownerMxid, deviceId: owner.sourceDeviceId, accessToken: "fixture", storagePassword: command.storagePassword } });
      else if (command.action === "restore") {
        if (electron.restoreFailure) {
          this.result(id, { error: electron.restoreFailure });
          return;
        }
        const { homeserver, userId } = command.session;
        this.account = { mxid: userId, homeserver };
        this.result(id, { snapshot: { ...signedIn, account: this.account } });
      } else if (command.action === "status") {
        this.result(id, { snapshot: this.account ? { ...signedIn, account: this.account } : signedOut });
      }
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
  electron.fetch.mockReset();
  electron.showOpenDialog.mockReset();
  electron.restoreFailure = undefined;
  vi.useRealTimers();
});

function managedCredentials(accountKey: string, deviceId: string) {
  return { accountKey, homeserver: "https://matrix.fixture.test", userId: "@managed:fixture.test", deviceId, accessToken: "fixture-secret" };
}

it("advertises only the configured HTTPS address of the active loopback Matrix account", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agentroom-matrix-discovery-host-"));
  const host = new MatrixHost(directory, undefined, () => {});
  cleanups.push(async () => { host.stop(); await rm(directory, { recursive: true, force: true }); });
  const publicOrigin = "https://fixture.test";
  expect(host.workspaceMatrixConnection(publicOrigin)).toBeUndefined();
  await host.request({ action: "register", homeserver: "http://127.0.0.1:18768", username: "owner", password: "synthetic" });
  expect(host.workspaceMatrixConnection()).toBeUndefined();
  expect(host.workspaceMatrixConnection("https://other.fixture.test")).toBeUndefined();
  expect(host.workspaceMatrixConnection("https://fixture.test/path")).toBeUndefined();
  expect(host.workspaceMatrixConnection(publicOrigin)).toEqual({ origin: publicOrigin, userId: owner.ownerMxid });
});

async function managedFixture() {
  let key: string | null = "a".repeat(64);
  const account = vi.fn(async () => ({ accountKey: key }));
  const open = vi.fn(async (deviceId: string) => managedCredentials(key!, deviceId));
  electron.fetch.mockResolvedValue(new Response("{}"));
  const directory = await mkdtemp(join(tmpdir(), "agentroom-matrix-managed-host-"));
  const create = () => {
    const host = new MatrixHost(directory, undefined, () => {}, undefined, undefined, undefined, { account, open });
    cleanups.push(async () => { host.stop(); await rm(directory, { recursive: true, force: true }); });
    return host;
  };
  return { host: create(), create, account, open, change: (value: string | null) => { key = value; }, directory, sessionPath: join(directory, "matrix-session.bin") };
}

function lastRestore() {
  return electron.windows.at(-1)?.commands.find(call => call.command.action === "restore")?.command as Extract<MatrixRuntimeCommand, { action: "restore" }>;
}

it("rejects a retry from a different Matrix device before sending to the runtime", async () => {
  const { host } = await managedFixture();
  await host.request({ action: "connect-managed" });
  const win = electron.windows.at(-1)!;
  await expect(host.request({ action: "send", roomId: "!room:fixture.test", transactionId: "transaction-1",
    text: "Do not publish", expectedAccount: win.account?.mxid, expectedDeviceId: "old-device" }))
    .rejects.toThrow("请在原 Matrix 设备核对这条消息");
  expect(win.commands.some(command => command.action === "send")).toBe(false);
});

it("requires the original Matrix account and device for a contact card send", async () => {
  const { host } = await managedFixture();
  await host.request({ action: "connect-managed" });
  const win = electron.windows.at(-1)!;
  const card = { action: "send", roomId: "!room:fixture.test", transactionId: "contact-transaction",
    text: "", contactCard: { name: "Carol", mxid: "@carol:fixture.test" } };
  expect(() => host.request(card)).toThrow("请重新打开 Matrix 会话");
  expect(() => host.request({ ...card, expectedAccount: win.account?.mxid })).toThrow("请重新打开 Matrix 会话");
  expect(win.commands.some(command => command.action === "send")).toBe(false);
});

it("rejects contact preference writes from stale Matrix accounts and devices before sending to the runtime", async () => {
  const { host } = await managedFixture();
  await host.request({ action: "connect-managed" });
  const win = electron.windows.at(-1)!;
  const { deviceId, userId } = lastRestore().session;
  const command = { action: "contact-preference-set", roomId: "!room:fixture.test",
    peerMxid: "@carol:remote.test", change: { field: "pinned", value: true } };
  expect(() => host.request({ ...command, expectedAccount: userId })).toThrow("请重新打开 Matrix 联系人");
  await expect(host.request({ ...command, expectedAccount: "@earlier:fixture.test", expectedDeviceId: deviceId }))
    .rejects.toThrow("Matrix 账号或设备已变化");
  await expect(host.request({ ...command, expectedAccount: userId, expectedDeviceId: "earlier-device" }))
    .rejects.toThrow("Matrix 账号或设备已变化");
  expect(win.commands.some(item => item.action === "contact-preference-set")).toBe(false);
});

it("preserves a custom Matrix session when a managed connection is requested", async () => {
  const { host, account, open } = await managedFixture();
  await host.request({ action: "register", homeserver: "https://fixture.test", username: "owner", password: "synthetic" });
  await expect(host.request({ action: "connect-managed" })).rejects.toThrow("请先退出当前 Matrix 账号");
  await host.friendsAccountChanged();
  expect(account).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(electron.windows[0]?.destroyed).toBe(false);
});

it("restores a managed device after restarting without returning its credential to the caller", async () => {
  const { host, create, open } = await managedFixture();
  expect(() => host.request({ action: "connect-managed", accessToken: "caller-provided" })).toThrow("无效的 Matrix 操作字段");
  const connected = await host.request({ action: "connect-managed" });
  const deviceId = open.mock.calls[0]?.[0];
  expect(deviceId).toMatch(/^[A-Z0-9_]{20,64}$/);
  expect(connected.account).toEqual({ mxid: "@managed:fixture.test", homeserver: "https://matrix.fixture.test", managed: true });
  expect(JSON.stringify(connected)).not.toContain("fixture-secret");
  const restore = electron.windows[0]?.commands.find(call => call.action === "restore")?.command;
  host.stop();
  const restarted = create();
  const restored = await restarted.request({ action: "status" });
  expect(restored.account).toEqual(connected.account);
  expect(electron.windows[1]?.commands.find(call => call.action === "restore")?.command).toEqual(restore);
  expect(open).toHaveBeenCalledExactlyOnceWith(deviceId);
});

it("disconnects a signed-out managed account and revokes its saved device without restoring it again", async () => {
  const { host, open, change, sessionPath } = await managedFixture();
  await host.request({ action: "connect-managed" });
  const previous = electron.windows[0]!;
  change(null);
  const reconcile = host.friendsAccountChanged();
  expect(previous.destroyed).toBe(true);
  await reconcile;
  await expect(stat(sessionPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(host.request({ action: "status" })).resolves.toEqual(signedOut);
  expect(open).toHaveBeenCalledTimes(1);
  expect(electron.windows).toEqual([previous]);
  expect(electron.fetch).toHaveBeenCalledWith("https://matrix.fixture.test/_matrix/client/v3/logout", expect.objectContaining({ method: "POST", redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer fixture-secret" }) }));
});

it("recovers historical room keys for the same managed identity after logout and an app restart", async () => {
  const { host, create, open, change, directory, sessionPath } = await managedFixture();
  await host.request({ action: "connect-managed" });
  const previous = lastRestore().session;
  change(null);
  await host.friendsAccountChanged();
  await expect(stat(sessionPath)).rejects.toMatchObject({ code: "ENOENT" });
  for (const name of await readdir(directory)) {
    const data = await readFile(join(directory, name), "utf8");
    expect(Buffer.from(data, "base64").toString()).not.toContain("fixture-secret");
  }
  host.stop();
  const restarted = create();
  change("a".repeat(64));
  open.mockImplementationOnce(async deviceId => ({ ...managedCredentials("a".repeat(64), deviceId), accessToken: "replacement-token" }));
  const snapshot = await restarted.request({ action: "connect-managed" });
  expect(lastRestore().session.deviceId).not.toBe(previous.deviceId);
  expect(lastRestore().previousCrypto).toEqual({ homeserver: previous.homeserver, userId: previous.userId,
    deviceId: previous.deviceId, storagePassword: previous.storagePassword });
  expect(JSON.stringify(snapshot)).not.toContain("replacement-token");
  await restarted.request({ action: "logout" });
  expect(electron.fetch).toHaveBeenLastCalledWith("https://matrix.fixture.test/_matrix/client/v3/logout", expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer replacement-token" }) }));
});

it("retries an interrupted key transfer from the original device without minting again", async () => {
  const { host, open } = await managedFixture();
  await host.request({ action: "connect-managed" });
  const predecessor = lastRestore().session.deviceId;
  await host.request({ action: "logout" });
  electron.restoreFailure = "key transfer interrupted";
  await expect(host.request({ action: "connect-managed" })).rejects.toThrow("key transfer interrupted");
  const interrupted = lastRestore();
  expect(interrupted.previousCrypto?.deviceId).toBe(predecessor);
  electron.restoreFailure = undefined;
  await expect(host.request({ action: "status" })).resolves.toMatchObject({ account: { managed: true } });
  expect(lastRestore()).toEqual(interrupted);
  expect(open).toHaveBeenCalledTimes(2);
});

it("keeps historical room keys isolated across AgentRoom accounts and Matrix homes", async () => {
  const { host, open, change } = await managedFixture();
  await host.request({ action: "connect-managed" });
  const original = lastRestore().session;
  change("b".repeat(64));
  await host.friendsAccountChanged();
  await host.request({ action: "connect-managed" });
  expect(lastRestore().previousCrypto).toBeUndefined();
  expect(lastRestore().session.deviceId).not.toBe(original.deviceId);
  change("a".repeat(64));
  await host.friendsAccountChanged();
  open.mockImplementationOnce(async deviceId => ({ ...managedCredentials("a".repeat(64), deviceId), homeserver: "https://other.fixture.test" }));
  await host.request({ action: "connect-managed" });
  expect(lastRestore().previousCrypto).toBeUndefined();
  await host.request({ action: "logout" });
  await host.request({ action: "connect-managed" });
  expect(lastRestore().previousCrypto?.deviceId).toBe(original.deviceId);
});

it("keeps the managed device credential during temporary loss of the owner utility", async () => {
  const { host, account, open, sessionPath } = await managedFixture();
  const connected = await host.request({ action: "connect-managed" });
  account.mockRejectedValueOnce(new Error("utility stopped"));
  await expect(host.request({ action: "status" })).rejects.toThrow();
  expect(electron.windows[0]?.destroyed).toBe(true);
  expect((await stat(sessionPath)).isFile()).toBe(true);
  await expect(host.request({ action: "status" })).resolves.toMatchObject({ account: connected.account });
  expect(open).toHaveBeenCalledTimes(1);
  expect(electron.fetch).not.toHaveBeenCalled();
});

it("revokes a stale mint if the AgentRoom account switches while the request is in flight", async () => {
  const { host, open, change, sessionPath } = await managedFixture();
  let started!: (deviceId: string) => void;
  let finish!: (value: ReturnType<typeof managedCredentials>) => void;
  const minting = new Promise<string>(resolve => { started = resolve; });
  const stale = new Promise<ReturnType<typeof managedCredentials>>(resolve => { finish = resolve; });
  open.mockImplementationOnce(deviceId => { started(deviceId); return stale; });
  const rejected = expect(host.request({ action: "connect-managed" })).rejects.toThrow("Pile In 账号已变化");
  const oldDevice = await minting;
  change("b".repeat(64));
  const changed = host.friendsAccountChanged();
  finish(managedCredentials("a".repeat(64), oldDevice));
  await rejected;
  await changed;
  await expect(stat(sessionPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(electron.windows).toHaveLength(0);
  expect(electron.fetch).toHaveBeenCalledOnce();
  await expect(host.request({ action: "connect-managed" })).resolves.toMatchObject({ account: { managed: true } });
  expect(open.mock.calls[1]?.[0]).not.toBe(oldDevice);
});

it("revokes the mint if the personal renderer loses authorization while connecting", async () => {
  const { host, open, sessionPath } = await managedFixture();
  let trusted = true;
  open.mockImplementationOnce(async deviceId => {
    trusted = false;
    return managedCredentials("a".repeat(64), deviceId);
  });
  await expect(host.request({ action: "connect-managed" }, undefined, () => trusted)).rejects.toThrow("窗口已变化");
  await expect(stat(sessionPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(electron.windows).toHaveLength(0);
  expect(electron.fetch).toHaveBeenCalledOnce();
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

it("requires a fresh trusted native selection before saving an exact completed Agent result", async () => {
  const scope = { ownerMxid: owner.ownerMxid, roomId: "!contact", peerMxid: "@peer:fixture.test" };
  const command = { action: "agent-project-save", roomId: scope.roomId, requestId: "request-project-save", targetKey: "a".repeat(64), expectedAccount: owner.ownerMxid };
  const result = "## Completed checklist";
  const receipt = { projectId: "project", projectName: "Project", filename: "result.md", sha256: createHash("sha256").update(result).digest("hex"), savedAt: 1 };
  let saved = false;
  const utility = vi.fn(async ({ action }: { action: string }) => {
    if (action === "device-project-save") { saved = true; return receipt; }
    if (action === "device-view") return { outgoing: [{ id: command.requestId, state: "succeeded", result, ...(saved && { projectSave: receipt }) }] };
    return undefined;
  });
  const { host, win, pending, reply } = await fixture(async () => {}, utility as unknown as ConstructorParameters<typeof MatrixHost>[5]);
  reply(pending.id);
  await vi.advanceTimersByTimeAsync(0);
  const snapshot = { ...signedIn, account: { mxid: owner.ownerMxid, homeserver: "https://fixture.test" },
    rooms: [{ id: scope.roomId, title: "Peer", kind: "contact" as const, membership: "join" as const, encrypted: true,
      accepted: true, peerMxid: scope.peerMxid, updatedAt: 0 }] };
  let trusted = true;
  const start = () => host.request(command, win as unknown as BrowserWindow, () => trusted);
  const answerTimeline = async () => {
    await vi.advanceTimersByTimeAsync(0);
    const timeline = win.commands.findLast(item => item.action === "timeline")!;
    win.result(timeline.id, { snapshot });
  };

  electron.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
  const cancelled = start();
  await answerTimeline();
  await expect(cancelled).resolves.toMatchObject({ agents: { outgoing: [{ result }] } });
  expect(saved).toBe(false);

  electron.showOpenDialog.mockImplementationOnce(async () => {
    trusted = false;
    return { canceled: true, filePaths: [] };
  });
  const stale = expect(start()).rejects.toThrow("账号或工作区已变化");
  await answerTimeline();
  await stale;
  expect(saved).toBe(false);

  trusted = true;
  electron.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/chosen-project"] });
  const save = start();
  await answerTimeline();
  await expect(save).resolves.toMatchObject({ agents: { outgoing: [{ projectSave: receipt }] } });
  expect(utility).toHaveBeenCalledWith({ action: "device-project-save", owner, scope, requestId: command.requestId,
    targetKey: command.targetKey, expectedResultHash: receipt.sha256, directory: "/chosen-project" });
  expect(utility.mock.calls.filter(([value]) => value.action === "device-project-save")).toHaveLength(1);
});

it("drops a proof scanned before a room-policy change", async () => {
  const replace = vi.fn(async () => {});
  const { win, pending, reply } = await fixture(replace);
  win.invalidate();
  reply(pending.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(replace).not.toHaveBeenCalled();
});

it("does not send a preview when a newer privacy change starts while its fence is pending", async () => {
  const action = vi.fn(async () => null) as unknown as ConstructorParameters<typeof MatrixHost>[5];
  const { host, win, pending, reply } = await fixture(async () => {}, action);
  reply(pending.id);
  await vi.advanceTimersByTimeAsync(0);
  const preview = host.request({ action: "contact-preview-share", roomId: "!contact", entries: [] });
  const rejection = expect(preview).rejects.toThrow("可见性正在更新");
  await vi.advanceTimersByTimeAsync(0);
  const privacy = host.changeAgentVisibility(async () => {});
  const fences = win.commands.filter(command => command.action === "agent-directory-fence");
  expect(fences).toHaveLength(2);
  win.result(fences[0]!.id, { snapshot: signedIn });
  await rejection;
  expect(win.commands.some(command => command.action === "contact-preview-share")).toBe(false);
  win.result(fences[1]!.id, { snapshot: signedIn });
  await privacy;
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
  expect(visibility.mock.calls.map(([command]) => command.action)).toEqual(["profile-list", "directory", "profile-shared", "directory"]);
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
  expect(visibility.mock.calls.map(([command]) => command.action)).toEqual(["profile-list", "directory", "profile-shared", "directory"]);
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

it("reports a definite local Agent rejection before attempting any Matrix send", async () => {
  const utility = vi.fn(async () => {
    throw Object.assign(new Error("private configuration details"), { code: "matrix_dm_agent_unavailable" });
  });
  const { host, win } = await fixture(async () => {}, utility as unknown as ConstructorParameters<typeof MatrixHost>[5]);
  const request = expect(host.request(ownAgentAsk)).resolves.toEqual({ ...signedIn, ownAgentSendRejection: "unavailable" });
  await vi.advanceTimersByTimeAsync(0);
  const context = win.commands.find(command => command.action === "own-agent-context")!;
  win.result(context.id, { snapshot: signedIn, ownAgentScope: privateScope });
  await request;
  expect(utility).toHaveBeenCalledTimes(1);
  expect(win.commands.some(command => command.action === "own-agent-message")).toBe(false);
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
