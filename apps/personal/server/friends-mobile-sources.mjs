import { randomBytes } from 'node:crypto';
import { readSharedAppearance } from './peer-avatars.mjs';
import { APIError, digest } from './store.mjs';

const proofLifetime = 60_000;
const discoveryOnlineWindow = 100_000;
const sourceIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
export const mobileThreadIndexBatchSize = 50;
const invalid = () => new APIError(400, 'mobile_invalid_source', '工作区信息无效');
const absentProof = () => new APIError(401, 'mobile_proof_invalid', '验证已失效，请重新连接工作区');
const retiredSource = () => new APIError(403, 'mobile_source_retired', '此工作区的跨设备访问已撤回');
const missingSource = () => new APIError(404, 'mobile_source_unavailable', '此工作区当前不可用');
const changedIndex = () => new APIError(409, 'mobile_thread_index_changed', '工作区会话目录已变化，请重新同步');
const indexedId = value => typeof value === 'string' && sourceIdPattern.test(value);

function matrixConnection(value) {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
      typeof value.origin !== 'string' || value.origin.length > 300 ||
      typeof value.userId !== 'string' || !/^@[^:\s]+:[^\s]+$/.test(value.userId) || value.userId.length > 300) throw invalid();
  let url;
  try { url = new URL(value.origin); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || value.origin !== url.origin) throw invalid();
  return JSON.stringify({ origin: url.origin, userId: value.userId });
}

function agentCatalog(agents) {
  if (!Array.isArray(agents) || agents.length > 100) throw invalid();
  const ids = new Set();
  return agents.map(agent => {
    if (!agent || typeof agent !== 'object' || Object.keys(agent).some(key => !['id', 'name', 'description', 'status', 'appearance'].includes(key)) ||
        !indexedId(agent.id) || ids.has(agent.id) ||
        typeof agent.name !== 'string' || !agent.name.trim() || agent.name.length > 80 ||
        typeof agent.description !== 'string' || agent.description.length > 400 ||
        typeof agent.status !== 'string' || agent.status.length > 40) throw invalid();
    const appearance = readSharedAppearance(agent.appearance);
    if (agent.appearance !== undefined && !appearance) throw invalid();
    ids.add(agent.id);
    return { id: agent.id, name: agent.name.trim(), description: agent.description, status: agent.status,
      ...(appearance && { appearance }) };
  });
}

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
      CREATE TABLE IF NOT EXISTS mobile_discovered_sources (
        owner TEXT NOT NULL REFERENCES people(code), source_id TEXT NOT NULL,
        source_name TEXT NOT NULL, agents TEXT NOT NULL, updated_at INTEGER NOT NULL,
        publisher_device TEXT NOT NULL, matrix_connection TEXT, PRIMARY KEY(owner, source_id)
      );
      CREATE TABLE IF NOT EXISTS mobile_discovery_publisher_retirements (
        owner TEXT NOT NULL REFERENCES people(code), publisher_device TEXT NOT NULL, PRIMARY KEY(owner,publisher_device)
      );
      CREATE TABLE IF NOT EXISTS mobile_source_retirements (
        owner TEXT NOT NULL REFERENCES people(code), source_id TEXT NOT NULL, origin_hash TEXT NOT NULL,
        PRIMARY KEY(owner, source_id)
      );
      CREATE INDEX IF NOT EXISTS mobile_source_retired_origin ON mobile_source_retirements(owner,origin_hash);
      CREATE TABLE IF NOT EXISTS mobile_source_portraits (
        owner TEXT NOT NULL REFERENCES people(code), source_id TEXT NOT NULL,
        agent_id TEXT NOT NULL, revision TEXT NOT NULL, png TEXT NOT NULL,
        PRIMARY KEY(owner,source_id,agent_id)
      );
      CREATE TABLE IF NOT EXISTS mobile_source_thread_indexes (
        owner TEXT NOT NULL, source_id TEXT NOT NULL, active TEXT, pending TEXT, next_batch INTEGER, pending_agents TEXT,
        PRIMARY KEY(owner,source_id), FOREIGN KEY(owner,source_id) REFERENCES mobile_sources(owner,source_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS mobile_source_threads (
        owner TEXT NOT NULL, source_id TEXT NOT NULL, generation TEXT NOT NULL,
        thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, title TEXT NOT NULL, updated_at INTEGER NOT NULL,
        read_sequence INTEGER, read_baseline INTEGER,
        PRIMARY KEY(owner,source_id,generation,thread_id),
        FOREIGN KEY(owner,source_id) REFERENCES mobile_sources(owner,source_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS mobile_source_thread_order ON mobile_source_threads(owner,updated_at DESC,source_id DESC,thread_id DESC);
    `);
    const columns = db.prepare('PRAGMA table_info(mobile_sources)').all();
    if (!columns.some(column => column.name === 'publisher_device')) {
      db.exec('ALTER TABLE mobile_sources ADD COLUMN publisher_device TEXT');
    }
    const threadColumns = db.prepare('PRAGMA table_info(mobile_source_threads)').all().map(column => column.name);
    if (!threadColumns.includes('read_sequence')) db.exec('ALTER TABLE mobile_source_threads ADD COLUMN read_sequence INTEGER');
    if (!threadColumns.includes('read_baseline')) db.exec('ALTER TABLE mobile_source_threads ADD COLUMN read_baseline INTEGER');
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
    const phone = this.db.prepare(`
      SELECT people.code, people.name, session.token_hash AS session_hash FROM mobile_source_proofs proof
      JOIN friend_login_sessions session ON session.token_hash=proof.session_hash
      JOIN people ON people.code=session.code
      WHERE proof.proof_hash=? AND proof.source_origin=? AND proof.expires_at>? AND session.expires_at>? AND session.browser=0
    `).get(digest(proof), sourceOrigin, now, now);
    if (!phone) throw absentProof();
    const profile = { code: phone.code, name: phone.name };
    if (sourceId && this.retired(profile.code, sourceId)) throw retiredSource();
    const active = sourceId && this.db.prepare('SELECT source_origin FROM mobile_sources WHERE owner=? AND source_id=?')
      .get(profile.code, sourceId);
    if (active && active.source_origin !== sourceOrigin) throw absentProof();
    if (!active && this.db.prepare('SELECT 1 FROM mobile_source_retirements WHERE owner=? AND origin_hash=?')
      .get(profile.code, digest(sourceOrigin))) throw retiredSource();
    return { profile, pairingSession: digest(JSON.stringify(['mobile-pairing-v1', sourceOrigin, sourceId ?? null, phone.session_hash])) };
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
    this.checkCatalogSource(owner, sourceId, sourceName);
    const projection = agentCatalog(agents);
    const identifiers = new Set(projection.map(agent => agent.id));
    if (this.db.prepare('SELECT 1 FROM mobile_discovered_sources WHERE owner=? AND source_id=?').get(owner, sourceId)) {
      throw new APIError(409, 'mobile_source_changed', '请使用配对工作区的标识');
    }
    const present = this.db.prepare('SELECT source_name,agents FROM mobile_sources WHERE owner=? AND source_id=?').get(owner, sourceId);
    if (!present && this.db.prepare('SELECT count(*) AS count FROM mobile_sources WHERE owner=?').get(owner).count >= 20) throw invalid();
    const result = this.db.prepare(`
      INSERT INTO mobile_sources (owner,source_id,source_origin,source_name,agents,updated_at,publisher_device) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(owner,source_id) DO UPDATE SET source_name=excluded.source_name,
        agents=excluded.agents,updated_at=excluded.updated_at,publisher_device=excluded.publisher_device
      WHERE mobile_sources.source_origin=excluded.source_origin AND
        (mobile_sources.publisher_device IS NULL OR mobile_sources.publisher_device=excluded.publisher_device)
    `).run(owner, sourceId, sourceOrigin, sourceName.trim(), JSON.stringify(projection), this.clock(), publisherDevice);
    if (!result.changes) throw new APIError(409, 'mobile_source_changed', '请先移除旧的工作区地址');
    const previousAgents = present && JSON.parse(present.agents);
    const agentsChanged = previousAgents && (previousAgents.length !== identifiers.size || previousAgents.some(agent => !identifiers.has(agent.id)));
    if (agentsChanged) {
      const index = this.db.prepare('SELECT pending FROM mobile_source_thread_indexes WHERE owner=? AND source_id=?').get(owner, sourceId);
      if (index?.pending) {
        this.db.prepare('DELETE FROM mobile_source_threads WHERE owner=? AND source_id=? AND generation=?').run(owner, sourceId, index.pending);
        this.db.prepare('UPDATE mobile_source_thread_indexes SET pending=NULL,next_batch=NULL,pending_agents=NULL WHERE owner=? AND source_id=?')
          .run(owner, sourceId);
      }
    }
    const removed = this.db.prepare(`
      DELETE FROM mobile_source_threads WHERE owner=? AND source_id=? AND agent_id NOT IN (SELECT value FROM json_each(?))
    `).run(owner, sourceId, JSON.stringify([...identifiers]));
    this.pruneAgentPortraits(owner, sourceId, projection);
    if (!present || present.source_name !== sourceName.trim() || present.agents !== JSON.stringify(projection) ||
        removed.changes) this.onChange?.(owner);
    const entry = this.db.prepare('SELECT active FROM mobile_source_thread_indexes WHERE owner=? AND source_id=?').get(owner, sourceId);
    return { ok: true, threadIndexGeneration: entry?.active ?? null, threadReadSequences: true, ...this.missingPortraits(owner, sourceId, projection) };
  }

  checkCatalogSource(owner, sourceId, sourceName) {
    if (!indexedId(sourceId) || typeof sourceName !== 'string' || !sourceName.trim() || sourceName.length > 80) throw invalid();
    if (this.retired(owner, sourceId)) throw retiredSource();
  }

  publishDiscovery(session, { sourceId, sourceName, agents, matrix }) {
    const { code, device } = session;
    this.checkCatalogSource(code, sourceId, sourceName);
    if (this.db.prepare('SELECT 1 FROM mobile_discovery_publisher_retirements WHERE owner=? AND publisher_device=?').get(code, device)) {
      throw retiredSource();
    }
    const projection = agentCatalog(agents);
    if (this.db.prepare('SELECT 1 FROM mobile_sources WHERE owner=? AND source_id=?').get(code, sourceId)) {
      throw new APIError(409, 'mobile_source_changed', '此工作区已配置配对');
    }
    const prior = this.db.prepare('SELECT source_name,agents,matrix_connection FROM mobile_discovered_sources WHERE owner=? AND source_id=?').get(code, sourceId);
    if (!prior && this.db.prepare('SELECT count(*) AS count FROM mobile_discovered_sources WHERE owner=?').get(code).count >= 20) throw invalid();
    const connection = matrixConnection(matrix);
    const catalog = JSON.stringify(projection);
    const changed = this.db.prepare(`
      INSERT INTO mobile_discovered_sources VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner,source_id) DO UPDATE SET source_name=excluded.source_name,
        agents=excluded.agents, updated_at=excluded.updated_at, matrix_connection=excluded.matrix_connection
      WHERE mobile_discovered_sources.publisher_device=excluded.publisher_device
    `).run(code, sourceId, sourceName.trim(), catalog, this.clock(), device, connection);
    if (!changed.changes) throw new APIError(409, 'mobile_source_changed', '只能从原 Mac 更新这个工作区');
    this.pruneAgentPortraits(code, sourceId, projection);
    if (!prior || prior.source_name !== sourceName.trim() || prior.agents !== catalog || prior.matrix_connection !== connection) {
      this.onChange?.(code);
    }
    return { ok: true, ...this.missingPortraits(code, sourceId, projection) };
  }

  publishThreads(session, { sourceId, generation, previous, batch, threads, complete }) {
    if (!indexedId(sourceId) || !indexedId(generation) || (previous !== null && !indexedId(previous)) ||
        generation === previous || !Number.isSafeInteger(batch) || batch < 0 || typeof complete !== 'boolean' ||
        !Array.isArray(threads) || threads.length > mobileThreadIndexBatchSize || !complete && !threads.length) throw invalid();
    const owner = session.code;
    if (this.retired(owner, sourceId)) throw retiredSource();
    const source = this.db.prepare('SELECT agents,publisher_device FROM mobile_sources WHERE owner=? AND source_id=?').get(owner, sourceId);
    if (!source || source.publisher_device !== session.device) throw missingSource();
    const agents = new Set(JSON.parse(source.agents).map(agent => agent.id));
    const agentList = JSON.stringify([...agents].sort());
    const current = this.db.prepare('SELECT * FROM mobile_source_thread_indexes WHERE owner=? AND source_id=?').get(owner, sourceId);
    if ((current?.active ?? null) !== previous) throw changedIndex();
    if (batch === 0) {
      if (current?.pending === generation) throw changedIndex();
      this.db.prepare('DELETE FROM mobile_source_threads WHERE owner=? AND source_id=? AND generation IS NOT ?')
        .run(owner, sourceId, previous);
      this.db.prepare(`
        INSERT INTO mobile_source_thread_indexes(owner,source_id,active,pending,next_batch,pending_agents) VALUES (?,?,?,?,1,?)
        ON CONFLICT(owner,source_id) DO UPDATE SET pending=excluded.pending,next_batch=1,pending_agents=excluded.pending_agents
      `).run(owner, sourceId, previous, generation, agentList);
    } else if (current?.pending !== generation || current.next_batch !== batch || current.pending_agents !== agentList) {
      throw changedIndex();
    }
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO mobile_source_threads(owner,source_id,generation,thread_id,agent_id,title,updated_at,read_sequence,read_baseline)
      VALUES (?,?,?,?,?,?,?,?,?)
    `);
    const prior = this.db.prepare(`
      SELECT read_baseline FROM mobile_source_threads WHERE owner=? AND source_id=? AND generation=? AND thread_id=?
    `);
    for (const thread of threads) {
      if (!thread || typeof thread !== 'object' || Array.isArray(thread) ||
          Object.keys(thread).some(key => !['id', 'agentId', 'title', 'updatedAt', 'readSequence', 'readBaseline'].includes(key)) ||
          !indexedId(thread.id) || !agents.has(thread.agentId) ||
          typeof thread.title !== 'string' || !thread.title.trim() || thread.title.length > 80 ||
          !Number.isSafeInteger(thread.updatedAt) || thread.updatedAt < 0 || thread.updatedAt > 8.64e15) throw invalid();
      const { readSequence, readBaseline } = thread;
      if (readSequence !== undefined && (!Number.isSafeInteger(readSequence) || readSequence < 0) ||
          readBaseline !== undefined && (!Number.isSafeInteger(readBaseline) || readBaseline < 0 ||
            readSequence === undefined || readBaseline > readSequence)) throw invalid();
      // Seed old transcripts once with the publisher's existing local read position.
      const baseline = prior.get(owner, sourceId, previous, thread.id)?.read_baseline ??
        readBaseline ?? (readSequence === undefined ? null : 0);
      if (!insert.run(owner, sourceId, generation, thread.id, thread.agentId, thread.title.trim(), thread.updatedAt,
        readSequence ?? null, baseline).changes) throw invalid();
    }
    if (!complete) {
      this.db.prepare('UPDATE mobile_source_thread_indexes SET next_batch=? WHERE owner=? AND source_id=?').run(batch + 1, owner, sourceId);
    } else {
      this.db.prepare('UPDATE mobile_source_thread_indexes SET active=?,pending=NULL,next_batch=NULL,pending_agents=NULL WHERE owner=? AND source_id=?')
        .run(generation, owner, sourceId);
      this.db.prepare('DELETE FROM mobile_source_threads WHERE owner=? AND source_id=? AND generation<>?').run(owner, sourceId, generation);
      this.onChange?.(owner);
    }
    return { ok: true };
  }

  indexedThread(owner, sourceId, threadId) {
    return this.db.prepare(`
      SELECT thread.read_sequence,thread.read_baseline FROM mobile_source_thread_indexes index_state JOIN mobile_source_threads thread
        ON thread.owner=index_state.owner AND thread.source_id=index_state.source_id AND thread.generation=index_state.active
      WHERE thread.owner=? AND thread.source_id=? AND thread.thread_id=?
    `).get(owner, sourceId, threadId);
  }

  hasThread(owner, sourceId, threadId) {
    return Boolean(this.indexedThread(owner, sourceId, threadId));
  }

  threadReadSequence(owner, sourceId, threadId) {
    return this.indexedThread(owner, sourceId, threadId)?.read_sequence ?? undefined;
  }

  readThreadIndex(owner, sources, before) {
    if (before !== undefined && (!before || typeof before !== 'object' || Array.isArray(before) ||
        Object.keys(before).length !== 3 || !Number.isSafeInteger(before.updatedAt) || before.updatedAt < 0 ||
        !indexedId(before.sourceId) || !indexedId(before.threadId))) throw invalid();
    const sourcesById = new Map(sources.filter(source => source.webChat).map(source => [source.id, source]));
    const active = new Map(this.db.prepare('SELECT source_id,active FROM mobile_source_thread_indexes WHERE owner=?').all(owner)
      .map(row => [row.source_id, row.active]));
    const snapshot = digest(JSON.stringify([...sourcesById.values()].map(source =>
      [source.id, source.name, active.get(source.id), source.agents.map(agent => agent.id)])));
    if (!sourcesById.size) return { threads: [], snapshot };
    const position = before ? 'AND (thread.updated_at,thread.source_id,thread.thread_id)<(?,?,?)' : '';
    const rows = this.db.prepare(`
      SELECT thread.source_id,thread.thread_id,thread.agent_id,thread.title,thread.updated_at,thread.read_sequence,thread.read_baseline
      FROM mobile_source_thread_indexes index_state JOIN mobile_source_threads thread
        ON thread.owner=index_state.owner AND thread.source_id=index_state.source_id AND thread.generation=index_state.active
      WHERE thread.owner=? AND thread.source_id IN (${[...sourcesById.keys()].map(() => '?').join(',')}) ${position}
      ORDER BY thread.updated_at DESC,thread.source_id DESC,thread.thread_id DESC LIMIT 51
    `).all(owner, ...sourcesById.keys(), ...(before ? [before.updatedAt, before.sourceId, before.threadId] : []));
    const threads = rows.slice(0, 50).map(row => {
      const source = sourcesById.get(row.source_id);
      return { sourceId: source.id, sourceName: source.name, online: source.webChat.online,
        id: row.thread_id, agentId: row.agent_id, title: row.title, updatedAt: row.updated_at,
        ...(row.read_sequence !== null && { readSequence: row.read_sequence, readBaseline: Math.min(row.read_baseline ?? 0, row.read_sequence) }) };
    });
    const last = threads.at(-1);
    return { threads, snapshot, ...(rows.length > threads.length && { nextCursor: { updatedAt: last.updatedAt, sourceId: last.sourceId, threadId: last.id } }) };
  }

  catalogRevision(owner) {
    const paired = this.db.prepare(`
      SELECT source_id,source_name,source_origin,publisher_device,agents FROM mobile_sources
      WHERE owner=? ORDER BY source_id
    `).all(owner);
    const discovered = this.db.prepare(`
      SELECT source_id,source_name,publisher_device,agents,matrix_connection FROM mobile_discovered_sources
      WHERE owner=? ORDER BY source_id
    `).all(owner);
    return digest(JSON.stringify([paired, discovered]));
  }

  list(owner, { includeOrigin = false, includeDiscovered = false, knownSourceIds } = {}) {
    if (typeof includeDiscovered !== 'boolean') throw invalid();
    if (knownSourceIds !== undefined && (!Array.isArray(knownSourceIds) || knownSourceIds.length > 100 ||
        knownSourceIds.some(id => typeof id !== 'string' || !sourceIdPattern.test(id)))) throw invalid();
    const rows = this.db.prepare('SELECT * FROM mobile_sources WHERE owner=? ORDER BY source_name,source_id').all(owner);
    const sources = rows.map(row => ({ id: row.source_id, name: row.source_name,
      ...(includeOrigin && row.source_origin && { origin: row.source_origin }),
      ...(!row.source_origin && { webChat: { online: false } }),
      agents: JSON.parse(row.agents), updatedAt: new Date(row.updated_at).toISOString() }));
    const result = { sources };
    if (includeDiscovered) {
      const pairedDevices = new Set(rows.map(row => row.publisher_device));
      const discovered = this.db.prepare('SELECT * FROM mobile_discovered_sources WHERE owner=? ORDER BY source_name,source_id').all(owner);
      result.matrixConnections = [...new Set(discovered.map(row => row.matrix_connection).filter(Boolean))]
        .map(connection => JSON.parse(connection));
      for (const row of discovered) {
        if (pairedDevices.has(row.publisher_device)) continue;
        sources.push({ id: row.source_id, name: row.source_name, agents: JSON.parse(row.agents),
          online: this.clock() - row.updated_at < discoveryOnlineWindow, updatedAt: new Date(row.updated_at).toISOString() });
      }
    }
    if (knownSourceIds) result.retiredSourceIds = [...new Set(knownSourceIds)].filter(id => this.retired(owner, id));
    return result;
  }

  pruneAgentPortraits(owner, sourceId, agents) {
    this.db.prepare(`
      DELETE FROM mobile_source_portraits WHERE owner=? AND source_id=? AND NOT EXISTS (
        SELECT 1 FROM json_each(?) WHERE json_extract(value, '$.id')=agent_id
          AND json_extract(value, '$.appearance.photo')=revision
      )
    `).run(owner, sourceId, JSON.stringify(agents));
  }

  missingPortraits(owner, sourceId, agents) {
    const wanted = agents.filter(agent => agent.appearance?.photo);
    if (!wanted.length) return {};
    const ready = new Set(this.db.prepare('SELECT agent_id FROM mobile_source_portraits WHERE owner=? AND source_id=?')
      .all(owner, sourceId).map(row => row.agent_id));
    return { missingPhotoAgentIds: wanted.filter(agent => !ready.has(agent.id)).map(agent => agent.id) };
  }

  avatarAgent(owner, sourceId, agentId) {
    if (!indexedId(sourceId) || !indexedId(agentId)) throw invalid();
    const source = this.db.prepare('SELECT agents,publisher_device FROM mobile_sources WHERE owner=? AND source_id=?').get(owner, sourceId) ??
      this.db.prepare('SELECT agents,publisher_device FROM mobile_discovered_sources WHERE owner=? AND source_id=?').get(owner, sourceId);
    const agent = source && JSON.parse(source.agents).find(agent => agent.id === agentId);
    if (!agent || this.retired(owner, sourceId)) throw missingSource();
    return { appearance: agent.appearance, device: source.publisher_device };
  }

  agentPortrait(owner, sourceId, agentId) {
    const { appearance } = this.avatarAgent(owner, sourceId, agentId);
    const portraitPng = appearance?.photo && this.db.prepare(
      'SELECT png FROM mobile_source_portraits WHERE owner=? AND source_id=? AND agent_id=? AND revision=?'
    ).get(owner, sourceId, agentId, appearance.photo)?.png;
    return { appearance, portraitPng };
  }

  publishAgentPortrait(session, { sourceId, agentId, revision }, png) {
    const { appearance, device } = this.avatarAgent(session.code, sourceId, agentId);
    if (session.device !== device) throw missingSource();
    if (!appearance?.photo || revision !== appearance.photo) throw changedIndex();
    const previous = this.db.prepare('SELECT revision,png FROM mobile_source_portraits WHERE owner=? AND source_id=? AND agent_id=?')
      .get(session.code, sourceId, agentId);
    if (previous?.revision === revision && previous.png === png) return { ok: true };
    this.db.prepare(`INSERT INTO mobile_source_portraits VALUES (?,?,?,?,?)
      ON CONFLICT(owner,source_id,agent_id) DO UPDATE SET revision=excluded.revision,png=excluded.png`)
      .run(session.code, sourceId, agentId, revision, png);
    this.onChange?.(session.code);
    return { ok: true };
  }

  remove(owner, sourceId) {
    if (typeof sourceId !== 'string' || !sourceIdPattern.test(sourceId)) throw invalid();
    const source = this.db.prepare('SELECT source_origin,publisher_device FROM mobile_sources WHERE owner=? AND source_id=?').get(owner, sourceId);
    if (source?.publisher_device) {
      this.db.prepare(`DELETE FROM mobile_source_portraits WHERE owner=? AND source_id IN
        (SELECT source_id FROM mobile_discovered_sources WHERE owner=? AND publisher_device=?)`)
        .run(owner, owner, source.publisher_device);
      this.db.prepare('INSERT OR IGNORE INTO mobile_discovery_publisher_retirements VALUES (?,?)')
        .run(owner, source.publisher_device);
      this.db.prepare('DELETE FROM mobile_discovered_sources WHERE owner=? AND publisher_device=?')
        .run(owner, source.publisher_device);
    }
    const discovery = this.db.prepare('DELETE FROM mobile_discovered_sources WHERE owner=? AND source_id=?').run(owner, sourceId);
    if (source || discovery.changes) {
      this.db.prepare('INSERT OR IGNORE INTO mobile_source_retirements(owner,source_id,origin_hash) VALUES (?,?,?)')
        .run(owner, sourceId, digest(source?.source_origin ?? ''));
      this.onChange?.(owner);
    }
    this.db.prepare('DELETE FROM mobile_source_portraits WHERE owner=? AND source_id=?').run(owner, sourceId);
    this.db.prepare('DELETE FROM mobile_sources WHERE owner=? AND source_id=?').run(owner, sourceId);
    return { ok: true };
  }
}
