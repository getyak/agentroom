import { desktopBridge } from "./native";
import type { DesktopMethod } from "./desktop-contract";

export const friendsBrowserAuthChannel = "agentroom-friends-browser-auth-v1";

export class RequestError extends Error {
  constructor(
    message: string,
    public code: string,
    public status: number,
  ) {
    super(message);
  }
}

export async function api<T>(
  path: string,
  body?: unknown,
  method?: string,
  signal?: AbortSignal,
): Promise<T> {
  const desktop = desktopBridge();
  if (desktop) {
    const response = await desktop.request({
      path: `/api${path}`,
      method: (method ?? (body === undefined ? "GET" : "POST")) as DesktopMethod,
      ...(body === undefined ? {} : { body }),
    });
    const result = response.body as { error?: { message?: string; code?: string } } | null;
    if (response.status < 200 || response.status >= 300)
      throw new RequestError(
        result?.error?.message ?? "工作间暂时无法连接，内容已保留。",
        result?.error?.code ?? "request_failed",
        response.status,
      );
    return response.body as T;
  }
  let authChannel: BroadcastChannel | undefined;
  if (path === "/friends" && body && typeof body === "object" && "action" in body &&
      (body.action === "auth-logout" || body.action === "auth-verify" || body.action === "auth-provider-finish") &&
      !signal?.aborted && typeof BroadcastChannel !== "undefined") {
    try {
      authChannel = new BroadcastChannel(friendsBrowserAuthChannel);
      authChannel.postMessage("changing");
    } catch { /* Browsers may disallow cross-tab signaling. */ }
  }
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch(`/api${path}`, {
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).finally(() => {
    if (!authChannel) return;
    try { authChannel.postMessage("changed"); }
    catch { /* The request completed even if other tabs cannot be notified. */ }
    finally { authChannel.close(); }
  });
  const result = response.status === 204 ? null : await response.json();
  if (!response.ok)
    throw new RequestError(
      result?.error?.message ?? "暂时无法完成，请稍后再试。",
      result?.error?.code ?? "request_failed",
      response.status,
    );
  return result as T;
}

export const key = () => crypto.randomUUID();
