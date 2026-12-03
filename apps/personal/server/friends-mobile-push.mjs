import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:http2';
import { APIError, digest } from './store.mjs';

const day = 86_400_000;
const tokenPattern = /^(?:[a-f0-9]{2}){16,128}$/;
const idPattern = /^[A-Za-z0-9_/-]{1,150}$/;
const pushVersion = '1';
const retryDelays = [1000, 5000, 30_000, 120_000];
const serverErrorRetryFloor = 15 * 60_000;
const retryable = status => status == null || status === 429 || status >= 500;
const invalid = () => new APIError(400, 'mobile_push_invalid', '通知参数无效');
const retiredActivityTokenReasons = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered', 'ExpiredToken']);
const maxApplePushErrorBytes = 1024;
const deliveryTables = ['mobile_push_delivery', 'mobile_push_group_delivery'];
const queuedDeliveries = deliveryTables.map((table, index) => `SELECT ${index} AS queue, * FROM ${table}`).join(' UNION ALL ');

export class FriendsMobilePush {
  constructor(directory, send, origin) {
    const db = directory.db;
    this.db = db;
    this.directory = directory;
    this.clock = directory.clock;
    this.send = send;
    this.origin = origin;
    this.closed = false;
    db.exec(`
      CREATE TABLE IF NOT EXISTS mobile_push_devices (
        session_hash TEXT NOT NULL REFERENCES friend_login_sessions(token_hash) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        PRIMARY KEY(session_hash)
      );
      CREATE TABLE IF NOT EXISTS mobile_push_group_devices (
        session_hash TEXT PRIMARY KEY REFERENCES mobile_push_devices(session_hash) ON DELETE CASCADE,
        token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mobile_push_events (
        receipt TEXT PRIMARY KEY, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mobile_push_message_events (
        receipt TEXT PRIMARY KEY REFERENCES mobile_push_events(receipt) ON DELETE CASCADE,
        message_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mobile_push_event_expiry ON mobile_push_events(created_at);
      ${deliveryTables.map(table => `
        CREATE TABLE IF NOT EXISTS ${table} (
          receipt TEXT NOT NULL REFERENCES mobile_push_events(receipt) ON DELETE CASCADE,
          session_hash TEXT NOT NULL REFERENCES friend_login_sessions(token_hash) ON DELETE CASCADE,
          token TEXT NOT NULL, payload TEXT NOT NULL, next_at INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(receipt, token)
        );
        CREATE INDEX IF NOT EXISTS ${table}_due ON ${table}(next_at);
      `).join('')}
    `);
  }

  get enabled() { return typeof this.send === 'function'; }

  register(sessionToken, token, groupMessages) {
    if (!this.enabled) throw new APIError(503, 'mobile_push_unconfigured', '这个服务尚未开启 iPhone 通知');
    if (typeof token !== 'string' || !tokenPattern.test(token) || (groupMessages !== undefined && groupMessages !== 1)) throw invalid();
    const sessionHash = digest(sessionToken);
    this.db.prepare('DELETE FROM mobile_push_devices WHERE token=? AND session_hash<>?').run(token, sessionHash);
    this.db.prepare(`
      INSERT INTO mobile_push_devices(session_hash,token) VALUES (?,?)
      ON CONFLICT(session_hash) DO UPDATE SET token=excluded.token
    `).run(sessionHash, token);
    if (groupMessages === 1) {
      this.db.prepare(`
        INSERT INTO mobile_push_group_devices VALUES (?,?)
        ON CONFLICT(session_hash) DO UPDATE SET token=excluded.token
      `).run(sessionHash, token);
    } else {
      this.db.prepare('DELETE FROM mobile_push_group_devices WHERE session_hash=?').run(sessionHash);
    }
    return { ok: true };
  }

  remove(sessionToken) {
    this.db.prepare('DELETE FROM mobile_push_devices WHERE session_hash=?').run(digest(sessionToken));
    return { ok: true };
  }

  sourceNotice({ code: owner, device }, { sourceId, noticeId, kind }) {
    if (!idPattern.test(sourceId || '') || !idPattern.test(noticeId || '') || kind !== 'approval') throw invalid();
    const source = this.db.prepare('SELECT publisher_device FROM mobile_sources WHERE owner=? AND source_id=?').get(owner, sourceId);
    if (!source || source.publisher_device && source.publisher_device !== device) throw invalid();
    this.enqueue(owner, { kind, sourceId, noticeId, eventId: `${sourceId}/${noticeId}` });
    return { ok: true };
  }

  conversationMuted(owner, kind, noticeId) {
    if (kind !== 'friend' && kind !== 'group') return false;
    const scope = kind === 'friend' ? 'direct' : 'group';
    return Boolean(this.db.prepare('SELECT muted FROM friend_conversation_preferences WHERE owner=? AND key=?')
      .get(owner, `${scope}/${noticeId}`)?.muted);
  }

  discardConversation(owner, scope, id) {
    const group = scope === 'group';
    const table = deliveryTables[Number(group)];
    this.db.prepare(`DELETE FROM ${table} WHERE session_hash IN (SELECT token_hash FROM friend_login_sessions WHERE code=?)
      AND json_extract(payload, '$.kind')=? AND json_extract(payload, '$.noticeId')=?`)
      .run(owner, group ? 'group' : 'friend', id);
  }

  // The caller commits this outbox entry with the change it describes, then kicks delivery.
  enqueue(owner, { kind, noticeId, sourceId, eventId }) {
    if (!this.enabled || this.closed || this.conversationMuted(owner, kind, noticeId)) return;
    const now = this.clock();
    const group = kind === 'group';
    const devices = this.db.prepare(`
      SELECT d.token,d.session_hash FROM mobile_push_devices d JOIN friend_login_sessions s ON s.token_hash=d.session_hash
      LEFT JOIN mobile_push_group_devices g ON g.session_hash=d.session_hash AND g.token=d.token
      WHERE s.code=? AND s.expires_at>? AND (?=0 OR g.session_hash IS NOT NULL)
    `).all(owner, now, Number(group));
    if (!devices.length) return;
    this.db.prepare('DELETE FROM mobile_push_events WHERE created_at<?').run(now - 7 * day);
    const receipt = digest(JSON.stringify([pushVersion, owner, kind, eventId]));
    if (!this.db.prepare('INSERT OR IGNORE INTO mobile_push_events VALUES (?,?)').run(receipt, now).changes) return;
    const approval = kind === 'approval';
    if (!approval) {
      this.db.prepare('INSERT INTO mobile_push_message_events(receipt,message_id) VALUES (?,?)').run(receipt, eventId);
    }
    const body = approval ? '有一条请求待处理' : group ? '收到一条好友群消息' : '收到一条好友消息';
    const threadId = approval ? 'approvals' : group ? `group-${noticeId}` : 'friend-messages';
    const payload = {
      aps: { alert: { title: 'AgentRoom', body }, sound: 'default', 'thread-id': threadId },
      kind, noticeId, ...(sourceId && { sourceId }), recipientCode: owner, recipientService: digest(this.origin()),
    };
    const table = deliveryTables[Number(group)];
    const insert = this.db.prepare(`INSERT INTO ${table} (receipt,session_hash,token,payload,next_at) VALUES (?,?,?,?,?)`);
    const encoded = JSON.stringify(payload);
    for (const { token, session_hash: sessionHash } of devices) insert.run(receipt, sessionHash, token, encoded, now);
  }

  kick() {
    if (this.closed || !this.enabled || this.draining) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.draining = true;
    void this.drain().catch(() => {}).finally(() => {
      this.draining = false;
      if (this.closed) return;
      const next = this.db.prepare(`SELECT min(at) AS at FROM (${
        deliveryTables.map(table => `SELECT min(next_at) AS at FROM ${table}`).join(' UNION ALL ')
      })`).get().at;
      if (next == null) return;
      const delay = Math.min(Math.max(10, next - this.clock()), 60_000);
      this.timer = setTimeout(() => this.kick(), delay);
      this.timer.unref();
    });
  }

  async drain() {
    const clock = this.clock();
    const due = this.db.prepare(`
      SELECT delivery.*, message.message_id FROM (${queuedDeliveries}) delivery
      LEFT JOIN mobile_push_message_events message ON message.receipt=delivery.receipt
      WHERE delivery.next_at<=? ORDER BY delivery.next_at LIMIT 20
    `).all(clock);
    const remove = deliveryTables.map(table => this.db.prepare(`DELETE FROM ${table} WHERE receipt=? AND token=?`));
    const pending = deliveryTables.map(table => this.db.prepare(`SELECT 1 FROM ${table} WHERE receipt=? AND token=?`));
    const seal = deliveryTables.map(table => this.db.prepare(`UPDATE ${table} SET payload=? WHERE receipt=? AND token=?`));
    const retryDelivery = deliveryTables.map(table => this.db.prepare(
      `UPDATE ${table} SET next_at=?,attempt=attempt+1 WHERE receipt=? AND token=?`));
    const registration = this.db.prepare(`
      SELECT s.code,g.session_hash IS NOT NULL AS group_messages
      FROM mobile_push_devices d JOIN friend_login_sessions s ON s.token_hash=d.session_hash
      LEFT JOIN mobile_push_group_devices g ON g.session_hash=d.session_hash AND g.token=d.token
      WHERE d.session_hash=? AND d.token=? AND s.expires_at>?
    `);
    const publishedSource = this.db.prepare('SELECT 1 FROM mobile_sources WHERE owner=? AND source_id=?');
    for (const row of due) {
      if (this.closed) return;
      if (!pending[row.queue].get(row.receipt, row.token)) continue;
      const device = registration.get(row.session_hash, row.token, this.clock());
      if (!device) {
        remove[row.queue].run(row.receipt, row.token);
        continue;
      }
      const payload = JSON.parse(row.payload);
      const group = payload.kind === 'group';
      if ((payload.recipientCode !== undefined && payload.recipientCode !== device.code) ||
          this.conversationMuted(device.code, payload.kind, payload.noticeId) ||
          (group && !device.group_messages) ||
          (payload.kind === 'approval' && !publishedSource.get(device.code, payload.sourceId)) ||
          ((group || payload.kind === 'friend') && !this.canReceiveMessage(device.code, group ? 'group' : 'direct', payload.noticeId, row.message_id))) {
        remove[row.queue].run(row.receipt, row.token);
        continue;
      }
      if (!payload.recipientService || !payload.recipientCode) {
        payload.recipientCode = device.code;
        payload.recipientService = digest(this.origin());
        seal[row.queue].run(JSON.stringify(payload), row.receipt, row.token);
      }
      let status;
      const collapseId = digest(JSON.stringify([row.receipt, row.token]));
      try { status = await this.send(row.token, payload, collapseId); } catch { /* Keep the durable job for retry. */ }
      if (this.closed) return;
      const retry = retryable(status) && retryDelays[row.attempt];
      if (retry) {
        const delay = status >= 500 && status < 600 ? Math.max(retry, serverErrorRetryFloor) : retry;
        retryDelivery[row.queue].run(this.clock() + delay, row.receipt, row.token);
        continue;
      }
      if (status === 410) this.db.prepare('DELETE FROM mobile_push_devices WHERE token=? AND session_hash=?').run(row.token, row.session_hash);
      remove[row.queue].run(row.receipt, row.token);
    }
  }

  canReceiveMessage(recipient, scope, conversation, messageId) {
    try {
      const findVisible = this.directory.visibleConversationMessages(recipient, scope, conversation);
      // Upgraded queues can still carry an alert without a stored message identity.
      if (messageId === null) return true;
      const message = findVisible(messageId);
      if (!message) return false;
      const read = this.directory.conversationReadMessage(recipient, scope, conversation, findVisible);
      return !read || message.seq > read.seq;
    } catch (error) {
      if (error instanceof APIError && [400, 403, 404].includes(error.status)) return false;
      throw error;
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}

function applePushTransport(env, { openSession = connect, clock = Date.now } = {}) {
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
  const send = (token, payload, headers, readActivityError = false) => {
    const now = Math.floor(clock() / 1000);
    if (!cached || now - cached.issued >= 45 * 60) {
      const claims = Buffer.from(JSON.stringify({ iss: issuer, iat: now })).toString('base64url');
      const body = `${header}.${claims}`;
      const signature = sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      cached = { issued: now, token: `${body}.${signature}` };
    }
    return new Promise((resolve, reject) => {
      const session = openSession(endpoint);
      session.once('error', reject);
      session.setTimeout(5000, () => { session.destroy(); reject(new Error('APNs request timed out')); });
      const request = session.request({
        ':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${cached.token}`,
        ...headers,
      });
      let status, bytes = 0;
      const chunks = [];
      request.once('response', headers => {
        status = headers[':status'];
        if (!readActivityError) resolve(status);
        else if (status < 400) resolve({ status });
      });
      if (readActivityError) {
        request.on('data', chunk => {
          if (status < 400 || bytes > maxApplePushErrorBytes) return;
          bytes += chunk.length;
          if (bytes <= maxApplePushErrorBytes) chunks.push(chunk);
          else chunks.length = 0;
        });
        request.once('end', () => {
          let reason;
          if (chunks.length) {
            try { reason = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.reason; } catch { /* Status is sufficient. */ }
          }
          resolve({ status, ...(retiredActivityTokenReasons.has(reason) && { reason }) });
        });
      }
      request.once('error', reject);
      request.once('close', () => {
        session.close();
        if (status === undefined || readActivityError) reject(new Error('APNs request closed before the response completed'));
      });
      request.resume();
      request.end(JSON.stringify(payload));
    });
  };
  return { environment, topic, send };
}

export function mobilePushFromEnv(env, options) {
  const transport = applePushTransport(env, options);
  const requiredEnvironment = env.AGENTROOM_APNS_REQUIRED_ENV;
  if (requiredEnvironment && transport?.environment !== requiredEnvironment) {
    throw new Error('AgentRoom APNs configuration is missing or does not match AGENTROOM_APNS_REQUIRED_ENV');
  }
  if (!transport) return;
  const clock = options?.clock ?? Date.now;
  return (token, payload, collapseId) => transport.send(token, payload, {
    'apns-topic': transport.topic, 'apns-push-type': 'alert', 'apns-expiration': String(Math.floor(clock() / 1000) + 3600),
    ...(typeof collapseId === 'string' && /^[a-f0-9]{64}$/.test(collapseId) && { 'apns-collapse-id': collapseId }),
  });
}

const runActivityPhases = new Set(['queued', 'running', 'waiting_for_input', 'verifying', 'stopping',
  'completed', 'failed', 'blocked', 'cancelled', 'unknown']);

export function liveActivityPushFromEnv(env, options) {
  if (env.AGENTROOM_APNS_LIVE_ACTIVITIES !== '1') return;
  const transport = applePushTransport(env, options);
  if (!transport) throw new Error('Live Activities require AgentRoom APNs configuration');
  return {
    environment: transport.environment,
    send({ token, phase, event, timestamp, staleDate }) {
      if (typeof token !== 'string' || !tokenPattern.test(token) || !runActivityPhases.has(phase) ||
          (event !== 'update' && event !== 'end') || !Number.isSafeInteger(timestamp) || timestamp <= 0 ||
          (event === 'update' && (!Number.isSafeInteger(staleDate) || staleDate <= timestamp))) throw invalid();
      const final = event === 'end';
      return transport.send(token, {
        aps: {
          timestamp, event, 'content-state': { phase },
          ...(final ? { 'dismissal-date': timestamp - 1 } : { 'stale-date': staleDate }),
        },
      }, {
        'apns-topic': `${transport.topic}.push-type.liveactivity`, 'apns-push-type': 'liveactivity',
        'apns-expiration': '0', 'apns-priority': final ? '10' : '5',
      }, true);
    },
  };
}
