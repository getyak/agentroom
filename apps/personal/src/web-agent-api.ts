import { api, RequestError } from "./api";
import { desktopBridge } from "./native";
import type { SyncedAgentAppearance } from "./ContactAvatar";
import type { OwnedSendReceipt } from "./owned-workspace-send-history";

export type WebAgent = { id: string; name: string; description?: string; unreadCount?: number; readSequence?: number };
export type OwnedAgentSource = {
  id: string;
  name: string;
  agents: { id: string; name: string; description: string; status: string; appearance?: SyncedAgentAppearance }[];
  updatedAt: string;
  webChat?: { online: boolean };
  webApprovalPreview?: { online: boolean };
  webApprovalDecisions?: { online: boolean };
};

type WorkspaceCommand =
  | { operation: "open"; clientId: string }
  | { operation: "read"; clientId: string; threadId: string }
  | { operation: "send"; clientId: string; threadId: string; text: string };

export type OwnedWorkspaceThread = {
  id: string;
  title: string;
  readRequestId?: string;
  truncated?: boolean;
  readSequence?: number;
  readBaseline?: number;
  messages: { id: string; role: "user" | "assistant"; text: string; createdAt: string }[];
};

export type OwnedThreadIndexEntry = {
  id: string;
  agentId: string;
  sourceId: string;
  sourceName: string;
  title: string;
  updatedAt: number;
  online: boolean;
  readSequence?: number;
  readBaseline?: number;
};
export type OwnedThreadCursor = { updatedAt: number; sourceId: string; threadId: string };
export type OwnedThreadPage = { snapshot: string; threads: OwnedThreadIndexEntry[]; nextCursor?: OwnedThreadCursor };

export function readOwnedThreadPage(actorCode: string, before: OwnedThreadCursor, signal: AbortSignal) {
  return ownedFriendsAction<OwnedThreadPage>(actorCode, { action: "owned-agent-thread-index", before }, signal);
}

export type OwnedApprovalPreview = {
  id: string;
  threadId: string;
  agentId: string;
  category: "tool" | "agent" | "provider" | "permission" | "action";
  originalAppOnly: boolean;
  createdAt?: string;
  canReview?: true;
};

export type OwnedApprovalDetail = {
  id: string;
  agentId: string;
  threadId: string;
  version: number;
  kind: "create-local-group";
  title: string;
  members: { id: string; name: string }[];
};
export type OwnedApprovalChoice = "approve" | "reject";
export type OwnedApprovalAnswer = { reviewRequestId: string; version: number; choice: OwnedApprovalChoice; clientId: string };
export type OwnedApprovalReceipt =
  | { state: "recorded"; choice: OwnedApprovalChoice; version: number; decidedAt: string }
  | { state: "changed" | "unavailable" };
type OwnedWorkspaceCommand = (WorkspaceCommand & { agentId: string }) |
  { operation: "approval-preview"; clientId: string } |
  { operation: "approval-detail"; agentId: string; threadId: string; decisionId: string; clientId: string } |
  ({ operation: "approval-answer" } & OwnedApprovalAnswer);

export async function readOwnedAgentSources(actorCode: string, signal: AbortSignal) {
  const { sources } = await ownedFriendsAction<{ sources: OwnedAgentSource[] }>(actorCode, { action: "owned-agent-sources" }, signal);
  return sources;
}

export function removeOwnedAgentSource(actorCode: string, sourceId: string, signal: AbortSignal) {
  return api<{ ok: true }>("/friends", { action: "owned-agent-source-remove", actorCode, sourceId }, "POST", signal);
}

export async function openOwnedWorkspaceThread(
  actorCode: string, sourceId: string, agentId: string, command: WorkspaceCommand, signal: AbortSignal,
) {
  const result = await ownedWorkspaceRequest(actorCode, sourceId, { agentId, ...command }, signal);
  if (!result.thread) throw ownedWorkspaceRejected();
  return command.operation === "read" ? { ...result.thread, readRequestId: result.requestId } : result.thread;
}

export async function readOwnedWorkspaceSendReceipt(
  { actorCode, sourceId, agentId, threadId, clientId }: Pick<OwnedSendReceipt,
    "actorCode" | "sourceId" | "agentId" | "threadId" | "clientId">,
  signal: AbortSignal,
) {
  const result = await ownedFriendsAction<{ state?: string }>(actorCode, {
    action: "owned-workspace-result", sourceId, agentId, threadId, clientId,
  }, signal);
  if (result.state !== "waiting" && result.state !== "complete") throw ownedWorkspaceRejected();
  return result.state;
}

export async function readOwnedApprovalPreview(actorCode: string, sourceId: string, signal: AbortSignal) {
  const result = await ownedWorkspaceRequest(actorCode, sourceId,
    { operation: "approval-preview", clientId: crypto.randomUUID() }, signal);
  if (!result.approvals) throw ownedWorkspaceRejected();
  return result.approvals;
}

export async function readOwnedApprovalDetail(actorCode: string, sourceId: string, approval: OwnedApprovalPreview,
  clientId: string, signal: AbortSignal) {
  const result = await ownedWorkspaceRequest(actorCode, sourceId, {
    operation: "approval-detail", agentId: approval.agentId, threadId: approval.threadId, decisionId: approval.id, clientId,
  }, signal);
  const detail = result.approvalDetail;
  if (!detail || detail.kind !== "create-local-group" || detail.id !== approval.id ||
      detail.agentId !== approval.agentId || detail.threadId !== approval.threadId ||
      !Number.isSafeInteger(detail.version) || detail.version < 1 || typeof detail.title !== "string" || !detail.title.trim() ||
      !Array.isArray(detail.members) || !detail.members.length ||
      detail.members.some(member => !member || typeof member.name !== "string" || !member.name.trim() ||
        typeof member.id !== "string" || !member.id.trim())) throw ownedWorkspaceRejected();
  return { detail, reviewRequestId: result.requestId };
}

export async function answerOwnedApproval(actorCode: string, sourceId: string, command: OwnedApprovalAnswer, signal: AbortSignal) {
  const result = await ownedWorkspaceRequest(actorCode, sourceId, { operation: "approval-answer", ...command }, signal);
  const receipt = result.approvalReceipt;
  if (!receipt || !["recorded", "changed", "unavailable"].includes(receipt.state) || receipt.state === "recorded" && (receipt.choice !== command.choice ||
      !Number.isSafeInteger(receipt.version) || receipt.version < command.version || !Number.isFinite(Date.parse(receipt.decidedAt)))) {
    throw new RequestError("来源 Mac 未返回可核对的审批结果。", "owned_workspace_timeout", 503);
  }
  return receipt;
}

const ownedWorkspaceRejected = () => new RequestError("来源 Mac 未执行此操作。", "owned_workspace_command_rejected", 404);

async function ownedFriendsAction<T>(actorCode: string, body: Record<string, unknown>, signal: AbortSignal) {
  signal.throwIfAborted();
  const result = await api<T>("/friends", { ...body, actorCode,
    ...(desktopBridge() && { expectedProfileCode: actorCode }),
  }, "POST", signal);
  // Native IPC cannot abort an in-flight request, but the closed view must ignore its result.
  signal.throwIfAborted();
  return result;
}

async function ownedWorkspaceRequest(actorCode: string, sourceId: string,
  command: OwnedWorkspaceCommand, signal: AbortSignal) {
  const { requestId } = await ownedFriendsAction<{ requestId: string }>(actorCode, {
    action: "owned-workspace-submit", sourceId, ...command,
  }, signal);
  const deadline = Date.now() + 18_000;
  let pollDelay = 500;
  do {
    signal.throwIfAborted();
    const result = await ownedFriendsAction<{ state: "waiting" | "complete"; thread?: OwnedWorkspaceThread; approvals?: OwnedApprovalPreview[];
      approvalDetail?: OwnedApprovalDetail; approvalReceipt?: OwnedApprovalReceipt }>(actorCode, {
      action: "owned-workspace-result", sourceId, requestId,
    }, signal);
    if (result.state === "complete") return { ...result, requestId };
    const delay = Math.min(pollDelay, Math.max(0, deadline - Date.now()));
    await new Promise<void>(resolve => window.setTimeout(resolve, delay));
    if (command.operation === "approval-preview") pollDelay = Math.min(3_000, pollDelay * 2);
  } while (Date.now() < deadline);
  throw new RequestError("来源 Mac 尚未确认操作，请重试。", "owned_workspace_timeout", 503);
}

export function webAgentAction<T>(actorCode: string, action: string, fields: Record<string, unknown> = {}, signal?: AbortSignal) {
  return api<T>("/web-agents", { ...fields, action, actorCode }, "POST", signal);
}

export const webSessionChanged = (error: unknown) => error instanceof RequestError &&
  (error.status === 401 || error.code === "friend_login_changed");
