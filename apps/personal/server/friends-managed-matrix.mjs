import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { APIError } from './store.mjs';
import { validateBearerToken } from './vault.mjs';

export const managedMatrixPath = '/api/friends/matrix-session';
export const isManagedDeviceId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value);
const loginPath = '/_matrix/client/v3/login';
const jwtHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
const matrixUnavailable = () => new APIError(502, 'managed_matrix_unavailable', 'AgentRoom 消息暂时无法连接，请稍后重试');

export function readManagedMatrixOrigin(value) {
  if (typeof value !== 'string' || value.length > 2048 || value !== value.trim()) throw new Error('Invalid managed Matrix URL');
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid managed Matrix URL');
  return url.origin;
}

function isServerName(value) {
  if (typeof value !== 'string' || value.length > 186) return false;
  const match = /^(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/.exec(value);
  if (!match || (match[2] && Number(match[2]) > 65535)) return false;
  const host = match[1];
  return host.startsWith('[') ? isIP(host.slice(1, -1)) === 6
    : host.split('.').every(label => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(label));
}

export function isManagedMatrixUserId(value) {
  const match = typeof value === 'string' && /^@ar_[0-9a-f]{64}:(.+)$/.exec(value);
  return Boolean(match && isServerName(match[1]));
}

export function readManagedMatrixConfig(value) {
  if (value === undefined) return null;
  // Keep malformed configuration and secrets out of startup errors.
  try {
    const { homeserver, serverName, secret } = value;
    if (!isServerName(serverName) || typeof secret !== 'string' || !/^[\x21-\x7e]{32,4096}$/.test(secret)) throw new Error();
    return { homeserver: readManagedMatrixOrigin(homeserver), serverName, secret };
  } catch { throw new Error('Invalid managed Matrix configuration'); }
}

export function managedMatrixFromEnv(env) {
  const { AGENTROOM_MANAGED_MATRIX_URL: homeserver, AGENTROOM_MANAGED_MATRIX_SERVER_NAME: serverName,
    AGENTROOM_MANAGED_MATRIX_JWT_SECRET: secret } = env;
  return homeserver || serverName || secret ? { homeserver, serverName, secret } : undefined;
}

export async function readManagedMatrixResponse(response) {
  const chunks = [];
  let size = 0;
  if (response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json' || !response.body) {
    await response.body?.cancel();
    throw matrixUnavailable();
  }
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16_384) throw matrixUnavailable();
    chunks.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw matrixUnavailable();
  return result;
}

async function updateDevice({ homeserver, accessToken }, path, method, body) {
  try {
    const response = await fetch(homeserver + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(1000),
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    await response.body?.cancel();
  } catch { /* Device cleanup and initial display names are best effort. */ }
}

export function revokeManagedMatrixDevice(credentials) {
  return updateDevice(credentials, '/_matrix/client/v3/logout', 'POST', {});
}

export class FriendsManagedMatrix {
  constructor(accounts, { homeserver, serverName, secret }) {
    this.accounts = accounts;
    this.homeserver = homeserver;
    this.serverName = serverName;
    this.secret = secret;
    const { db } = accounts;
    db.exec(`
      CREATE TABLE IF NOT EXISTS friend_managed_matrix (
        server_name TEXT NOT NULL, code TEXT NOT NULL REFERENCES friend_accounts(code),
        PRIMARY KEY(server_name, code)
      )
    `);
    this.insertEnrollment = db.prepare('INSERT OR IGNORE INTO friend_managed_matrix VALUES (?, ?)');
    this.findEnrollment = db.prepare(`
      SELECT 1 FROM friend_managed_matrix m JOIN friend_accounts a ON a.code=m.code
      WHERE m.server_name=? AND m.code=?
    `);
  }

  localpart(code) {
    // A profile keeps the same MXID when devices, sessions, or the signing key change.
    return `ar_${this.accounts.mac('managed-matrix-user-v1', code)}`;
  }

  isEnrolled(code) {
    return Boolean(this.findEnrollment.get(this.serverName, code));
  }

  userId(code) {
    return `@${this.localpart(code)}:${this.serverName}`;
  }

  lookup(viewer, peer) {
    if (this.isEnrolled(viewer) && this.isEnrolled(peer)) {
      return this.userId(peer);
    }
  }

  enroll(code) {
    this.insertEnrollment.run(this.serverName, code);
  }

  initializeProfile(code, name, credentials) {
    if (this.isEnrolled(code)) return;
    return updateDevice(credentials, `/_matrix/client/v3/profile/${encodeURIComponent(credentials.userId)}/displayname`,
      'PUT', { displayname: name });
  }

  async login(code, deviceId, signal) {
    const sub = this.localpart(code);
    const userId = `@${sub}:${this.serverName}`;
    const iat = Math.floor(Date.now() / 1000);
    const claims = { iss: 'agentroom-friends', aud: ['agentroom-matrix'], sub, iat, exp: iat + 60 };
    const message = `${jwtHeader}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
    const token = `${message}.${createHmac('sha256', this.secret).update(message).digest('base64url')}`;
    let accessToken;
    try {
      const response = await fetch(this.homeserver + loginPath, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'org.matrix.login.jwt', token, device_id: deviceId, initial_device_display_name: 'AgentRoom' }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw matrixUnavailable();
      }
      const result = await readManagedMatrixResponse(response);
      accessToken = validateBearerToken(result.access_token);
      if (!accessToken || result.user_id !== userId || result.device_id !== deviceId) throw matrixUnavailable();
    } catch { throw matrixUnavailable(); }
    return { homeserver: this.homeserver, userId, deviceId, accessToken };
  }
}
