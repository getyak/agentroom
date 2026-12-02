export type Policy = { appOrigin: string; friendsOrigin: string; homes: string[] };
export type FriendsBinding = { actorCode: string; sessionBinding: string };
export type Session = FriendsBinding & { friendsOrigin: string; home: string; mxid: string; device: string; token: string; key: number[] };
export const sessionKey = 'agentroom-matrix-web-session-v1';
const matrixPath = '/_matrix/';
const actorPattern = /^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/;
const bindingPattern = /^[A-Za-z0-9_-]{16,200}$/;
const devicePattern = /^ARWEB_[a-f0-9]{32}$/;

export class AuthorityFailure extends Error {
  readonly definitive: boolean;
  readonly revokeDevice: boolean;
  constructor(message: string, definitive: boolean, revokeDevice = false) {
    super(message);
    this.definitive = definitive;
    this.revokeDevice = revokeDevice;
  }
}

export function isMXID(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && /^@[^\s:\x00-\x1f\x7f]+:[^\s/?#\x00-\x1f\x7f]+$/.test(value);
}

function hex(bytes: Uint8Array) { return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join(''); }

export function storageNamespace(session: Session) {
  const scope = [session.friendsOrigin, session.actorCode, session.home, session.mxid, session.device];
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(scope)))
    .then(hash => 'agentroom-web-v1-' + hex(new Uint8Array(hash)));
}

export function parseSavedSession(raw: string | null, policy: Policy): Session | null {
  if (!raw || raw.length > 10_000) return null;
  try {
    const data = JSON.parse(raw) as Session;
    if (data && data.friendsOrigin === policy.friendsOrigin && policy.homes.includes(data.home) && isMXID(data.mxid) &&
        typeof data.actorCode === 'string' && actorPattern.test(data.actorCode) &&
        typeof data.sessionBinding === 'string' && bindingPattern.test(data.sessionBinding) &&
        typeof data.device === 'string' && devicePattern.test(data.device) && typeof data.token === 'string' &&
        data.token.length > 0 && data.token.length <= 4096 && Array.isArray(data.key) && data.key.length === 32 &&
        data.key.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) return data;
  } catch { /* Invalid or unavailable tab state. */ }
  return null;
}

export function matchesBinding(session: FriendsBinding, binding: FriendsBinding) {
  return session.actorCode === binding.actorCode && session.sessionBinding === binding.sessionBinding;
}

export function matrixFetch(home: string, lifetime: AbortSignal, transport: typeof fetch = fetch, authorize?: () => void): typeof fetch {
  return (input, init) => {
    if (lifetime.aborted) return Promise.reject(lifetime.reason);
    try { authorize?.(); } catch (error) { return Promise.reject(error); }
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== home || url.username || url.password || !url.pathname.startsWith(matrixPath) ||
        url.searchParams.has('access_token')) {
      return Promise.reject(new AuthorityFailure('Matrix 请求超出已配置的服务器。', true));
    }
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal = requestSignal ? AbortSignal.any([lifetime, requestSignal]) : lifetime;
    return transport(input, { ...init, credentials: 'omit', redirect: 'error', signal });
  };
}

async function readObject(response: Response, max = 8192): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new AuthorityFailure('服务器未返回可核对的身份。', true);
  const bytes: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read().catch(() => { throw new AuthorityFailure('身份核对连接中断。', false); });
      if (done) break;
      length += value.byteLength;
      if (length > max) throw new AuthorityFailure('身份回复超出限制。', true);
      bytes.push(value);
    }
    const result: unknown = JSON.parse(await new Blob(bytes as Uint8Array<ArrayBuffer>[]).text());
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    return result as Record<string, unknown>;
  } catch (error) {
    if (error instanceof AuthorityFailure) throw error;
    throw new AuthorityFailure('服务器未返回可核对的身份。', true);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function authorizeFriends(policy: Policy, signal: AbortSignal, transport: typeof fetch = fetch): Promise<FriendsBinding> {
  const response = await transport(`${policy.friendsOrigin}/api/friends/matrix-web/authorize`, {
    method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
    body: '{}', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (!response.ok) {
    const revoked = [401, 403, 409, 410].includes(response.status);
    throw new AuthorityFailure('无法确认 Friends 浏览器会话。', revoked || [400, 404].includes(response.status), revoked);
  }
  const { actorCode, sessionBinding } = await readObject(response);
  if (typeof actorCode !== 'string' || !actorPattern.test(actorCode) || typeof sessionBinding !== 'string' || !bindingPattern.test(sessionBinding)) {
    throw new AuthorityFailure('Friends 会话未通过身份核对。', true);
  }
  return { actorCode, sessionBinding };
}

export async function verifyMatrixIdentity(session: Session, signal: AbortSignal, transport: typeof fetch = fetch) {
  const response = await matrixFetch(session.home, signal, transport)(`${session.home}/_matrix/client/v3/account/whoami`, {
    headers: { Authorization: `Bearer ${session.token}` }, cache: 'no-store', signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new AuthorityFailure('无法确认 Matrix 设备。', [400, 401, 403, 404, 410].includes(response.status));
  const { user_id, device_id } = await readObject(response);
  if (user_id !== session.mxid || device_id !== session.device) throw new AuthorityFailure('Matrix 账号或设备已变化。', true);
}

export async function loginMatrix(policy: Policy, binding: FriendsBinding, input: { home: string; mxid: string; password: string }, signal: AbortSignal): Promise<Session> {
  const { home, mxid, password } = input;
  if (!policy.homes.includes(home) || !isMXID(mxid) || !password || password.length > 4096) {
    throw new AuthorityFailure('请选择预设服务器并输入完整 Matrix ID 和密码。', false);
  }
  const device = 'ARWEB_' + hex(crypto.getRandomValues(new Uint8Array(16)));
  const response = await matrixFetch(home, signal)(`${home}/_matrix/client/v3/login`, {
    method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ type: 'm.login.password', identifier: { type: 'm.id.user', user: mxid }, password,
      device_id: device, initial_device_display_name: 'AgentRoom Web' }),
  });
  if (!response.ok) throw new AuthorityFailure('Matrix 登录失败。请核对账号、密码及服务器。', false);
  const data = await readObject(response);
  if (data.user_id !== mxid || data.device_id !== device || typeof data.access_token !== 'string' ||
      !data.access_token || data.access_token.length > 4096) {
    throw new AuthorityFailure('Matrix 服务器返回了不同账号或设备。', true);
  }
  return { ...binding, friendsOrigin: policy.friendsOrigin, home, mxid, device, token: data.access_token,
    key: Array.from(crypto.getRandomValues(new Uint8Array(32))) };
}

export async function logoutMatrix(session: Session, transport: typeof fetch = fetch) {
  try {
    // The expired Friends lease and SDK may already be cancelled, and a provisional token must prove its device.
    const signal = AbortSignal.timeout(6500);
    await verifyMatrixIdentity(session, signal, transport);
    const response = await matrixFetch(session.home, signal, transport)(`${session.home}/_matrix/client/v3/logout`, {
      method: 'POST', headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
      body: '{}', keepalive: true, cache: 'no-store',
    });
    return response.ok || response.status === 401;
  } catch { return false; }
}
