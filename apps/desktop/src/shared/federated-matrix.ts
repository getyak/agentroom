import type { MatrixOwnAgentScope } from "../main/personal-host";
import { matrixAgentCardBody, matrixContactCardBody, matrixMediaLimit, matrixReactionEmoji, matrixVoiceMaxMs, readMatrixAgentCard, readMatrixContactCard, type MatrixAgentCommand, type MatrixCommand, type MatrixMediaData, type MatrixOwnAgentPresentation, type MatrixRoomSummary, type MatrixSnapshot } from "../../../personal/src/matrix-contract";
import type { MatrixAgentAuthority } from "./matrix-agent-authority";
import { readMatrixContactPreferenceChange } from "../../../personal/src/matrix-contact-preference";
import { identityPath, readAgentIdentityProposal, type AgentDeviceAck, type AgentDeviceIncoming, type AgentDeviceReceipt, type AgentDeviceSend } from "./matrix-agent-device";
import type { AgentTemplateImport, FederatedAgentSelection, FederatedInvitationSelection } from "../../../personal/src/federated-agent-contract";
import type { OfficialWelcomeRoom } from "./official-welcome";

export function sameMatrixOwnAgentScope(a: MatrixOwnAgentScope, b: MatrixOwnAgentScope) {
  return a.roomId === b.roomId && a.ownerMxid === b.ownerMxid && a.peerMxid === b.peerMxid &&
    a.deviceId === b.deviceId && a.membership === b.membership;
}

export type MatrixOwnAgentReceipt = {
  eventId: string;
  ownerName: string;
  peerName: string;
  history: { id: string; speaker: "owner" | "peer"; text: string; agentName?: string }[];
};

export const MATRIX_CONTACT_TYPE = "com.agentstudio.contact.v1";
export const MATRIX_CONTACT_ACCEPT = "com.agentstudio.contact.accept.v1";
export const MATRIX_CONTACT_ACCOUNT_DATA = "com.agentstudio.contact.receipt.v1";
export const MATRIX_CONTACT_AGENT_PREVIEW = "com.agentstudio.contact.agent-preview.v1";
export const matrixKeyFileLimit = 16 * 1024 * 1024;
export const MATRIX_IPC = {
  action: "agentstudio:personal:matrix",
  changed: "agentstudio:personal:matrix-changed",
  command: "agentstudio:matrix:command",
  result: "agentstudio:matrix:result",
  signal: "agentstudio:matrix:signal",
  authorityChanged: "agentstudio:matrix:authority-changed",
  deviceInboxChanged: "agentstudio:matrix:agent-device-inbox",
  cancel: "agentstudio:matrix:cancel",
} as const;

export interface MatrixCryptoSession {
  homeserver: string;
  userId: string;
  deviceId: string;
  storagePassword: string;
}

export type MatrixSessionRecord = MatrixCryptoSession & { accessToken: string };

export interface ManagedMatrixAccount {
  accountKey: string | null;
}

export type ManagedMatrixSession = Omit<MatrixSessionRecord, "storagePassword"> & { accountKey: string };

export const isManagedMatrixAccountKey = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export type MatrixRuntimeCommand =
  | Exclude<MatrixCommand, MatrixAgentCommand | { action: "login" | "register" | "connect-managed" | "keys-import" | "group-agent-view" | "own-agent-ask" | "profile-agent-set" | "owner-agent-activity" }>
  | (Extract<MatrixCommand, { action: "login" | "register" }> & { storagePassword: string; welcomeRoom?: OfficialWelcomeRoom })
  | { action: "restore"; session: MatrixSessionRecord; previousCrypto?: MatrixCryptoSession; welcomeRoom?: OfficialWelcomeRoom }
  | { action: "keys-import"; passphrase: string; encryptedKeys: string }
  | { action: "own-agent-context"; roomId: string }
  | { action: "own-agent-confirm"; scope: MatrixOwnAgentScope; transactionId: string; humanTextHash: string }
  | { action: "own-agent-message"; scope: MatrixOwnAgentScope; text: string; transactionId: string; agent?: MatrixOwnAgentPresentation }
  | { action: "agent-authority" }
  | { action: "agent-device-receipt"; receipt: AgentDeviceReceipt }
  | { action: "agent-device-send"; delivery: AgentDeviceSend }
  | { action: "agent-directory-fence" }
  | { action: "agent-device-ack"; inboxIds: string[] }
  | { action: "agent-share-draft-ack"; roomId: string; receiptId: string; draftId?: string };

export type MatrixShareDraft = { roomId: string; peerMxid: string; invitationId?: string; receiptId?: string; draftId?: string; preview?: true; showAllFriendProfiles?: true; selections: FederatedInvitationSelection[] };

export type MatrixRuntimeResult = { snapshot: MatrixSnapshot; session?: MatrixSessionRecord; mediaData?: MatrixMediaData; agentAuthority?: MatrixAgentAuthority; encryptedKeys?: string;
  ownAgentScope?: MatrixOwnAgentScope | null;
  ownAgentReceipt?: MatrixOwnAgentReceipt;
  agentPackets?: Array<{ inboxId: string; packet: AgentDeviceIncoming }>; deviceAck?: AgentDeviceAck; shareDrafts?: MatrixShareDraft[]; shareDraft?: MatrixShareDraft };

export interface ContactMembership {
  initiatorJoin: string;
  recipientJoin: string;
  invitation: string;
}

function field(value: unknown, name: string, maxBytes: number, trim = true): string {
  const text = typeof value === "string" ? (trim ? value.trim() : value) : "";
  if (!text.trim() || new TextEncoder().encode(text).length > maxBytes || text.includes("\0")) throw new Error(`无效的 ${name}`);
  return text;
}

export function matrixProfileName(value: unknown): string {
  if (typeof value !== "string" || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)) throw new Error("名称必须是单行文字");
  const name = field(value, "名称", 320);
  if ([...name].length > 80) throw new Error("名称最多 80 个字符");
  return name;
}

export function readContactAgentPreview(content: Record<string, unknown>, receiptId: string, recipient: string): string[] | undefined {
  if (content.version !== 1 || content.receiptId !== receiptId || content.addressedTo !== recipient ||
      !Array.isArray(content.names) || content.names.length > 30) return;
  const relation = content["m.relates_to"] as { event_id?: unknown; rel_type?: unknown } | undefined;
  if (relation?.event_id !== receiptId || relation.rel_type !== MATRIX_CONTACT_AGENT_PREVIEW) return;
  try { return [...new Set(content.names.map(matrixProfileName))]; }
  catch { return; }
}

export function readMatrixHome(value: unknown): string {
  let url: URL;
  try { url = new URL(field(value, "服务器地址", 2048)); }
  catch { throw new Error("请输入 Matrix 服务器地址"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("请输入服务器的 HTTPS 地址");
  return url.origin;
}

export function readMxid(value: unknown): string {
  const mxid = field(value, "Matrix 账号", 255);
  if (!/^@[^:\s/?#]+:[^\s/?#]+$/u.test(mxid)) throw new Error("请输入完整的 Matrix 账号");
  return mxid;
}

function readRoomId(value: unknown): string {
  const id = field(value, "房间", 255);
  if (!/^![^\s/?#]+$/u.test(id)) throw new Error("无效的 Matrix 房间");
  return id;
}

function readAgentConversation(value: Record<string, unknown>) {
  const roomId = readRoomId(value.roomId);
  if (value.groupRoomId === undefined) return { roomId };
  const groupRoomId = readRoomId(value.groupRoomId);
  if (groupRoomId === roomId) throw new Error("请选择独立的群聊");
  return { roomId, groupRoomId };
}

function verificationId(value: unknown): string {
  const id = field(value, "核验标识", 64);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("无效的核验标识");
  return id;
}

function agentIdentifier(value: unknown): string {
  const id = field(value, "Agent 标识", 160, false);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("无效的 Agent 标识");
  return id;
}

function revision(value: unknown, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw new Error("请刷新 Agent 状态后重试");
  return value;
}

function readAgentSelections(value: unknown): FederatedAgentSelection[] {
  if (!Array.isArray(value) || value.length > 30) throw new Error("无效的 Agent 展示选项");
  return value.map((entry: unknown) => {
    const selection = entry as { agentId?: unknown; skillIds?: unknown; identityFiles?: unknown; allowTemplateImport?: unknown } | undefined;
    if (!selection || Object.keys(selection).some(key => !["agentId", "skillIds", "identityFiles", "allowTemplateImport"].includes(key)) ||
        (selection.allowTemplateImport !== undefined && typeof selection.allowTemplateImport !== "boolean") ||
        !Array.isArray(selection.skillIds) || selection.skillIds.length > 20) throw new Error("无效的 Agent 展示选项");
    const files = selection.identityFiles;
    if (files !== undefined && (!Array.isArray(files) || files.length > 3)) throw new Error("无效的 Agent 身份资料选项");
    const identityFiles = files?.map(file => {
      if (!file || Object.keys(file).length !== 2 || !identityPath(file.path)) throw new Error("无效的 Agent 身份资料选项");
      return { path: file.path, revision: revision(file.revision, 1) };
    });
    if (selection.allowTemplateImport && !identityFiles?.length) throw new Error("请先选择要分享的身份文件版本");
    return { agentId: agentIdentifier(selection.agentId), skillIds: selection.skillIds.map(agentIdentifier), ...(identityFiles ? { identityFiles } : {}),
      ...(selection.allowTemplateImport ? { allowTemplateImport: true } : {}) };
  });
}

function readAgentTargetKey(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("请重新选择 Agent 来源设备");
  return value;
}

function readTemplateImport(value: unknown): AgentTemplateImport {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 7) throw new Error("无效的 Agent 模板选择");
  const { name, requestId, publicationId, targetKey, templateKey, localAgentId, files } = value as Record<string, unknown>;
  if (localAgentId !== "codex" && localAgentId !== "claude" && localAgentId !== "pi") throw new Error("请选择本机运行器");
  if (!Array.isArray(files) || !files.length || files.length > 3) throw new Error("请选择要导入的文件版本");
  const refs = files.map(file => {
    if (!file || Object.keys(file).length !== 3 || !identityPath(file.path)) throw new Error("无效的模板文件");
    return { path: file.path, revision: revision(file.revision, 1), shareId: verificationId(file.shareId) };
  });
  if (new Set(refs.map(file => file.path)).size !== refs.length) throw new Error("模板文件重复");
  return { requestId: verificationId(requestId), publicationId: agentIdentifier(publicationId), targetKey: readAgentTargetKey(targetKey), templateKey: readAgentTargetKey(templateKey),
    name: field(name, "本机 Agent 名称", 320), localAgentId, files: refs };
}

function readWorkspaceReferences(value: unknown) {
  if (!Array.isArray(value) || value.length > 20) throw new Error("请选择最多 20 份工作区资料");
  const refs = value.map(item => {
    if (!item || Object.keys(item).length !== 2 || typeof item.path !== "string" || item.path.length > 200) throw new Error("无效的资料路径或版本");
    return { path: field(item.path, "资料路径", 800, false), revision: revision(item.revision, 1) };
  });
  if (new Set(refs.map(item => item.path)).size !== refs.length) throw new Error("同一资料只能授权一个版本");
  return refs;
}

function readInvitationSelections(value: unknown): FederatedInvitationSelection[] {
  if (!Array.isArray(value) || value.length > 30) throw new Error("无效的 Agent 展示选项");
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("无效的 Agent 展示选项");
    const { visibilityVersion, ...selection } = entry as Record<string, unknown>;
    if (selection.identityFiles !== undefined) throw new Error("请在好友会话中选择分享身份资料");
    return { ...readAgentSelections([selection])[0]!, visibilityVersion: revision(visibilityVersion, 1) };
  });
}

export function isMatrixAgentCommand(command: MatrixCommand): command is MatrixAgentCommand { return command.action.startsWith("agent-"); }

export function readMatrixCommand(value: unknown): MatrixCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的 Matrix 操作");
  const raw = value as Record<string, unknown>;
  const action = raw.action;
  const checkKeys = (...keys: string[]) => {
    if (Object.keys(raw).some(key => key !== "action" && !keys.includes(key))) throw new Error("无效的 Matrix 操作字段");
  };
  switch (action) {
    case "status":
    case "connect-managed":
    case "logout":
      checkKeys();
      return { action };
    case "welcome-join":
      checkKeys("retry");
      if (raw.retry !== undefined && raw.retry !== true) throw new Error("无效的迎新请求");
      return { action, ...(raw.retry && { retry: true }) };
    case "owner-agent-activity": {
      checkKeys("conversationId", "beforeId");
      const { conversationId, beforeId } = raw;
      if (conversationId === undefined && beforeId === undefined) return { action };
      if (typeof conversationId !== "string" || !/^[a-f0-9]{64}$/.test(conversationId) ||
          (beforeId !== undefined && (typeof beforeId !== "string" || !/^[a-f0-9]{64}$/.test(beforeId)))) throw new Error("无效的 Agent 共享会话");
      return { action, conversationId, beforeId };
    }
    case "profile-agent-set":
      checkKeys("agentId", "visible");
      if (typeof raw.visible !== "boolean") throw new Error("请选择名片可见性");
      return { action, agentId: agentIdentifier(raw.agentId), visible: raw.visible };
    case "profile-name-set":
      checkKeys("name");
      return { action, name: matrixProfileName(raw.name) };
    case "presence-share-set":
      checkKeys("enabled");
      if (typeof raw.enabled !== "boolean") throw new Error("无效的 Matrix 在线状态设置");
      return { action, enabled: raw.enabled };
    case "contact-alias-set":
      checkKeys("roomId", "name");
      return { action, roomId: readRoomId(raw.roomId), name: raw.name === "" ? "" : matrixProfileName(raw.name) };
    case "contact-preference-set":
      checkKeys("roomId", "peerMxid", "change");
      return { action, roomId: readRoomId(raw.roomId), peerMxid: readMxid(raw.peerMxid), change: readMatrixContactPreferenceChange(raw.change) };
    case "contact-preview-view":
      checkKeys("roomId");
      return { action, roomId: readRoomId(raw.roomId) };
    case "contact-preview-share": {
      checkKeys("roomId", "entries");
      if (!Array.isArray(raw.entries) || raw.entries.length > 30) throw new Error("无效的 Agent 预览");
      const entries = raw.entries.map((value: unknown) => {
        if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) throw new Error("无效的 Agent 预览");
        const entry = value as Record<string, unknown>;
        return { agentId: agentIdentifier(entry.agentId), name: matrixProfileName(entry.name), visibilityVersion: revision(entry.visibilityVersion, 1) };
      });
      if (new Set(entries.map(entry => entry.agentId)).size !== entries.length) throw new Error("Agent 预览选项重复");
      return { action, roomId: readRoomId(raw.roomId), entries };
    }
    case "login":
    case "register": {
      checkKeys("homeserver", "username", "password");
      const username = field(raw.username, "账号", 255);
      if (action === "register" && !/^[a-z0-9._=/-]+$/.test(username)) throw new Error("请使用小写 Matrix 用户名");
      return { action, homeserver: readMatrixHome(raw.homeserver), username, password: field(raw.password, "密码", 4096, false) };
    }
    case "keys-export":
    case "keys-import": {
      checkKeys("passphrase");
      const passphrase = field(raw.passphrase, "密钥文件密码", 1024, false);
      if (action === "keys-export" && [...passphrase].length < 12) throw new Error("密钥文件密码至少需要 12 个字符");
      return { action, passphrase };
    }
    case "friend-preview":
      checkKeys("mxid");
      return { action, mxid: readMxid(raw.mxid) };
    case "friend-request":
      checkKeys("mxid", "note");
      return { action, mxid: readMxid(raw.mxid), ...(raw.note === undefined ? {} : { note: field(raw.note, "申请留言", 512) }) };
    case "group-create": {
      checkKeys("title", "members");
      if (!Array.isArray(raw.members) || raw.members.length < 1 || raw.members.length > 30) throw new Error("请选择群成员");
      const members = raw.members.map(readMxid);
      if (new Set(members).size !== members.length) throw new Error("群成员重复");
      return { action, title: field(raw.title, "群名称", 240), members };
    }
    case "group-invite":
      checkKeys("roomId", "mxid");
      return { action, roomId: readRoomId(raw.roomId), mxid: readMxid(raw.mxid) };
    case "group-agent-view":
      checkKeys("roomId");
      return { action, roomId: readRoomId(raw.roomId) };
    case "group-agent-set":
      checkKeys("roomId", "agentId", "enabled");
      if (typeof raw.enabled !== "boolean") throw new Error("请选择群内展示状态");
      return { action, roomId: readRoomId(raw.roomId), agentId: agentIdentifier(raw.agentId), enabled: raw.enabled };
    case "agent-view":
      checkKeys("roomId", "targetKey", "groupRoomId");
      return { action, ...readAgentConversation(raw), ...(raw.targetKey === undefined ? {} : { targetKey: readAgentTargetKey(raw.targetKey) }) };
    case "agent-share": {
      checkKeys("roomId", "expectedVersion", "selections", "showAllFriendProfiles");
      const { showAllFriendProfiles } = raw;
      if ((showAllFriendProfiles !== undefined && typeof showAllFriendProfiles !== "boolean") ||
          (showAllFriendProfiles === undefined && raw.selections === undefined)) throw new Error("请选择可见的 Agent 范围");
      return { action, roomId: readRoomId(raw.roomId), expectedVersion: revision(raw.expectedVersion, 0),
        ...(raw.selections !== undefined && { selections: readAgentSelections(raw.selections) }),
        ...(showAllFriendProfiles !== undefined && { showAllFriendProfiles }) };
    }
    case "agent-share-one": {
      checkKeys("roomId", "expectedVersion", "agentId", "enabled");
      if (typeof raw.enabled !== "boolean") throw new Error("请选择分享状态");
      return { action, roomId: readRoomId(raw.roomId), expectedVersion: revision(raw.expectedVersion, 0),
        agentId: agentIdentifier(raw.agentId), enabled: raw.enabled };
    }
    case "agent-template-import":
      checkKeys("roomId", "input");
      return { action, roomId: readRoomId(raw.roomId), input: readTemplateImport(raw.input) };
    case "agent-call": {
      checkKeys("roomId", "requestId", "publicationId", "targetKey", "purpose", "groupRoomId", "ownerReadable");
      if (raw.ownerReadable !== undefined && (raw.ownerReadable !== true || raw.groupRoomId !== undefined)) throw new Error("无效的对话记录共享确认");
      const requestId = agentIdentifier(raw.requestId), purpose = field(raw.purpose, "调用内容", 8000);
      if (requestId.length < 16 || requestId.length > 64 || purpose.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(purpose)) throw new Error("无效的 Agent 调用内容");
      return { action, ...readAgentConversation(raw), requestId, publicationId: agentIdentifier(raw.publicationId), targetKey: readAgentTargetKey(raw.targetKey), purpose, ...(raw.ownerReadable === true ? { ownerReadable: true } : {}) };
    }
    case "agent-project-save":
      checkKeys("roomId", "requestId", "targetKey");
      return { action, roomId: readRoomId(raw.roomId), requestId: agentIdentifier(raw.requestId), targetKey: readAgentTargetKey(raw.targetKey) };
    case "agent-identity-propose": {
      checkKeys("roomId", "targetKey", "proposal");
      const proposal = readAgentIdentityProposal(raw.proposal);
      if (!proposal) throw new Error("身份提案无效，最多支持 2 KiB 纯文本");
      return { action, roomId: readRoomId(raw.roomId), targetKey: readAgentTargetKey(raw.targetKey), proposal };
    }
    case "agent-identity-review": {
      checkKeys("roomId", "proposalId", "version", "choice");
      if (typeof raw.proposalId !== "string" || !/^[a-f0-9]{64}$/.test(raw.proposalId) || (raw.choice !== "approve" && raw.choice !== "reject")) throw new Error("无效的身份审批");
      return { action, roomId: readRoomId(raw.roomId), proposalId: raw.proposalId, version: revision(raw.version, 1), choice: raw.choice };
    }
    case "agent-decide": {
      checkKeys("roomId", "groupRoomId", "requestKey", "version", "decision", "workspaceFiles");
      const { decision } = raw;
      if (decision !== "deny" && decision !== "once" && decision !== "day" && decision !== "week" && decision !== "month" && decision !== "long-lived") throw new Error("无效的 Agent 授权期限");
      if (decision === "deny" && raw.workspaceFiles !== undefined) throw new Error("拒绝调用时无需选择文件");
      return { action, ...readAgentConversation(raw), requestKey: agentIdentifier(raw.requestKey), version: revision(raw.version, 1), decision,
        ...(raw.workspaceFiles === undefined ? {} : { workspaceFiles: readWorkspaceReferences(raw.workspaceFiles) }) };
    }
    case "agent-revoke":
      checkKeys("roomId", "groupRoomId", "grantId", "version");
      return { action, ...readAgentConversation(raw), grantId: agentIdentifier(raw.grantId), version: revision(raw.version, 1) };
    case "agent-artifact-review": {
      checkKeys("roomId", "groupRoomId", "draftId", "version", "decision");
      if (raw.decision !== "save" && raw.decision !== "dismiss") throw new Error("无效的作品审核决定");
      return { action, ...readAgentConversation(raw), draftId: agentIdentifier(raw.draftId), version: revision(raw.version, 1), decision: raw.decision };
    }
    case "agent-workspace-edit-preview":
      checkKeys("roomId", "groupRoomId", "draftId");
      return { action, ...readAgentConversation(raw), draftId: agentIdentifier(raw.draftId) };
    case "agent-workspace-edit-review": {
      checkKeys("roomId", "groupRoomId", "draftId", "version", "decision");
      if (raw.decision !== "apply" && raw.decision !== "dismiss") throw new Error("请选择应用或忽略修改草稿");
      return { action, ...readAgentConversation(raw), draftId: agentIdentifier(raw.draftId), version: revision(raw.version, 1), decision: raw.decision };
    }
    case "own-agent-ask": {
      checkKeys("roomId", "agentId", "text", "transactionId", "includeHistory");
      if (raw.includeHistory !== undefined && typeof raw.includeHistory !== "boolean") throw new Error("无效的私聊上下文设置");
      const transactionId = agentIdentifier(raw.transactionId);
      if (transactionId.length < 16 || transactionId.length > 64) throw new Error("无效的发送标识");
      const text = field(raw.text, "提问", 8000);
      return { action, roomId: readRoomId(raw.roomId), agentId: agentIdentifier(raw.agentId), text, transactionId, ...(raw.includeHistory && { includeHistory: true }) };
    }
    case "send": {
      checkKeys("roomId", "text", "transactionId", "replyTo", "agentCard", "contactCard");
      const transactionId = field(raw.transactionId, "发送标识", 128);
      if (!/^[A-Za-z0-9_-]+$/.test(transactionId)) throw new Error("无效的发送标识");
      const replyTo = raw.replyTo === undefined ? undefined : field(raw.replyTo, "原消息标识", 255, false);
      if (replyTo !== undefined && !isMatrixMessageId(replyTo)) throw new Error("无效的 Matrix 消息标识");
      const agentCard = readMatrixAgentCard(raw.agentCard);
      const contactCard = readMatrixContactCard(raw.contactCard);
      if (raw.agentCard !== undefined && (!agentCard || raw.contactCard !== undefined)) throw new Error("无效的 Agent 名片");
      if (raw.contactCard !== undefined && !contactCard) throw new Error("无效的联系人名片");
      if (typeof raw.text !== "string" || raw.text.length > 32768 || raw.text.includes("\0")) throw new Error("无效的消息");
      field(agentCard ? matrixAgentCardBody(agentCard, raw.text) : contactCard ? matrixContactCardBody(contactCard, raw.text) : raw.text, "消息", 32768, false);
      return { action, roomId: readRoomId(raw.roomId), text: raw.text, transactionId, ...(replyTo ? { replyTo } : {}), ...(agentCard ? { agentCard } : {}), ...(contactCard ? { contactCard } : {}) };
    }
    case "media-send": {
      checkKeys("roomId", "media", "transactionId");
      const transactionId = verificationId(raw.transactionId);
      if (!raw.media || typeof raw.media !== "object" || Array.isArray(raw.media)) throw new Error("请选择附件");
      const { kind, name, mime, bytes, duration, ...extra } = raw.media as Record<string, unknown>;
      if (Object.keys(extra).length || (kind !== "image" && kind !== "audio" && kind !== "file") ||
          !(bytes instanceof ArrayBuffer) || bytes.byteLength > matrixMediaLimit || (kind !== "file" && !bytes.byteLength) ||
          typeof mime !== "string" || mime.length > 128 ||
          (duration !== undefined && (kind !== "audio" || typeof duration !== "number" ||
            !Number.isSafeInteger(duration) || duration < 0 || duration > matrixVoiceMaxMs))) throw new Error("附件格式无效或超过 20 MB");
      return { action, roomId: readRoomId(raw.roomId), transactionId, media: { kind, name: field(name, "文件名", 768), mime, bytes, duration } };
    }
    case "media-preview":
    case "media-save": {
      checkKeys("roomId", "eventId");
      if (!isMatrixMessageId(raw.eventId)) throw new Error("无效的 Matrix 消息标识");
      return { action, roomId: readRoomId(raw.roomId), eventId: raw.eventId };
    }
    case "react": {
      checkKeys("roomId", "eventId", "emoji");
      const eventId = field(raw.eventId, "消息标识", 255, false);
      if (!isMatrixMessageId(eventId)) throw new Error("无效的 Matrix 消息标识");
      const emoji = raw.emoji === null ? null : matrixReactionEmoji(raw.emoji);
      if (emoji === undefined) throw new Error("请选择支持的回应表情");
      return { action, roomId: readRoomId(raw.roomId), eventId, emoji };
    }
    case "verify-reply":
      checkKeys("roomId", "flowId", "comparisonId", "matches");
      if (typeof raw.matches !== "boolean") throw new Error("请确认验证码是否一致");
      return { action, roomId: readRoomId(raw.roomId), flowId: verificationId(raw.flowId),
        comparisonId: verificationId(raw.comparisonId), matches: raw.matches };
    case "verify-accept":
    case "verify-cancel":
      checkKeys("roomId", "flowId");
      return { action, roomId: readRoomId(raw.roomId), flowId: verificationId(raw.flowId) };
    case "accept":
      checkKeys("roomId", "agentSelections", "agentSelectionsEdited");
      if (raw.agentSelectionsEdited !== undefined && (raw.agentSelectionsEdited !== true || raw.agentSelections === undefined)) throw new Error("无效的 Agent 展示选项");
      return { action, roomId: readRoomId(raw.roomId), ...(raw.agentSelections === undefined ? {} : { agentSelections: readInvitationSelections(raw.agentSelections) }),
        ...(raw.agentSelectionsEdited === true ? { agentSelectionsEdited: true } : {}) };
    case "reject":
    case "leave":
      checkKeys("roomId", "approvalMembership");
      if (raw.approvalMembership !== undefined && raw.approvalMembership !== "invite" && raw.approvalMembership !== "join") throw new Error("无效的邀请状态");
      return { action, roomId: readRoomId(raw.roomId), ...(raw.approvalMembership && { approvalMembership: raw.approvalMembership }) };
    case "verify-start":
    case "verify-setup":
    case "friend-remove":
    case "timeline":
      checkKeys("roomId");
      return { action, roomId: readRoomId(raw.roomId) };
    default:
      throw new Error("未知的 Matrix 操作");
  }
}

export function matchesPriorContactInvite(unsigned: Record<string, unknown>, invitationId: string, initiator: string): boolean {
  if (!invitationId.startsWith("$") || unsigned.replaces_state !== invitationId || unsigned.prev_sender !== initiator) return false;
  const previous = unsigned.prev_content;
  return Boolean(previous && typeof previous === "object" && "membership" in previous && previous.membership === "invite");
}

export function contactAccepted(
  room: { roomId: string; initiator: string; recipient: string; joined: readonly string[]; membership: ContactMembership },
  receipt: { roomId: string; sender: string; initiator: string; recipient: string; encrypted: boolean; membership: ContactMembership } | undefined,
): boolean {
  return Boolean(receipt?.encrypted && room.initiator !== room.recipient && room.joined.length === 2 &&
    room.joined.includes(room.initiator) && room.joined.includes(room.recipient) &&
    receipt.roomId === room.roomId && receipt.sender === room.recipient &&
    receipt.recipient === room.recipient && receipt.initiator === room.initiator &&
    receipt.membership.initiatorJoin === room.membership.initiatorJoin &&
    receipt.membership.recipientJoin === room.membership.recipientJoin &&
    receipt.membership.invitation === room.membership.invitation);
}

export function canSendMatrixText(room: Pick<MatrixRoomSummary, "kind" | "encrypted" | "membership" | "accepted">): boolean {
  return room.encrypted && room.membership === "join" && (room.kind !== "contact" || room.accepted === true);
}

export function organizeMatrixContactRooms(rooms: MatrixRoomSummary[]): MatrixRoomSummary[] {
  const primary = new Map<string, string>();
  for (const room of rooms) {
    if (room.kind !== "contact" || !room.peerMxid || !canSendMatrixText(room)) continue;
    const candidate = primary.get(room.peerMxid);
    // Room IDs are stable on both homeservers. Activity and sync order are local.
    if (!candidate || room.id < candidate) primary.set(room.peerMxid, room.id);
  }
  return rooms.map(room => {
    const main = room.kind === "contact" && room.peerMxid ? primary.get(room.peerMxid) : undefined;
    return main && main !== room.id ? { ...room, primaryContactRoomId: main } : room;
  });
}


export function isMatrixMessageId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 255 &&
    (/^\$[^\s/?#\p{C}]+$/u.test(value) || /^\$[A-Za-z0-9+/]{43}$/.test(value));
}
