import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APIError } from './store.mjs';

export const diningActions = {
  'dining-start': ['groupId', 'actorCode', 'clientId', 'agentId', 'publicArea', 'currency'],
  'dining-submit': ['groupId', 'actorCode', 'planId', 'input'],
  'dining-withdraw': ['groupId', 'actorCode', 'planId'],
};

const lifetime = 45 * 60 * 1000;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const currencyCode = /^[A-Z]{3}$/;
const dietCodes = new Set(['vegetarian', 'vegan', 'halal', 'kosher', 'gluten-free', 'dairy-free', 'peanut-free']);
const invalid = () => new APIError(400, 'invalid_dining_input', '请检查预算、饮食和出发位置');
const forbidden = () => new APIError(403, 'dining_access_denied', '你无法参与这次聚餐安排');
const changed = () => new APIError(409, 'dining_changed', '聚餐安排已变化，请刷新后重试');
const open = plan => plan.state === 'collecting' || plan.state === 'searching';
const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const coordinate = ({ latitude, longitude }) => within(latitude, -90, 90) && within(longitude, -180, 180);
const money = value => Number.isSafeInteger(value) && within(value, 1, 1_000_000);
const visibleText = (value, limit) => typeof value === 'string' && value.length <= limit && value.trim() &&
  !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) && value.isWellFormed();

function preferences(input) {
  const noLocation = input?.origin === null && input.maxDistanceKm === null;
  if (!exact(input, ['budget', 'diets', 'origin', 'maxDistanceKm']) ||
      (input.budget !== null && !money(input.budget)) ||
      !Array.isArray(input.diets) || input.diets.length > dietCodes.size ||
      input.diets.some(diet => !dietCodes.has(diet)) ||
      (!noLocation && (!within(input.maxDistanceKm, 1, 100) ||
        !exact(input.origin, ['precision', 'latitude', 'longitude']) ||
        !['area', 'precise'].includes(input.origin.precision) || !coordinate(input.origin)))) throw invalid();
  const { origin } = input;
  const coarse = n => Math.round(n * 50) / 50;
  const location = noLocation || origin.precision === 'precise' ? origin : {
    precision: 'area', latitude: coarse(origin.latitude), longitude: coarse(origin.longitude),
  };
  return { budget: input.budget, diets: [...new Set(input.diets)].sort(),
    maxDistanceKm: input.maxDistanceKm, origin: location };
}

function distanceKm(from, to) {
  const radiants = Math.PI / 180;
  const dLat = (to.latitude - from.latitude) * radiants, dLon = (to.longitude - from.longitude) * radiants;
  const angle = Math.sin(dLat / 2) ** 2 + Math.cos(from.latitude * radiants) *
    Math.cos(to.latitude * radiants) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, angle)));
}

function venueSource(value) {
  if (typeof value !== 'string' || value.length > 400) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.') ||
        /^(localhost|\d[\d.]*)$|\.(?:local|localhost|internal)$/i.test(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

function areaKey(publicArea, currency) {
  return JSON.stringify([publicArea, currency]);
}

export function loadDiningCatalog(path) {
  const entries = new Map();
  if (!path) return { validUntil: 0, entries };
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 2_000_000 || (stat.mode & 0o022) !== 0) throw new Error('Invalid trusted dining catalog');
  const input = JSON.parse(readFileSync(path, 'utf8'));
  const validUntil = typeof input?.validUntil === 'string' ? Date.parse(input.validUntil) : NaN;
  if (!exact(input, ['version', 'validUntil', 'areas']) || input.version !== 1 || !Number.isFinite(validUntil) ||
      new Date(validUntil).toISOString() !== input.validUntil || !Array.isArray(input.areas) || input.areas.length > 64)
    throw new Error('Invalid trusted dining catalog');
  for (const area of input.areas) {
    if (!exact(area, ['publicArea', 'currency', 'venues']) || !visibleText(area.publicArea, 80) ||
        area.publicArea !== area.publicArea.trim() || typeof area.currency !== 'string' || !currencyCode.test(area.currency) ||
        !Array.isArray(area.venues) || area.venues.length > 300) throw new Error('Invalid trusted dining area');
    const key = areaKey(area.publicArea, area.currency);
    if (entries.has(key)) throw new Error('Duplicate trusted dining area');
    const venues = [];
    for (const venue of area.venues) {
      if (!exact(venue, ['name', 'latitude', 'longitude', 'maxPrice', 'diets', 'source']) ||
          !visibleText(venue.name, 80) || !coordinate(venue) ||
          (venue.maxPrice !== null && !money(venue.maxPrice)) || !Array.isArray(venue.diets) ||
          venue.diets.length > dietCodes.size || venue.diets.some(diet => !dietCodes.has(diet)))
        throw new Error('Invalid trusted dining venue');
      const source = venueSource(venue.source);
      if (!source) throw new Error('A trusted dining venue requires a public source');
      venues.push({ ...venue, source });
    }
    entries.set(key, { publicArea: area.publicArea, currency: area.currency, venues });
  }
  return { validUntil, entries };
}

function rankVenues(venues, submissions) {
  const found = new Map();
  for (const venue of venues) {
    const distances = submissions.map(input => input.origin ? distanceKm(input.origin, venue) : 0);
    if (!submissions.every((input, i) => (input.budget === null || (venue.maxPrice !== null && venue.maxPrice <= input.budget)) &&
        (input.origin === null || distances[i] <= input.maxDistanceKm) && input.diets.every(diet => venue.diets.includes(diet)))) continue;
    const record = { name: venue.name.trim(), source: venue.source, worst: Math.max(...distances), total: distances.reduce((sum, d) => sum + d, 0) };
    const id = record.name.toLowerCase() + '\n' + record.source;
    if (!found.has(id)) found.set(id, record);
  }
  return [...found.values()].sort((a, b) => a.worst - b.worst || a.total - b.total).slice(0, 3);
}

export class FriendsDining {
  constructor(groups, dataDir, catalog) {
    this.groups = groups;
    this.directory = groups.directory;
    this.db = groups.db;
    this.catalog = catalog;
    this.keyFile = join(dataDir, 'friend-dining.key');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS friend_dining_plans (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES friend_groups(id),
        owner TEXT NOT NULL REFERENCES people(code), agent_id TEXT NOT NULL REFERENCES friend_group_agents(id),
        client_id TEXT NOT NULL, public_area TEXT NOT NULL, currency TEXT NOT NULL, audience TEXT NOT NULL,
        state TEXT NOT NULL, expires_at INTEGER NOT NULL, job_id TEXT UNIQUE REFERENCES friend_group_jobs(id),
        UNIQUE(group_id, client_id)
      );
      CREATE INDEX IF NOT EXISTS friend_dining_active ON friend_dining_plans(group_id, state, expires_at);
      CREATE TABLE IF NOT EXISTS friend_dining_inputs (
        plan_id TEXT NOT NULL REFERENCES friend_dining_plans(id), actor TEXT NOT NULL REFERENCES people(code),
        payload TEXT NOT NULL, PRIMARY KEY(plan_id, actor)
      );
    `);
  }

  areas() {
    if (this.catalog.validUntil <= this.directory.clock()) return [];
    return [...this.catalog.entries.values()].map(({ publicArea, currency }) => ({ publicArea, currency }));
  }

  area(publicArea, currency) {
    if (this.catalog.validUntil <= this.directory.clock()) return null;
    return this.catalog.entries.get(areaKey(publicArea, currency));
  }

  state(plan) {
    if (open(plan) && plan.expires_at <= this.directory.clock()) return 'expired';
    if (open(plan) && !this.area(plan.public_area, plan.currency)) return 'failed';
    if (plan.state === 'searching' && !this.groups.activeJob(plan.job_id)) return 'failed';
    return plan.state;
  }

  encryptionKey() {
    if (this.key) return this.key;
    try { writeFileSync(this.keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = lstatSync(this.keyFile);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size !== 32) throw new Error('Invalid dining encryption key');
    this.key = readFileSync(this.keyFile);
    return this.key;
  }

  seal(planId, actor, value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey(), iv);
    cipher.setAAD(Buffer.from(planId + ':' + actor));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  read(planId, { actor, payload }) {
    const bytes = Buffer.from(payload, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey(), bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(planId + ':' + actor));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
  }

  projection(code, plan) {
    const people = JSON.parse(plan.audience);
    if (!people.includes(code)) return null;
    const count = this.db.prepare('SELECT COUNT(*) AS n, MAX(actor=?) AS own FROM friend_dining_inputs WHERE plan_id=?').get(code, plan.id);
    const state = this.state(plan);
    return { id: plan.id, publicArea: plan.public_area, currency: plan.currency, state,
      total: people.length, received: state === 'finished' ? people.length : count.n,
      submitted: state === 'finished' || Boolean(count.own) };
  }

  group(card, code) {
    const plan = this.db.prepare('SELECT * FROM friend_dining_plans WHERE group_id=? ORDER BY rowid DESC LIMIT 1').get(card.id);
    return plan ? this.projection(code, plan) : null;
  }

  byJob(id) {
    return this.db.prepare('SELECT * FROM friend_dining_plans WHERE job_id=?').get(id);
  }

  start(code, input) {
    if (typeof input.clientId !== 'string' || !uuid.test(input.clientId) ||
        typeof input.agentId !== 'string' || !uuid.test(input.agentId) ||
        !visibleText(input.publicArea, 80) || typeof input.currency !== 'string' || !currencyCode.test(input.currency)) throw invalid();
    const area = input.publicArea.trim();
    return this.directory.transaction(() => {
      const room = this.groups.joined(code, input.groupId);
      if (room.owner !== code) throw forbidden();
      const existing = this.db.prepare('SELECT * FROM friend_dining_plans WHERE group_id=? AND client_id=?').get(room.id, input.clientId);
      if (existing) {
        if (existing.agent_id !== input.agentId || existing.public_area !== area || existing.currency !== input.currency) throw changed();
        return { dining: this.projection(code, existing) };
      }
      const previous = this.db.prepare("SELECT * FROM friend_dining_plans WHERE group_id=? AND state IN ('collecting','searching')").get(room.id);
      const stamp = this.directory.clock(), state = previous && this.state(previous);
      if (state === 'collecting' || state === 'searching') throw changed();
      if (previous) this.stop(previous, state);
      if (!this.area(area, input.currency)) throw new APIError(409, 'dining_area_unavailable', '此地区没有可核对的餐厅资料');
      const audience = this.groups.shareRecipients(room.id, code);
      const agent = this.db.prepare('SELECT * FROM friend_group_agents WHERE id=? AND group_id=? AND owner=? AND removed=0')
        .get(input.agentId, room.id, code);
      if (!audience || !agent || (agent.recipients && !this.groups.sourceAudience(room.id, code, JSON.parse(agent.recipients), code))) throw forbidden();
      const plan = { id: randomUUID(), group_id: room.id, owner: code, agent_id: agent.id,
        public_area: area, currency: input.currency, audience: JSON.stringify([code, ...audience]), state: 'collecting', expires_at: stamp + lifetime };
      this.db.prepare("INSERT INTO friend_dining_plans VALUES(?,?,?,?,?,?,?,?,'collecting',?,NULL)")
        .run(plan.id, room.id, code, agent.id, input.clientId, area, input.currency, plan.audience, plan.expires_at);
      this.groups.bump(room.id);
      return { dining: this.projection(code, plan) };
    });
  }

  ownedInput(code, input) {
    const room = this.groups.joined(code, input.groupId);
    if (typeof input.planId !== 'string' || !uuid.test(input.planId)) throw invalid();
    const plan = this.db.prepare('SELECT * FROM friend_dining_plans WHERE id=? AND group_id=?').get(input.planId, room.id);
    if (!plan || !JSON.parse(plan.audience).includes(code)) throw forbidden();
    const state = this.state(plan);
    if (state !== 'collecting' && state !== 'searching') throw changed();
    return plan;
  }

  submit(code, input) {
    const value = preferences(input.input);
    return this.directory.transaction(() => {
      const plan = this.ownedInput(code, input);
      const previous = this.db.prepare('SELECT actor,payload FROM friend_dining_inputs WHERE plan_id=? AND actor=?').get(plan.id, code);
      if (previous && JSON.stringify(value) === JSON.stringify(this.read(plan.id, previous))) return { dining: this.projection(code, plan) };
      if (plan.state !== 'collecting') throw changed();
      this.db.prepare('INSERT INTO friend_dining_inputs VALUES(?,?,?) ON CONFLICT(plan_id,actor) DO UPDATE SET payload=excluded.payload')
        .run(plan.id, code, this.seal(plan.id, code, value));
      let projection = this.projection(code, plan);
      if (projection.received === projection.total) {
        this.enqueue(plan);
        projection = this.projection(code, plan);
      }
      this.groups.bump(plan.group_id);
      return { dining: projection };
    });
  }

  enqueue(plan) {
    const stamp = this.directory.clock(), messageId = randomUUID(), jobId = randomUUID();
    this.db.prepare('INSERT INTO friend_group_messages(id,group_id,sender,text,target_agent_id,created_at) VALUES(?,?,?,?,?,?)')
      .run(messageId, plan.group_id, plan.owner, '开始查找聚餐地点的公开资料。', plan.agent_id, stamp);
    this.db.prepare("INSERT INTO friend_group_jobs(id,group_id,agent_id,trigger_id,owner,state,created_at) VALUES(?,?,?,?,?,'queued',?)")
      .run(jobId, plan.group_id, plan.agent_id, messageId, plan.owner, stamp);
    this.db.prepare("UPDATE friend_dining_plans SET state='searching',job_id=? WHERE id=?").run(jobId, plan.id);
    plan.state = 'searching';
    plan.job_id = jobId;
  }

  request(plan) {
    if (plan.state !== 'searching' || plan.expires_at <= this.directory.clock()) throw changed();
    return { publicArea: plan.public_area, currency: plan.currency };
  }

  finish(plan, failed) {
    if (plan.state !== 'searching' || plan.expires_at <= this.directory.clock()) throw changed();
    const area = this.area(plan.public_area, plan.currency);
    if (failed || !area) {
      this.stop(plan, 'failed');
      return { text: '这次未能取回可核对的餐厅资料。', failed: true };
    }
    const rows = this.db.prepare('SELECT actor,payload FROM friend_dining_inputs WHERE plan_id=?').all(plan.id);
    if (rows.length !== JSON.parse(plan.audience).length) throw changed();
    const matches = rankVenues(area.venues, rows.map(row => this.read(plan.id, row)));
    this.db.prepare("UPDATE friend_dining_plans SET state='finished' WHERE id=?").run(plan.id);
    this.db.prepare('DELETE FROM friend_dining_inputs WHERE plan_id=?').run(plan.id);
    if (!matches.length) return { text: '现有公开资料里，暂时找不到能确认符合所有条件的餐厅。' };
    const venues = matches.map(({ name, source }) => '- ' + name.replace(/[\\\x60*_{}[\]()<>#!|]/g, '\\$&') + ' · ' + source);
    return { text: ['根据附上的公开资料，以下餐厅符合大家提交的条件。', ...venues].join('\n') };
  }

  withdraw(code, input) {
    return this.directory.transaction(() => {
      const plan = this.ownedInput(code, input);
      const result = this.stop(plan, 'cancelled');
      this.groups.bump(plan.group_id);
      return { dining: this.projection(code, result) };
    });
  }

  stop(plan, state) {
    this.db.prepare('UPDATE friend_dining_plans SET state=? WHERE id=?').run(state, plan.id);
    this.db.prepare('DELETE FROM friend_dining_inputs WHERE plan_id=?').run(plan.id);
    this.db.prepare("UPDATE friend_group_jobs SET state='failed' WHERE id=? AND state IN ('queued','running')").run(plan.job_id);
    return { ...plan, state };
  }

  invalidate(groupId, agentId = null) {
    const plans = this.db.prepare(`SELECT * FROM friend_dining_plans WHERE group_id=? AND state IN ('collecting','searching')
      AND (? IS NULL OR agent_id=?)`).all(groupId, agentId, agentId);
    for (const plan of plans) this.stop(plan, 'cancelled');
  }

  expire() {
    this.directory.transaction(() => {
      const plans = this.db.prepare("SELECT * FROM friend_dining_plans WHERE state IN ('collecting','searching')").all();
      for (const plan of plans) {
        const state = this.state(plan);
        if (state !== 'expired' && state !== 'failed') continue;
        this.stop(plan, state);
        this.groups.bump(plan.group_id);
      }
    });
  }
}
