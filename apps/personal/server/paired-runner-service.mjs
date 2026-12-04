import { randomBytes, randomUUID } from 'node:crypto';
import { APIError, digest } from './store.mjs';

const PAIR_LIFETIME = 5 * 60_000;
const RUNNER_ONLINE = 25_000;
const QUEUE_LIFETIME = 90_000;
const RUN_LEASE = 2 * 60_000;
const VISIBLE_TURNS = 200;
const runnerPlatforms = ['darwin', 'linux', 'wsl2'];
const runnerHarnesses = ['codex', 'pi'];
const runnerReports = ['configuration_changed', 'stopped', 'stop_unconfirmed'];
const failureReasons = ['execution_failed', 'execution_timeout', 'runner_stopped', 'stop_unconfirmed'];
const codePattern = /^[A-Za-z0-9_-]{16}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const accountPattern = /^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/;
const workerFields = {
  probe: [], poll: [], report: ['status'], claim: ['jobId', 'claim'], heartbeat: ['jobId', 'claim'],
  finish: ['jobId', 'claim', 'text', 'failed', 'reason'],
};
const browserFields = {
  'start-pair': ['platform', 'harness'], state: [], chat: ['runnerId', 'before', 'limit'], send: ['runnerId', 'clientId', 'text'],
  cancel: ['runnerId', 'jobId'], revoke: ['runnerId'],
};
const actions = { ...workerFields, ...browserFields, pair: ['code', 'name', 'harness', 'platform'] };
const invalid = () => new APIError(400, 'runner_invalid', '请检查运行器请求');
const unavailable = () => new APIError(404, 'runner_not_found', '找不到这个运行器或配对码');
const unauthorized = () => new APIError(401, 'runner_unauthorized', '请登录 AgentRoom，或在本机重新配对');
const conflict = () => new APIError(409, 'runner_conflict', '运行状态已改变，请刷新后重试');
const loginChanged = () => new APIError(409, 'friend_login_changed', '登录状态已改变，请刷新后重试');
// Scoped keys keep the existing table shape and are invisible to an older server's exact hash lookup.
const pairTargetKey = (hash, platform, harness) => `${hash}.${platform}.${harness}`;
const iso = value => value === null ? null : new Date(value).toISOString();

function string(value, limit, pattern) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || (pattern && !pattern.test(value)) ||
      /[\u0000\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw invalid();
  return value.trim();
}

function publicRunner(runner, now) {
  const revoked = runner.revoked_at !== null;
  const lastSeen = runner.last_seen || null;
  const status = revoked ? 'revoked' : runner.runtime_status || (lastSeen === null ? 'waiting'
    : now - lastSeen < RUNNER_ONLINE ? 'ready' : 'offline');
  return { id: runner.id, name: runner.name, platform: runner.platform, harness: runner.harness, createdAt: iso(runner.created_at),
    lastSeenAt: iso(lastSeen), status, online: status === 'ready', ready: status === 'ready', revoked };
}

function publicTurn(turn) {
  const status = turn.status === 'running' && turn.cancel_requested_at !== null ? 'cancelling' : turn.status;
  return { id: turn.id, text: turn.text, reply: turn.reply, status, createdAt: iso(turn.created_at),
    startedAt: iso(turn.started_at), finishedAt: iso(turn.finished_at), reason: turn.failure_reason };
}

export class PairedRunnerService {
  constructor(db, clock = Date.now) {
    this.db = db;
    this.clock = clock;
    db.exec(`
      CREATE TABLE IF NOT EXISTS runner_pair_codes (
        code_hash TEXT PRIMARY KEY, owner TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runner_pair_expiry ON runner_pair_codes(expires_at);
      CREATE TABLE IF NOT EXISTS paired_runners (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        harness TEXT NOT NULL, platform TEXT NOT NULL, created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL, revoked_at INTEGER, runtime_status TEXT
      );
      CREATE INDEX IF NOT EXISTS paired_runner_owner ON paired_runners(owner);
      CREATE TABLE IF NOT EXISTS paired_runner_turns (
        id TEXT PRIMARY KEY, runner_id TEXT NOT NULL REFERENCES paired_runners(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL, text TEXT NOT NULL, reply TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        deadline INTEGER NOT NULL, claim_hash TEXT, finished_at INTEGER, finish_hash TEXT,
        cancel_requested_at INTEGER, started_at INTEGER, failure_reason TEXT,
        UNIQUE(runner_id, client_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS runner_one_unfinished_turn ON paired_runner_turns(runner_id)
        WHERE status IN ('queued', 'running');
    `);
    this.transaction(() => {
      const runners = db.prepare('PRAGMA table_info(paired_runners)').all();
      if (!runners.some(column => column.name === 'runtime_status')) {
        db.exec(`ALTER TABLE paired_runners ADD COLUMN runtime_status TEXT;
          UPDATE paired_runners SET last_seen=0 WHERE last_seen=created_at
          AND NOT EXISTS (SELECT 1 FROM paired_runner_turns WHERE runner_id=paired_runners.id AND claim_hash IS NOT NULL);`);
      }
      const turns = db.prepare('PRAGMA table_info(paired_runner_turns)').all();
      if (!turns.some(column => column.name === 'cancel_requested_at')) db.exec('ALTER TABLE paired_runner_turns ADD COLUMN cancel_requested_at INTEGER;');
      if (!turns.some(column => column.name === 'started_at')) db.exec('ALTER TABLE paired_runner_turns ADD COLUMN started_at INTEGER;');
      if (!turns.some(column => column.name === 'failure_reason')) db.exec('ALTER TABLE paired_runner_turns ADD COLUMN failure_reason TEXT;');
    });
  }

  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  act(input, { session, authorization } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        typeof input.action !== 'string' || !Object.hasOwn(actions, input.action)) throw invalid();
    const action = input.action;
    const fields = Object.hasOwn(browserFields, action) ? [...actions[action], 'actorCode'] : actions[action];
    if (Object.keys(input).some(key => key !== 'action' && !fields.includes(key))) throw invalid();
    const time = this.clock();
    if (action === 'pair') {
      if (authorization) throw invalid();
      return this.transaction(() => this.consumePair(input, time));
    }
    if (Object.hasOwn(workerFields, action)) {
      const match = typeof authorization === 'string' && authorization.match(/^Runner ([A-Za-z0-9_-]{43})$/);
      if (!match) throw unauthorized();
      return this.transaction(() => {
        const runner = this.db.prepare('SELECT * FROM paired_runners WHERE token_hash=? AND revoked_at IS NULL').get(digest(match[1]));
        if (!runner) throw unauthorized();
        if (action !== 'probe') this.expire(runner, time);
        return this.worker(runner, input, time);
      });
    }
    if (authorization) throw new APIError(403, 'runner_wrong_role', '运行器凭据无法管理浏览器中的设备');
    if (!accountPattern.test(session?.code || '')) throw unauthorized();
    if (input.actorCode !== undefined && input.actorCode !== session.code) throw loginChanged();
    return this.transaction(() => this.browser(session.code, input, time));
  }

  expire(runner, now) {
    const expired = this.db.prepare(`UPDATE paired_runner_turns SET status='failed', finished_at=?, failure_reason=CASE
      WHEN cancel_requested_at IS NOT NULL THEN 'stop_unconfirmed' WHEN status='queued' THEN 'queue_timeout' ELSE 'lease_expired' END
      WHERE runner_id=? AND status IN ('queued', 'running') AND deadline<=? RETURNING failure_reason`).get(now, runner.id, now);
    if (expired?.failure_reason === 'stop_unconfirmed') {
      runner.runtime_status = 'stop_unconfirmed';
      this.db.prepare('UPDATE paired_runners SET runtime_status=? WHERE id=?').run(runner.runtime_status, runner.id);
    }
  }

  consumePair(input, now) {
    const code = string(input.code, 16, codePattern);
    const name = string(input.name, 64);
    if (/[\r\n\t]/.test(name) || !runnerHarnesses.includes(input.harness) || !runnerPlatforms.includes(input.platform)) throw invalid();
    const codeHash = digest(code);
    const invite = this.db.prepare('SELECT code_hash,owner FROM runner_pair_codes WHERE (code_hash=? OR code_hash GLOB ?) AND expires_at>?')
      .get(codeHash, codeHash + '.*', now);
    if (!invite) throw unavailable();
    if (invite.code_hash !== codeHash && invite.code_hash !== pairTargetKey(codeHash, input.platform, input.harness)) {
      throw new APIError(409, 'runner_pair_target_mismatch', '配对码与当前系统或助手不一致，请核对网页上的选择');
    }
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    this.db.prepare('DELETE FROM runner_pair_codes WHERE code_hash=?').run(invite.code_hash);
    this.db.prepare(`INSERT INTO paired_runners (id,owner,token_hash,name,harness,platform,created_at,last_seen)
      VALUES (?,?,?,?,?,?,?,0)`).run(id, invite.owner, digest(token), name, input.harness, input.platform, now);
    return { runner: publicRunner(this.db.prepare('SELECT * FROM paired_runners WHERE id=?').get(id), now), token };
  }

  browser(owner, input, now) {
    if (input.action === 'start-pair') {
      const { platform, harness } = input;
      if ((platform !== undefined || harness !== undefined) && (!runnerPlatforms.includes(platform) || !runnerHarnesses.includes(harness))) throw invalid();
      const active = this.db.prepare('SELECT COUNT(*) count FROM paired_runners WHERE owner=? AND revoked_at IS NULL').get(owner).count;
      const recent = this.db.prepare('SELECT COUNT(*) count FROM paired_runners WHERE owner=? AND created_at>?').get(owner, now - 86_400_000).count;
      if (active >= 10 || recent >= 20) {
        throw new APIError(429, 'runner_limit', '配对已达上限，请撤销闲置设备或稍后重试');
      }
      const code = randomBytes(12).toString('base64url');
      this.db.prepare('DELETE FROM runner_pair_codes WHERE expires_at<=? OR owner=?').run(now, owner);
      const codeHash = digest(code);
      this.db.prepare('INSERT INTO runner_pair_codes (code_hash,owner,expires_at) VALUES (?,?,?)')
        .run(platform === undefined ? codeHash : pairTargetKey(codeHash, platform, harness), owner, now + PAIR_LIFETIME);
      return { code, expiresAt: iso(now + PAIR_LIFETIME) };
    }
    if (input.action === 'state') return {
      runners: this.db.prepare('SELECT * FROM paired_runners WHERE owner=? ORDER BY (revoked_at IS NULL) DESC, created_at DESC LIMIT 100').all(owner)
        .map(runner => publicRunner(runner, now)),
    };
    const runnerId = string(input.runnerId, 36, uuidPattern);
    const runner = this.db.prepare('SELECT * FROM paired_runners WHERE owner=? AND id=?').get(owner, runnerId);
    if (!runner) throw unavailable();
    this.expire(runner, now);
    if (input.action === 'chat') return this.chat(runner, input, now);
    if (input.action === 'cancel') {
      const jobId = string(input.jobId, 36, uuidPattern);
      const job = this.db.prepare('SELECT status FROM paired_runner_turns WHERE id=? AND runner_id=?').get(jobId, runnerId);
      if (!job) throw unavailable();
      if (job.status === 'queued') {
        this.db.prepare(`UPDATE paired_runner_turns SET status='cancelled', finished_at=? WHERE id=?`).run(now, jobId);
      } else if (job.status === 'running') {
        this.db.prepare('UPDATE paired_runner_turns SET cancel_requested_at=COALESCE(cancel_requested_at,?) WHERE id=?').run(now, jobId);
      }
      return {};
    }
    if (input.action === 'revoke') {
      if (runner.revoked_at === null) this.db.prepare('UPDATE paired_runners SET revoked_at=? WHERE id=?').run(now, runnerId);
      this.db.prepare(`UPDATE paired_runner_turns SET status='failed', finished_at=?, failure_reason='runner_revoked'
        WHERE runner_id=? AND status IN ('queued', 'running')`).run(now, runnerId);
      return {};
    }
    const clientId = string(input.clientId, 36, uuidPattern);
    const text = string(input.text, 4000);
    const previous = this.db.prepare('SELECT id,text FROM paired_runner_turns WHERE runner_id=? AND client_id=?').get(runnerId, clientId);
    if (previous) {
      if (previous.text !== text) throw conflict();
      return { jobId: previous.id };
    }
    if (!publicRunner(runner, now).ready) throw new APIError(409, 'runner_offline', '本机运行器尚未就绪，请检查状态后再发送');
    if (this.db.prepare(`SELECT id FROM paired_runner_turns WHERE runner_id=? AND status IN ('queued', 'running')`).get(runnerId)) {
      throw new APIError(409, 'runner_busy', '请等当前回复完成后再发送');
    }
    const jobId = randomUUID();
    this.db.prepare(`INSERT INTO paired_runner_turns (id,runner_id,client_id,text,status,created_at,deadline)
      VALUES (?,?,?,?,'queued',?,?)`).run(jobId, runnerId, clientId, text, now, now + QUEUE_LIFETIME);
    return { jobId };
  }

  chat(runner, input, now) {
    const limit = input.limit ?? VISIBLE_TURNS;
    if (!Number.isInteger(limit) || limit < 1 || limit > VISIBLE_TURNS) throw invalid();
    let rows;
    if (input.before !== undefined) {
      const id = string(input.before, 36, uuidPattern);
      const cursor = this.db.prepare('SELECT rowid FROM paired_runner_turns WHERE id=? AND runner_id=?').get(id, runner.id);
      if (!cursor) throw unavailable();
      rows = this.db.prepare('SELECT * FROM paired_runner_turns WHERE runner_id=? AND rowid<? ORDER BY rowid DESC LIMIT ?')
        .all(runner.id, cursor.rowid, limit + 1);
    } else {
      rows = this.db.prepare('SELECT * FROM paired_runner_turns WHERE runner_id=? ORDER BY rowid DESC LIMIT ?').all(runner.id, limit + 1);
    }
    const turns = rows.slice(0, limit).reverse().map(row => ({ ...publicTurn(row), outgoingClientId: row.client_id }));
    return { runner: publicRunner(runner, now), turns, nextBefore: rows.length > limit ? turns[0].id : null };
  }

  worker(runner, input, now) {
    if (input.action === 'probe') return { runner: publicRunner(runner, now) };
    if (input.action === 'report') {
      if (!runnerReports.includes(input.status)) throw invalid();
      this.db.prepare('UPDATE paired_runners SET runtime_status=? WHERE id=?').run(input.status, runner.id);
      return {};
    }
    const ready = () => this.db.prepare('UPDATE paired_runners SET last_seen=?,runtime_status=NULL WHERE id=?').run(now, runner.id);
    if (input.action === 'poll') {
      ready();
      const job = this.db.prepare(`SELECT id FROM paired_runner_turns WHERE runner_id=? AND status='queued'`).get(runner.id);
      return { job: job ? { id: job.id } : null };
    }
    const id = string(input.jobId, 36, uuidPattern);
    const claim = digest(string(input.claim, 43, tokenPattern));
    const job = this.db.prepare('SELECT * FROM paired_runner_turns WHERE id=? AND runner_id=?').get(id, runner.id);
    if (!job) throw unavailable();
    if (input.action === 'claim') {
      if (job.status === 'queued') {
        this.db.prepare(`UPDATE paired_runner_turns SET status='running',claim_hash=?,deadline=?,started_at=? WHERE id=?`)
          .run(claim, now + RUN_LEASE, now, id);
      } else if (job.status !== 'running' || job.claim_hash !== claim) throw conflict();
      ready();
      const history = this.db.prepare(`SELECT text,reply FROM paired_runner_turns WHERE runner_id=? AND status='completed'
        ORDER BY rowid DESC LIMIT 8`).all(runner.id).reverse();
      return { id, ...(job.cancel_requested_at !== null && { cancel: true }), messages: [...history.flatMap(turn => [{ role: 'user', text: turn.text }, { role: 'assistant', text: turn.reply }]),
        { role: 'user', text: job.text }] };
    }
    if (job.claim_hash !== claim) throw conflict();
    if (input.action === 'heartbeat') {
      if (job.status !== 'running') throw conflict();
      ready();
      return job.cancel_requested_at === null ? {} : { cancel: true };
    }
    if ((input.failed !== undefined && input.failed !== true) || (input.failed && input.text !== undefined) ||
        (input.reason !== undefined && (!input.failed || !failureReasons.includes(input.reason)))) throw invalid();
    const reply = input.failed ? null : string(input.text, 12_000);
    const reason = input.reason ?? (input.failed ? 'execution_failed' : null);
    const hash = digest(JSON.stringify(input.reason === undefined ? reply : [reply, reason]));
    if (job.finish_hash === hash) return {};
    if (job.status !== 'running') throw conflict();
    const cancelled = job.cancel_requested_at !== null && reason !== 'stop_unconfirmed';
    const status = cancelled ? 'cancelled' : input.failed ? 'failed' : 'completed';
    this.db.prepare('UPDATE paired_runner_turns SET status=?,reply=?,finished_at=?,finish_hash=?,failure_reason=? WHERE id=?')
      .run(status, cancelled ? null : reply, now, hash, cancelled ? null : reason, id);
    const runtimeStatus = reason === 'stop_unconfirmed' ? reason : reason === 'runner_stopped' ? 'stopped' : runner.runtime_status;
    this.db.prepare('UPDATE paired_runners SET last_seen=?,runtime_status=? WHERE id=?').run(now, runtimeStatus, runner.id);
    return {};
  }
}
