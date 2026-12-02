import { api, RequestError } from "./api";

export type WebAgent = { id: string; name: string; description?: string; unreadCount?: number };
export type OwnedAgentSource = {
  id: string;
  name: string;
  agents: { id: string; name: string; description: string; status: string }[];
  updatedAt: string;
  webChat?: { online: boolean };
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
  const scope = { actorCode, sourceId };
  const { requestId } = await api<{ requestId: string }>("/friends", {
    action: "owned-workspace-submit", ...scope, agentId, ...command,
  }, "POST", signal);
  const deadline = Date.now() + 18_000;
  do {
    signal.throwIfAborted();
    const result = await api<{ state: "waiting" | "complete"; thread?: OwnedWorkspaceThread }>("/friends", {
      action: "owned-workspace-result", ...scope, requestId,
    }, "POST", signal);
    if (result.state === "complete") {
      if (!result.thread) throw new RequestError("来源 Mac 未执行此操作。", "owned_workspace_command_rejected", 404);
      return result.thread;
    }
    await new Promise<void>(resolve => window.setTimeout(resolve, 500));
  } while (Date.now() < deadline);
  throw new RequestError("来源 Mac 尚未确认操作，请重试。", "owned_workspace_timeout", 503);
}

export function webAgentAction<T>(actorCode: string, action: string, fields: Record<string, unknown> = {}, signal?: AbortSignal) {
  return api<T>("/web-agents", { ...fields, action, actorCode }, "POST", signal);
}

export const webSessionChanged = (error: unknown) => error instanceof RequestError &&
  (error.status === 401 || error.code === "friend_login_changed");
