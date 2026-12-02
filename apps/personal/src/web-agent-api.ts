import { api, RequestError } from "./api";

export type WebAgent = { id: string; name: string; description?: string; unreadCount?: number };
export type OwnedAgentSource = {
  id: string;
  name: string;
  agents: { id: string; name: string; description: string; status: string }[];
  updatedAt: string;
  webChat?: { online: boolean };
  webApprovalPreview?: { online: boolean };
};

type WorkspaceCommand =
  | { operation: "open"; clientId: string }
  | { operation: "read"; clientId: string; threadId: string }
  | { operation: "send"; clientId: string; threadId: string; text: string };

export type OwnedWorkspaceThread = {
  id: string;
  title: string;
  truncated?: boolean;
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
};
export type OwnedThreadCursor = { updatedAt: number; sourceId: string; threadId: string };
export type OwnedThreadPage = { snapshot: string; threads: OwnedThreadIndexEntry[]; nextCursor?: OwnedThreadCursor };

export function readOwnedThreadPage(actorCode: string, before: OwnedThreadCursor, signal: AbortSignal) {
  return api<OwnedThreadPage>("/friends", { action: "owned-agent-thread-index", actorCode, before }, "POST", signal);
}

export type OwnedApprovalPreview = {
  id: string;
  threadId: string;
  agentId: string;
  category: "tool" | "agent" | "provider" | "permission" | "action";
  originalAppOnly: boolean;
  createdAt?: string;
};

export async function readOwnedAgentSources(actorCode: string, signal: AbortSignal) {
  const { sources } = await api<{ sources: OwnedAgentSource[] }>("/friends", { action: "owned-agent-sources", actorCode }, "POST", signal);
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
  return result.thread;
}

export async function readOwnedApprovalPreview(actorCode: string, sourceId: string, signal: AbortSignal) {
  const result = await ownedWorkspaceRequest(actorCode, sourceId,
    { operation: "approval-preview", clientId: crypto.randomUUID() }, signal);
  if (!result.approvals) throw ownedWorkspaceRejected();
  return result.approvals;
}

const ownedWorkspaceRejected = () => new RequestError("来源 Mac 未执行此操作。", "owned_workspace_command_rejected", 404);

async function ownedWorkspaceRequest(actorCode: string, sourceId: string,
  command: (WorkspaceCommand & { agentId: string }) | { operation: "approval-preview"; clientId: string }, signal: AbortSignal) {
  const scope = { actorCode, sourceId };
  const { requestId } = await api<{ requestId: string }>("/friends", {
    action: "owned-workspace-submit", ...scope, ...command,
  }, "POST", signal);
  const deadline = Date.now() + 18_000;
  let pollDelay = 500;
  do {
    signal.throwIfAborted();
    const result = await api<{ state: "waiting" | "complete"; thread?: OwnedWorkspaceThread; approvals?: OwnedApprovalPreview[] }>("/friends", {
      action: "owned-workspace-result", ...scope, requestId,
    }, "POST", signal);
    if (result.state === "complete") return result;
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
