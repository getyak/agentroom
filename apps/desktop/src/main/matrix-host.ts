import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserWindow, ipcMain, net, safeStorage, session, type IpcMainEvent } from "electron";
import type { MatrixSnapshot } from "../../../personal/src/matrix-contract";
import type { FederatedAuthoritySnapshot, MatrixAgentAuthority } from "../shared/matrix-agent-authority";
import {
  MATRIX_IPC, readMatrixCommand, readMatrixHome, readMxid,
  type MatrixRuntimeCommand, type MatrixRuntimeResult, type MatrixSessionRecord,
} from "../shared/federated-matrix";
import { isTrustedDocument } from "../shared/personal-api";
import { DesktopStorage } from "./storage";

const scheme = "agentroom-matrix";
const sessionFile = "matrix-session.bin";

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
  private proofTimer?: ReturnType<typeof setTimeout>;
  private proofInterval?: ReturnType<typeof setInterval>;
  private refreshingProof = false;
  private refreshAgain = false;

  constructor(userData: string, devUrl: string | undefined, private readonly onChanged: () => void,
    private readonly replaceAgentAuthority?: (proof: FederatedAuthoritySnapshot) => Promise<unknown>) {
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
  };

  private authorityChanged = (event: IpcMainEvent, kind: unknown) => {
    if (!this.trusted(event) || this.signingOut || (kind !== "rooms" && kind !== "owner")) return;
    this.authorityEpoch++;
    if (this.agentAuthority?.owner && (kind === "owner" || this.agentAuthority.channels.length)) {
      void this.pauseAgentAuthority(kind === "owner").catch(() => {});
    }
    this.recheckAgentAuthority();
  };

  recheckAgentAuthority() {
    if (!this.online || this.signingOut || !this.replaceAgentAuthority || !this.agentAccount || !this.window || this.proofTimer) return;
    this.proofTimer = setTimeout(() => {
      this.proofTimer = undefined;
      void this.refreshAgentAuthority().catch(() => { /* The last lease expires if the utility is unavailable. */ });
    }, 150);
  }

  private async refreshAgentAuthority() {
    if (this.refreshingProof) { this.refreshAgain = true; return; }
    const account = this.agentAccount;
    const win = this.window;
    const epoch = this.authorityEpoch;
    if (!account || !win || !this.online || this.signingOut) return;
    this.refreshingProof = true;
    try {
      const proof = (await this.send({ action: "agent-authority" }).catch(() => undefined))?.agentAuthority;
      if (this.agentAccount !== account || this.window !== win || !this.online || this.signingOut || epoch !== this.authorityEpoch) return;
      if (proof?.owner?.ownerMxid === account.userId && proof.owner.sourceDeviceId === account.deviceId && proof.validUntil > Date.now()) {
        await this.applyAgentAuthority(proof);
      } else if (this.agentAuthority?.channels.length) {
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

  private async send(command: MatrixRuntimeCommand): Promise<MatrixRuntimeResult> {
    const win = this.window;
    if (!win || win.isDestroyed()) throw new Error("Matrix 后台尚未就绪");
    const id = randomUUID();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await new Promise<MatrixRuntimeResult | { error: string }>((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Matrix 操作超时，等待同步后再试")), 45_000);
        this.pending.set(id, { resolve, reject });
        win.webContents.send(MATRIX_IPC.command, id, command);
      });
      if (!reply || "error" in reply) throw new Error(reply?.error || "Matrix 后台没有返回");
      return reply;
    } finally {
      clearTimeout(timeout);
      this.pending.delete(id);
    }
  }

  request(input: unknown): Promise<MatrixSnapshot> {
    const command = readMatrixCommand(input);
    const result = this.operations.then(async () => {
      if (!this.online) throw new Error("Matrix 后台正在关闭");
      if (!this.window && !existsSync(this.sessionPath) && command.action === "status") {
        return { state: "signed-out", rooms: [] } satisfies MatrixSnapshot;
      }
      if (command.action === "logout") {
        let outcome: MatrixSnapshot;
        this.signingOut = true;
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
          return reply.snapshot;
        } catch (error) {
          this.activeOrigin = undefined;
          this.window?.destroy();
          throw error;
        }
      }
      return (await this.send(command)).snapshot;
    });
    this.operations = result.then(() => {}, () => {});
    return result;
  }

  async startSaved() {
    if (existsSync(this.sessionPath)) await this.request({ action: "status" });
  }

  stop() {
    this.online = false;
    clearTimeout(this.proofTimer);
    clearInterval(this.proofInterval);
    this.window?.destroy();
    ipcMain.removeListener(MATRIX_IPC.result, this.receive);
    ipcMain.removeListener(MATRIX_IPC.signal, this.signal);
    ipcMain.removeListener(MATRIX_IPC.authorityChanged, this.authorityChanged);
  }
}
