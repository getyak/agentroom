type Correlation = { requestId?: string; rayId?: string; serviceOrigin?: string };

export class RequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;
  readonly rayId?: string;
  readonly serviceOrigin?: string;
  readonly occurredAt = new Date().toISOString();

  constructor(message: string, code: string, status: number, correlation: Correlation = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.requestId = safeIdentifier(correlation.requestId);
    this.rayId = safeIdentifier(correlation.rayId);
    this.serviceOrigin = correlation.serviceOrigin;
  }
}

function safeIdentifier(value: unknown) {
  return typeof value === "string" && /^[a-z0-9-]{1,64}$/i.test(value) ? value : undefined;
}

export function friendsTransportError(error: unknown) {
  if (error instanceof RequestError) return error;
  if (error instanceof Error && error.name === "TimeoutError") {
    return new RequestError("好友服务响应超时，请重试。", "friends_timeout", 0);
  }
  return new RequestError("网络请求失败，未能收到好友服务响应。", "friends_network", 0);
}

export async function readFriendsResponse<T>(response: Response): Promise<T> {
  const correlation = {
    requestId: response.headers.get("x-request-id") ?? undefined,
    rayId: response.headers.get("cf-ray") ?? undefined,
  };
  const isJSON = response.headers.get("content-type")?.toLowerCase().includes("application/json");
  if (!isJSON) void response.body?.cancel().catch(() => {});
  const result = isJSON ? await response.json().catch(error => {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }) : null;
  if (!response.ok) {
    const code = safeCode(result?.error?.code);
    const fallback = response.status >= 500 ? "好友服务暂时不可用，请稍后重试。"
      : response.status === 429 ? "请求过于频繁，请稍后再试。" : "好友服务未能处理这次请求。";
    const message = code && typeof result?.error?.message === "string" ? result.error.message : fallback;
    throw new RequestError(message, code ?? (response.status >= 500 ? "friends_service_unavailable" : "friends_http_error"),
      response.status, correlation);
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new RequestError("好友服务返回了无法读取的响应，请重试。", "friends_invalid_response", response.status, correlation);
  }
  return result as T;
}

function safeCode(value: unknown) {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : undefined;
}

export const friendsUnconfigured = new RequestError(
  "此工作区尚未配置好友服务。", "friends_not_configured", 0,
);

export function friendsDiagnostic(error: unknown, step: string, origin?: string) {
  const failure = error instanceof RequestError ? error : undefined;
  let serviceOrigin: string | undefined;
  try {
    const address = failure?.serviceOrigin || origin;
    const service = address && new URL(address);
    if (service && ["https:", "http:"].includes(service.protocol)) serviceOrigin = service.origin;
  } catch { /* Skip unknown origins. */ }
  return [
    "AgentRoom 好友服务",
    "时间 " + (failure?.code !== "friends_not_configured" && failure?.occurredAt || new Date().toISOString()),
    "步骤 " + step,
    serviceOrigin && "服务 " + serviceOrigin,
    "错误 " + (safeCode(failure?.code) ?? "friends_operation_failed"),
    failure?.status ? "HTTP " + failure.status : undefined,
    failure?.requestId && "请求编号 " + failure.requestId,
    failure?.rayId && "CF-Ray " + failure.rayId,
  ].filter(Boolean).join("\n");
}

function uncertain(error: unknown) {
  return error instanceof RequestError && (error.status >= 500 ||
    ["friends_timeout", "friends_network", "friends_invalid_response"].includes(error.code));
}

export async function retryFriendsRead<T>(read: () => Promise<T>, active = () => true) {
  try {
    return await read();
  } catch (error) {
    if (!uncertain(error) || !active()) throw error;
    await new Promise(resolve => setTimeout(resolve, 400));
    if (!active()) throw error;
    return read();
  }
}

export function friendRequestReceipt<T extends { state: string; version: number }>(relationship: T | undefined, version: number) {
  if (relationship && (relationship.state === "accepted" || relationship.state === "pending")) return relationship;
  if ((relationship?.version ?? 0) !== version) {
    throw new RequestError("好友关系已变化，请重新查找联系人后再决定是否发送。", "friends_request_changed", 409);
  }
  return null;
}

export async function sendFriendRequestWithReadback<T>(
  send: () => Promise<T>,
  read: () => Promise<T | null | undefined>,
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (!uncertain(error) || !(error instanceof RequestError)) throw error;
    const receipt = await read();
    if (receipt) return receipt;
    throw new RequestError(
      receipt === undefined
        ? "尚无法确认好友申请是否发出。再次发送前会先检查申请状态。"
        : "还没有查到这次好友申请，可以再次尝试。",
      receipt === undefined ? "friends_request_unconfirmed" : "friends_request_not_observed",
      error.status,
      error,
    );
  }
}
