import { randomBytes, randomUUID } from 'node:crypto';
import { APIError, digest } from './store.mjs';

export const liveActivityPath = '/api/friends/live-activity';
const bindLifetime = 60_000;
const initialTokenGrace = 60_000;
const leaseLifetime = 75_000;
const activityLifetime = 8 * 60 * 60 * 1000;
const endLifetime = 60_000;
const heartbeatInterval = 45_000;
const retryDelays = [1000, 5000, 15_000];
const maximumConcurrentDeliveries = 3;
const tokenPattern = /^(?:[a-f0-9]{2}){16,128}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const sourcePattern = /^[A-Za-z0-9_-]{1,128}$/;
const registrationPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const terminal = new Set(['completed', 'failed', 'blocked', 'cancelled']);
const phases = new Set(['queued', 'running', 'waiting_for_input', 'verifying', 'stopping', 'unknown', ...terminal]);
const fields = {
  prepare: ['actorCode', 'sourceId'],
  bind: ['actorCode', 'sourceId', 'registrationId', 'bindSecret', 'phoneProof'],
  token: ['actorCode', 'registrationId', 'token', 'environment', 'version'],
  sample: ['actorCode', 'sourceId', 'registrationId', 'version', 'phase'],
  stop: ['actorCode', 'registrationId'],
  withdraw: ['actorCode', 'sourceId', 'registrationId'],
};

const invalid = () => new APIError(400, 'live_activity_invalid', '运行活动参数无效');
const missing = () => new APIError(404, 'live_activity_unavailable', '找不到这条运行活动');
const conflict = () => new APIError(409, 'live_activity_changed', '运行活动状态已变化');
const actorChanged = () => new APIError(409, 'friend_login_changed', '登录状态已改变，请刷新后重试');
const safe = (value, pattern) => typeof value === 'string' && pattern.test(value);
const version = value => Number.isSafeInteger(value) && value > 0;

export class FriendsLiveActivities {
  constructor(directory, clock, push) {
    if (push !== undefined && (!push || !['sandbox', 'production'].includes(push.environment) || typeof push.send !== 'function')) {
      throw new Error('Invalid Live Activity push configuration');
    }
    this.directory = directory;
    this.db = directory.db;
    this.clock = clock;
    this.push = push;
    this.closed = false;
    this.inFlight = new Map();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS friend_live_activities (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, source_id TEXT NOT NULL,
        source_origin TEXT NOT NULL, publisher_device TEXT NOT NULL,
        phone_session TEXT NOT NULL REFERENCES friend_login_sessions(token_hash) ON DELETE CASCADE,
        source_session TEXT REFERENCES friend_login_sessions(token_hash) ON DELETE CASCADE,
        bind_hash TEXT NOT NULL, bind_expires INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        lease_until INTEGER, state TEXT NOT NULL DEFAULT 'reserved', phase TEXT,
        sample_version INTEGER NOT NULL DEFAULT 0, token_version INTEGER NOT NULL DEFAULT 0,
        token TEXT, token_hash TEXT UNIQUE, environment TEXT, due_at INTEGER,
        generation INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0, last_attempt INTEGER,
        FOREIGN KEY(owner, source_id) REFERENCES mobile_sources(owner, source_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS friend_live_activities_phone ON friend_live_activities(phone_session);
      CREATE INDEX IF NOT EXISTS friend_live_activities_source ON friend_live_activities(source_session);
      CREATE INDEX IF NOT EXISTS friend_live_activities_due ON friend_live_activities(due_at);
    `);
    this.directory.transaction(() => {
      const now = this.clock();
      const columns = this.db.prepare('PRAGMA table_info(friend_live_activity_token_receipts)').all();
      const legacy = columns.length > 0 && !columns.some(column => column.name === 'expires_at');
      if (legacy) {
        this.db.exec('ALTER TABLE friend_live_activity_token_receipts RENAME TO friend_live_activity_token_receipts_legacy');
      }
      // An activity token stays assigned to its first registration even after that row is removed.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS friend_live_activity_token_receipts (
          token_hash TEXT PRIMARY KEY, registration_id TEXT NOT NULL, expires_at INTEGER NOT NULL
        );
      `);
      if (legacy) {
        this.db.prepare(`
          INSERT INTO friend_live_activity_token_receipts (token_hash, registration_id, expires_at)
          SELECT token_hash, registration_id, ? FROM friend_live_activity_token_receipts_legacy
        `).run(now + activityLifetime);
        this.db.exec('DROP TABLE friend_live_activity_token_receipts_legacy');
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS friend_live_activity_token_owner ON friend_live_activity_token_receipts(registration_id);
        CREATE INDEX IF NOT EXISTS friend_live_activity_token_expiry ON friend_live_activity_token_receipts(expires_at);
      `);
      this.pruneTokenReceipts(now);
      if (!this.enabled) this.db.exec('DELETE FROM friend_live_activities');
    });
  }

  get enabled() { return Boolean(this.push); }

  act(input, session, token) {
    if (!this.enabled) throw missing();
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.action !== 'string' || !Object.hasOwn(fields, input.action) ||
        Object.keys(input).some(key => key !== 'action' && !fields[input.action].includes(key))) throw invalid();
    if (input.actorCode !== session.code) throw actorChanged();
    if (['prepare', 'bind', 'sample', 'withdraw'].includes(input.action) && !safe(input.sourceId, sourcePattern)) throw invalid();
    if (input.action !== 'prepare' && !safe(input.registrationId, registrationPattern)) throw invalid();
    const sessionHash = digest(token);
    const now = this.clock();
    return this.directory.transaction(() => {
      this.prune(now);
      if (input.action === 'prepare') return this.prepare(input, session.code, sessionHash, now);
      if (input.action === 'stop') {
        this.db.prepare('DELETE FROM friend_live_activities WHERE id=? AND phone_session=?').run(input.registrationId, sessionHash);
        return { ok: true };
      }
      const row = this.db.prepare('SELECT * FROM friend_live_activities WHERE id=? AND owner=?').get(input.registrationId, session.code);
      if (!row) throw missing();
      if (input.action === 'token') {
        if (row.phone_session !== sessionHash || row.state === 'reserved') throw missing();
        return this.registerToken(input, row, now);
      }
      if (row.source_id !== input.sourceId || row.publisher_device !== session.device || row.phone_session === sessionHash) throw missing();
      if (input.action === 'bind') return this.bind(input, row, sessionHash, now);
      if (row.source_session !== sessionHash) throw missing();
      return input.action === 'sample' ? this.sample(input, row, now) : this.withdraw(row, now);
    });
  }

  prepare(input, owner, phoneSession, now) {
    const source = this.db.prepare(`SELECT source_origin,publisher_device FROM mobile_sources
      WHERE owner=? AND source_id=? AND publisher_device IS NOT NULL`).get(owner, input.sourceId);
    if (!source) throw missing();
    const handset = this.db.prepare('SELECT expires_at FROM friend_login_sessions WHERE token_hash=?').get(phoneSession);
    this.db.prepare("DELETE FROM friend_live_activities WHERE phone_session=? AND state IN ('reserved','ended')").run(phoneSession);
    if (this.db.prepare('SELECT 1 FROM friend_live_activities WHERE phone_session=?').get(phoneSession)) throw conflict();
    const count = this.db.prepare('SELECT count(*) AS count FROM friend_live_activities WHERE owner=?').get(owner).count;
    if (count >= 8) throw new APIError(429, 'live_activity_limit', '已达到运行活动数量上限');
    const registrationId = randomUUID();
    const bindSecret = randomBytes(32).toString('base64url');
    const expires = Math.min(now + bindLifetime, handset.expires_at);
    this.db.prepare(`INSERT INTO friend_live_activities
      (id,owner,source_id,source_origin,publisher_device,phone_session,bind_hash,bind_expires,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(registrationId, owner, input.sourceId, source.source_origin, source.publisher_device,
        phoneSession, digest(bindSecret), expires, Math.min(now + activityLifetime, handset.expires_at));
    return { registrationId, bindSecret, expiresAt: new Date(expires).toISOString() };
  }

  bind(input, row, sessionHash, now) {
    if (!safe(input.bindSecret, secretPattern) || !safe(input.phoneProof, secretPattern)) throw invalid();
    if (row.bind_expires <= now || digest(input.bindSecret) !== row.bind_hash || row.source_session && row.source_session !== sessionHash) throw missing();
    const proof = this.db.prepare(`SELECT 1 FROM mobile_source_proofs
      WHERE proof_hash=? AND session_hash=? AND source_origin=? AND expires_at>?`)
      .get(digest(input.phoneProof), row.phone_session, row.source_origin, now);
    if (!proof) throw missing();
    if (row.state === 'reserved') {
      this.db.prepare(`UPDATE friend_live_activities SET source_session=?, state='bound', lease_until=? WHERE id=?`)
        .run(sessionHash, Math.min(now + leaseLifetime, row.expires_at), row.id);
    }
    return { ok: true };
  }

  registerToken(input, row, now) {
    if (!safe(input.token, tokenPattern) || !version(input.version) || input.environment !== this.push.environment) throw invalid();
    if (row.state === 'ended' || row.environment && row.environment !== input.environment) throw conflict();
    if (input.version === row.token_version && input.token === row.token) return { ok: true };
    if (input.version <= row.token_version) throw conflict();
    const tokenHash = digest(input.token);
    const used = this.db.prepare('SELECT registration_id FROM friend_live_activity_token_receipts WHERE token_hash=?').get(tokenHash);
    if (used && (used.registration_id !== row.id || row.token_hash !== tokenHash)) throw conflict();
    if (!used) {
      const rotations = this.db.prepare('SELECT count(*) AS count FROM friend_live_activity_token_receipts WHERE registration_id=?').get(row.id).count;
      if (rotations >= 16) throw conflict();
      this.db.prepare('INSERT INTO friend_live_activity_token_receipts (token_hash, registration_id, expires_at) VALUES (?,?,?)')
        .run(tokenHash, row.id, now + activityLifetime);
    }
    this.db.prepare(`UPDATE friend_live_activities SET token=?, token_hash=?, token_version=?, environment=?,
      state=CASE WHEN state='bound' THEN 'active' ELSE state END,
      generation=generation+1, attempt=0, due_at=? WHERE id=?`)
      .run(input.token, tokenHash, input.version, input.environment, row.phase ? now : null, row.id);
    return { ok: true };
  }

  sample(input, row, now) {
    if (!version(input.version) || !phases.has(input.phase)) throw invalid();
    if (input.version === row.sample_version && input.phase === row.phase) return { ok: true };
    if (input.version <= row.sample_version || row.state === 'ending' || row.state === 'ended') throw conflict();
    const ending = terminal.has(input.phase);
    const queue = row.token && (ending || input.phase !== row.phase || row.last_attempt === null || now - row.last_attempt >= heartbeatInterval);
    const expires = ending ? Math.min(row.expires_at, now + endLifetime) : row.expires_at;
    // A dispatched generation keeps its durable due time for crash recovery, but has used its turn.
    const dueAt = this.inFlight.get(row.id) === row.generation ? now : Math.min(row.due_at ?? now, now);
    this.db.prepare(`UPDATE friend_live_activities SET phase=?, sample_version=?, state=?, expires_at=?, lease_until=?,
      due_at=CASE WHEN ? THEN ? ELSE due_at END,
      generation=generation+?, attempt=CASE WHEN ? THEN 0 ELSE attempt END WHERE id=?`)
      .run(input.phase, input.version, ending ? 'ending' : row.state, expires, Math.min(expires, now + leaseLifetime),
        Number(Boolean(queue)), dueAt, Number(Boolean(queue)), Number(Boolean(queue)), row.id);
    return { ok: true };
  }

  withdraw(row, now) {
    if (row.state === 'ended' || row.state === 'ending' && row.phase === 'unknown') return { ok: true };
    if (!row.token) {
      this.db.prepare('DELETE FROM friend_live_activities WHERE id=?').run(row.id);
      return { ok: true };
    }
    const expires = Math.min(row.expires_at, now + endLifetime);
    this.db.prepare(`UPDATE friend_live_activities SET state='ending', phase='unknown', expires_at=?, lease_until=?,
      due_at=?, generation=generation+1, attempt=0 WHERE id=?`).run(expires, expires, now, row.id);
    return { ok: true };
  }

  prune(now) {
    this.pruneTokenReceipts(now);
    this.db.prepare(`DELETE FROM friend_live_activities AS a WHERE expires_at<=?
      OR (state='reserved' AND bind_expires<=?) OR lease_until<=?
      OR (token_version=0 AND bind_expires+?<=?)
      OR NOT EXISTS (SELECT 1 FROM friend_login_sessions s WHERE s.token_hash=a.phone_session AND s.expires_at>? AND s.browser=0 AND s.code=a.owner)
      OR (source_session IS NOT NULL AND NOT EXISTS (SELECT 1 FROM friend_login_sessions s
        WHERE s.token_hash=a.source_session AND s.expires_at>? AND s.browser=0 AND s.device_key=a.publisher_device AND s.code=a.owner))
      OR NOT EXISTS (SELECT 1 FROM mobile_sources s WHERE s.owner=a.owner AND s.source_id=a.source_id
        AND s.publisher_device=a.publisher_device AND s.source_origin=a.source_origin)
      OR (environment IS NOT NULL AND environment<>?)`).run(now, now, now, initialTokenGrace, now, now, now, this.push.environment);
  }

  pruneTokenReceipts(now) {
    this.db.prepare('DELETE FROM friend_live_activity_token_receipts WHERE expires_at<=?').run(now);
  }

  kick() {
    if (!this.enabled || this.closed || this.scheduling) return;
    clearTimeout(this.timer);
    this.scheduling = true;
    queueMicrotask(() => {
      if (!this.closed) {
        try { this.drain(); } catch { /* Retry on the next scheduled wake. */ }
      }
      this.scheduling = false;
      if (!this.closed) this.scheduleNext();
    });
  }

  scheduleNext() {
    const next = this.db.prepare(`SELECT min(time) AS time FROM (
      SELECT min(min(expires_at, coalesce(lease_until, bind_expires),
        CASE WHEN token_version=0 THEN bind_expires+? ELSE expires_at END)) AS time
        FROM friend_live_activities
      UNION ALL SELECT min(expires_at) FROM friend_live_activity_token_receipts
      UNION ALL SELECT min(due_at) FROM friend_live_activities
        WHERE ? AND id NOT IN (SELECT value FROM json_each(?))
    )`).get(initialTokenGrace, Number(this.inFlight.size < maximumConcurrentDeliveries), JSON.stringify([...this.inFlight.keys()])).time;
    if (next === null) return;
    this.timer = setTimeout(() => this.kick(), Math.max(10, Math.min(60_000, next - this.clock())));
    this.timer.unref();
  }

  drain() {
    for (let count = 0; count < 20 && !this.closed; count++) {
      const now = this.clock();
      this.prune(now);
      if (this.inFlight.size >= maximumConcurrentDeliveries) return;
      const row = this.db.prepare(`SELECT * FROM friend_live_activities WHERE due_at<=?
        AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY due_at LIMIT 1`).get(now, JSON.stringify([...this.inFlight.keys()]));
      if (!row) return;
      const timestamp = Math.floor(now / 1000);
      if (row.last_attempt !== null && Math.floor(row.last_attempt / 1000) >= timestamp) {
        this.db.prepare('UPDATE friend_live_activities SET due_at=? WHERE id=?').run((Math.floor(row.last_attempt / 1000) + 1) * 1000, row.id);
        continue;
      }
      const ends = row.state === 'ending';
      const staleDate = Math.floor(row.lease_until / 1000);
      if (!ends && staleDate <= timestamp) {
        this.db.prepare('UPDATE friend_live_activities SET due_at=NULL WHERE id=?').run(row.id);
        continue;
      }
      this.db.prepare('UPDATE friend_live_activities SET last_attempt=? WHERE id=?').run(now, row.id);
      const payload = { token: row.token, phase: row.phase, event: ends ? 'end' : 'update', timestamp,
        ...(!ends && { staleDate }) };
      this.inFlight.set(row.id, row.generation);
      void this.deliver(row, ends, payload).catch(() => {}).finally(() => {
        this.inFlight.delete(row.id);
        this.kick();
      });
    }
  }

  async deliver(row, ends, payload) {
    let reply;
    try { reply = await this.push.send(payload); } catch { /* A dropped write may be retried within its lease. */ }
    if (this.closed) return;
    this.finishDelivery(row, ends, typeof reply === 'number' ? reply : reply?.status, reply?.reason);
  }

  finishDelivery(row, ends, status, reason) {
    const now = this.clock();
    this.prune(now);
    const parameters = [row.id, row.generation, row.token_version];
    const current = 'WHERE id=? AND generation=? AND token_version=?';
    if (status === 410 || ['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered', 'ExpiredToken'].includes(reason)) {
      this.db.prepare(`UPDATE friend_live_activities SET state=CASE WHEN state='ending' THEN 'ended' ELSE 'bound' END,
        due_at=NULL, token=NULL, token_hash=NULL WHERE id=? AND token_version=?`).run(row.id, row.token_version);
      return;
    }
    const retry = (status == null || status === 429) && retryDelays[row.attempt];
    if (retry && now + retry < Math.min(row.lease_until, row.expires_at)) {
      this.db.prepare(`UPDATE friend_live_activities SET due_at=?, attempt=attempt+1 ${current}`).run(now + retry, ...parameters);
    } else if (ends) {
      this.db.prepare(`UPDATE friend_live_activities SET state='ended', due_at=NULL, token=NULL, token_hash=NULL ${current}`)
        .run(...parameters);
    } else {
      this.db.prepare(`UPDATE friend_live_activities SET due_at=NULL ${current}`).run(...parameters);
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.inFlight.clear();
  }
}
