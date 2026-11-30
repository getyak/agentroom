import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserWindow, dialog, ipcMain, net, safeStorage, session, type IpcMainEvent } from "electron";
import type { MatrixAgentCommand, MatrixCommand, MatrixSnapshot } from "../../../personal/src/matrix-contract";
import type { FederatedAgentDirectorySnapshot, FederatedRoomAgents } from "../../../personal/src/federated-agent-contract";
import type { FederatedAgentCommand, FederatedReply } from "./personal-host";
import type { FederatedAuthoritySnapshot, FederatedRoomAuthority, FederatedSourceOwner, MatrixAgentAuthority } from "../shared/matrix-agent-authority";
import { wireAgentDirectory, type AgentDeviceIncoming, type AgentDeviceReceipt, type AgentDeviceSend } from "../shared/matrix-agent-device";
import {
  MATRIX_IPC, isMatrixAgentCommand, matrixKeyFileLimit, readMatrixCommand, readMatrixHome, readMxid, sameMatrixOwnAgentScope,
  type MatrixRuntimeCommand, type MatrixRuntimeResult, type MatrixSessionRecord, type MatrixShareDraft,
} from "../shared/federated-matrix";
import { isTrustedDocument } from "../shared/personal-api";
import { DesktopStorage } from "./storage";

const scheme = "agentroom-matrix";
const sessionFile = "matrix-session.bin";
const waitingAgents = (): FederatedRoomAgents => ({ ready: false, cards: [], candidates: [], shared: null, outgoing: [], requests: [], grants: [], artifacts: [], identityRequests: [], identityOutbox: [] });
type VerifiedRoom = Extract<FederatedRoomAuthority, { state: "verified" }>;
type KeyFileCommand = Extract<MatrixCommand, { action: "keys-import" | "keys-export" }>;

async function readEncryptedKeys(path: string): Promise<string> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || !info.size || info.size > matrixKeyFileLimit) throw new Error();
      const chunks: Buffer[] = [];
      for await (const chunk of file.createReadStream({ end: matrixKeyFileLimit, autoClose: false })) chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      if (!buffer.length || buffer.length > matrixKeyFileLimit) throw new Error();
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } finally { await file.close(); }
  } catch {
    throw new Error("无法读取房间密钥文件");
  }
}

function readSession(value: unknown): MatrixSessionRecord {
  const stored = value as MatrixSessionRecord | undefined;
  if (!stored || typeof stored.deviceId !== "string" || !stored.deviceId ||
      typeof stored.accessToken !== "string" || !stored.accessToken ||
      typeof stored.storagePassword !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(stored.storagePassword)) {
    throw new Error("无法恢复已保存的 Matrix 账号");
  }
  return {
    homeserver: readMatrixHome(stored.homeserver), userId: readMxid(stored.userId),
    deviceId: stored.deviceId, accessToken: stored.accessToken, storagePassword: stored.storagePassword,
  };
}

interface PendingRequest {
  resolve(result: MatrixRuntimeResult | { error: string }): void;
  reject(error: Error): void;
}

export class MatrixHost {
  private readonly documentUrl: string;
  private readonly developmentOrigin?: string;
  private readonly partition: Electron.Session;
  private readonly storage: DesktopStorage;
  private readonly sessionPath: string;
  private window?: BrowserWindow;
  private initializing?: Promise<void>;
  private readonly pending = new Map<string, PendingRequest>();
  private operations = Promise.resolve();
  private activeOrigin?: string;
  private online = true;
  private agentAccount?: Pick<MatrixSessionRecord, "userId" | "deviceId">;
  private agentAuthority?: MatrixAgentAuthority;
  private authoritySequence = 0;
  private authorityEpoch = 0;
  private ownerLeaseDeadline = 0;
  private signingOut = false;
  private readonly sharedTransactions = new Map<string, string>();
  private directoryEpoch = 0;
  private directoryWrites = 0;
  private readonly directorySends = new Set<AbortController>();
  private syncingShares = false;
  private proofTimer?: ReturnType<typeof setTimeout>;
  private proofInterval?: ReturnType<typeof setInterval>;
  private refreshingProof = false;
  private ownReplyTimer?: ReturnType<typeof setTimeout>;
  private ownReplyFlush?: AbortController;
  private ownReplyRefresh = false;
  private ownPreparedAwaitingEcho = false;
  private ownReplyFailures = new Map<string, NonNullable<MatrixSnapshot["ownAgentFailures"]>>();
  private refreshAgain = false;

  constructor(userData: string, devUrl: string | undefined, private readonly onChanged: () => void,
    private readonly replaceAgentAuthority?: (proof: FederatedAuthoritySnapshot) => Promise<unknown>,
    private readonly admitAgentPacket?: (packet: AgentDeviceIncoming) => Promise<boolean>,
    private readonly agentAction?: <C extends FederatedAgentCommand>(command: C) => Promise<FederatedReply[C["action"]]>) {
    this.storage = new DesktopStorage(userData, sessionFile);
    this.sessionPath = join(userData, sessionFile);
    this.documentUrl = devUrl ? new URL("matrix/index.html", `${devUrl.replace(/\/+$/, "")}/`).href
      : `${scheme}://runtime/matrix/index.html`;
    this.developmentOrigin = devUrl ? new URL(devUrl).origin : undefined;
    this.partition = session.fromPartition("persist:agentroom-matrix");
    this.partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    this.partition.setPermissionCheckHandler(() => false);
    this.partition.protocol.handle(scheme, request => this.loadAsset(request));
    this.partition.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url);
      const application = url.protocol === `${scheme}:` && url.hostname === "runtime"
        || Boolean(this.developmentOrigin && url.origin === this.developmentOrigin);
      const homeserver = Boolean(this.activeOrigin && url.origin === this.activeOrigin && url.pathname.startsWith("/_matrix/"));
      callback({ cancel: !application && !homeserver });
    });
    this.partition.webRequest.onHeadersReceived((details, callback) => {
      if (details.resourceType !== "mainFrame" || !isTrustedDocument(details.url, this.documentUrl)) {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }
      callback({ responseHeaders: { ...details.responseHeaders,
        "Content-Security-Policy": [this.documentCsp()] } });
    });
    ipcMain.on(MATRIX_IPC.result, this.receive);
    ipcMain.on(MATRIX_IPC.signal, this.signal);
    ipcMain.on(MATRIX_IPC.authorityChanged, this.authorityChanged);
    ipcMain.on(MATRIX_IPC.deviceInboxChanged, this.deviceInboxChanged);
    if (replaceAgentAuthority) this.proofInterval = setInterval(() => this.recheckAgentAuthority(), 12_000);
  }

  private documentCsp() {
    // Chromium's CSP source grammar does not accept IPv6 host literals.
    // The session network filter and SDK fetch still pin the chosen Matrix origin.
    const connection = ["'self'", "https:", "http:"];
    return ["default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", `connect-src ${connection.join(" ")}`,
      "worker-src 'self' blob:", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'"].join("; ");
  }

  private async loadAsset(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.hostname !== "runtime" ||
        !(url.pathname === "/matrix/index.html" || /^\/assets\/[A-Za-z0-9_.-]+$/.test(url.pathname))) {
      return new Response("Not found", { status: 404 });
    }
    const asset = pathToFileURL(join(__dirname, "../renderer", url.pathname.slice(1))).href;
    const response = await net.fetch(asset, { bypassCustomProtocolHandlers: true });
    if (url.pathname !== "/matrix/index.html") return response;
    const headers = new Headers(response.headers);
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Content-Security-Policy", this.documentCsp());
    return new Response(response.body, { status: response.status, headers });
  }

  private trusted(event: IpcMainEvent) {
    return this.online && this.window && event.sender === this.window.webContents &&
      event.senderFrame === this.window.webContents.mainFrame && isTrustedDocument(event.senderFrame.url, this.documentUrl);
  }

  private receive = (event: IpcMainEvent, id: string, result: MatrixRuntimeResult | { error: string }) => {
    if (this.trusted(event)) this.pending.get(id)?.resolve(result);
  };

  private signal = (event: IpcMainEvent) => {
    if (!this.trusted(event)) return;
    this.onChanged();
    if (this.ownPreparedAwaitingEcho) this.queueOwnAgentReplies(500);
  };

  private authorityChanged = (event: IpcMainEvent, kind: unknown) => {
    if (!this.trusted(event) || this.signingOut || (kind !== "rooms" && kind !== "owner")) return;
    this.authorityEpoch++;
    if (this.agentAuthority?.owner && (kind === "owner" || this.agentAuthority.channels.length || this.agentAuthority.groups?.length)) {
      void this.pauseAgentAuthority(kind === "owner").catch(() => {});
    }
    this.recheckAgentAuthority();
  };

  private deviceInboxChanged = (event: IpcMainEvent) => {
    if (this.trusted(event)) this.recheckAgentAuthority();
  };

  recheckAgentAuthority() {
    if (!this.online || this.signingOut || !this.replaceAgentAuthority || !this.agentAccount || !this.window || this.proofTimer) return;
    this.proofTimer = setTimeout(() => {
      this.proofTimer = undefined;
      void this.refreshAgentAuthority().catch(() => { /* The last lease expires if the utility is unavailable. */ });
    }, 150);
  }

  async changeAgentVisibility<T>(write: () => Promise<T>): Promise<T> {
    this.directoryEpoch++;
    this.directoryWrites++;
    for (const controller of this.directorySends) controller.abort();
    this.sharedTransactions.clear();
    const win = this.window;
    let restore = false;
    try {
      if (win && !win.isDestroyed()) {
        try { await this.send({ action: "agent-directory-fence" }, AbortSignal.timeout(2500)); }
        catch {
          if (this.window === win && !win.isDestroyed()) { win.destroy(); restore = true; }
        }
      }
      return await write();
    }
    finally {
      this.directoryWrites--;
      if (restore && this.online && !this.signingOut) void this.startSaved().catch(() => {});
      else this.recheckAgentAuthority();
    }
  }

  private async refreshAgentAuthority() {
    if (this.refreshingProof) { this.refreshAgain = true; return; }
    const account = this.agentAccount;
    const win = this.window;
    const epoch = this.authorityEpoch;
    if (!account || !win || !this.online || this.signingOut) return;
    this.refreshingProof = true;
    try {
      const reply = await this.send({ action: "agent-authority" }).catch(() => undefined);
      const proof = reply?.agentAuthority;
      if (this.agentAccount !== account || this.window !== win || !this.online || this.signingOut || epoch !== this.authorityEpoch) return;
      if (proof?.owner?.ownerMxid === account.userId && proof.owner.sourceDeviceId === account.deviceId && proof.validUntil > Date.now()) {
        await this.applyAgentAuthority(proof);
        void this.syncAgentShares(proof, epoch, reply?.shareDrafts ?? []).catch(() => {});
        const acknowledged: string[] = [];
        for (const inbox of reply?.agentPackets ?? []) {
          if (this.window !== win || this.signingOut || epoch !== this.authorityEpoch || proof.validUntil <= Date.now()) break;
          if (await this.admitAgentPacket?.(inbox.packet).catch(() => false)) acknowledged.push(inbox.inboxId);
        }
        if (acknowledged.length && this.window === win && this.agentAccount === account) {
          await this.send({ action: "agent-device-ack", inboxIds: acknowledged });
          this.onChanged();
          this.recheckAgentAuthority();
        }
      } else if (this.agentAuthority?.channels.length || this.agentAuthority?.groups?.length) {
        await this.pauseAgentAuthority();
      }
    } finally {
      this.refreshingProof = false;
      if (this.refreshAgain) { this.refreshAgain = false; this.recheckAgentAuthority(); }
    }
  }

  private async applyAgentAuthority(proof: MatrixAgentAuthority) {
    const sequence = ++this.authoritySequence;
    this.agentAuthority = proof;
    if (proof.owner) this.ownerLeaseDeadline = Math.max(this.ownerLeaseDeadline, proof.validUntil);
    await this.replaceAgentAuthority?.({ ...proof, sequence });
    if (!proof.owner && this.authoritySequence === sequence) this.ownerLeaseDeadline = 0;
  }

  private async pauseAgentAuthority(logout = false) {
    const observedAt = Date.now();
    await this.applyAgentAuthority({ owner: logout ? null : this.agentAuthority?.owner ?? null,
      observedAt, validUntil: observedAt + 12_000, channels: [] });
  }

  private async endAgentAuthority() {
    const expiration = this.ownerLeaseDeadline;
    this.authorityEpoch++;
    this.agentAccount = undefined;
    if (expiration <= Date.now()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const expired = new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, expiration - Date.now())); });
      await Promise.race([this.pauseAgentAuthority(true).catch(() => expired), expired]);
    } finally { clearTimeout(timer); }
  }

  private async launch() {
    const saved = existsSync(this.sessionPath) ? readSession(this.storage.loadSession()) : undefined;
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        session: this.partition, preload: join(__dirname, "../preload/matrix.js"),
        sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
        backgroundThrottling: false,
      },
    });
    this.window = win;
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.on("will-frame-navigate", event => { if (!event.isMainFrame) event.preventDefault(); });
    win.webContents.on("render-process-gone", () => { if (!win.isDestroyed()) win.destroy(); });
    win.on("closed", () => {
      if (this.window === win) {
        this.window = undefined;
        this.stopOwnAgentReplies();
        this.authorityEpoch++;
        if (this.online && this.agentAccount) void this.pauseAgentAuthority().catch(() => {});
        this.agentAccount = undefined;
      }
      for (const pending of this.pending.values()) pending.reject(new Error("Matrix 后台已关闭"));
      this.pending.clear();
    });
    try {
      await win.loadURL(this.documentUrl);
      if (saved) {
        this.activeOrigin = saved.homeserver;
        await this.send({ action: "restore", session: saved });
        this.agentAccount = { userId: saved.userId, deviceId: saved.deviceId };
        this.recheckAgentAuthority();
        this.queueOwnAgentReplies();
      }
    } catch (error) {
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  }

  private async ensure() {
    if (this.initializing) return this.initializing;
    if (this.window && !this.window.isDestroyed()) return;
    this.initializing = this.launch().finally(() => { this.initializing = undefined; });
    return this.initializing;
  }

  private async send(command: MatrixRuntimeCommand, signal?: AbortSignal): Promise<MatrixRuntimeResult> {
    const win = this.window;
    if (!win || win.isDestroyed()) throw new Error("Matrix 后台尚未就绪");
    const id = randomUUID();
    signal?.throwIfAborted();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (!win.isDestroyed()) win.webContents.send(MATRIX_IPC.cancel, id);
      this.pending.get(id)?.reject(new Error("Matrix 操作已停止"));
    };
    try {
      const reply = await new Promise<MatrixRuntimeResult | { error: string }>((resolve, reject) => {
        timeout = setTimeout(() => {
          if (!win.isDestroyed()) win.webContents.send(MATRIX_IPC.cancel, id);
          reject(new Error("Matrix 操作超时，等待同步后再试"));
        }, 45_000);
        this.pending.set(id, { resolve, reject });
        signal?.addEventListener("abort", cancel, { once: true });
        win.webContents.send(MATRIX_IPC.command, id, command);
      });
      if (!reply || "error" in reply) throw new Error(reply?.error || "Matrix 后台没有返回");
      return reply;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      this.pending.delete(id);
    }
  }

  async publishAgentReceipt(receipt: AgentDeviceReceipt, signal: AbortSignal) {
    const deadline = this.agentAuthority;
    if (!this.online || this.signingOut || !deadline?.owner || deadline.validUntil <= Date.now() ||
        receipt.owner.ownerMxid !== deadline.owner.ownerMxid || receipt.owner.sourceDeviceId !== deadline.owner.sourceDeviceId ||
        receipt.owner.sourceGeneration !== deadline.owner.sourceGeneration) throw new Error("Agent 回执来源已变化");
    const { deviceAck } = await this.send({ action: "agent-device-receipt", receipt }, signal);
    if (deviceAck?.transactionId !== receipt.transactionId || deviceAck.eventId !== `olm:${receipt.transactionId}`) throw new Error("Agent 回执未确认");
    return deviceAck;
  }

  private async publishDevicePacket(delivery: AgentDeviceSend, signal = AbortSignal.timeout(18_000)) {
    const { deviceAck } = await this.send({ action: "agent-device-send", delivery }, signal);
    if (deviceAck?.eventId !== `olm:${delivery.envelope.transactionId}` || deviceAck.transactionId !== delivery.envelope.transactionId) {
      throw new Error("Agent 消息未确认，可使用原请求重试");
    }
  }

  private async sendAgentDirectory(owner: FederatedSourceOwner, edge: VerifiedRoom, directory: FederatedAgentDirectorySnapshot, epoch: number, directoryEpoch: number) {
    if (!directory.revision || this.directoryWrites || directoryEpoch !== this.directoryEpoch || epoch !== this.authorityEpoch || this.signingOut) return;
    const current = await this.agentAction?.({ action: "directory", owner, scope: { ownerMxid: owner.ownerMxid, peerMxid: edge.peerMxid, roomId: edge.roomId } });
    if (!current || current.revision !== directory.revision || this.directoryWrites || directoryEpoch !== this.directoryEpoch || epoch !== this.authorityEpoch || this.signingOut) return;
    const interval = Math.floor(Date.now() / 120_000);
    const wire = wireAgentDirectory(current);
    const transactionId = createHash("sha256").update(JSON.stringify([owner, edge.roomId, edge.channelGeneration, edge.peerDeviceIds, interval, current,
      ...(wire.identityFiles ? ["identity-sidecar"] : [])])).digest("hex");
    if (this.sharedTransactions.get(edge.roomId) === transactionId) return;
    const controller = new AbortController();
    this.directorySends.add(controller);
    try {
      await this.publishDevicePacket({ owner, peerIdentityKey: edge.peerIdentityKey,
        envelope: { version: 1, kind: "directory", transactionId, addressedTo: edge.peerMxid, createdAt: interval * 120_000, roomId: edge.roomId,
          membershipGeneration: edge.membershipGeneration, channelGeneration: edge.channelGeneration, ...wire } },
      AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]));
      if (!controller.signal.aborted) this.sharedTransactions.set(edge.roomId, transactionId);
    } finally { this.directorySends.delete(controller); }
  }

  private async syncAgentShares(proof: MatrixAgentAuthority, epoch: number, drafts: MatrixShareDraft[]) {
    if (this.syncingShares || this.directoryWrites || !proof.owner || !this.agentAction) return;
    this.syncingShares = true;
    const owner = proof.owner;
    const directoryEpoch = this.directoryEpoch;
    try {
      const profile = await this.agentAction({ action: "profile-list", ownerMxid: owner.ownerMxid }).catch(() => undefined);
      for (const edge of proof.channels) {
        if (this.signingOut || this.authorityEpoch !== epoch || this.directoryEpoch !== directoryEpoch || proof.validUntil <= Date.now()) return;
        if (edge.state !== "verified") continue;
        if (profile?.epoch && profile.revision) {
          const interval = Math.floor(Date.now() / 300_000);
          const key = `profile:${edge.roomId}`;
          const transactionId = createHash("sha256").update(JSON.stringify([key, owner, edge.peerMxid, edge.membershipGeneration,
            edge.channelGeneration, edge.peerDeviceIds, interval, profile])).digest("hex");
          if (this.sharedTransactions.get(key) !== transactionId) {
            const controller = new AbortController();
            this.directorySends.add(controller);
            try {
              await this.publishDevicePacket({ owner, peerIdentityKey: edge.peerIdentityKey,
                envelope: { version: 1, kind: "profile-card", transactionId, addressedTo: edge.peerMxid, createdAt: Date.now(),
                  roomId: edge.roomId, membershipGeneration: edge.membershipGeneration, channelGeneration: edge.channelGeneration,
                  profileEpoch: profile.epoch, profileRevision: profile.revision, names: profile.cards.map(card => card.name) } },
              AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]));
              if (!controller.signal.aborted) this.sharedTransactions.set(key, transactionId);
            } catch { /* Retry during the next verified sync. */ }
            finally { this.directorySends.delete(controller); }
          }
        }
        if (this.signingOut || this.authorityEpoch !== epoch || this.directoryEpoch !== directoryEpoch || proof.validUntil <= Date.now()) return;
        try {
          const scope = { ownerMxid: owner.ownerMxid, roomId: edge.roomId, peerMxid: edge.peerMxid };
          let directory = await this.agentAction({ action: "directory", owner, scope });
          const draft = drafts.find(item => item.roomId === edge.roomId && item.peerMxid === edge.peerMxid && item.receiptId === edge.channelGeneration);
          if (draft) {
            if (this.signingOut || this.authorityEpoch !== epoch || this.directoryEpoch !== directoryEpoch) return;
            directory = await this.agentAction({ action: "apply-invitation-directory", owner, scope, receiptId: edge.channelGeneration, selections: draft.selections });
            if (this.signingOut || this.authorityEpoch !== epoch) return;
            await this.send({ action: "agent-share-draft-ack", roomId: edge.roomId, receiptId: edge.channelGeneration });
          }
          if (directory) await this.sendAgentDirectory(owner, edge, directory, epoch, directoryEpoch);
        } catch { /* The source directory is durable and may be retried on the next sync. */ }
      }
    } finally { this.syncingShares = false; }
  }

  private async requestAgent(command: MatrixAgentCommand): Promise<MatrixSnapshot> {
    const { snapshot, shareDraft } = await this.send({ action: "timeline", roomId: command.roomId });
    const proof = this.agentAuthority;
    const edge = proof?.channels.find(channel => channel.roomId === command.roomId);
    const room = snapshot.rooms.find(item => item.id === command.roomId && item.kind === "contact" && item.accepted && item.membership === "join");
    if (this.signingOut || !this.agentAction || !room || !proof?.owner || proof.validUntil <= Date.now() || edge?.state !== "verified" || edge.peerMxid !== room.peerMxid) {
      this.recheckAgentAuthority();
      if (command.action === "agent-view") return { ...snapshot, agents: waitingAgents() };
      throw new Error("请先核验这位好友的加密身份，等待双方设备同步");
    }
    const owner = proof.owner, epoch = this.authorityEpoch;
    const scope = { ownerMxid: owner.ownerMxid, roomId: edge.roomId, peerMxid: edge.peerMxid };
    const targetKey = "targetKey" in command ? command.targetKey : undefined;
    const groupRoomId = "groupRoomId" in command ? command.groupRoomId : undefined;
    const view = await this.agentAction({ action: "device-view", owner, scope, targetKey, groupRoomId });
    if (epoch !== this.authorityEpoch) {
      if (command.action === "agent-view") return { ...snapshot, agents: waitingAgents() };
      throw new Error("好友或设备状态已变化，请刷新再试");
    }
    if (command.action === "agent-view") {
      if (targetKey || groupRoomId) return { ...snapshot, agents: view };
      const proposedShare = shareDraft?.peerMxid === scope.peerMxid && shareDraft.receiptId !== edge.channelGeneration
        ? shareDraft.selections.flatMap(({ agentId, skillIds, visibilityVersion }) => {
            const candidate = view.candidates.find(item => item.agentId === agentId && item.visibilityVersion === visibilityVersion);
            return candidate ? [{ agentId, skillIds: skillIds.filter(id => candidate.skills.some(skill => skill.id === id)) }] : [];
          }) : undefined;
      return { ...snapshot, agents: { ...view, ...(proposedShare ? { proposedShare } : {}) } };
    }
    switch (command.action) {
      case "agent-template-import": {
        const importedAgent = await this.agentAction({ action: "import-agent-template", owner, scope, input: command.input });
        return { ...snapshot, importedAgent };
      }
      case "agent-share": {
        const directory = await this.changeAgentVisibility(() => this.agentAction!({ action: "save-directory", owner, scope,
          input: { expectedVersion: command.expectedVersion, selections: command.selections } }));
        const directoryEpoch = this.directoryEpoch;
        if (shareDraft?.peerMxid === scope.peerMxid && epoch === this.authorityEpoch) {
          await this.send({ action: "agent-share-draft-ack", roomId: edge.roomId, receiptId: edge.channelGeneration });
        }
        await this.sendAgentDirectory(owner, edge, directory, epoch, directoryEpoch);
        break;
      }
      case "agent-call": {
        const { requestId, publicationId, targetKey, purpose, groupRoomId } = command;
        const delivery = await this.agentAction({ action: "prepare-device-call", owner, scope, input: { requestId, publicationId, targetKey, purpose, groupRoomId } });
        if (delivery) {
          await this.publishDevicePacket(delivery);
          await this.agentAction({ action: "device-call-sent", owner, scope, requestId });
        }
        break;
      }
      case "agent-identity-propose": {
        const { proposal, targetKey } = command;
        const delivery = await this.agentAction({ action: "prepare-device-identity", owner, scope, input: { proposal, targetKey } });
        if (delivery) {
          await this.publishDevicePacket(delivery);
          await this.agentAction({ action: "device-identity-sent", owner, scope, proposalId: proposal.id });
        }
        break;
      }
      case "agent-identity-review":
        await this.agentAction({ action: "device-identity-review", owner, scope, proposalId: command.proposalId, version: command.version, choice: command.choice });
        this.recheckAgentAuthority();
        break;
      case "agent-decide": {
        const { requestKey, version, decision, workspaceFiles } = command;
        if (!view.requests.some(request => request.id === requestKey)) throw new Error("调用已不在这位好友的范围内");
        await this.agentAction({ action: "decide", owner, requestKey, decision: decision === "deny" ? { version, action: "deny" }
          : { version, action: "allow", duration: decision, workspaceFiles, ...(decision === "once" ? {} : { maxUses: 100, maxConcurrent: 1, maxCostUnits: 100 }) } });
        break;
      }
      case "agent-revoke":
        if (!view.grants.some(grant => grant.id === command.grantId)) throw new Error("授权已不在这位好友的范围内");
        await this.agentAction({ action: "revoke", owner, grantId: command.grantId, version: command.version });
        break;
      case "agent-artifact-review":
        await this.agentAction({ action: "device-artifact-review", owner, scope, groupRoomId, draftId: command.draftId, version: command.version, decision: command.decision });
        break;
      case "agent-workspace-edit-preview": {
        const workspaceEdit = await this.agentAction({ action: "device-workspace-edit-preview", owner, scope, groupRoomId, draftId: command.draftId });
        return epoch === this.authorityEpoch ? { ...snapshot, workspaceEdit } : snapshot;
      }
      case "agent-workspace-edit-review":
        await this.agentAction({ action: "device-workspace-edit-review", owner, scope, groupRoomId, draftId: command.draftId, version: command.version, decision: command.decision });
        break;
    }
    const updated = await this.agentAction({ action: "device-view", owner, scope, targetKey, groupRoomId });
    return { ...snapshot, agents: epoch === this.authorityEpoch ? updated : waitingAgents() };
  }

  private async askOwnAgent(command: Extract<MatrixCommand, { action: "own-agent-ask" }>): Promise<MatrixSnapshot> {
    const account = this.agentAccount, utility = this.agentAction;
    if (!account || !utility || this.signingOut) throw new Error("本机 Agent 尚未就绪");
    const { ownAgentScope: scope } = await this.send({ action: "own-agent-context", roomId: command.roomId });
    if (!scope || scope.ownerMxid !== account.userId || scope.deviceId !== account.deviceId || this.agentAccount !== account) {
      throw new Error("等待好友私聊同步后再请 Agent 加入");
    }
    const request = { scope, requestId: command.transactionId };
    const { humanText } = await utility({ action: "matrix-dm-prepare", ...request,
      agentId: command.agentId, text: command.text, ...(command.includeHistory && { includeHistory: true }) }).catch(error => {
      if ((error as { code?: string }).code === "matrix_dm_agent_unavailable") throw new Error("所选 Agent 当前不可用");
      throw error;
    });
    try {
      if (this.agentAccount !== account || this.signingOut) throw new Error("Matrix 账号已切换");
      const sent = await this.send({ action: "own-agent-message", scope, text: humanText, transactionId: command.transactionId });
      if (!sent.ownAgentScope || !sameMatrixOwnAgentScope(scope, sent.ownAgentScope) || this.agentAccount !== account || this.signingOut) {
        throw new Error("好友私聊已变化，Agent 未加入本轮");
      }
      const humanTextHash = createHash("sha256").update(humanText).digest("hex");
      const result = await this.send({ action: "own-agent-confirm", scope, transactionId: command.transactionId, humanTextHash });
      const current = result.ownAgentScope;
      if (this.agentAccount !== account || this.signingOut || current === null || (current && !sameMatrixOwnAgentScope(scope, current))) {
        throw new Error("好友私聊已变化，Agent 未加入本轮");
      }
      if (current && result.ownAgentReceipt) await utility({ action: "matrix-dm-dispatch", ...request, receipt: result.ownAgentReceipt });
      return sent.snapshot;
    } finally { this.queueOwnAgentReplies(); }
  }

  private queueOwnAgentReplies(wait = 1000) {
    if (!this.online || this.signingOut || !this.agentAccount || !this.window || !this.agentAction || this.ownReplyTimer) return;
    if (this.ownReplyFlush) { this.ownReplyRefresh = true; return; }
    this.ownReplyTimer = setTimeout(() => {
      this.ownReplyTimer = undefined;
      void this.flushOwnAgentReplies();
    }, wait);
    this.ownReplyTimer.unref?.();
  }

  private stopOwnAgentReplies() {
    clearTimeout(this.ownReplyTimer);
    this.ownReplyTimer = undefined;
    this.ownReplyRefresh = false;
    this.ownReplyFailures.clear();
    this.ownPreparedAwaitingEcho = false;
    this.ownReplyFlush?.abort();
  }

  private async flushOwnAgentReplies() {
    const account = this.agentAccount, utility = this.agentAction;
    if (!this.online || this.signingOut || !account || !utility) return;
    const flush = new AbortController();
    this.ownReplyFlush = flush;
    const { signal } = flush;
    let retry = true;
    try {
      const { pending, replies, prepared = [], failures = [] } = await utility({ action: "matrix-dm-replies", ownerMxid: account.userId, deviceId: account.deviceId });
      if (signal.aborted || this.agentAccount !== account || this.signingOut) return;
      retry = pending;
      this.ownPreparedAwaitingEcho = prepared.length > 0;
      const failed = new Map<string, NonNullable<MatrixSnapshot["ownAgentFailures"]>>();
      for (const { scope, requestId, name } of failures) {
        if (scope.ownerMxid !== account.userId || scope.deviceId !== account.deviceId) continue;
        const rows = failed.get(scope.roomId) ?? [];
        rows.push({ requestId, name });
        failed.set(scope.roomId, rows);
      }
      if (JSON.stringify([...failed]) !== JSON.stringify([...this.ownReplyFailures])) {
        this.ownReplyFailures = failed;
        this.onChanged();
      }
      for (const { scope, requestId, humanTextHash } of prepared) {
        if (signal.aborted || this.agentAccount !== account || this.signingOut) return;
        if (scope.ownerMxid !== account.userId || scope.deviceId !== account.deviceId) continue;
        try {
          const result = await this.send({ action: "own-agent-confirm", scope, transactionId: requestId, humanTextHash }, signal);
          if (signal.aborted || this.agentAccount !== account || this.signingOut) return;
          const current = result.ownAgentScope;
          if (!current || !sameMatrixOwnAgentScope(scope, current)) continue;
          if (result.ownAgentReceipt) {
            await utility({ action: "matrix-dm-dispatch", scope, requestId, receipt: result.ownAgentReceipt });
            retry = true;
          }
        } catch { retry = true; }
      }
      for (const { scope, requestId, name, runtime, text } of replies) {
        if (signal.aborted || this.agentAccount !== account || this.signingOut) return;
        if (scope.ownerMxid !== account.userId || scope.deviceId !== account.deviceId) continue;
        try {
          const { ownAgentScope: current } = await this.send({ action: "own-agent-context", roomId: scope.roomId }, signal);
          if (current === undefined) { retry = true; continue; }
          if (current && sameMatrixOwnAgentScope(scope, current)) {
            const transactionId = createHash("sha256").update(JSON.stringify(["matrix-dm-reply", scope.roomId, scope.ownerMxid, scope.deviceId, requestId])).digest("hex");
            await this.send({ action: "own-agent-message", scope, text, transactionId, agent: { name, runtime } }, signal);
          }
          if (signal.aborted || this.agentAccount !== account || this.signingOut) return;
          await utility({ action: "matrix-dm-finish", scope, requestId });
        } catch { retry = true; }
      }
    } catch { retry = true; }
    finally {
      this.ownReplyFlush = undefined;
      const refresh = this.ownReplyRefresh;
      this.ownReplyRefresh = false;
      if ((retry && !signal.aborted && this.agentAccount === account) || refresh) this.queueOwnAgentReplies(refresh ? 1000 : 4000);
    }
  }

  private async requestGroupAgents(roomId: string): Promise<MatrixSnapshot> {
    const { snapshot } = await this.send({ action: "timeline", roomId });
    const room = snapshot.rooms.find(entry => entry.id === roomId && entry.kind === "group" && entry.membership === "join" && entry.encrypted);
    const proof = this.agentAuthority, epoch = this.authorityEpoch;
    if (!room || !proof?.owner || proof.validUntil <= Date.now() || !this.agentAction || this.signingOut) {
      this.recheckAgentAuthority();
      return snapshot;
    }
    const groupAgents = await this.agentAction({ action: "group-agent-view", owner: proof.owner, roomId });
    return epoch === this.authorityEpoch ? { ...snapshot, groupAgents } : snapshot;
  }

  private async transferKeys(command: KeyFileCommand, parent?: BrowserWindow): Promise<MatrixSnapshot> {
    if (!this.agentAccount) throw new Error("请先登录 Matrix");
    const runtime = this.window;
    const filters = [{ name: "Matrix 房间密钥文件", extensions: ["txt", "keys"] }];
    const confirmRuntime = () => {
      if (!this.online || !runtime || this.window !== runtime || runtime.isDestroyed()) throw new Error("Matrix 账号已关闭，请重新打开");
    };
    if (command.action === "keys-import") {
      const options = { title: "选择加密的房间密钥文件", filters, properties: ["openFile" as const] };
      const selection = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options));
      if (selection.canceled || !selection.filePaths[0]) return (await this.send({ action: "status" })).snapshot;
      const encryptedKeys = await readEncryptedKeys(selection.filePaths[0]);
      confirmRuntime();
      return (await this.send({ ...command, encryptedKeys })).snapshot;
    }

    const options = { title: "保存加密的房间密钥文件", filters, defaultPath: `agentroom-matrix-keys-${new Date().toISOString().slice(0, 10)}.txt` };
    const selection = await (parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options));
    if (selection.canceled || !selection.filePath) return (await this.send({ action: "status" })).snapshot;
    confirmRuntime();
    const { snapshot, encryptedKeys } = await this.send(command);
    confirmRuntime();
    if (!encryptedKeys || Buffer.byteLength(encryptedKeys) > matrixKeyFileLimit) throw new Error("无法生成加密的房间密钥文件");
    try { await writeFile(selection.filePath, encryptedKeys, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("这个文件已存在，请为备份选择一个新文件名");
      throw new Error("无法保存房间密钥文件");
    }
    return { ...snapshot, notice: "已保存加密的房间密钥文件" };
  }

  request(input: unknown, parent?: BrowserWindow): Promise<MatrixSnapshot> {
    let expectedAccount: string | undefined;
    if (input && typeof input === "object" && !Array.isArray(input) && "expectedAccount" in input) {
      const { expectedAccount: account, ...command } = input;
      expectedAccount = readMxid(account);
      input = command;
    }
    const command = readMatrixCommand(input);
    const result = this.operations.then(async () => {
      if (!this.online) throw new Error("Matrix 后台正在关闭");
      if (!this.window && !existsSync(this.sessionPath) && command.action === "status") {
        return { state: "signed-out", rooms: [] } satisfies MatrixSnapshot;
      }
      if (command.action === "logout") {
        let outcome: MatrixSnapshot;
        this.signingOut = true;
        this.stopOwnAgentReplies();
        try {
          await this.endAgentAuthority();
          await this.ensure();
          outcome = (await this.send(command)).snapshot;
        } catch {
          outcome = { state: "signed-out", rooms: [], notice: "已退出本机，服务器注销尚未确认" };
        }
        this.agentAccount = undefined;
        this.storage.clearSession();
        this.activeOrigin = undefined;
        this.window?.destroy();
        this.signingOut = false;
        return outcome;
      }
      await this.ensure();
      if (expectedAccount && this.agentAccount?.userId !== expectedAccount) throw new Error("Matrix 账号已变化，请刷新审批");
      if (command.action === "profile-agent-set") {
        const { snapshot } = await this.send({ action: "status" });
        if (!expectedAccount || snapshot.account?.mxid !== expectedAccount ||
            this.agentAccount?.userId !== expectedAccount || !this.agentAction) {
          throw new Error("当前 Matrix 账号已变化，请刷新后再试");
        }
        const result = await this.changeAgentVisibility(() => this.agentAction!({ action: "profile-visibility", ownerMxid: expectedAccount,
          contactId: command.agentId, visible: command.visible }));
        return { ...snapshot, profileAgents: result.cards };
      }
      if (command.action === "own-agent-ask") return this.askOwnAgent(command);
      if (isMatrixAgentCommand(command)) return this.requestAgent(command);
      if (command.action === "group-agent-view") return this.requestGroupAgents(command.roomId);
      if (command.action === "group-agent-set" && command.enabled) {
        const proof = this.agentAuthority;
        if (!this.agentAction || !proof?.owner || proof.validUntil <= Date.now()) {
          this.recheckAgentAuthority();
          throw new Error("等待核对当前 Matrix 设备");
        }
        const candidates = await this.agentAction({ action: "candidates", owner: proof.owner });
        if (proof !== this.agentAuthority || !candidates.some(agent => agent.agentId === command.agentId)) throw new Error("这个 Agent 当前不可分享");
      }
      if (command.action === "keys-import" || command.action === "keys-export") return this.transferKeys(command, parent);
      if (command.action === "login" || command.action === "register") {
        if (!safeStorage.isEncryptionAvailable()) throw new Error("系统凭据存储不可用");
        if (existsSync(this.sessionPath)) throw new Error("请先退出当前 Matrix 账号");
        this.activeOrigin = command.homeserver;
        try {
          const reply = await this.send({ ...command, storagePassword: randomBytes(32).toString("base64url") });
          const saved = readSession(reply.session);
          this.storage.saveSession(saved);
          this.agentAccount = { userId: saved.userId, deviceId: saved.deviceId };
          this.recheckAgentAuthority();
          this.queueOwnAgentReplies();
          return reply.snapshot;
        } catch (error) {
          this.activeOrigin = undefined;
          this.window?.destroy();
          throw error;
        }
      }
      const { snapshot } = await this.send(command);
      if (command.action === "timeline") return { ...snapshot, ownAgentFailures: this.ownReplyFailures.get(command.roomId) ?? [] };
      if (command.action !== "status") return snapshot;
      const proof = this.agentAuthority, epoch = this.authorityEpoch;
      const account = snapshot.account?.mxid;
      const localProfile = account && this.agentAccount?.userId === account &&
        await this.agentAction?.({ action: "profile-list", ownerMxid: account }).catch(() => undefined);
      const profileAgents = localProfile && this.agentAccount?.userId === account ? localProfile.cards : undefined;
      if (!snapshot.account || !proof?.owner || proof.owner.ownerMxid !== snapshot.account.mxid || proof.validUntil <= Date.now() || !this.agentAction) {
        return { ...snapshot, profileAgents, agentConversations: [], agentApprovals: [] };
      }
      const [agentConversations, agentApprovals] = await Promise.all([
        this.agentAction({ action: "device-conversations", owner: proof.owner }).catch(() => []),
        this.agentAction({ action: "approval-inbox", owner: proof.owner }).catch(() => []),
      ]);
      const current = epoch === this.authorityEpoch && proof.validUntil > Date.now();
      return { ...snapshot, profileAgents, agentConversations: current ? agentConversations : [], agentApprovals: current ? agentApprovals : [] };
    });
    this.operations = result.then(() => {}, () => {});
    return result;
  }

  async startSaved() {
    if (existsSync(this.sessionPath)) await this.request({ action: "status" });
  }

  stop() {
    this.online = false;
    this.stopOwnAgentReplies();
    clearTimeout(this.proofTimer);
    clearInterval(this.proofInterval);
    this.window?.destroy();
    ipcMain.removeListener(MATRIX_IPC.result, this.receive);
    ipcMain.removeListener(MATRIX_IPC.signal, this.signal);
    ipcMain.removeListener(MATRIX_IPC.authorityChanged, this.authorityChanged);
    ipcMain.removeListener(MATRIX_IPC.deviceInboxChanged, this.deviceInboxChanged);
  }
}
