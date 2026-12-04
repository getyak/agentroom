import { mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join, isAbsolute } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { UtilityProcess } from "electron";
import { isArtifactId, readPersonalRequest, type ExecutionProjectChoice, type PersonalChange, type PersonalRequest, type PersonalResponse, type PersonalSaveResult } from "../shared/personal-api";
import type { readReceivedAgentCard } from "./received-agent-card";

import type { NativeIntegrationReply } from "@agentstudio/personal/desktop-contract";
import type { WorkspaceReference } from "../../../personal/src/conversation-state";
import type { AgentCallDuration, AgentIdentityProposalInput, AgentIdentityState, AgentTemplateImport, CallerProjectSave, FederatedAgentCandidate, FederatedAgentConversation, FederatedAgentDirectorySnapshot, FederatedAgentSelection,
  FederatedApproval, FederatedArtifactDraft, FederatedFriendScope, FederatedGroupAgents, FederatedInvitationSelection, FederatedOwnerGrant, FederatedOwnerRequest, FederatedRoomAgents, FederatedWorkspaceEdit, ImportedAgent, OwnerAgentActivity, OwnerAgentActivityHistory } from "../../../personal/src/federated-agent-contract";
import type { AgentDeviceAck, AgentDeviceIncoming, AgentDeviceReceipt, AgentDeviceSend } from "../shared/matrix-agent-device";
import type { FederatedAuthoritySnapshot, FederatedSourceOwner } from "../shared/matrix-agent-authority";
import type { ManagedMatrixAccount, ManagedMatrixSession, MatrixOwnAgentReceipt } from "../shared/federated-matrix";

export type { FederatedAuthoritySnapshot, FederatedSourceOwner } from "../shared/matrix-agent-authority";
export type FederatedInvocation = {
  owner: FederatedSourceOwner; caller: { mxid: string; identityKey: string }; eventRoomId: string; eventTimestamp: number;
  eventId: string; senderDeviceId: string; membershipGeneration: string; channelGeneration: string;
  input: { version: 1; requestId: string; publicationId: string; roomId: string; channelRoomId: string; purpose: string; inputRefs: { roomId: string; eventId: string }[] };
};
export type FederatedReceipt = AgentDeviceReceipt;
export type FederatedReceiptAck = AgentDeviceAck;
export type MatrixOwnAgentScope = { roomId: string; ownerMxid: string; peerMxid: string; deviceId: string; membership: string };
export type MatrixOwnAgentReply = { scope: MatrixOwnAgentScope; requestId: string; name: string; runtime: "codex" | "claude" | "pi"; text: string };
type FederatedDecision = { version: number; action: "deny" }
  | { version: number; action: "allow"; duration?: AgentCallDuration; maxUses?: number; maxConcurrent?: number; maxCostUnits?: number; workspaceFiles?: WorkspaceReference[] };

export type FederatedAgentCommand =
  | { action: "replace-authority"; snapshot: FederatedAuthoritySnapshot }
  | { action: "receive"; invocation: FederatedInvocation }
  | { action: "receive-device"; packet: AgentDeviceIncoming }
  | { action: "matrix-dm-prepare"; scope: MatrixOwnAgentScope; requestId: string; agentId: string; text: string; includeHistory?: boolean }
  | { action: "matrix-dm-dispatch"; scope: MatrixOwnAgentScope; requestId: string; receipt: MatrixOwnAgentReceipt }
  | { action: "matrix-dm-finish"; scope: MatrixOwnAgentScope; requestId: string }
  | { action: "matrix-dm-replies"; ownerMxid: string; deviceId: string }
  | { action: "profile-list"; ownerMxid: string }
  | { action: "profile-visibility"; ownerMxid: string; contactId: string; visible: boolean }
  | ({ owner: FederatedSourceOwner } & (
    { action: "candidates" | "requests" | "device-conversations" | "approval-inbox" }
    | { action: "owner-activity" }
    | { action: "owner-activity-history"; conversationId: string; beforeId?: string }
    | { action: "directory"; scope: FederatedFriendScope; includeDefaults?: boolean }
    | { action: "profile-shared"; scope: FederatedFriendScope }
    | { action: "set-agent-sharing"; scope: FederatedFriendScope; input: { expectedVersion: number; agentId: string; enabled: boolean } }
    | { action: "save-directory"; scope: FederatedFriendScope; input: { expectedVersion: number; selections?: FederatedAgentSelection[]; showAllFriendProfiles?: boolean } }
    | { action: "apply-invitation-directory"; scope: FederatedFriendScope; receiptId: string; selections: FederatedInvitationSelection[]; showAllFriendProfiles?: true }
    | { action: "device-view"; scope: FederatedFriendScope; targetKey?: string; groupRoomId?: string }
    | { action: "group-agent-view"; roomId: string }
    | { action: "import-agent-template"; scope: FederatedFriendScope; input: AgentTemplateImport }
    | { action: "prepare-device-call"; scope: FederatedFriendScope; input: { requestId: string; publicationId: string; targetKey: string; purpose: string; groupRoomId?: string; ownerReadable?: true } }
    | { action: "register-caller-project"; directory: string }
    | { action: "device-project-save"; scope: FederatedFriendScope; requestId: string; targetKey: string; directory: string; expectedResultHash: string }
    | { action: "device-call-sent"; scope: FederatedFriendScope; requestId: string }
    | { action: "prepare-device-identity"; scope: FederatedFriendScope; input: { targetKey: string; proposal: AgentIdentityProposalInput } }
    | { action: "device-identity-sent"; scope: FederatedFriendScope; proposalId: string }
    | { action: "device-identity-review"; scope: FederatedFriendScope; proposalId: string; version: number; choice: "approve" | "reject" }
    | { action: "device-artifact-review"; scope: FederatedFriendScope; groupRoomId?: string; draftId: string; version: number; decision: "save" | "dismiss" }
    | { action: "device-workspace-edit-preview"; scope: FederatedFriendScope; groupRoomId?: string; draftId: string }
    | { action: "device-workspace-edit-review"; scope: FederatedFriendScope; groupRoomId?: string; draftId: string; version: number; decision: "apply" | "dismiss" }
    | { action: "grant"; grantId: string }
    | { action: "decide"; requestKey: string; decision: FederatedDecision }
    | { action: "revoke"; grantId: string; version: number }
    | { action: "reconcile"; requestKey: string; version: number }
  ));

export type FederatedReply = {
  "profile-list": { epoch?: string; revision: number; cards: { id: string; name: string }[] };
  "profile-visibility": FederatedReply["profile-list"];
  "profile-shared": FederatedReply["profile-list"];
  "replace-authority": { sequence: number }; receive: FederatedOwnerRequest; candidates: FederatedAgentCandidate[];
  "set-agent-sharing": FederatedAgentDirectorySnapshot;
  directory: FederatedAgentDirectorySnapshot | null; "save-directory": FederatedAgentDirectorySnapshot; requests: FederatedOwnerRequest[];
  grant: FederatedOwnerGrant; decide: FederatedOwnerRequest; revoke: FederatedOwnerGrant; reconcile: FederatedOwnerRequest;
  "receive-device": FederatedOwnerRequest | { accepted: true }; "device-view": FederatedRoomAgents;
  "group-agent-view": FederatedGroupAgents;
  "import-agent-template": ImportedAgent;
  "apply-invitation-directory": FederatedAgentDirectorySnapshot;
  "register-caller-project": { accepted: true };
  "device-project-save": CallerProjectSave;
  "prepare-device-call": AgentDeviceSend | null; "device-call-sent": { accepted: true };
  "prepare-device-identity": AgentDeviceSend | null; "device-identity-sent": { accepted: true };
  "device-identity-review": { state: AgentIdentityState };
  "device-artifact-review": FederatedArtifactDraft;
  "device-workspace-edit-preview": FederatedWorkspaceEdit; "device-workspace-edit-review": FederatedWorkspaceEdit;
  "device-conversations": FederatedAgentConversation[];
  "owner-activity": OwnerAgentActivity;
  "owner-activity-history": OwnerAgentActivityHistory;
  "matrix-dm-prepare": { humanText: string };
  "matrix-dm-dispatch": { accepted: true };
  "matrix-dm-replies": { pending: boolean; replies: MatrixOwnAgentReply[];
    prepared: { scope: MatrixOwnAgentScope; requestId: string; humanTextHash: string }[];
    failures: { scope: MatrixOwnAgentScope; requestId: string; name: string }[] };
  "matrix-dm-finish": { accepted: true };
  "approval-inbox": FederatedApproval[];
};

export class FederatedAgentBridgeError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code === "project_scope" ? "请选择你在当前账号下登记的项目目录" :
      code === "project_export_changed" ? "原保存请求或项目文件已变化，请核对后重试" : "联邦 Agent 操作未确认，请刷新后重试");
  }
}

type OwnedChild = Pick<UtilityProcess, "on" | "once" | "removeListener" | "postMessage" | "kill" | "pid">;
type Fork = (path: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "ignore"; serviceName: string }) => OwnedChild;
type RuntimeInfo = { electron?: string; node: string; sqlite: string };
type UtilityIdentity = { pid: number; creationTime: number; type: string; name: string };
export type MobilePairingPrompt = { code: string; deviceName: string; expiresAt: number };
type HostOptions = {
  dataDir: string;
  workerPath: string;
  staticDir: string;
  fork: Fork;
  chooseSavePath(defaultName: string): Promise<string | null>;
  onChanged(event: PersonalChange): void;
  onMobilePairingPrompt?(prompt: MobilePairingPrompt | null): void;
  prepareContactPortrait?(png: Buffer): string | undefined;
  publishFederatedAgentReceipt?(receipt: FederatedReceipt, signal: AbortSignal): Promise<FederatedReceiptAck>;
  env?: NodeJS.ProcessEnv;
  buildRef?: string;
  codexCommand?: string;
  testExportDir?: string;
  startTimeoutMs?: number;
  stopTimeoutMs?: number;
  processIdentity?(pid: number): UtilityIdentity | null;
  onFederatedReady?(): void;
  onUnavailable?(): void;
  forceKill?(pid: number): void;
};

const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const unavailable = (message: string): PersonalResponse => ({ status: 503, body: { error: { code: "personal_runtime_unavailable", message } } });

/** Owns exactly one utility and one profile. It never attaches to a discovered port. */
export class PersonalHost {
  private child: OwnedChild | null = null;
  private origin: string | null = null;
  private state: "idle" | "starting" | "ready" | "failed" | "stopping" = "idle";
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private restartPromise: Promise<void> | null = null;
  private generation = 0;
  private restartGeneration = -1;
  private shutdownRequested = false;
  private identities = new WeakMap<object, UtilityIdentity>();
  private autoRestarts = 0;
  private expected = new WeakSet<object>();
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private error = "本机后台尚未启动";
  private runtime: RuntimeInfo | null = null;
  private ownerId: string | null = null;
  private friendsAccountGeneration = 0;
  private nativeSources = new Map<string, { connectionId: string; instanceId: string; service?: string }>();
  private federatedPublishes = new Map<string, AbortController>();

  constructor(private readonly options: HostOptions) {}

  private readIdentity(child: OwnedChild): UtilityIdentity | null {
    if (!child.pid) return null;
    let identity: UtilityIdentity | null | undefined;
    try { identity = this.options.processIdentity?.(child.pid); } catch { return null; }
    if (!identity || identity.pid !== child.pid || identity.type !== "Utility" || identity.name !== "AgentRoom Personal Runtime" || !Number.isFinite(identity.creationTime) || identity.creationTime <= 0) return null;
    return { ...identity };
  }

  private captureIdentity(child: OwnedChild) {
    if (this.identities.has(child)) return;
    const identity = this.readIdentity(child);
    if (identity) this.identities.set(child, identity);
  }

  private forceOwnedChild(child: OwnedChild) {
    const original = this.identities.get(child), current = this.readIdentity(child);
    if (this.child !== child || !original || !current || original.pid !== current.pid || original.creationTime !== current.creationTime || original.name !== current.name || original.type !== current.type) return;
    try { if (this.options.forceKill) this.options.forceKill(current.pid); else process.kill(current.pid, "SIGKILL"); }
    catch { /* already reaped; never search for another process */ }
  }

  async start(): Promise<void> {
    if (this.shutdownRequested) throw new Error("本机后台正在关闭");
    if (this.state === "ready") return;
    if (this.startPromise) return this.startPromise;
    if (this.state === "failed" || this.state === "stopping") throw new Error(this.error);
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    this.state = "starting";
    mkdirSync(this.options.dataDir, { recursive: true, mode: 0o700 });
    const env = { ...(this.options.env || process.env) }; delete env.ELECTRON_RUN_AS_NODE;
    const ownerId = randomUUID(); this.ownerId = ownerId;
    let child: OwnedChild;
    try { child = this.options.fork(this.options.workerPath, [], { cwd: this.options.dataDir, env, stdio: "ignore", serviceName: "AgentRoom Personal Runtime" }); }
    catch { this.state = "failed"; this.error = "本机后台无法启动，请重试"; throw new Error(this.error); }
    this.child = child;
    child.once("spawn", () => this.captureIdentity(child));
    const pending = new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.origin = null; this.state = "failed"; this.error = message;
        this.expected.add(child); child.kill(); reject(new Error(message));
      };
      const timer = setTimeout(() => fail("本机后台启动超时，请检查后重试"), this.options.startTimeoutMs || 15_000);
      timer.unref();
      child.on("message", (message: unknown) => {
        if (this.child !== child || !message || typeof message !== "object") return;
        const data = message as Record<string, unknown>;
        if (data.ownerId !== ownerId) return;
        if (data.type === "ready" && !settled && this.state === "starting") {
          if (data.workspace !== this.options.dataDir || !Number.isInteger(data.port) || Number(data.port) < 1 || Number(data.port) > 65535) { fail("本机后台返回了无效工作区或地址"); return; }
          this.captureIdentity(child);
          settled = true; clearTimeout(timer); this.origin = `http://127.0.0.1:${data.port}`; this.state = "ready";
          this.friendsAccountGeneration = typeof data.friendsAccountGeneration === "number" ? data.friendsAccountGeneration : 0;
          this.runtime = data.runtime as RuntimeInfo; resolve();
          this.options.onFederatedReady?.();
          for (const source of this.nativeSources.values()) void this.registerNativeSource(source).catch(() => {}); this.options.onChanged({});
        } else if (data.type === "startup_error") fail(typeof data.message === "string" ? data.message.slice(0, 600) : "本机后台无法启动");
        else if (data.type === "changed" && this.state === "ready") {
          const event = data.event && typeof data.event === "object" ? data.event as PersonalChange : {};
          if (event.friendsAccountChanged === true) this.friendsAccountGeneration++;
          const preview = event.previewCheck;
          const valid = preview && [preview.workId, preview.artifactId, preview.revisionId].every(value => typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value));
          this.options.onChanged({ ...(typeof event.threadId === "string" ? { threadId: event.threadId } : {}), ...(valid ? { previewCheck: preview } : {}), ...(event.progressOnly === true ? { progressOnly: true } : {}), ...(event.agentCardInbox === true ? { agentCardInbox: true } : {}), ...(event.friendsAccountChanged === true ? { friendsAccountChanged: true } : {}), ...(event.agentCardPending === true ? { agentCardPending: true } : {}) });
        } else if (data.type === "mobile-pairing-prompt" && this.state === "ready") {
          if (data.prompt === null) this.options.onMobilePairingPrompt?.(null);
          else if (data.prompt && typeof data.prompt === "object") {
            const { code, deviceName, expiresAt } = data.prompt as Record<string, unknown>;
            if (typeof code === "string" && /^\d{6}$/.test(code) && typeof deviceName === "string" && deviceName.length <= 80 &&
                typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
              this.options.onMobilePairingPrompt?.({ code, deviceName, expiresAt });
            }
          }
        } else if (data.type === "contact-portrait" && this.state === "ready" &&
            typeof data.requestId === "string" && /^[a-f0-9-]{36}$/.test(data.requestId) &&
            data.png instanceof Uint8Array && data.png.byteLength <= 512_000) {
          const png = Buffer.from(data.png);
          const valid = png.length > 33 && png.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
            png.readUInt32BE(8) === 13 && png.toString("ascii", 12, 16) === "IHDR" &&
            [png.readUInt32BE(16), png.readUInt32BE(20)].every(size => size > 0 && size <= 256);
          let portraitPng: string | undefined;
          try { if (valid) portraitPng = this.options.prepareContactPortrait?.(png); }
          catch { /* An invalid image must not interrupt the workspace. */ }
          try { child.postMessage({ type: "contact-portrait-reply", ownerId, requestId: data.requestId, portraitPng }); }
          catch { /* The worker exited before receiving the reply. */ }
        } else if (data.type === "federated-agent-receipt" && this.state === "ready") {
          void this.publishFederatedReceipt(child, ownerId, data);
        } else if (data.type === "federated-agent-receipt-cancel" && typeof data.requestId === "string") {
          this.federatedPublishes.get(data.requestId)?.abort();
        }
      });
      child.once("exit", () => {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error("本机后台在启动时退出")); }
        if (this.child !== child) return;
        this.abortFederatedPublishes();
        this.options.onMobilePairingPrompt?.(null);
        this.child = null; this.origin = null;
        if (this.expected.has(child) || this.state === "stopping" || this.shutdownRequested) return;
        this.error = "本机后台已停止，任务与决定已保留；可重新启动后台核查";
        if (this.autoRestarts < 1) {
          this.autoRestarts++; this.state = "idle";
          this.restartTimer = setTimeout(() => { this.restartTimer = null; void this.start().catch(() => this.options.onChanged({})); }, 250);
          this.restartTimer.unref();
        } else this.state = "failed";
        this.options.onUnavailable?.();
        this.options.onChanged({});
      });
      try { child.postMessage({ type: "start", ownerId, dataDir: this.options.dataDir, staticDir: this.options.staticDir,
        buildRef: this.options.buildRef, codexCommand: this.options.codexCommand }); }
      catch { fail("无法与本机后台建立连接"); }
    });
    const tracked = pending.finally(() => { if (this.startPromise === tracked) this.startPromise = null; });
    this.startPromise = tracked;
    return tracked;
  }

  updateWorkspaceMatrixConnection(connection: { origin: string; userId: string } | undefined) {
    if (this.state === "ready" && this.child) this.child.postMessage({
      type: "workspace-matrix-connection", ownerId: this.ownerId, connection,
    });
  }

  reportArtifactPreview(workId: string, revisionId: string, checks: unknown) {
    if (this.state === "ready" && this.child) this.child.postMessage({ type: "artifact-preview-result", workId, revisionId, checks });
  }

  async request(input: PersonalRequest): Promise<PersonalResponse> {
    return this.sendRequest(readPersonalRequest(input));
  }

  async notificationSnapshot(): Promise<PersonalResponse> {
    if (this.state !== "ready") return unavailable(this.error);
    return this.sendRequest({ path: "/api/workspace/notification-snapshot", method: "GET" });
  }

  /** Main-process folder chooser only; never exposed through renderer request. */
  async registerProject(path: string): Promise<PersonalResponse> {
    if (!isAbsolute(path) || path.length > 4096 || path.includes("\0")) throw new Error("Invalid project directory");
    return this.sendRequest({ path: "/api/roomie/projects", method: "POST", body: { clientId: randomUUID(), path } });
  }

  /** Persist the native choice using the exact utility and account that opened the picker. */
  async chooseExecutionProject(chooseDirectory: () => Promise<string | null>, workspaceCurrent: () => boolean): Promise<ExecutionProjectChoice> {
    const changed = () => new Error("账号或工作区已变化，请重新选择目录");
    const unavailable = () => new Error("无法保存工作目录，请确认目录可用后重试");
    const generation = this.generation;
    try { await this.start(); } catch { throw unavailable(); }
    const { child, ownerId, friendsAccountGeneration } = this;
    const sameContext = () => this.child === child && this.ownerId === ownerId && this.state === "ready" &&
      this.generation === generation && this.friendsAccountGeneration === friendsAccountGeneration && workspaceCurrent();
    if (!child || !ownerId || !sameContext()) throw changed();
    const path = await chooseDirectory();
    if (!path) return { cancelled: true };
    if (!sameContext()) throw changed();
    if (!isAbsolute(path) || path.length > 4096 || path.includes("\0")) throw unavailable();
    const requestId = randomUUID();
    return new Promise((resolveProject, reject) => {
      const cleanup = () => { clearTimeout(timer); child.removeListener("message", received); child.removeListener("exit", exited); };
      const exited = () => { cleanup(); reject(unavailable()); };
      const received = (value: unknown) => {
        const data = value as { type?: string; ownerId?: string; requestId?: string; error?: string; result?: { id?: unknown } };
        if (data?.type !== "execution-project-registered" || data.ownerId !== ownerId || data.requestId !== requestId) return;
        cleanup();
        if (!sameContext() || data.error === "account_changed") reject(changed());
        else if (data.error || typeof data.result?.id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(data.result.id)) reject(unavailable());
        else resolveProject({ cancelled: false, projectId: data.result.id });
      };
      const timer = setTimeout(exited, 10_000);
      timer.unref();
      child.on("message", received);
      child.once("exit", exited);
      try { child.postMessage({ type: "register-execution-project", ownerId, requestId, path, friendsAccountGeneration }); }
      catch { exited(); }
    });
  }

  private async sendRequest(request: PersonalRequest): Promise<PersonalResponse> {
    try { await this.start(); } catch { return unavailable(this.error); }
    const origin = this.origin;
    if (!origin || this.state !== "ready") return unavailable(this.error);
    try {
      const response = await fetch(`${origin}${request.path}`, {
        method: request.method, redirect: "error", signal: AbortSignal.timeout(45_000),
        headers: request.body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
      const body = await response.json() as unknown;
      if (request.path === "/api/health" && body && typeof body === "object") return { status: response.status, body: { ...body, desktopRuntime: this.runtime } };
      return { status: response.status, body };
    } catch {
      // The original POST may already be accepted. Never repeat it here.
      return unavailable("本次响应未能确认。已接受的任务会保留；请使用原请求标识核查或重试");
    }
  }

  /** Private owner-bound utility message, deliberately absent from preload/HTTP. */
  async federated<C extends FederatedAgentCommand>(command: C): Promise<FederatedReply[C["action"]]> {
    await this.start();
    const child = this.child, ownerId = this.ownerId, requestId = randomUUID();
    const unavailable = () => new FederatedAgentBridgeError(503, "federated_agent_runtime_unavailable");
    if (!child || !ownerId || this.state !== "ready") throw unavailable();
    return new Promise<FederatedReply[C["action"]]>((resolveResult, reject) => {
      const cleanup = () => { clearTimeout(timer); child.removeListener("message", received); child.removeListener("exit", exited); };
      const exited = () => { cleanup(); reject(unavailable()); };
      const received = (value: unknown) => {
        const data = value as { type?: string; ownerId?: string; requestId?: string; error?: { code: string; status: number }; result: FederatedReply[C["action"]] };
        if (data?.type !== "federated-agent-reply" || data.ownerId !== ownerId || data.requestId !== requestId) return;
        cleanup();
        if (this.child !== child || this.state !== "ready") reject(unavailable());
        else if (data.error) reject(new FederatedAgentBridgeError(data.error.status, data.error.code));
        else resolveResult(data.result);
      };
      const timer = setTimeout(exited, 15_000);
      timer.unref();
      child.on("message", received); child.once("exit", exited);
      try { child.postMessage({ type: "federated-agent-command", ownerId, requestId, command }); } catch { exited(); }
    });
  }

  /** Hosted Matrix credentials move only across this private utility channel. */
  managedMatrix(): Promise<ManagedMatrixAccount>;
  managedMatrix(deviceId: string): Promise<ManagedMatrixSession>;
  async managedMatrix(deviceId?: string): Promise<ManagedMatrixAccount | ManagedMatrixSession> {
    const unavailable = () => new Error("托管 Matrix 暂时无法连接，请稍后重试");
    try { await this.start(); } catch { throw unavailable(); }
    const child = this.child, ownerId = this.ownerId, requestId = randomUUID();
    if (!child || !ownerId || this.state !== "ready") throw unavailable();
    return new Promise((resolveResult, reject) => {
      const cleanup = () => { clearTimeout(timer); child.removeListener("message", received); child.removeListener("exit", exited); };
      const exited = () => { cleanup(); reject(unavailable()); };
      const received = (value: unknown) => {
        const data = value as { type?: string; ownerId?: string; requestId?: string; error?: boolean; result?: ManagedMatrixAccount | ManagedMatrixSession };
        if (data?.type !== "managed-matrix-reply" || data.ownerId !== ownerId || data.requestId !== requestId) return;
        cleanup();
        if (this.child !== child || this.ownerId !== ownerId || this.state !== "ready" || data.error || !data.result) reject(unavailable());
        else resolveResult(data.result);
      };
      const timer = setTimeout(exited, deviceId === undefined ? 5_000 : 30_000);
      timer.unref();
      child.on("message", received);
      child.once("exit", exited);
      try { child.postMessage({ type: "managed-matrix-command", ownerId, requestId, ...(deviceId === undefined ? {} : { deviceId }) }); }
      catch { exited(); }
    });
  }

  /** Mint a card handoff through the owner-bound utility channel. */
  async receivedAgentCardHandoff(input: ReturnType<typeof readReceivedAgentCard>): Promise<string> {
    const unavailable = () => new Error("暂时无法打开对话，请刷新邀请后重试");
    try { await this.start(); } catch { throw unavailable(); }
    const child = this.child, ownerId = this.ownerId, requestId = randomUUID();
    if (!child || !ownerId || this.state !== "ready") throw unavailable();
    return new Promise((resolveHandoff, reject) => {
      const cleanup = () => { clearTimeout(timer); child.removeListener("message", received); child.removeListener("exit", exited); };
      const exited = () => { cleanup(); reject(unavailable()); };
      const received = (value: unknown) => {
        const data = value as { type?: string; ownerId?: string; requestId?: string; handoff?: unknown };
        if (data?.type !== "received-agent-card-reply" || data.ownerId !== ownerId || data.requestId !== requestId) return;
        cleanup();
        if (this.child !== child || this.ownerId !== ownerId || this.state !== "ready" ||
            typeof data.handoff !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(data.handoff)) reject(unavailable());
        else resolveHandoff(data.handoff);
      };
      const timer = setTimeout(exited, 10_000);
      timer.unref();
      child.on("message", received);
      child.once("exit", exited);
      try { child.postMessage({ type: "received-agent-card-command", ownerId, requestId, input }); }
      catch { exited(); }
    });
  }

  private async publishFederatedReceipt(child: OwnedChild, ownerId: string, data: Record<string, unknown>) {
    const { requestId } = data;
    if (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/.test(requestId) || this.federatedPublishes.has(requestId)) return;
    const receipt = data.receipt as FederatedReceipt | undefined;
    let ack: FederatedReceiptAck | undefined;
    if (receipt && /^[a-f0-9]{64}$/.test(receipt.transactionId) && receipt.event?.version === 1 && this.options.publishFederatedAgentReceipt) {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(17_000)]);
      this.federatedPublishes.set(requestId, controller);
      try {
        const result = await this.options.publishFederatedAgentReceipt(receipt, signal);
        if (signal.aborted) return;
        if (result?.transactionId === receipt.transactionId && typeof result.eventId === "string" &&
            (result.eventId.startsWith("$") || result.eventId === `olm:${receipt.transactionId}`)) ack = result;
      } catch { /* The source outbox retries the same transaction. */ }
      finally { this.federatedPublishes.delete(requestId); }
    }
    if (this.child !== child || this.ownerId !== ownerId || this.state !== "ready") return;
    try { child.postMessage({ type: "federated-agent-receipt-ack", ownerId, requestId, ack }); }
    catch { /* A closed utility retains its durable outbox. */ }
  }

  private abortFederatedPublishes() {
    for (const publisher of this.federatedPublishes.values()) publisher.abort();
  }

  /** Private owner-bound utility message, deliberately absent from preload/HTTP. */
  async syncNativeServices(snapshot: unknown): Promise<NativeIntegrationReply["instances"]> {
    await this.start();
    const child = this.child, ownerId = this.ownerId, requestId = randomUUID();
    if (!child || !ownerId) throw new Error("Native service runtime unavailable");
    return new Promise<NativeIntegrationReply["instances"]>((resolveReady, reject) => {
      const cleanup = () => { clearTimeout(timer); child.removeListener("message", received); child.removeListener("exit", exited); };
      const exited = () => { cleanup(); reject(new Error("Native service runtime stopped")); };
      const received = (value: unknown) => {
        const data = value as { type?: string; ownerId?: string; requestId?: string; error?: boolean; instances?: NativeIntegrationReply["instances"] };
        if (data?.type !== "native-services-ready" || data.ownerId !== ownerId || data.requestId !== requestId) return;
        cleanup(); if (data.error) reject(new Error("Native service sync failed")); else resolveReady(data.instances);
      };
      const timer = setTimeout(() => { cleanup(); reject(new Error("Native service sync timed out")); }, 10_000);
      child.on("message", received); child.once("exit", exited);
      try { child.postMessage({ type: "sync-native-services", ownerId, requestId, snapshot }); }
      catch { cleanup(); reject(new Error("Native service sync failed")); }
    });
  }

  /** Private owner-bound utility message, deliberately absent from preload/HTTP. */
  async registerNativeSource(source: { connectionId: string; instanceId: string; service?: string }): Promise<void> {
    if (source.service !== "grokbot") return;
    await this.start();
    const child = this.child, ownerId = this.ownerId, requestId = randomUUID();
    if (!child || !ownerId) throw new Error("Native source runtime unavailable");
    await new Promise<void>((resolveReady, reject) => {
      const cleanup = () => { clearTimeout(timer); child.removeListener("message", received); child.removeListener("exit", exited); };
      const exited = () => { cleanup(); reject(new Error("Native source runtime stopped")); };
      const received = (value: unknown) => {
        const data = value as { type?: string; ownerId?: string; requestId?: string; error?: boolean };
        if (data?.type !== "native-source-ready" || data.ownerId !== ownerId || data.requestId !== requestId) return;
        cleanup(); if (data.error) reject(new Error("Native source registration failed")); else resolveReady();
      };
      const timer = setTimeout(() => { cleanup(); reject(new Error("Native source registration timed out")); }, 10_000);
      child.on("message", received); child.once("exit", exited);
      try { child.postMessage({ type: "register-native-source", ownerId, requestId, source }); } catch { cleanup(); reject(new Error("Native source registration failed")); }
    });
    this.nativeSources.set(source.connectionId, source);
  }

  async saveArtifact(id: string): Promise<PersonalSaveResult> {
    if (!isArtifactId(id)) throw new Error("Invalid artifact ID");
    const response = await this.request({ path: `/api/artifacts/${id}`, method: "GET" });
    const artifact = response.body as { title?: unknown; body?: unknown; sha256?: unknown } | null;
    if (response.status !== 200 || !artifact || typeof artifact.body !== "string" || typeof artifact.sha256 !== "string" || hash(artifact.body) !== artifact.sha256) throw new Error("成果无法读取或校验，请重新打开后保存");
    const title = typeof artifact.title === "string" ? artifact.title.replace(/[\\/<>:"|?*\x00-\x1f]/g, "-").slice(0, 100) : id;
    const defaultName = `${title || id}.md`;
    let file: string | null;
    if (this.options.testExportDir) { mkdirSync(this.options.testExportDir, { recursive: true, mode: 0o700 }); file = join(this.options.testExportDir, `${id}.md`); }
    else file = await this.options.chooseSavePath(defaultName);
    if (!file) return { cancelled: true };
    const temporary = join(dirname(file), `.agentstudio-${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(temporary, "wx", 0o600); writeFileSync(fd, artifact.body); fsyncSync(fd); closeSync(fd); fd = undefined;
      renameSync(temporary, file);
      if (hash(readFileSync(file)) !== artifact.sha256) throw new Error("保存后的成果校验未通过，文件已保留供核查");
      return { cancelled: false, fileName: basename(file), path: file, sha256: artifact.sha256 };
    } finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temporary); } catch { /* renamed successfully or retained for inspection */ }
    }
  }

  private async stopOwned(force = true): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.state = "stopping"; this.origin = null;
    this.abortFederatedPublishes();
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const child = this.child;
    if (!child) return;
    this.expected.add(child);
    this.stopPromise = new Promise<void>((resolve) => {
      let done = false;
      let reapTimer: ReturnType<typeof setTimeout> | undefined;
      const exited = () => finish(true);
      const finish = (terminated: boolean) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(reapTimer); child.removeListener("exit", exited); if (terminated && this.child === child) this.child = null; resolve(); };
      const timer = setTimeout(() => {
        if (!force) { finish(false); return; }
        child.kill();
        this.forceOwnedChild(child);
        // Without a matching OS identity keep the tracked handle. A restart may
        // not overlap it; app shutdown still owns and reaps its utility handle.
        if (!done) { reapTimer = setTimeout(() => finish(false), 250); reapTimer.unref(); }
      }, this.options.stopTimeoutMs || 5000);
      timer.unref(); child.once("exit", exited);
      try { child.postMessage({ type: "stop" }); } catch { if (force) child.kill(); else finish(false); }
    }).finally(() => { this.stopPromise = null; });
    return this.stopPromise;
  }

  async stop(requireExit = false, mode: "force-after-timeout" | "graceful" = "force-after-timeout"): Promise<void> {
    this.shutdownRequested = true;
    const generation = ++this.generation;
    await this.stopOwned(mode === "force-after-timeout");
    if (!requireExit || !this.child) return;
    if (mode === "graceful") {
      // If an update was refused because shutdown is slow, restore the old
      // workspace after this exact child finishes. A later stop owns its exit.
      this.child.once("exit", () => {
        if (this.generation !== generation || this.child) return;
        void this.restart().catch(() => this.options.onChanged({}));
      });
    }
    throw new Error("原后台尚未确认停止，请在重新启动后核查。");
  }

  async prepareWorkspaceSwitch(): Promise<void> {
    if (!await this.tryPrepareWorkspaceSwitch()) throw new Error("仍有执行、待审批或待核查结果。请先在原对话处理，再切换工作区。");
  }

  async tryPrepareWorkspaceSwitch(): Promise<boolean> {
    if (this.state !== "ready" || !this.child) throw new Error("后台尚未就绪，工作区没有切换");
    const child = this.child, requestId = randomUUID();
    return new Promise<boolean>((resolveReady, reject) => {
      const cleanup = () => { clearTimeout(timer); child.removeListener("message", received); child.removeListener("exit", exited); };
      const exited = () => { cleanup(); reject(new Error("后台已停止，请恢复后再切换工作区")); };
      const received = (value: unknown) => {
        const data = value as { type?: string; requestId?: string; blockingRuns?: number; error?: boolean };
        if (data?.type !== "switch-ready" || data.requestId !== requestId) return;
        cleanup();
        if (data.error || !Number.isSafeInteger(data.blockingRuns) || data.blockingRuns! < 0) {
          this.cancelWorkspaceSwitch();
          reject(new Error("无法核查后台状态"));
        } else resolveReady(data.blockingRuns === 0);
      };
      const timer = setTimeout(() => { cleanup(); this.cancelWorkspaceSwitch(); reject(new Error("未能确认后台空闲，工作区没有切换")); }, 10_000);
      child.on("message", received); child.once("exit", exited);
      try { child.postMessage({ type: "prepare-switch", requestId }); } catch { cleanup(); reject(new Error("无法核查后台状态")); }
    });
  }

  cancelWorkspaceSwitch() { try { this.child?.postMessage({ type: "cancel-switch" }); } catch { /* A closed child cannot accept work or be switched. */ } }

  restart(): Promise<void> {
    if (this.restartPromise && this.restartGeneration === this.generation && !this.shutdownRequested) return this.restartPromise;
    const generation = ++this.generation;
    this.restartGeneration = generation; this.shutdownRequested = false;
    const pending = (async () => {
      await this.stopOwned();
      if (this.shutdownRequested || generation !== this.generation) throw new Error("重新启动已被后续关闭操作取消");
      if (this.child) throw new Error("原后台仍在关闭，未启动重叠实例；请稍后重试");
      this.autoRestarts = 0; this.state = "idle";
      await this.start();
      if (this.shutdownRequested || generation !== this.generation) throw new Error("重新启动已被后续关闭操作取消");
      this.options.onChanged({});
    })();
    const tracked = pending.finally(() => { if (this.restartPromise === tracked) this.restartPromise = null; });
    this.restartPromise = tracked;
    return tracked;
  }
}
