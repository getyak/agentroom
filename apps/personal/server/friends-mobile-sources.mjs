import { randomBytes } from 'node:crypto';
import { APIError, digest } from './store.mjs';

const proofLifetime = 60_000;
const sourceIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const invalid = () => new APIError(400, 'mobile_invalid_source', '工作区信息无效');
const absentProof = () => new APIError(401, 'mobile_proof_invalid', '验证已失效，请重新连接工作区');
const retiredSource = () => new APIError(403, 'mobile_source_retired', '此工作区的跨设备访问已撤回');

export class FriendsMobileSources {
  constructor(db, clock, onChange) {
    this.db = db;
    this.clock = clock;
    this.onChange = onChange;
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
      CREATE TABLE IF NOT EXISTS mobile_source_retirements (
        owner TEXT NOT NULL REFERENCES people(code), source_id TEXT NOT NULL, origin_hash TEXT NOT NULL,
        PRIMARY KEY(owner, source_id)
      );
      CREATE INDEX IF NOT EXISTS mobile_source_retired_origin ON mobile_source_retirements(owner,origin_hash);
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

  verify(proof, sourceOrigin, sourceId) {
    if (sourceId !== undefined && (typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId))) throw invalid();
    if (!proof) throw absentProof();
    const now = this.clock();
    const profile = this.db.prepare(`
      SELECT people.code, people.name FROM mobile_source_proofs proof
      JOIN friend_login_sessions session ON session.token_hash=proof.session_hash
      JOIN people ON people.code=session.code
      WHERE proof.proof_hash=? AND proof.source_origin=? AND proof.expires_at>? AND session.expires_at>? AND session.browser=0
    `).get(digest(proof), sourceOrigin, now, now);
    if (!profile) throw absentProof();
    if (sourceId && this.retired(profile.code, sourceId)) throw retiredSource();
    const active = sourceId && this.db.prepare('SELECT source_origin FROM mobile_sources WHERE owner=? AND source_id=?')
      .get(profile.code, sourceId);
    if (active && active.source_origin !== sourceOrigin) throw absentProof();
    if (!active && this.db.prepare('SELECT 1 FROM mobile_source_retirements WHERE owner=? AND origin_hash=?')
      .get(profile.code, digest(sourceOrigin))) throw retiredSource();
    return { profile };
  }

  retired(owner, sourceId) {
    return this.db.prepare('SELECT 1 FROM mobile_source_retirements WHERE owner=? AND source_id=?').get(owner, sourceId);
  }

  authorizeCardWrite(session, { sourceOrigin, sourceId, proof }) {
    if (typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId)) throw invalid();
    const { profile } = this.verify(proof, sourceOrigin, sourceId);
    if (profile.code !== session.code) throw absentProof();
    const source = this.db.prepare('SELECT publisher_device FROM mobile_sources WHERE owner=? AND source_id=?')
      .get(session.code, sourceId);
    if (source?.publisher_device && source.publisher_device !== session.device) throw absentProof();
  }

  publish(owner, sourceOrigin, { sourceId, sourceName, agents }, publisherDevice) {
    if (typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId) ||
        typeof sourceName !== 'string' || !sourceName.trim() || sourceName.length > 80 ||
        !Array.isArray(agents) || agents.length > 100) throw invalid();
    if (this.retired(owner, sourceId)) throw retiredSource();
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
    if (!present) this.onChange?.(owner);
    return { ok: true };
  }

  list(owner, { includeOrigin = false, knownSourceIds } = {}) {
    if (knownSourceIds !== undefined && (!Array.isArray(knownSourceIds) || knownSourceIds.length > 100 ||
        knownSourceIds.some(id => typeof id !== 'string' || !sourceIdPattern.test(id)))) throw invalid();
    const rows = this.db.prepare('SELECT * FROM mobile_sources WHERE owner=? ORDER BY source_name,source_id').all(owner);
    const sources = rows.map(row => ({ id: row.source_id, name: row.source_name,
      ...(includeOrigin && { origin: row.source_origin }),
      agents: JSON.parse(row.agents), updatedAt: new Date(row.updated_at).toISOString() }));
    if (!knownSourceIds) return { sources };
    const retiredSourceIds = [...new Set(knownSourceIds)].filter(id => this.retired(owner, id));
    return { sources, retiredSourceIds };
  }

  remove(owner, sourceId) {
    if (typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId)) throw invalid();
    const source = this.db.prepare('SELECT source_origin FROM mobile_sources WHERE owner=? AND source_id=?').get(owner, sourceId);
    if (source) {
      this.db.prepare('INSERT OR IGNORE INTO mobile_source_retirements(owner,source_id,origin_hash) VALUES (?,?,?)')
        .run(owner, sourceId, digest(source.source_origin));
      this.onChange?.(owner);
    }
    this.db.prepare('DELETE FROM mobile_sources WHERE owner=? AND source_id=?').run(owner, sourceId);
    return { ok: true };
  }
}
