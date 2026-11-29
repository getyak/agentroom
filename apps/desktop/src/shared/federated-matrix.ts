import type { MatrixCommand, MatrixRoomSummary, MatrixSnapshot } from "../../../personal/src/matrix-contract";
import type { MatrixAgentAuthority } from "./matrix-agent-authority";

export const MATRIX_CONTACT_TYPE = "com.agentstudio.contact.v1";
export const MATRIX_CONTACT_ACCEPT = "com.agentstudio.contact.accept.v1";
export const MATRIX_CONTACT_ACCOUNT_DATA = "com.agentstudio.contact.receipt.v1";
export const MATRIX_IPC = {
  action: "agentstudio:personal:matrix",
  changed: "agentstudio:personal:matrix-changed",
  command: "agentstudio:matrix:command",
  result: "agentstudio:matrix:result",
  signal: "agentstudio:matrix:signal",
  authorityChanged: "agentstudio:matrix:authority-changed",
} as const;

export interface MatrixSessionRecord {
  homeserver: string;
  userId: string;
  deviceId: string;
  accessToken: string;
  storagePassword: string;
}

export type MatrixRuntimeCommand =
  | Exclude<MatrixCommand, { action: "login" | "register" }>
  | (Extract<MatrixCommand, { action: "login" | "register" }> & { storagePassword: string })
  | { action: "restore"; session: MatrixSessionRecord }
  | { action: "agent-authority" };

export type MatrixRuntimeResult = { snapshot: MatrixSnapshot; session?: MatrixSessionRecord; agentAuthority?: MatrixAgentAuthority };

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

function verificationId(value: unknown): string {
  const id = field(value, "核验标识", 64);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("无效的核验标识");
  return id;
}

export function readMatrixCommand(value: unknown): MatrixCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的 Matrix 操作");
  const raw = value as Record<string, unknown>;
  const action = raw.action;
  const checkKeys = (...keys: string[]) => {
    if (Object.keys(raw).some(key => key !== "action" && !keys.includes(key))) throw new Error("无效的 Matrix 操作字段");
  };
  switch (action) {
    case "status":
    case "logout":
      checkKeys();
      return { action };
    case "login":
    case "register": {
      checkKeys("homeserver", "username", "password");
      const username = field(raw.username, "账号", 255);
      if (action === "register" && !/^[a-z0-9._=/-]+$/.test(username)) throw new Error("请使用小写 Matrix 用户名");
      return { action, homeserver: readMatrixHome(raw.homeserver), username, password: field(raw.password, "密码", 4096, false) };
    }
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
    case "send": {
      checkKeys("roomId", "text", "transactionId");
      const transactionId = field(raw.transactionId, "发送标识", 128);
      if (!/^[A-Za-z0-9_-]+$/.test(transactionId)) throw new Error("无效的发送标识");
      return { action, roomId: readRoomId(raw.roomId), text: field(raw.text, "消息", 32768, false), transactionId };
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
    case "verify-start":
    case "verify-setup":
    case "accept":
    case "reject":
    case "leave":
    case "timeline":
      checkKeys("roomId");
      return { action, roomId: readRoomId(raw.roomId) };
    default:
      throw new Error("未知的 Matrix 操作");
  }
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
