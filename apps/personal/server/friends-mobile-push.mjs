import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:http2';
import { APIError, digest } from './store.mjs';

const day = 86_400_000;
const tokenPattern = /^(?:[a-f0-9]{2}){16,128}$/;
const idPattern = /^[A-Za-z0-9_/-]{1,150}$/;
const pushVersion = '1';
const retryDelays = [1000, 5000, 30_000, 120_000];
const retryable = status => status == null || status === 429 || status >= 500;
const invalid = () => new APIError(400, 'mobile_push_invalid', '通知参数无效');

export class FriendsMobilePush {
  constructor(db, clock, send) {
    this.db = db;
    this.clock = clock;
    this.send = send;
    this.closed = false;
    db.exec(`
      CREATE TABLE IF NOT EXISTS mobile_push_devices (
        session_hash TEXT NOT NULL REFERENCES friend_login_sessions(token_hash) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        PRIMARY KEY(session_hash)
      );
      CREATE TABLE IF NOT EXISTS mobile_push_events (
        receipt TEXT PRIMARY KEY, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mobile_push_event_expiry ON mobile_push_events(created_at);
      CREATE TABLE IF NOT EXISTS mobile_push_delivery (
        receipt TEXT NOT NULL REFERENCES mobile_push_events(receipt) ON DELETE CASCADE,
        session_hash TEXT NOT NULL REFERENCES friend_login_sessions(token_hash) ON DELETE CASCADE,
        token TEXT NOT NULL, payload TEXT NOT NULL, next_at INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(receipt, token)
      );
      CREATE INDEX IF NOT EXISTS mobile_push_due ON mobile_push_delivery(next_at);
    `);
    this.kick();
  }

  get enabled() { return typeof this.send === 'function'; }

  register(sessionToken, token) {
    if (!this.enabled) throw new APIError(503, 'mobile_push_unconfigured', '这个服务尚未开启 iPhone 通知');
    if (typeof token !== 'string' || !tokenPattern.test(token)) throw invalid();
    const sessionHash = digest(sessionToken);
    this.db.prepare('DELETE FROM mobile_push_devices WHERE token=? AND session_hash<>?').run(token, sessionHash);
    this.db.prepare(`
      INSERT INTO mobile_push_devices VALUES (?,?)
      ON CONFLICT(session_hash) DO UPDATE SET token=excluded.token
    `).run(sessionHash, token);
    return { ok: true };
  }

  remove(sessionToken) {
    this.db.prepare('DELETE FROM mobile_push_devices WHERE session_hash=?').run(digest(sessionToken));
    return { ok: true };
  }

  sourceNotice(owner, { sourceId, noticeId, kind }) {
    if (!idPattern.test(sourceId || '') || !idPattern.test(noticeId || '') || kind !== 'approval') throw invalid();
    if (!this.db.prepare('SELECT 1 FROM mobile_sources WHERE owner=? AND source_id=?').get(owner, sourceId)) throw invalid();
    this.notify(owner, { kind, sourceId, noticeId, eventId: `${sourceId}/${noticeId}` });
    return { ok: true };
  }

  notify(owner, { kind, noticeId, sourceId, eventId }) {
    if (!this.enabled || this.closed) return;
    const now = this.clock();
    const devices = this.db.prepare(`
      SELECT d.token,d.session_hash FROM mobile_push_devices d JOIN friend_login_sessions s ON s.token_hash=d.session_hash
      WHERE s.code=? AND s.expires_at>?
    `).all(owner, now);
    if (!devices.length) return;
    this.db.prepare('DELETE FROM mobile_push_events WHERE created_at<?').run(now - 7 * day);
    const receipt = digest(JSON.stringify([pushVersion, owner, kind, eventId]));
    if (!this.db.prepare('INSERT OR IGNORE INTO mobile_push_events VALUES (?,?)').run(receipt, now).changes) return;
    const approval = kind !== 'friend';
    const payload = {
      aps: { alert: { title: 'AgentRoom', body: approval ? '有一条请求待处理' : '收到一条好友消息' }, sound: 'default',
        'thread-id': approval ? 'approvals' : 'friend-messages' },
      kind, noticeId, ...(sourceId && { sourceId }),
    };
    const insert = this.db.prepare('INSERT INTO mobile_push_delivery (receipt,session_hash,token,payload,next_at) VALUES (?,?,?,?,?)');
    const encoded = JSON.stringify(payload);
    for (const { token, session_hash: sessionHash } of devices) insert.run(receipt, sessionHash, token, encoded, now);
    this.kick();
  }

  kick() {
    if (this.closed || !this.enabled || this.draining) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.draining = true;
    void this.drain().catch(() => {}).finally(() => {
      this.draining = false;
      if (this.closed) return;
      const next = this.db.prepare('SELECT min(next_at) AS at FROM mobile_push_delivery').get().at;
      if (next == null) return;
      const delay = Math.min(Math.max(10, next - this.clock()), 60_000);
      this.timer = setTimeout(() => this.kick(), delay);
      this.timer.unref();
    });
  }

  async drain() {
    const clock = this.clock();
    const due = this.db.prepare('SELECT * FROM mobile_push_delivery WHERE next_at<=? ORDER BY next_at LIMIT 20').all(clock);
    const remove = this.db.prepare('DELETE FROM mobile_push_delivery WHERE receipt=? AND token=?');
    const registration = this.db.prepare(`
      SELECT 1 FROM mobile_push_devices d JOIN friend_login_sessions s ON s.token_hash=d.session_hash
      WHERE d.session_hash=? AND d.token=? AND s.expires_at>?
    `);
    for (const row of due) {
      if (this.closed) return;
      if (!registration.get(row.session_hash, row.token, this.clock())) {
        remove.run(row.receipt, row.token);
        continue;
      }
      let status;
      try { status = await this.send(row.token, JSON.parse(row.payload)); } catch { /* Keep the durable job for retry. */ }
      if (this.closed) return;
      const retry = retryable(status) && retryDelays[row.attempt];
      if (retry) {
        this.db.prepare('UPDATE mobile_push_delivery SET next_at=?,attempt=attempt+1 WHERE receipt=? AND token=?')
          .run(this.clock() + retry, row.receipt, row.token);
        continue;
      }
      if (status === 410) this.db.prepare('DELETE FROM mobile_push_devices WHERE token=? AND session_hash=?').run(row.token, row.session_hash);
      remove.run(row.receipt, row.token);
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}

export function mobilePushFromEnv(env) {
  const { AGENTROOM_APNS_KEY_PATH: path, AGENTROOM_APNS_KEY_ID: kid, AGENTROOM_APNS_TEAM_ID: issuer,
    AGENTROOM_APNS_ENV: environment, AGENTROOM_APNS_TOPIC: topic = 'com.getyak.agentroom.ios' } = env;
  if (![path, kid, issuer, environment].some(Boolean)) return undefined;
  if (!path || !/^[A-Z0-9]{10}$/.test(kid || '') || !/^[A-Z0-9]{10}$/.test(issuer || '') ||
      !['sandbox', 'production'].includes(environment) || !/^[A-Za-z0-9.-]+$/.test(topic)) {
    throw new Error('Incomplete AgentRoom APNs configuration');
  }
  const key = createPrivateKey(readFileSync(path));
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('APNs key must be an Apple P-256 signing key');
  }
  const endpoint = environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid })).toString('base64url');
  let cached;
  return (token, payload) => {
    const now = Math.floor(Date.now() / 1000);
    if (!cached || now - cached.issued >= 45 * 60) {
      const claims = Buffer.from(JSON.stringify({ iss: issuer, iat: now })).toString('base64url');
      const body = `${header}.${claims}`;
      const signature = sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      cached = { issued: now, token: `${body}.${signature}` };
    }
    return new Promise((resolve, reject) => {
      const session = connect(endpoint);
      session.once('error', reject);
      session.setTimeout(5000, () => { session.destroy(); reject(new Error('APNs request timed out')); });
      const request = session.request({
        ':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${cached.token}`,
        'apns-topic': topic, 'apns-push-type': 'alert', 'apns-expiration': String(now + 3600),
      });
      request.once('response', headers => { resolve(headers[':status']); });
      request.once('error', reject);
      request.once('close', () => session.close());
      request.resume();
      request.end(JSON.stringify(payload));
    });
  };
}
