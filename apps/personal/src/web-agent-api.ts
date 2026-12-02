import { api, RequestError } from "./api";

export type WebAgent = { id: string; name: string; description?: string; unreadCount?: number };

export function webAgentAction<T>(actorCode: string, action: string, fields: Record<string, unknown> = {}, signal?: AbortSignal) {
  return api<T>("/web-agents", { ...fields, action, actorCode }, "POST", signal);
}

export const webSessionChanged = (error: unknown) => error instanceof RequestError &&
  (error.status === 401 || error.code === "friend_login_changed");
