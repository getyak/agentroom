import { randomBytes } from 'node:crypto';
import { APIError, digest } from './store.mjs';

const proofLifetime = 60_000;
const sourceIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const invalid = () => new APIError(400, 'mobile_invalid_source', '工作区信息无效');
const absentProof = () => new APIError(401, 'mobile_proof_invalid', '验证已失效，请重新连接工作区');

export class FriendsMobileSources {
  constructor(db, clock) {
    this.db = db;
    this.clock = clock;
    db.exec(`
      CREATE TABLE IF NOT EXISTS mobile_source_proofs (
        proof_hash TEXT PRIMARY KEY, session_hash TEXT NOT NULL REFERENCES friend_login_sessions(token_hash) ON DELETE CASCADE,
        source_origin TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mobile_proof_expiry ON mobile_source_proofs(expires_at);
      CREATE TABLE IF NOT EXISTS mobile_sources (
        owner TEXT NOT NULL REFERENCES people(code), source_id TEXT NOT NULL, source_origin TEXT NOT NULL,
        source_name TEXT NOT NULL, agents TEXT NOT NULL, updated_at INTEGER NOT NULL,
        publisher_device TEXT,
        PRIMARY KEY(owner, source_id)
      );
    `);
    const columns = db.prepare('PRAGMA table_info(mobile_sources)').all();
    if (!columns.some(column => column.name === 'publisher_device')) {
      db.exec('ALTER TABLE mobile_sources ADD COLUMN publisher_device TEXT');
    }
  }

  mint(sessionToken, sourceOrigin) {
    this.db.prepare('DELETE FROM mobile_source_proofs WHERE expires_at<=?').run(this.clock());
    const proof = randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO mobile_source_proofs VALUES (?,?,?,?)')
      .run(digest(proof), digest(sessionToken), sourceOrigin, this.clock() + proofLifetime);
    return { proof };
  }

  verify(proof, sourceOrigin) {
    if (!proof) throw absentProof();
    const now = this.clock();
    const profile = this.db.prepare(`
      SELECT people.code, people.name FROM mobile_source_proofs proof
      JOIN friend_login_sessions session ON session.token_hash=proof.session_hash
      JOIN people ON people.code=session.code
      WHERE proof.proof_hash=? AND proof.source_origin=? AND proof.expires_at>? AND session.expires_at>? AND session.browser=0
    `).get(digest(proof), sourceOrigin, now, now);
    if (!profile) throw absentProof();
    return { profile };
  }

  publish(owner, sourceOrigin, { sourceId, sourceName, agents }, publisherDevice) {
    if (typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId) ||
        typeof sourceName !== 'string' || !sourceName.trim() || sourceName.length > 80 ||
        !Array.isArray(agents) || agents.length > 100) throw invalid();
    const identifiers = new Set();
    const projection = agents.map(agent => {
      if (!agent || typeof agent !== 'object' || Object.keys(agent).some(key => !['id', 'name', 'description', 'status'].includes(key)) ||
          typeof agent.id !== 'string' || !sourceIdPattern.test(agent.id) || identifiers.has(agent.id) ||
          typeof agent.name !== 'string' || !agent.name.trim() || agent.name.length > 80 ||
          typeof agent.description !== 'string' || agent.description.length > 400 ||
          typeof agent.status !== 'string' || agent.status.length > 40) throw invalid();
      identifiers.add(agent.id);
      return { id: agent.id, name: agent.name.trim(), description: agent.description, status: agent.status };
    });
    const present = this.db.prepare('SELECT 1 FROM mobile_sources WHERE owner=? AND source_id=?').get(owner, sourceId);
    if (!present && this.db.prepare('SELECT count(*) AS count FROM mobile_sources WHERE owner=?').get(owner).count >= 20) throw invalid();
    const result = this.db.prepare(`
      INSERT INTO mobile_sources (owner,source_id,source_origin,source_name,agents,updated_at,publisher_device) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(owner,source_id) DO UPDATE SET source_name=excluded.source_name,
        agents=excluded.agents,updated_at=excluded.updated_at,publisher_device=excluded.publisher_device
      WHERE mobile_sources.source_origin=excluded.source_origin AND
        (mobile_sources.publisher_device IS NULL OR mobile_sources.publisher_device=excluded.publisher_device)
    `).run(owner, sourceId, sourceOrigin, sourceName.trim(), JSON.stringify(projection), this.clock(), publisherDevice);
    if (!result.changes) throw new APIError(409, 'mobile_source_changed', '请先移除旧的工作区地址');
    return { ok: true };
  }

  list(owner, { includeOrigin = false } = {}) {
    const sources = this.db.prepare('SELECT * FROM mobile_sources WHERE owner=? ORDER BY source_name,source_id').all(owner);
    return { sources: sources.map(row => ({ id: row.source_id, name: row.source_name,
      ...(includeOrigin && { origin: row.source_origin }),
      agents: JSON.parse(row.agents), updatedAt: new Date(row.updated_at).toISOString() })) };
  }

  remove(owner, sourceId) {
    if (typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId)) throw invalid();
    this.db.prepare('DELETE FROM mobile_sources WHERE owner=? AND source_id=?').run(owner, sourceId);
    return { ok: true };
  }
}
