import { desktopBridge } from "./native";
import type { DesktopMethod } from "./desktop-contract";
import { beginBrowserFriendsAuth } from "./friends-browser-auth";

import { friendsTransportError, readFriendsResponse, RequestError } from "./friends-diagnostics";

export { RequestError };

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
    }).catch((error: unknown) => {
      if (path === "/friends") throw friendsTransportError(error);
      throw error;
    });
    const result = response.body as { error?: { message?: string; code?: string; requestId?: string; rayId?: string; serviceOrigin?: string } } | null;
    if (response.status < 200 || response.status >= 300)
      throw new RequestError(
        result?.error?.message ?? "工作间暂时无法连接，内容已保留。",
        result?.error?.code ?? "request_failed",
        response.status,
        path === "/friends" ? result?.error : undefined,
      );
    return response.body as T;
  }
  const auth = path === "/friends" && body && typeof body === "object" && "action" in body &&
    (body.action === "auth-logout" || body.action === "auth-verify" || body.action === "auth-provider-finish");
  const settle = auth && !signal?.aborted ? beginBrowserFriendsAuth() : undefined;
  let timeout: AbortSignal | undefined;
  try {
    timeout = AbortSignal.timeout(15000);
    const response = await fetch(`/api${path}`, {
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers:
        body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (path === "/friends") return await readFriendsResponse<T>(response);
    const result = response.status === 204 ? null : await response.json();
    if (!response.ok)
      throw new RequestError(
        result?.error?.message ?? "暂时无法完成，请稍后再试。",
        result?.error?.code ?? "request_failed",
        response.status,
      );
    return result as T;
  } catch (error) {
    if (path === "/friends" && !signal?.aborted) throw friendsTransportError(timeout?.aborted ? timeout.reason : error);
    throw error;
  } finally {
    settle?.();
  }
}

export const key = () => crypto.randomUUID();
