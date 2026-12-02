import { api, RequestError } from "./api";

export type WebAgent = { id: string; name: string; description?: string; unreadCount?: number };
export type OwnedAgentSource = {
  id: string;
  name: string;
  agents: { id: string; name: string; description: string; status: string }[];
  updatedAt: string;
};

export async function readOwnedAgentSources(actorCode: string, signal: AbortSignal) {
  const { sources } = await api<{ sources: OwnedAgentSource[] }>("/friends", { action: "owned-agent-sources", actorCode }, "POST", signal);
  return sources;
}

export function webAgentAction<T>(actorCode: string, action: string, fields: Record<string, unknown> = {}, signal?: AbortSignal) {
  return api<T>("/web-agents", { ...fields, action, actorCode }, "POST", signal);
}

export const webSessionChanged = (error: unknown) => error instanceof RequestError &&
  (error.status === 401 || error.code === "friend_login_changed");
