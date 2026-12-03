import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { APIError, digest } from './store.mjs';

const minute = 60_000;
const codeLifetime = 10 * minute;
export const sessionSeconds = 30 * 24 * 60 * 60;
const codePattern = /^\d{6}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const randomToken = () => randomBytes(32).toString('base64url');
const invalidCode = () => new APIError(422, 'friend_login_invalid_code', '验证码无效或已过期');
const slowDown = () => new APIError(429, 'friend_login_rate_limited', '验证码请求过于频繁，请稍后再试');
const mailUnavailable = () => new APIError(503, 'friend_login_unavailable', '暂时无法发送验证码，请稍后再试');

export function normalizeEmail(value) {
  const email = typeof value === 'string' && value.length <= 254 ? value.trim().toLowerCase() : '';
  if (!emailPattern.test(email) || email.split('@')[0].split('.').some(part => !part)) {
    throw new APIError(400, 'friend_login_invalid_email', '请填写有效的邮箱地址');
  }
  return email;
}

export class FriendsAccounts {
  constructor(directory, sendCode, providers = []) {
    this.directory = directory;
    this.db = directory.db;
    this.sendCode = sendCode;
    this.providers = providers;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS friend_accounts (
        email_key TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE REFERENCES people(code), legacy_device_hash TEXT
      );
      CREATE TABLE IF NOT EXISTS friend_email_discovery (
        code TEXT PRIMARY KEY NOT NULL REFERENCES friend_accounts(code) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS friend_login_challenges (
        id TEXT PRIMARY KEY, email_key TEXT NOT NULL, proof TEXT NOT NULL, mac TEXT NOT NULL,
        created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS friend_login_by_email ON friend_login_challenges(email_key,created_at);
      CREATE INDEX IF NOT EXISTS friend_login_by_time ON friend_login_challenges(created_at);
      CREATE TABLE IF NOT EXISTS friend_login_sessions (
        token_hash TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES people(code),
        browser INTEGER NOT NULL, device_key TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER,
        device_kind TEXT, device_name TEXT
      );
      CREATE INDEX IF NOT EXISTS friend_login_sessions_expires ON friend_login_sessions(expires_at);
    `);
    if (!this.db.prepare('PRAGMA table_info(friend_accounts)').all().some(column => column.name === 'legacy_device_hash')) {
      this.db.exec('ALTER TABLE friend_accounts ADD COLUMN legacy_device_hash TEXT');
    }
    const sessionColumns = new Set(this.db.prepare('PRAGMA table_info(friend_login_sessions)').all().map(column => column.name));
    if (!sessionColumns.has('created_at')) this.db.exec('ALTER TABLE friend_login_sessions ADD COLUMN created_at INTEGER');
    if (!sessionColumns.has('device_kind')) this.db.exec('ALTER TABLE friend_login_sessions ADD COLUMN device_kind TEXT');
    if (!sessionColumns.has('device_name')) this.db.exec('ALTER TABLE friend_login_sessions ADD COLUMN device_name TEXT');
    if (sendCode || providers.length) this.db.prepare("INSERT OR IGNORE INTO settings VALUES ('account_login', 'required')").run();
    this.required = Boolean(this.db.prepare("SELECT 1 FROM settings WHERE key='account_login'").get());
  }

  state(session) {
    return { required: this.required, available: Boolean(this.sendCode), signedIn: Boolean(session),
      ...(this.providers.length && { providers: this.providers }) };
  }

  mac(kind, ...values) {
    return createHmac('sha256', this.directory.browserKey).update(JSON.stringify([kind, ...values])).digest('hex');
  }

  proof(identity) {
    return this.mac('proof', identity.browser, identity.token);
  }

  emailKey(value) {
    return this.mac('email', normalizeEmail(value));
  }

  emailDiscovery(code) {
    return Boolean(this.db.prepare('SELECT 1 FROM friend_email_discovery WHERE code=?').get(code));
  }

  setEmailDiscovery(code, enabled) {
    if (enabled) this.db.prepare('INSERT INTO friend_email_discovery (code) VALUES (?) ON CONFLICT(code) DO NOTHING').run(code);
    else this.db.prepare('DELETE FROM friend_email_discovery WHERE code=?').run(code);
    return { emailDiscovery: enabled };
  }

  lookupEmail(code, email) {
    return this.db.prepare(`
      SELECT p.code, p.name FROM friend_accounts a
      JOIN friend_email_discovery d ON d.code=a.code
      JOIN people p ON p.code=a.code
      WHERE a.email_key=? AND a.code<>?
    `).get(this.emailKey(email), code) || null;
  }

  async start(value, identity) {
    if (!this.sendCode) throw mailUnavailable();
    const email = normalizeEmail(value);
    const emailKey = this.mac('email', email);
    const challengeId = randomToken();
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const now = this.directory.clock();
    const proof = this.proof(identity);
    this.directory.transaction(() => {
      this.db.prepare('DELETE FROM friend_login_challenges WHERE created_at<=?').run(now - 60 * minute);
      this.db.prepare('DELETE FROM friend_login_sessions WHERE expires_at<=?').run(now);
      const recent = this.db.prepare('SELECT COUNT(*) AS n, MAX(created_at) AS latest FROM friend_login_challenges WHERE email_key=?').get(emailKey);
      if (recent.n >= 5 || (recent.latest !== null && recent.latest > now - minute)) throw slowDown();
      this.db.prepare('INSERT INTO friend_login_challenges(id,email_key,proof,mac,created_at) VALUES (?,?,?,?,?)')
        .run(challengeId, emailKey, proof, this.mac('otp', challengeId, code), now);
    });
    try { await this.sendCode(email, code, challengeId); }
    catch { throw mailUnavailable(); }
    this.db.prepare('UPDATE friend_login_challenges SET sent=1 WHERE id=?').run(challengeId);
    return { challengeId, retryAt: new Date(now + minute).toISOString(), expiresAt: new Date(now + codeLifetime).toISOString() };
  }

  verify(input, identity, confirmProvider) {
    const { challengeId, code } = input;
    if (typeof challengeId !== 'string' || !secretPattern.test(challengeId) || typeof code !== 'string' || !codePattern.test(code)) throw invalidCode();
    return this.claim(input, identity, now => {
      const challenge = this.db.prepare('SELECT * FROM friend_login_challenges WHERE id=? AND sent=1').get(challengeId);
      if (!challenge || challenge.proof !== this.proof(identity) || challenge.attempts >= 5 || challenge.created_at + codeLifetime <= now) return null;
      if (!timingSafeEqual(Buffer.from(challenge.mac, 'hex'), Buffer.from(this.mac('otp', challengeId, code), 'hex'))) {
        this.db.prepare('UPDATE friend_login_challenges SET attempts=attempts+1 WHERE id=?').run(challengeId);
        return null;
      }
      return {
        afterClaim: confirmProvider?.(challenge.email_key, now),
        emailKey: challenge.email_key,
        consume: () => this.db.prepare('UPDATE friend_login_challenges SET sent=0 WHERE id=?').run(challengeId),
      };
    }, invalidCode);
  }

  claim(input, identity, readProof, invalidProof) {
    const { useExisting } = input;
    if (useExisting !== undefined && useExisting !== true) throw new APIError(400, 'invalid_input', '请检查填写的内容');
    const now = this.directory.clock();
    const result = this.directory.transaction(() => {
      const claim = readProof(now);
      if (!claim) return null;
      const legacy = this.directory.account(identity.token);
      const existing = this.db.prepare('SELECT code,legacy_device_hash FROM friend_accounts WHERE email_key=?').get(claim.emailKey);
      if (legacy && existing && legacy.code !== existing.code && !useExisting) return { conflict: true };
      claim.consume();
      const device = identity.token ? digest(identity.token) : null;
      const legacyDevice = existing?.legacy_device_hash || (!existing && legacy ? device : null);
      const legacyLinked = Boolean(device && legacyDevice === device);
      const profile = existing ? this.directory.person(existing.code) : legacy || this.directory.createPerson(input.name ?? 'AgentRoom 用户', randomToken());
      if (!existing) {
        this.db.prepare('INSERT INTO friend_accounts VALUES (?,?,?)').run(claim.emailKey, profile.code, legacyDevice);
        if (legacy) this.directory.claimLegacy(legacy.code, identity.token);
      }
      claim.afterClaim?.();
      const token = randomToken();
      const info = identity.deviceInfo;
      this.db.prepare(`INSERT INTO friend_login_sessions
        (token_hash,code,browser,device_key,expires_at,created_at,device_kind,device_name) VALUES (?,?,?,?,?,?,?,?)`)
        .run(digest(token), profile.code, Number(identity.browser), device || digest(token), now + sessionSeconds * 1000, now,
          info?.kind ?? null, info?.name ?? null);
      return { profile, token, legacyLinked };
    });
    if (!result) throw invalidProof();
    if (result.conflict) throw new APIError(409, 'friend_login_link_conflict', '这个邮箱已有好友名片。你可以登录该账号，或更换邮箱来绑定这台设备的旧名片。');
    return result;
  }

  session(identity) {
    return identity.token && this.db.prepare(`
      SELECT p.code,p.name,s.device_key AS device,s.created_at AS createdAt,s.expires_at AS expiresAt
      FROM friend_login_sessions s JOIN people p ON p.code=s.code
      WHERE s.token_hash=? AND s.browser=? AND s.expires_at>?
    `).get(digest(identity.token), Number(identity.browser), this.directory.clock());
  }

  updateLoginDevice(code, identity, { kind, name = null }) {
    this.db.prepare(`UPDATE friend_login_sessions SET device_kind=?,device_name=?
      WHERE token_hash=? AND code=? AND browser=? AND expires_at>? AND (device_kind IS NOT ? OR device_name IS NOT ?)`)
      .run(kind, name, digest(identity.token), code, Number(identity.browser), this.directory.clock(), kind, name);
  }

  requireExpectedSession(code, identity, current, expected) {
    if (expected !== undefined && (!identity.browser || expected !== this.mac('session-view', current) || this.session(identity)?.code !== code)) {
      throw new APIError(409, 'friend_login_changed', '登录状态已改变，请刷新后重试');
    }
  }

  sessions(code, identity, expected) {
    const current = digest(identity.token);
    if (expected === undefined) return this.listSessions(code, current);
    return this.directory.transaction(() => {
      this.requireExpectedSession(code, identity, current, expected);
      return this.listSessions(code, current);
    }, false);
  }

  listSessions(code, current) {
    return { sessions: this.db.prepare(`SELECT token_hash,browser,created_at,expires_at,device_kind,device_name
      FROM friend_login_sessions WHERE code=? AND expires_at>? ORDER BY token_hash=? DESC, expires_at DESC LIMIT 100`)
      .all(code, this.directory.clock(), current).map(row => ({
        id: this.mac('session-view', row.token_hash), platform: row.browser ? 'browser' : 'desktop',
        current: row.token_hash === current, expiresAt: new Date(row.expires_at).toISOString(),
        ...(row.device_kind && { device: { kind: row.device_kind, ...(row.device_name && { name: row.device_name }) } }),
        ...(row.created_at !== null && { createdAt: new Date(row.created_at).toISOString() }),
      })) };
  }

  revokeSession(code, identity, id, expected) {
    const current = digest(identity.token);
    return this.directory.transaction(() => {
      this.requireExpectedSession(code, identity, current, expected);
      if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new APIError(400, 'invalid_input', '请检查会话标识');
      const row = this.db.prepare('SELECT token_hash FROM friend_login_sessions WHERE code=? AND expires_at>? AND token_hash<>?')
        .all(code, this.directory.clock(), current).find(item => this.mac('session-view', item.token_hash) === id);
      if (!row) throw new APIError(404, 'friend_session_unavailable', '找不到此账号的其他会话');
      this.db.prepare('DELETE FROM friend_login_sessions WHERE code=? AND token_hash=?').run(code, row.token_hash);
      return this.listSessions(code, current);
    });
  }

  logout(identity) {
    if (identity.token) this.db.prepare('DELETE FROM friend_login_sessions WHERE token_hash=? AND browser=?')
      .run(digest(identity.token), Number(identity.browser));
  }
}

export function friendsMailFromEnv(env) {
  const key = env.AGENTROOM_FRIENDS_RESEND_API_KEY;
  const from = env.AGENTROOM_FRIENDS_MAIL_FROM;
  if (!key && !from) return undefined;
  if (!key || !from) throw new Error('Friends account email requires a sending key and verified sender');
  return async (email, code, challengeId) => {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5500),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': challengeId },
      body: JSON.stringify({
        from, to: [email], subject: 'AgentRoom 登录验证码',
        text: `你的 AgentRoom 登录验证码为 ${code}，10 分钟内有效。如果你没有申请登录，可以忽略这封邮件。`,
      }),
    });
    await response.body?.cancel();
    if (!response.ok) throw mailUnavailable();
  };
}
