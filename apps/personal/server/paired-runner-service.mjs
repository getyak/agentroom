import { randomBytes, randomUUID } from 'node:crypto';
import { APIError, digest } from './store.mjs';

const PAIR_LIFETIME = 5 * 60_000;
const RUNNER_ONLINE = 25_000;
const QUEUE_LIFETIME = 90_000;
const RUN_LEASE = 2 * 60_000;
const VISIBLE_TURNS = 200;
const codePattern = /^[A-Za-z0-9_-]{16}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const accountPattern = /^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/;
const workerFields = {
  poll: [], claim: ['jobId', 'claim'], heartbeat: ['jobId', 'claim'], finish: ['jobId', 'claim', 'text', 'failed'],
};
const browserFields = {
  'start-pair': [], state: [], chat: ['runnerId'], send: ['runnerId', 'clientId', 'text'], revoke: ['runnerId'],
};
const actions = { ...workerFields, ...browserFields, pair: ['code', 'name', 'harness', 'platform'] };
const invalid = () => new APIError(400, 'runner_invalid', '请检查运行器请求');
const unavailable = () => new APIError(404, 'runner_not_found', '找不到这个运行器或配对码');
const unauthorized = () => new APIError(401, 'runner_unauthorized', '请登录 AgentRoom，或在本机重新配对');
const conflict = () => new APIError(409, 'runner_conflict', '运行状态已改变，请刷新后重试');
const iso = value => value === null ? null : new Date(value).toISOString();

function string(value, limit, pattern) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || (pattern && !pattern.test(value)) ||
      /[\u0000\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw invalid();
  return value.trim();
}

function publicRunner(runner, now) {
  return { id: runner.id, name: runner.name, platform: runner.platform, harness: runner.harness, createdAt: iso(runner.created_at),
    lastSeenAt: iso(runner.last_seen), online: runner.revoked_at === null && now - runner.last_seen < RUNNER_ONLINE, revoked: runner.revoked_at !== null };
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
        last_seen INTEGER NOT NULL, revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS paired_runner_owner ON paired_runners(owner);
      CREATE TABLE IF NOT EXISTS paired_runner_turns (
        id TEXT PRIMARY KEY, runner_id TEXT NOT NULL REFERENCES paired_runners(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL, text TEXT NOT NULL, reply TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        deadline INTEGER NOT NULL, claim_hash TEXT, finished_at INTEGER, finish_hash TEXT,
        UNIQUE(runner_id, client_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS runner_one_unfinished_turn ON paired_runner_turns(runner_id)
        WHERE status IN ('queued', 'running');
    `);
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
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(actions, input.action) ||
        Object.keys(input).some(key => key !== 'action' && !actions[input.action].includes(key))) throw invalid();
    const action = input.action;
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
        this.expire(runner.id, time);
        return this.worker(runner, input, time);
      });
    }
    if (authorization) throw new APIError(403, 'runner_wrong_role', '运行器凭据无法管理浏览器中的设备');
    if (!accountPattern.test(session?.code || '')) throw unauthorized();
    return this.transaction(() => this.browser(session.code, input, time));
  }

  expire(runnerId, now) {
    this.db.prepare(`UPDATE paired_runner_turns SET status='failed', finished_at=?
      WHERE runner_id=? AND status IN ('queued', 'running') AND deadline<=?`).run(now, runnerId, now);
  }

  consumePair(input, now) {
    const code = string(input.code, 16, codePattern);
    const name = string(input.name, 64);
    if (/[\r\n\t]/.test(name) || !['codex', 'pi'].includes(input.harness) || !['darwin', 'linux'].includes(input.platform)) throw invalid();
    const invite = this.db.prepare('SELECT owner FROM runner_pair_codes WHERE code_hash=? AND expires_at>?').get(digest(code), now);
    if (!invite) throw unavailable();
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    this.db.prepare('DELETE FROM runner_pair_codes WHERE code_hash=?').run(digest(code));
    this.db.prepare('INSERT INTO paired_runners VALUES (?,?,?,?,?,?,?,?,NULL)')
      .run(id, invite.owner, digest(token), name, input.harness, input.platform, now, now);
    return { runner: publicRunner(this.db.prepare('SELECT * FROM paired_runners WHERE id=?').get(id), now), token };
  }

  browser(owner, input, now) {
    if (input.action === 'start-pair') {
      const active = this.db.prepare('SELECT COUNT(*) count FROM paired_runners WHERE owner=? AND revoked_at IS NULL').get(owner).count;
      const recent = this.db.prepare('SELECT COUNT(*) count FROM paired_runners WHERE owner=? AND created_at>?').get(owner, now - 86_400_000).count;
      if (active >= 10 || recent >= 20) {
        throw new APIError(429, 'runner_limit', '配对已达上限，请撤销闲置设备或稍后重试');
      }
      const code = randomBytes(12).toString('base64url');
      this.db.prepare('DELETE FROM runner_pair_codes WHERE expires_at<=? OR owner=?').run(now, owner);
      this.db.prepare('INSERT INTO runner_pair_codes VALUES (?,?,?)').run(digest(code), owner, now + PAIR_LIFETIME);
      return { code, expiresAt: iso(now + PAIR_LIFETIME) };
    }
    if (input.action === 'state') return {
      runners: this.db.prepare('SELECT * FROM paired_runners WHERE owner=? ORDER BY (revoked_at IS NULL) DESC, created_at DESC LIMIT 100').all(owner)
        .map(runner => publicRunner(runner, now)),
    };
    const runnerId = string(input.runnerId, 36, uuidPattern);
    const runner = this.db.prepare('SELECT * FROM paired_runners WHERE owner=? AND id=?').get(owner, runnerId);
    if (!runner) throw unavailable();
    this.expire(runnerId, now);
    if (input.action === 'chat') return {
      runner: publicRunner(runner, now),
      turns: this.db.prepare('SELECT * FROM paired_runner_turns WHERE runner_id=? ORDER BY rowid DESC LIMIT ?')
        .all(runnerId, VISIBLE_TURNS).reverse().map(turn => ({
        id: turn.id, text: turn.text, reply: turn.reply, status: turn.status, createdAt: iso(turn.created_at),
      })),
    };
    if (input.action === 'revoke') {
      if (runner.revoked_at === null) this.db.prepare('UPDATE paired_runners SET revoked_at=? WHERE id=?').run(now, runnerId);
      this.db.prepare(`UPDATE paired_runner_turns SET status='failed', finished_at=?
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
    if (!publicRunner(runner, now).online) throw new APIError(409, 'runner_offline', '本机运行器离线，请启动后再发送');
    if (this.db.prepare(`SELECT id FROM paired_runner_turns WHERE runner_id=? AND status IN ('queued', 'running')`).get(runnerId)) {
      throw new APIError(409, 'runner_busy', '请等当前回复完成后再发送');
    }
    const jobId = randomUUID();
    this.db.prepare(`INSERT INTO paired_runner_turns (id,runner_id,client_id,text,status,created_at,deadline)
      VALUES (?,?,?,?,'queued',?,?)`).run(jobId, runnerId, clientId, text, now, now + QUEUE_LIFETIME);
    return { jobId };
  }

  worker(runner, input, now) {
    this.db.prepare('UPDATE paired_runners SET last_seen=? WHERE id=?').run(now, runner.id);
    if (input.action === 'poll') {
      const job = this.db.prepare(`SELECT id FROM paired_runner_turns WHERE runner_id=? AND status='queued'`).get(runner.id);
      return { job: job ? { id: job.id } : null };
    }
    const id = string(input.jobId, 36, uuidPattern);
    const claim = digest(string(input.claim, 43, tokenPattern));
    const job = this.db.prepare('SELECT * FROM paired_runner_turns WHERE id=? AND runner_id=?').get(id, runner.id);
    if (!job) throw unavailable();
    if (input.action === 'claim') {
      if (job.status === 'queued') {
        this.db.prepare(`UPDATE paired_runner_turns SET status='running',claim_hash=?,deadline=? WHERE id=?`)
          .run(claim, now + RUN_LEASE, id);
      } else if (job.status !== 'running' || job.claim_hash !== claim) throw conflict();
      const history = this.db.prepare(`SELECT text,reply FROM paired_runner_turns WHERE runner_id=? AND status='completed'
        ORDER BY rowid DESC LIMIT 8`).all(runner.id).reverse();
      return { id, messages: [...history.flatMap(turn => [{ role: 'user', text: turn.text }, { role: 'assistant', text: turn.reply }]),
        { role: 'user', text: job.text }] };
    }
    if (job.claim_hash !== claim) throw conflict();
    if (input.action === 'heartbeat') {
      if (job.status !== 'running') throw conflict();
      return {};
    }
    if ((input.failed !== undefined && input.failed !== true) || (input.failed && input.text !== undefined)) throw invalid();
    const reply = input.failed ? null : string(input.text, 12_000);
    const hash = digest(JSON.stringify(reply));
    if (job.finish_hash === hash) return {};
    if (job.status !== 'running') throw conflict();
    this.db.prepare('UPDATE paired_runner_turns SET status=?,reply=?,finished_at=?,finish_hash=? WHERE id=?')
      .run(input.failed ? 'failed' : 'completed', reply, now, hash, id);
    return {};
  }
}
