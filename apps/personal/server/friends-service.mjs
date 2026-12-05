import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { dirname, extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APIError, digest } from './store.mjs';
import { readContactLabelName } from './contact-label-name.mjs';
import { FriendGroups, friendGroupActions } from './friends-groups.mjs';
import { committedReceipt, messageContent, messageInput, wantsSendReceipt } from './friends-message-content.mjs';
import { FriendMessageMedia, friendMediaActions } from './friends-message-media.mjs';
import { diningActions, loadDiningCatalog } from './friends-dining.mjs';
import { FriendsAccounts, friendsMailFromEnv, sessionSeconds } from './friends-account.mjs';
import { readFriendsLoginDevice } from './friends-login-device.mjs';
import { FriendsMobileSources } from './friends-mobile-sources.mjs';
import { OwnedWorkspaceRelay, ownedWorkspaceRelayActions } from './owned-workspace-relay.mjs';
import { FriendsMobilePush, liveActivityPushFromEnv, mobilePushFromEnv } from './friends-mobile-push.mjs';
import { FriendsLiveActivities, liveActivityPath } from './friends-live-activities.mjs';
import { configureFriendsProviders, FriendsProviderLogin, friendsProvidersFromEnv, providerStartPath, providerCallbackPath,
  providerCallbackParams, writeProviderReturn } from './friends-provider.mjs';
import { FriendsManagedMatrix, isManagedDeviceId, managedMatrixFromEnv, managedMatrixPath, readManagedMatrixConfig, revokeManagedMatrixDevice } from './friends-managed-matrix.mjs';
import { FriendsManagedWebReservations } from './friends-managed-web-reservations.mjs';
import { AgentCardSharing, agentCardActions, browserBoundAgentCardActions, publicAgentCardActions } from './agent-card-sharing.mjs';
import { nativeAgentCardPortrait, nativeContactPhoto, nativePortraitBytes } from './native-agent-card-portrait.mjs';

import { PairedRunnerService } from './paired-runner-service.mjs';

const API = '/api/friends';
const matrixWebAdmission = '/api/friends/matrix-web/authorize';
const matrixWebManagedEligibilityPath = '/api/friends/matrix-web/managed-eligibility';
const matrixWebManagedReservationPath = '/api/friends/matrix-web/managed-reservation';
const matrixWebBindingHeader = 'X-AgentRoom-Matrix-Session';
const matrixWebRecentSignIn = 5 * 60_000;
const matrixWebAttemptId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function matrixWebRecentlySignedIn(session, now) {
  const age = now - session.createdAt;
  return Number.isSafeInteger(session.createdAt) && age >= 0 && age < matrixWebRecentSignIn;
}
export const directImagePath = '/api/friends/direct-image';
const directImageLimit = 512 * 1024;
export const directImageBodyLimit = Math.ceil(directImageLimit / 3) * 4 + 32 * 1024;
const directImageAccountLimit = 64 * 1024 * 1024;
const directImageServiceLimit = 1024 * 1024 * 1024;
const directImageFields = {
  'send-direct-image': ['action', 'actorCode', 'code', 'clientId', 'caption', 'replyTo', 'base64', 'receiptVersion'],
  'read-direct-image': ['action', 'actorCode', 'code', 'messageId'],
};
const webAgentPath = '/api/web-agents';
const runnerAPI = '/api/agent-runner';
// Keep the original routes for callers that already saved them. Extensionless
// current URLs keep either member of the archive/checksum pair out of CDN file caching.
const runnerDownloads = new Map([
  ['/downloads/pile-in-runner', { archiveName: 'pile-in-runner.tar.gz', checksum: false }],
  ['/downloads/pile-in-runner-checksum', { archiveName: 'pile-in-runner.tar.gz', checksum: true }],
  ['/downloads/agentroom-runner.tar.gz', { archiveName: 'agentroom-runner.tar.gz', checksum: false }],
  ['/downloads/agentroom-runner.sha256', { archiveName: 'agentroom-runner.tar.gz', checksum: true }],
]);
const DAY = 86_400_000;
const profilePresenceTTL = 45_000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const clientPattern = /^[A-Za-z0-9_-]{22,80}$/;
const messagePattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const draftEditIdentifier = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const reactionEmoji = new Set(['👍', '❤️', '😂', '🎉', '🤔', '👀', '✅']);
const reactionTables = { direct: 'friend_message_reactions', group: 'friend_group_message_reactions' };
const cookieName = 'agentroom_friends';
const accountCookieName = 'agentroom_account';
const directContacts = `WITH contacts(peer) AS (
  SELECT CASE WHEN low=:reader THEN high ELSE low END FROM relationships
    WHERE state='accepted' AND (low=:reader OR high=:reader)
  UNION
  SELECT following.followed FROM friend_follows following
    JOIN friend_follows reverse ON reverse.follower=following.followed AND reverse.followed=following.follower
    WHERE following.follower=:reader
)`;
const actionFields = {
  register: ['name', 'clientId'], lookup: ['code'], request: ['code', 'version', 'actorCode'],
  respond: ['code', 'version', 'decision', 'actorCode'], invite: ['clientId', 'actorCode'], revoke: ['inviteId'],
  preview: ['token'], join: ['token', 'version', 'actorCode'], messages: ['code', 'actorCode', 'includeOutgoingReceipts'], send: ['code', 'text', 'content', 'clientId', 'actorCode', 'replyTo', 'receiptVersion'],
  react: ['code', 'actorCode', 'messageId', 'emoji', 'clientId'],
  'read-position': ['actorCode', 'code', 'groupId', 'messageId'],
  'conversation-read': ['actorCode', 'key', 'operation', 'version', 'messageId', 'sequence'],
  'conversation-preferences-set': ['actorCode', 'key', 'version', 'field', 'value'],
  'conversation-draft': ['actorCode', 'key'],
  'conversation-draft-set': ['actorCode', 'key', 'version', 'text', 'editId'],
  'conversation-draft-clear': ['actorCode', 'key', 'version', 'editId'],
  'message-history': ['actorCode', 'code', 'groupId', 'beforeMessageId', 'includeOutgoingReceipts'],
  'mobile-history-tail': ['actorCode', 'code', 'groupId', 'afterMessageId'],
  watch: ['revision'],
  follow: ['code', 'actorCode', 'following'],
  'profile-view': ['code', 'actorCode'],
  'profile-update': ['actorCode', 'name', 'bio', 'presence', 'agents'],
  'profile-agents': ['code'], 'profile-agent-visibility': ['agentId', 'name', 'visible'],
  'auth-start': ['email', 'providerReceipt', 'providerVerifier'], 'auth-verify': ['challengeId', 'code', 'name', 'useExisting', 'providerReceipt', 'providerVerifier'], 'auth-logout': ['actorCode'],
  'auth-provider-start': ['provider', 'client', 'verifierHash'], 'auth-provider-finish': ['receipt', 'verifier', 'name', 'useExisting'],
  'auth-sessions': ['actorCode', 'expectedCurrentSessionId'], 'auth-revoke-session': ['actorCode', 'sessionId', 'expectedCurrentSessionId'],
  'lookup-email': ['email', 'actorCode'], 'set-email-discovery': ['enabled', 'actorCode'],
  'contact-preferences-set': ['actorCode', 'code', 'version', 'alias', 'note', 'labels', 'labelsSet', 'favorite', 'hidden'],
  'mobile-proof': ['sourceOrigin'], 'mobile-proof-check': ['sourceOrigin', 'sourceId'],
  'mobile-source-discover': ['actorCode', 'sourceId', 'sourceName', 'agents', 'matrix'],
  'mobile-source-publish': ['sourceId', 'sourceOrigin', 'sourceName', 'agents'],
  'mobile-source-thread-index': ['actorCode', 'sourceId', 'generation', 'previous', 'batch', 'threads', 'complete'],
  'mobile-source-photo-publish': ['sourceId', 'agentId', 'revision', 'portraitPng', 'actorCode'],
  'mobile-source-portrait': ['sourceId', 'agentId', 'actorCode'],
  'mobile-source-list': ['knownSourceIds', 'includeDiscovered'], 'mobile-source-remove': ['sourceId'], 'mobile-inbox': ['revision'],
  'owned-agent-sources': ['actorCode'],
  'owned-agent-thread-index': ['actorCode', 'before'],
  'owned-agent-source-remove': ['actorCode', 'sourceId'],
  'mobile-push-register': ['token', 'groupMessages'], 'mobile-push-unregister': [],
  'mobile-push-event': ['sourceId', 'noticeId', 'kind'],
  ...friendGroupActions,
  ...friendMediaActions,
  ...diningActions,
  ...agentCardActions,
  ...ownedWorkspaceRelayActions,
};
const failure = (status, code, message) => new APIError(status, code, message);
const invalid = () => failure(400, 'invalid_input', '请检查填写的内容');
const unavailable = () => failure(404, 'invite_unavailable', '邀请已失效，请向对方索取新链接');
const missing = () => failure(404, 'friend_not_found', '没有找到该好友码');
const forbidden = () => failure(403, 'friend_access_denied', '你无法进行这项操作');
const mustLogin = () => failure(401, 'friend_login_required', '请先登录 Pile In 账号');
const conflict = () => failure(409, 'friend_state_changed', '状态已变化，请刷新后重试');
const loginChanged = () => failure(409, 'friend_login_changed', '登录状态已改变，请刷新后重试');
const imageTooLarge = () => failure(413, 'friend_image_too_large', '图片最大支持 512 KiB');
const imageUnavailable = () => failure(404, 'friend_image_unavailable', '无法打开这张图片');
const secureHeaders = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};
const staticHeaders = {
  ...secureHeaders,
  'Content-Security-Policy': secureHeaders['Content-Security-Policy'].replace(
    "img-src 'self' data:;", "img-src 'self' data: blob:; media-src blob:;",
  ),
};
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

export function friendsOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('好友服务需要 HTTPS');
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('好友服务地址只接受源站地址');
  return url.origin;
}

export function readFriendAction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.action !== 'string' || !Object.hasOwn(actionFields, value.action)) throw invalid();
  if (Object.keys(value).some(field => field !== 'action' && !actionFields[value.action].includes(field))) throw invalid();
  return value;
}

function validString(value, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw invalid();
  return value.trim();
}
function profileText(value, limit) {
  if (typeof value !== 'string' || value.length > limit) throw invalid();
  return value.trim();
}
function preferenceText(value, limit) {
  const text = profileText(value, limit);
  if (!text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw invalid();
  return text.normalize('NFC');
}
function projectContactPreference(row) {
  return { code: row.peer, alias: row.alias, note: row.note, labels: JSON.parse(row.labels),
    favorite: Boolean(row.favorite), hidden: Boolean(row.hidden), version: row.version };
}
function peerCode(value) {
  const code = validString(value, 40).toUpperCase().replaceAll('-', '');
  if (!/^AR[0-9A-F]{12}$/.test(code)) throw invalid();
  return `AR-${code.slice(2, 6)}-${code.slice(6, 10)}-${code.slice(10)}`;
}
function receiptKey(value) {
  if (typeof value !== 'string' || !clientPattern.test(value)) throw invalid();
  return value;
}
function safeToken(value) {
  if (typeof value !== 'string' || !tokenPattern.test(value)) throw unavailable();
  return value;
}

function readAccountToken(request, cookieName) {
  const authorization = request.headers.authorization;
  if (authorization) {
    const token = authorization.startsWith('Bearer ') && authorization.slice(7);
    if (!token || !tokenPattern.test(token)) throw forbidden();
    return { token, browser: false };
  }
  const entry = request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(`${cookieName}=`));
  const token = entry?.slice(cookieName.length + 1);
  return { token: tokenPattern.test(token || '') ? token : null, browser: true };
}

async function readJSON(request, limit = 80_000, keepStreamOnLimit = false) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw invalid();
  const bytes = [];
  let size = 0;
  const stream = keepStreamOnLimit ? request.iterator({ destroyOnReturn: false }) : request;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw failure(413, 'body_too_large', '请求内容过长');
    bytes.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(bytes).toString('utf8')); } catch { throw invalid(); }
  return value;
}

export function directImageInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.action !== 'string' ||
      !Object.hasOwn(directImageFields, input.action) ||
      Object.keys(input).some(field => !directImageFields[input.action].includes(field))) throw invalid();
  return input;
}

function directImageBytes(base64) {
  if (typeof base64 !== 'string') throw invalid();
  if (base64.length > Math.ceil(directImageLimit / 3) * 4) throw imageTooLarge();
  const data = Buffer.from(base64, 'base64');
  if (data.byteLength > directImageLimit) throw imageTooLarge();
  if (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff || data.toString('base64') !== base64) throw invalid();
  return data;
}

function directImageDescriptor(row) {
  return { contentType: 'image/jpeg', width: row.width, height: row.height, bytes: row.byte_size };
}

class FriendDirectory {
  constructor(dataDir, clock, diningCatalog) {
    mkdirSync(dataDir, { mode: 0o700, recursive: true });
    chmodSync(dataDir, 0o700);
    const path = join(dataDir, 'friends.sqlite');
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.clock = clock;
    this.listeners = new Map();
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people (
        code TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS friend_revisions (
        code TEXT PRIMARY KEY REFERENCES people(code), version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS relationships (
        low TEXT NOT NULL REFERENCES people(code), high TEXT NOT NULL REFERENCES people(code),
        sender TEXT NOT NULL, recipient TEXT NOT NULL, state TEXT NOT NULL, source TEXT NOT NULL,
        version INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(low, high)
      );
      CREATE INDEX IF NOT EXISTS relationship_high ON relationships(high, low);
      CREATE TABLE IF NOT EXISTS friend_contact_preferences (
        owner TEXT NOT NULL REFERENCES people(code), peer TEXT NOT NULL REFERENCES people(code),
        alias TEXT NOT NULL, note TEXT NOT NULL, labels TEXT NOT NULL, labels_set INTEGER NOT NULL DEFAULT 0,
        favorite INTEGER NOT NULL, hidden INTEGER NOT NULL, version INTEGER NOT NULL,
        PRIMARY KEY(owner,peer), CHECK(owner<>peer)
      );
      CREATE TABLE IF NOT EXISTS friend_follows (
        follower TEXT NOT NULL REFERENCES people(code), followed TEXT NOT NULL REFERENCES people(code),
        PRIMARY KEY(follower, followed), CHECK(follower<>followed)
      );
      CREATE INDEX IF NOT EXISTS friend_follows_followed ON friend_follows(followed, follower);
      CREATE TABLE IF NOT EXISTS social_profiles (
        owner TEXT PRIMARY KEY REFERENCES people(code), bio TEXT NOT NULL, presence TEXT NOT NULL,
        seen_at INTEGER NOT NULL, agents TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS profile_agent_cards (
        owner TEXT NOT NULL REFERENCES people(code), agent_id TEXT NOT NULL, name TEXT NOT NULL,
        PRIMARY KEY(owner, agent_id)
      );
      CREATE TABLE IF NOT EXISTS invites (
        owner TEXT PRIMARY KEY REFERENCES people(code), token_hash TEXT NOT NULL UNIQUE,
        client_id TEXT NOT NULL, expires_at INTEGER NOT NULL, claims INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS invite_receipts (
        owner TEXT NOT NULL REFERENCES people(code), client_id TEXT NOT NULL, PRIMARY KEY(owner, client_id)
      );
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, low TEXT NOT NULL, high TEXT NOT NULL,
        sender TEXT NOT NULL, client_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL,
        reply_to TEXT REFERENCES messages(id) ON DELETE SET NULL,
        UNIQUE(sender, client_id), FOREIGN KEY(low, high) REFERENCES relationships(low, high)
      );
      CREATE INDEX IF NOT EXISTS messages_pair ON messages(low, high, seq DESC);
      CREATE INDEX IF NOT EXISTS messages_pair_sender ON messages(low, high, sender, seq DESC);
      CREATE TABLE IF NOT EXISTS friend_direct_images (
        message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        sender TEXT NOT NULL REFERENCES people(code), input_hash TEXT NOT NULL,
        width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 1600),
        height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 1600),
        byte_size INTEGER NOT NULL CHECK(byte_size BETWEEN 1 AND ${directImageLimit} AND byte_size=length(data)),
        data BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS friend_direct_image_usage (
        owner TEXT PRIMARY KEY NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>=0)
      );
      CREATE TRIGGER IF NOT EXISTS friend_direct_image_charge AFTER INSERT ON friend_direct_images BEGIN
        INSERT INTO friend_direct_image_usage VALUES (NEW.sender, NEW.byte_size), ('', NEW.byte_size)
          ON CONFLICT(owner) DO UPDATE SET bytes=bytes+excluded.bytes;
      END;
      CREATE TRIGGER IF NOT EXISTS friend_direct_image_credit AFTER DELETE ON friend_direct_images BEGIN
        UPDATE friend_direct_image_usage SET bytes=bytes-OLD.byte_size WHERE owner IN ('', OLD.sender);
        DELETE FROM friend_direct_image_usage WHERE owner IN ('', OLD.sender) AND bytes=0;
      END;
      CREATE TABLE IF NOT EXISTS friend_read_positions (
        reader TEXT NOT NULL REFERENCES people(code),
        scope TEXT NOT NULL CHECK(scope IN ('direct','group')), conversation TEXT NOT NULL,
        message_id TEXT NOT NULL, PRIMARY KEY(reader, scope, conversation)
      );
      CREATE TABLE IF NOT EXISTS friend_conversation_reads (
        owner TEXT NOT NULL REFERENCES people(code) ON DELETE CASCADE,
        key TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0,
        manual_unread INTEGER NOT NULL CHECK(manual_unread IN (0,1)),
        sequence INTEGER,
        PRIMARY KEY(owner,key)
      );
      CREATE TABLE IF NOT EXISTS friend_conversation_preferences (
        owner TEXT NOT NULL REFERENCES people(code) ON DELETE CASCADE,
        key TEXT NOT NULL, version INTEGER NOT NULL,
        pinned INTEGER NOT NULL CHECK(pinned IN (0,1)),
        archived INTEGER NOT NULL CHECK(archived IN (0,1)),
        muted INTEGER NOT NULL DEFAULT 0 CHECK(muted IN (0,1)),
        PRIMARY KEY(owner,key)
      );
      CREATE TABLE IF NOT EXISTS friend_conversation_drafts (
        owner TEXT NOT NULL REFERENCES people(code) ON DELETE CASCADE,
        key TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL, edit_id TEXT,
        PRIMARY KEY(owner,key)
      );
      CREATE TABLE IF NOT EXISTS friend_message_reactions (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        actor TEXT NOT NULL REFERENCES people(code), emoji TEXT NOT NULL, PRIMARY KEY(message_id,actor)
      );
      CREATE TABLE IF NOT EXISTS friend_message_reaction_receipts (
        actor TEXT NOT NULL REFERENCES people(code), client_id TEXT NOT NULL, request_hash TEXT NOT NULL,
        PRIMARY KEY(actor,client_id)
      );
    `);
    if (!this.db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'reply_to')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN reply_to TEXT REFERENCES messages(id) ON DELETE SET NULL');
    }
    if (!this.db.prepare('PRAGMA table_info(friend_conversation_preferences)').all().some(column => column.name === 'muted')) {
      this.db.exec('ALTER TABLE friend_conversation_preferences ADD COLUMN muted INTEGER NOT NULL DEFAULT 0 CHECK(muted IN (0,1))');
    }
    if (!this.db.prepare('PRAGMA table_info(friend_conversation_drafts)').all().some(column => column.name === 'edit_id')) {
      this.db.exec('ALTER TABLE friend_conversation_drafts ADD COLUMN edit_id TEXT');
    }
    const contactPreferenceColumns = this.db.prepare('PRAGMA table_info(friend_contact_preferences)').all();
    if (!contactPreferenceColumns.some(column => column.name === 'labels_set')) {
      this.transaction(() => {
        this.db.exec(`ALTER TABLE friend_contact_preferences ADD COLUMN labels_set INTEGER NOT NULL DEFAULT 0;
          UPDATE friend_contact_preferences SET labels_set=1 WHERE labels<>'[]';`);
      });
    }
    this.db.prepare("INSERT OR IGNORE INTO settings VALUES ('browser_key', ?)").run(randomBytes(32).toString('base64url'));
    this.browserKey = this.db.prepare("SELECT value FROM settings WHERE key='browser_key'").get().value;
    this.groups = new FriendGroups(this, dataDir, diningCatalog);
    this.media = new FriendMessageMedia(this);
  }

  revision(code) {
    return this.db.prepare('SELECT version FROM friend_revisions WHERE code=?').get(code)?.version ?? 0;
  }

  bump(...codes) {
    const add = this.db.prepare('INSERT INTO friend_revisions VALUES (?,1) ON CONFLICT(code) DO UPDATE SET version=version+1');
    for (const code of new Set(codes)) {
      add.run(code);
      queueMicrotask(() => {
        for (const wake of this.listeners.get(code) || []) wake();
      });
    }
  }

  watch(code, revision, signal) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw invalid();
    const current = this.revision(code);
    if (revision !== current || signal.aborted) return { revision: current };
    let listeners = this.listeners.get(code);
    if (!listeners) this.listeners.set(code, listeners = new Set());
    if (listeners.size >= 4) throw failure(429, 'too_many_friend_watches', '好友页面连接过多');
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        listeners.delete(done);
        if (!listeners.size) this.listeners.delete(code);
        signal.removeEventListener('abort', done);
        resolve({ revision: this.revision(code) });
      };
      const timer = setTimeout(done, 10000);
      listeners.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  transaction(work, write = true) {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  account(token) {
    return token ? this.db.prepare('SELECT code, name FROM people WHERE token_hash=?').get(digest(token)) : null;
  }

  person(code) {
    return this.db.prepare('SELECT code, name FROM people WHERE code=?').get(code) || null;
  }

  register(name, token) {
    const normalized = validString(name, 64);
    return this.transaction(() => this.account(token) || this.createPerson(normalized, token));
  }

  createPerson(name, token) {
    const normalized = validString(name, 64);
    for (let attempt = 0; attempt < 4; attempt++) {
      const code = peerCode(`AR${randomBytes(6).toString('hex')}`);
      const result = this.db.prepare('INSERT INTO people VALUES (?, ?, ?) ON CONFLICT(code) DO NOTHING').run(code, normalized, digest(token));
      if (result.changes) return { code, name: normalized };
    }
    throw failure(503, 'registration_unavailable', '暂时无法创建好友名片');
  }

  claimLegacy(code, token) {
    this.db.prepare('UPDATE friend_group_agents SET device_key=? WHERE owner=? AND device_key IS NULL').run(digest(token), code);
    this.db.prepare('UPDATE people SET token_hash=? WHERE code=?').run(digest(randomBytes(32)), code);
    this.groups.accountVerified(code);
  }

  pair(code, peer) {
    if (code === peer) throw invalid();
    return [code, peer].sort();
  }

  row(code, peer) {
    return this.db.prepare("SELECT * FROM relationships WHERE low=? AND high=? AND state<>'social'").get(...this.pair(code, peer));
  }

  relationship(row, code, person = this.person(row.low === code ? row.high : row.low)) {
    return { person, direction: row.sender === code ? 'outgoing' : 'incoming',
      state: row.state, source: row.source, version: row.version, updatedAt: new Date(row.updated_at).toISOString() };
  }

  contactPreferences(owner) {
    return this.db.prepare('SELECT * FROM friend_contact_preferences WHERE owner=? ORDER BY peer').all(owner).map(projectContactPreference);
  }

  contactLabelsSet(owner) {
    return this.db.prepare('SELECT peer FROM friend_contact_preferences WHERE owner=? AND labels_set=1 ORDER BY peer')
      .all(owner).map(row => row.peer);
  }

  setContactPreferences(owner, input) {
    const peer = peerCode(input.code);
    if (peer === owner || !Number.isSafeInteger(input.version) || input.version < 0 ||
        typeof input.favorite !== 'boolean' || typeof input.hidden !== 'boolean' ||
        input.labelsSet !== undefined && typeof input.labelsSet !== 'boolean' ||
        !Array.isArray(input.labels) || input.labels.length > 12) throw invalid();
    const alias = preferenceText(input.alias, 64);
    const note = preferenceText(input.note, 500);
    const requestedLabels = input.labels.map(readContactLabelName);
    if (new Set(requestedLabels.map(label => label.toLowerCase())).size !== requestedLabels.length ||
        input.labelsSet === false && requestedLabels.length) throw invalid();
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM friend_contact_preferences WHERE owner=? AND peer=?').get(owner, peer);
      if (!existing) {
        const follows = this.followState(owner, peer);
        if (this.row(owner, peer)?.state !== 'accepted' && !follows.following && !follows.followsYou &&
            !this.agentCards?.hasEmailInvitationFrom(owner, peer)) throw missing();
      }
      const version = existing?.version ?? 0;
      const labels = input.labelsSet === false && existing ? JSON.parse(existing.labels) : requestedLabels;
      const encodedLabels = JSON.stringify(labels);
      const preference = { code: peer, alias, note, labels, favorite: input.favorite, hidden: input.hidden };
      const labelsSet = input.labelsSet === true || labels.length > 0 || Boolean(existing?.labels_set);
      const unchanged = existing ? existing.alias === alias && existing.note === note && existing.labels === encodedLabels &&
        Boolean(existing.labels_set) === labelsSet && Boolean(existing.favorite) === input.favorite && Boolean(existing.hidden) === input.hidden
        : !alias && !note && !labelsSet && !input.favorite && !input.hidden;
      if (input.version !== version && !(unchanged && version === input.version + 1)) throw conflict();
      if (unchanged) return {
        contactPreference: { ...preference, version }, labelsSet,
        revision: this.revision(owner),
      };
      const next = version + 1;
      this.db.prepare(`
        INSERT INTO friend_contact_preferences(owner,peer,alias,note,labels,labels_set,favorite,hidden,version)
          VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(owner,peer) DO UPDATE SET alias=excluded.alias,note=excluded.note,labels=excluded.labels,
          labels_set=excluded.labels_set,favorite=excluded.favorite,hidden=excluded.hidden,version=excluded.version
      `).run(owner, peer, alias, note, encodedLabels, Number(labelsSet), Number(input.favorite), Number(input.hidden), next);
      this.bump(owner);
      return { contactPreference: { ...preference, version: next }, labelsSet,
        revision: this.revision(owner) };
    });
  }

  state(profile, sharedAccount = false) {
    const rows = profile ? this.db.prepare(`
      SELECT r.*, p.code AS peer_code, p.name AS peer_name FROM relationships r
      JOIN people p ON p.code=CASE WHEN r.low=? THEN r.high ELSE r.low END
      WHERE (r.low=? OR r.high=?) AND r.state<>'social' ORDER BY r.updated_at DESC
    `).all(profile.code, profile.code, profile.code) : [];
    const invitation = profile && this.db.prepare('SELECT client_id, expires_at, claims, token_hash FROM invites WHERE owner=? AND revoked=0 AND expires_at>?').get(profile.code, this.clock());
    return { enabled: true, profile: profile || null,
      revision: profile ? this.revision(profile.code) : 0, rooms: profile ? this.groups.list(profile.code) : [],
      relationships: rows.map(row => this.relationship(row, profile.code, { code: row.peer_code, name: row.peer_name })),
      invitation: invitation ? { id: invitation.client_id, expiresAt: new Date(invitation.expires_at).toISOString(), claims: invitation.claims,
        ...(sharedAccount && { revealable: invitation.token_hash === digest(this.accountInvite(profile.code, invitation.client_id)) }) } : null };
  }

  lookup(code, input) {
    const peer = peerCode(input);
    const person = this.person(peer);
    if (!person) throw missing();
    const row = code === peer ? null : this.row(code, peer);
    return { person, self: code === peer, relationship: row ? this.relationship(row, code, person) : null };
  }

  followState(code, peer) {
    const edge = this.db.prepare('SELECT 1 FROM friend_follows WHERE follower=? AND followed=?');
    return { following: Boolean(edge.get(code, peer)), followsYou: Boolean(edge.get(peer, code)) };
  }

  socialContacts(code) {
    return this.db.prepare(`
      WITH edges AS (
        SELECT followed AS peer, 1 AS following, 0 AS follows_you FROM friend_follows WHERE follower=?
        UNION ALL SELECT follower, 0, 1 FROM friend_follows WHERE followed=?
      )
      SELECT p.code, p.name, max(e.following) AS following, max(e.follows_you) AS follows_you,
        r.state='accepted' AS accepted,
        (SELECT created_at FROM messages WHERE low=r.low AND high=r.high ORDER BY seq DESC LIMIT 1) AS last_message_at
      FROM edges e JOIN people p ON p.code=e.peer LEFT JOIN relationships r
        ON r.low=min(?,e.peer) AND r.high=max(?,e.peer)
      GROUP BY p.code ORDER BY p.name, p.code
    `).all(code, code, code, code).map(({ code, name, following, follows_you: followsYou, accepted, last_message_at: lastMessageAt }) => {
      const canMessage = Boolean(accepted || (following && followsYou));
      return { person: { code, name }, following: Boolean(following), followsYou: Boolean(followsYou), canMessage,
        ...(canMessage && lastMessageAt !== null && { lastMessageAt }) };
    });
  }

  setFollow(code, peer, following) {
    if (code === peer || typeof following !== 'boolean') throw invalid();
    return this.transaction(() => {
      if (!this.person(peer)) throw missing();
      const result = following
        ? this.db.prepare('INSERT OR IGNORE INTO friend_follows VALUES (?,?)').run(code, peer)
        : this.db.prepare('DELETE FROM friend_follows WHERE follower=? AND followed=?').run(code, peer);
      if (result.changes) this.bump(code, peer);
      return { socialProfile: this.socialProfile(peer, code) };
    });
  }

  touchProfile(code) {
    const stamp = this.clock();
    this.db.prepare("UPDATE social_profiles SET seen_at=? WHERE owner=? AND presence<>'hidden' AND seen_at<=?")
      .run(stamp, code, stamp - 10_000);
  }

  socialProfile(owner, viewer, verified = false) {
    const profile = this.db.prepare('SELECT * FROM social_profiles WHERE owner=?').get(owner);
    const own = viewer === owner;
    const friends = Boolean(viewer && !own && this.row(viewer, owner)?.state === 'accepted');
    const follow = viewer && !own ? this.followState(viewer, owner) : { following: false, followsYou: false };
    const published = profile || own || (friends && verified) ? this.profileAgents(owner) : [];
    const names = new Map(published.map(({ id, name }) => [id, name]));
    const agents = (profile ? JSON.parse(profile.agents) : []).flatMap(({ id, description, sample, cardToken }) => {
      const name = names.get(id);
      if (!name) return [];
      const card = cardToken && this.agentCards?.profileShowcase(owner, cardToken);
      return [{ ...(own && { id }), name, description, sample, ...(card && { cardToken, ...card }) }];
    });
    const presence = profile?.presence;
    const presenceExpiresInMs = profile ? Math.min(profilePresenceTTL, profile.seen_at + profilePresenceTTL - this.clock()) : 0;
    return {
      person: this.person(owner),
      bio: profile?.bio ?? '', agents,
      counts: this.db.prepare(`SELECT
        (SELECT count(*) FROM friend_follows WHERE follower=?) AS following,
        (SELECT count(*) FROM friend_follows WHERE followed=?) AS followers`).get(owner, owner),
      ...follow, canMessage: friends || (follow.following && follow.followsYou),
      ...(friends && verified && presence && presence !== 'hidden' && presenceExpiresInMs > 0 && { presence, presenceExpiresInMs }),
      ...(friends && verified && { friendAgents: published.map(({ name }) => name) }),
      ...(own && { options: published, presencePreference: presence ?? 'hidden' }),
    };
  }

  updateSocialProfile(owner, input) {
    const bio = profileText(input.bio, 160);
    const name = input.name === undefined ? undefined : validString(input.name, 64);
    if (!['hidden', 'online', 'busy'].includes(input.presence) || !Array.isArray(input.agents) || input.agents.length > 3) throw invalid();
    return this.transaction(() => {
      const available = new Set(this.profileAgents(owner).map(({ id }) => id));
      const agents = input.agents.map(agent => {
        if (!agent || typeof agent !== 'object' || Array.isArray(agent) ||
            Object.keys(agent).some(key => !['id', 'description', 'sample', 'cardToken'].includes(key))) throw invalid();
        const { id, cardToken } = agent;
        if (!available.delete(id) || (cardToken !== undefined && !this.agentCards?.profileShowcase(owner, cardToken))) throw invalid();
        return { id, description: profileText(agent.description, 120), sample: profileText(agent.sample, 400), ...(cardToken && { cardToken }) };
      });
      this.db.prepare(`INSERT INTO social_profiles VALUES (?,?,?,?,?) ON CONFLICT(owner) DO UPDATE
        SET bio=excluded.bio,presence=excluded.presence,seen_at=excluded.seen_at,agents=excluded.agents`)
        .run(owner, bio, input.presence, this.clock(), JSON.stringify(agents));
      if (name !== undefined) this.db.prepare('UPDATE people SET name=? WHERE code=?').run(name, owner);
      const peers = this.db.prepare(`SELECT CASE WHEN low=? THEN high ELSE low END AS code
        FROM relationships WHERE (low=? OR high=?) AND state='accepted'`).all(owner, owner, owner);
      this.bump(owner, ...peers.map(({ code }) => code));
      return { socialProfile: this.socialProfile(owner, owner, true) };
    });
  }

  profileAgents(owner) {
    return this.db.prepare('SELECT agent_id AS id, name FROM profile_agent_cards WHERE owner=? ORDER BY name, agent_id').all(owner);
  }

  friendProfileAgents(viewer, owner) {
    return this.transaction(() => {
      if (viewer !== owner && this.row(viewer, owner)?.state !== 'accepted') throw forbidden();
      return { agents: this.profileAgents(owner).map(({ name }) => ({ name })) };
    }, false);
  }

  setProfileAgent(owner, { agentId, name, visible }) {
    if (typeof agentId !== 'string' || !/^[0-9a-f]{64}$/.test(agentId) || typeof visible !== 'boolean') throw invalid();
    const label = visible ? validString(name, 80) : null;
    return this.transaction(() => {
      const cards = this.profileAgents(owner);
      if (visible && cards.length >= 128 && !cards.some(card => card.id === agentId)) {
        throw failure(409, 'profile_agent_limit', '名片最多展示 128 位 Agent');
      }
      const change = visible
        ? this.db.prepare(`INSERT INTO profile_agent_cards VALUES (?, ?, ?) ON CONFLICT(owner, agent_id)
          DO UPDATE SET name=excluded.name WHERE name<>excluded.name`).run(owner, agentId, label)
        : this.db.prepare('DELETE FROM profile_agent_cards WHERE owner=? AND agent_id=?').run(owner, agentId);
      if (change.changes) {
        if (!visible) {
          const showcase = this.db.prepare('SELECT agents FROM social_profiles WHERE owner=?').get(owner);
          if (showcase) this.db.prepare('UPDATE social_profiles SET agents=? WHERE owner=?')
            .run(JSON.stringify(JSON.parse(showcase.agents).filter(agent => agent.id !== agentId)), owner);
        }
        const peers = this.db.prepare(`SELECT CASE WHEN low=? THEN high ELSE low END AS code
          FROM relationships WHERE (low=? OR high=?) AND state='accepted'`).all(owner, owner, owner);
        this.bump(owner, ...peers.map(peer => peer.code));
      }
      return { profileAgents: this.profileAgents(owner) };
    });
  }

  request(code, peer, version, source, invite) {
    if (!Number.isSafeInteger(version) || version < 0) throw invalid();
    return this.transaction(() => {
      const pair = this.pair(code, peer);
      const person = this.person(peer);
      if (!person) throw missing();
      if (invite) this.activeInvite(invite);
      const row = this.row(code, peer);
      if (row && ['accepted', 'pending'].includes(row.state)) return { relationship: this.relationship(row, code, person) };
      if (version !== (row?.version || 0)) throw conflict();
      const stamp = this.clock();
      if (row && ['declined', 'removed'].includes(row.state) && row.sender === code && stamp - row.updated_at < DAY) {
        throw failure(429, 'friend_request_cooldown', '请给对方一些时间，明天再试');
      }
      if (invite) {
        const spent = this.db.prepare('UPDATE invites SET claims=claims+1 WHERE token_hash=? AND claims<20').run(digest(invite));
        if (!spent.changes) throw unavailable();
      }
      const state = {
        low: pair[0], high: pair[1], sender: code, recipient: peer, source,
        state: 'pending', version: (row?.version || 0) + 1, updated_at: stamp,
      };
      this.db.prepare(`
        INSERT INTO relationships VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
        ON CONFLICT(low, high) DO UPDATE SET sender=excluded.sender, recipient=excluded.recipient,
           state='pending', source=excluded.source, version=excluded.version, updated_at=excluded.updated_at
      `).run(...pair, code, peer, source, state.version, stamp);
      this.bump(code, peer);
      return { relationship: this.relationship(state, code, person) };
    });
  }

  respond(code, input) {
    const peer = peerCode(input.code);
    if (!Number.isSafeInteger(input.version) || input.version < 1) throw invalid();
    const decisions = { accept: 'accepted', decline: 'declined', withdraw: 'withdrawn', remove: 'removed' };
    if (typeof input.decision !== 'string' || !Object.hasOwn(decisions, input.decision)) throw invalid();
    const state = decisions[input.decision];
    return this.transaction(() => {
      const row = this.row(code, peer);
      if (!row) throw missing();
      const permitted = input.decision === 'remove' || (input.decision === 'withdraw' ? row.sender === code : row.recipient === code);
      if (!permitted) throw forbidden();
      if (row.state === state && row.version === input.version + 1) return { relationship: this.relationship(row, code) };
      const from = input.decision === 'remove' ? 'accepted' : 'pending';
      if (row.state !== from || row.version !== input.version) throw conflict();
      const stamped = { ...row, state, version: row.version + 1, updated_at: this.clock() };
      this.db.prepare('UPDATE relationships SET state=?, version=?, updated_at=? WHERE low=? AND high=?')
        .run(state, stamped.version, stamped.updated_at, row.low, row.high);
      if (state === 'removed') this.agentCards?.friendshipRemoved(code, peer);
      this.bump(code, peer);
      return { relationship: this.relationship(stamped, code) };
    });
  }

  accountInvite(code, clientId) {
    return createHmac('sha256', this.browserKey).update(JSON.stringify(['account invite', code, clientId])).digest('base64url');
  }

  invite(code, accountToken, clientId, origin, sharedAccount) {
    receiptKey(clientId);
    return this.transaction(() => {
      const token = sharedAccount
        ? this.accountInvite(code, clientId)
        : createHmac('sha256', accountToken).update(`agentroom friend invite ${clientId}`).digest('base64url');
      const previous = this.db.prepare('SELECT * FROM invites WHERE owner=?').get(code);
      const expires = previous?.client_id === clientId ? previous.expires_at : this.clock() + 7 * DAY;
      if (previous?.client_id === clientId) {
        if (previous.revoked || expires <= this.clock() || previous.token_hash !== digest(token)) throw conflict();
      } else {
        const receipt = this.db.prepare('INSERT INTO invite_receipts VALUES (?, ?) ON CONFLICT DO NOTHING').run(code, clientId);
        if (!receipt.changes) throw conflict();
        this.db.prepare(`
          INSERT INTO invites (owner, token_hash, client_id, expires_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(owner) DO UPDATE SET token_hash=excluded.token_hash, client_id=excluded.client_id,
            expires_at=excluded.expires_at, claims=0, revoked=0
        `).run(code, digest(token), clientId, expires);
      }
      return { link: { id: clientId, url: `${origin}/friends#invite=${token}`, expiresAt: new Date(expires).toISOString() } };
    });
  }

  revoke(code, inviteId) {
    receiptKey(inviteId);
    return this.transaction(() => {
      const updated = this.db.prepare('UPDATE invites SET revoked=1 WHERE owner=? AND client_id=?').run(code, inviteId);
      if (!updated.changes) throw conflict();
      return this.state(this.person(code));
    });
  }

  activeInvite(token) {
    const row = this.db.prepare('SELECT * FROM invites WHERE token_hash=? AND revoked=0 AND expires_at>?').get(digest(safeToken(token)), this.clock());
    if (!row) throw unavailable();
    return row;
  }

  message(row, image, mediaEligible = false) {
    const content = (mediaEligible && this.media.content(row.id)) || messageContent(row.text, image);
    return { id: row.id, from: row.sender, text: row.text, content,
      ...(image && { image }), createdAt: new Date(row.created_at).toISOString(),
      ...(row.reply_to && { replyTo: row.reply_to }) };
  }

  messagePair(code, peer) {
    const pair = this.pair(code, peer);
    const { following, followsYou } = this.followState(code, peer);
    if (this.row(code, peer)?.state !== 'accepted' && !(following && followsYou)) throw forbidden();
    return pair;
  }

  mediaDirectAccess(code, peer) {
    const normalized = peerCode(peer);
    const pair = this.directImagePair(code, normalized);
    return { pair, audience: String(this.row(code, normalized).version) };
  }

  directImagePair(code, peer) {
    const pair = this.pair(code, peer);
    if (!this.directImageEligible(code, peer)) throw imageUnavailable();
    return pair;
  }

  directImageEligible(code, peer) {
    return this.row(code, peer)?.state === 'accepted' &&
      Boolean(this.db.prepare('SELECT 1 FROM friend_accounts WHERE code=?').get(peer));
  }

  readDirectImage(code, peer, messageId) {
    if (typeof messageId !== 'string' || !messagePattern.test(messageId)) throw invalid();
    return this.transaction(() => {
      const [low, high] = this.directImagePair(code, peer);
      const image = this.db.prepare(`
        SELECT image.width, image.height, image.byte_size, image.data FROM friend_direct_images image
        JOIN messages message ON message.id=image.message_id WHERE message.id=? AND message.low=? AND message.high=?
      `).get(messageId, low, high);
      if (!image) throw imageUnavailable();
      return { image: directImageDescriptor(image), base64: Buffer.from(image.data).toString('base64') };
    }, false);
  }

  mobileInbox(code, previousRevision) {
    if (previousRevision !== undefined && (!Number.isSafeInteger(previousRevision) || previousRevision < 0)) throw invalid();
    return this.transaction(() => {
      const revision = this.revision(code);
      if (revision === previousRevision) return { revision };
      const rows = this.db.prepare(`
        ${directContacts}
        SELECT contacts.peer, message.id, message.sender, substr(message.text, 1, 180) AS text, message.created_at,
          seen.id AS read_message_id
        FROM contacts JOIN messages message ON message.seq = (
          SELECT max(seq) FROM messages WHERE low=min(:reader,contacts.peer) AND high=max(:reader,contacts.peer)
        )
        LEFT JOIN friend_read_positions position ON position.reader=:reader AND position.scope='direct'
          AND position.conversation=contacts.peer
        LEFT JOIN messages seen ON seen.id=position.message_id AND seen.low=message.low AND seen.high=message.high
        ORDER BY message.seq DESC
      `).all({ ':reader': code });
      return { revision, groupEntries: this.groups.mobileInbox(code), entries: rows.map(row => ({ code: row.peer, ...this.message(row),
        ...(row.read_message_id && { readMessageId: row.read_message_id }) })) };
    }, false);
  }

  friendInbox(code) {
    const direct = this.db.prepare(`
      ${directContacts}
      SELECT contacts.peer AS code, latest.created_at AS lastMessageAt, EXISTS (
        SELECT 1 FROM messages incoming WHERE incoming.low=latest.low AND incoming.high=latest.high
          AND incoming.sender=contacts.peer AND incoming.seq>coalesce(seen.seq,0)
      ) AS unread
      FROM contacts JOIN messages latest ON latest.seq=(
        SELECT max(seq) FROM messages WHERE low=min(:reader,contacts.peer) AND high=max(:reader,contacts.peer)
      )
      LEFT JOIN friend_read_positions cursor ON cursor.reader=:reader AND cursor.scope='direct' AND cursor.conversation=contacts.peer
      LEFT JOIN messages seen ON seen.id=cursor.message_id AND seen.low=latest.low AND seen.high=latest.high
      ORDER BY latest.seq DESC
    `).all({ ':reader': code }).map(row => ({ ...row, unread: Boolean(row.unread) }));
    return { direct, groupUnread: this.groups.unreadIds(code) };
  }

  visibleDirectMessage(pair, messageId) {
    return this.db.prepare('SELECT id,seq FROM messages WHERE id=? AND low=? AND high=?').get(messageId, ...pair);
  }

  messages(code, peer, verified, imageWrites, beforeMessageId, includeOutgoingReceipts = false) {
    return this.transaction(() => {
      const pair = this.messagePair(code, peer);
      const before = beforeMessageId === undefined ? null : this.visibleDirectMessage(pair, beforeMessageId);
      if (beforeMessageId !== undefined && !before) throw forbidden();
      const rows = this.db.prepare(`
        SELECT * FROM messages WHERE low=? AND high=? AND seq<=? ORDER BY seq DESC LIMIT ?
      `).all(...pair, before ? before.seq - 1 : Number.MAX_SAFE_INTEGER, verified ? 101 : 100);
      const hasMore = rows.length > 100;
      const imageEligible = verified && this.directImageEligible(code, peer);
      const messages = this.projectDirectMessages(rows.slice(0, 100).reverse(), code, verified, includeOutgoingReceipts, imageEligible);
      return { messages, ...(hasMore && { historyCursor: messages[0].id }),
        ...(imageEligible && imageWrites && { directImageEligible: true }) };
    }, false);
  }

  projectDirectMessages(rows, code, verified, includeOutgoingReceipts, imageEligible) {
    const messages = rows.map(message => ({
      ...this.message(message, undefined, imageEligible),
      ...(verified && includeOutgoingReceipts && message.sender === code &&
        { outgoingClientId: message.client_id, receipt: committedReceipt(message.client_id, message.id) }),
    }));
    if (verified) this.attachReactions('direct', messages);
    if (messages.length && imageEligible) {
      const byId = new Map(messages.map(message => [message.id, message]));
      const images = this.db.prepare(`
        SELECT message_id, width, height, byte_size FROM friend_direct_images
        WHERE message_id IN (${messages.map(() => '?').join(',')})
      `).all(...byId.keys());
      for (const row of images) {
        const message = byId.get(row.message_id);
        message.image = directImageDescriptor(row);
        message.content = messageContent(message.text, message.image);
      }
    }
    return messages;
  }

  mobileHistoryTail(code, input) {
    const direct = Object.hasOwn(input, 'code');
    const { afterMessageId } = input;
    if (direct === Object.hasOwn(input, 'groupId') ||
        typeof afterMessageId !== 'string' || !messagePattern.test(afterMessageId)) throw invalid();
    return this.transaction(() => {
      if (!direct) return this.groups.mobileHistoryTail(code, input.groupId, afterMessageId);
      const peer = peerCode(input.code), pair = this.messagePair(code, peer);
      const after = this.visibleDirectMessage(pair, afterMessageId);
      if (!after) return { reset: true };
      const rows = this.db.prepare(`
        SELECT * FROM messages WHERE low=? AND high=? AND seq>? ORDER BY seq LIMIT 51
      `).all(...pair, after.seq);
      const messages = this.projectDirectMessages(rows.slice(0, 50), code, true, true, this.directImageEligible(code, peer));
      return { messages, more: rows.length > 50 };
    }, false);
  }

  messageHistory(code, input) {
    const direct = Object.hasOwn(input, 'code');
    const { beforeMessageId } = input;
    if (direct === Object.hasOwn(input, 'groupId') ||
        typeof beforeMessageId !== 'string' || !messagePattern.test(beforeMessageId)) throw invalid();
    const includeOutgoingReceipts = input.includeOutgoingReceipts === true;
    return direct ? this.messages(code, peerCode(input.code), true, false, beforeMessageId, includeOutgoingReceipts)
      : this.groups.olderMessages(code, input.groupId, beforeMessageId, includeOutgoingReceipts);
  }

  visibleConversationMessages(reader, scope, conversation) {
    if (scope === 'direct') {
      const pair = this.messagePair(reader, conversation);
      return id => this.visibleDirectMessage(pair, id);
    }
    const group = this.groups.joined(reader, conversation);
    return id => this.groups.visibleMessage(group, id);
  }

  conversationReadMessage(reader, scope, conversation, findVisible) {
    const saved = this.db.prepare(`
      SELECT message_id FROM friend_read_positions WHERE reader=? AND scope=? AND conversation=?
    `).get(reader, scope, conversation);
    return saved && findVisible(saved.message_id);
  }

  readPosition(code, input) {
    const direct = Object.hasOwn(input, 'code');
    const { messageId } = input;
    if (direct === Object.hasOwn(input, 'groupId') || (messageId !== undefined &&
        (typeof messageId !== 'string' || !messagePattern.test(messageId)))) throw invalid();
    return this.transaction(() => {
      const conversation = direct ? peerCode(input.code) : input.groupId;
      const scope = direct ? 'direct' : 'group';
      const findVisible = this.visibleConversationMessages(code, scope, conversation);
      const current = this.conversationReadMessage(code, scope, conversation, findVisible);
      if (messageId === undefined) return { messageId: current?.id ?? null };
      const target = this.advanceReadPosition(code, scope, conversation, findVisible, current, messageId);
      if (target.id !== current?.id) this.bump(code);
      return { messageId: target.id };
    }, messageId !== undefined);
  }

  advanceReadPosition(code, scope, conversation, findVisible, current, messageId) {
    const target = findVisible(messageId);
    if (!target) throw forbidden();
    if (current && target.seq <= current.seq) return current;
    this.db.prepare(`
      INSERT INTO friend_read_positions(reader,scope,conversation,message_id) VALUES (?,?,?,?)
      ON CONFLICT(reader,scope,conversation) DO UPDATE SET message_id=excluded.message_id
    `).run(code, scope, conversation, target.id);
    return target;
  }

  requireConversationReadAccess(owner, key) {
    if (typeof key === 'string' && /^agent\/[A-Za-z0-9_-]{1,128}$/.test(key)) {
      if (!this.webAgents.agentFor(owner, key.slice('agent/'.length))) throw forbidden();
      return;
    }
    this.requireConversationAccess(owner, key);
  }

  conversationReads(owner) {
    const rows = this.db.prepare('SELECT key,version,manual_unread,sequence FROM friend_conversation_reads WHERE owner=? ORDER BY key').all(owner);
    return rows.flatMap(row => {
      try {
        this.requireConversationReadAccess(owner, row.key);
      } catch (error) {
        if (error instanceof APIError && [403, 404].includes(error.status)) return [];
        throw error;
      }
      return [this.projectConversationRead(row.key, row)];
    });
  }

  projectConversationRead(key, row) {
    return { key, version: row?.version ?? 0, manualUnread: Boolean(row?.manual_unread),
      ...(row?.sequence != null && { sequence: row.sequence }) };
  }

  conversationReadHeads(owner) {
    const direct = this.db.prepare(`${directContacts}
      SELECT 'direct/' || contacts.peer AS key, latest.id AS messageId
      FROM contacts JOIN messages latest ON latest.seq=(
        SELECT max(seq) FROM messages WHERE low=min(:reader,contacts.peer) AND high=max(:reader,contacts.peer)
      )`).all({ ':reader': owner });
    const groups = this.db.prepare(`
      SELECT 'group/' || member.group_id AS key, latest.id AS messageId
      FROM friend_group_members member JOIN friend_group_messages latest ON latest.seq=(
        SELECT max(seq) FROM friend_group_messages WHERE group_id=member.group_id AND seq>member.joined_after
          AND (source_seq IS NULL OR source_seq>member.joined_after)
      )
      WHERE member.code=? AND member.state='joined'`).all(owner);
    return [...direct, ...groups, ...this.webAgents.conversationReadHeads(owner)];
  }

  setConversationRead(owner, { key, operation, version, messageId, sequence }) {
    const observe = operation === 'observe', markRead = operation === 'mark-read';
    if (!['mark-unread', 'mark-read', 'open', 'observe'].includes(operation) ||
        (!observe && (!Number.isSafeInteger(version) || version < 0)) || (observe && version !== undefined) ||
        (messageId !== undefined && (!markRead || typeof messageId !== 'string' || !messagePattern.test(messageId))) ||
        (sequence !== undefined && (!(observe || markRead) || !Number.isSafeInteger(sequence) || sequence < 0)) ||
        (observe && sequence === undefined)) throw invalid();
    return this.transaction(() => {
      this.requireConversationReadAccess(owner, key);
      const [scope, conversation, thread] = key.split('/');
      const positioned = scope === 'direct' || scope === 'group';
      if ((messageId !== undefined && !positioned) || (sequence !== undefined && positioned) ||
          (observe && scope === 'agent')) throw invalid();
      const row = this.db.prepare('SELECT version,manual_unread,sequence FROM friend_conversation_reads WHERE owner=? AND key=?').get(owner, key);
      const read = this.projectConversationRead(key, row);
      const result = () => ({ read, revision: this.revision(owner) });
      if (!observe && version !== read.version) {
        if (operation === 'open') return result();
        throw conflict();
      }
      if (sequence !== undefined && sequence > (read.sequence ?? 0)) {
        const latest = scope === 'workspace' ? this.mobileSources.threadReadSequence(owner, conversation, thread)
          : scope === 'shared' ? this.agentCards.threadReadSequence(conversation)
            : this.webAgents.latestReadSequence(owner, conversation);
        if (latest === undefined || sequence > latest) throw conflict();
        read.sequence = sequence;
      } else if (observe) {
        return result();
      }
      if (messageId !== undefined) {
        const findVisible = this.visibleConversationMessages(owner, scope, conversation);
        const current = this.conversationReadMessage(owner, scope, conversation, findVisible);
        this.advanceReadPosition(owner, scope, conversation, findVisible, current, messageId);
      }
      if (scope === 'agent' && sequence !== undefined) this.webAgents.acknowledgeReadThrough(owner, conversation, sequence);
      if (operation === 'open' && !read.manualUnread) return result();
      if (!observe) {
        read.version++;
        read.manualUnread = operation === 'mark-unread';
      }
      this.db.prepare(`
        INSERT INTO friend_conversation_reads(owner,key,version,manual_unread,sequence) VALUES (?,?,?,?,?)
        ON CONFLICT(owner,key) DO UPDATE SET version=excluded.version,manual_unread=excluded.manual_unread,sequence=excluded.sequence
      `).run(owner, key, read.version, Number(read.manualUnread), read.sequence ?? null);
      this.bump(owner);
      return result();
    });
  }

  requireConversationAccess(owner, key) {
    if (typeof key !== 'string' || !/^(?:(?:direct|group|shared)\/[A-Za-z0-9_-]{1,128}|workspace\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,128})$/.test(key)) throw invalid();
    const [scope, id, threadId] = key.split('/');
    switch (scope) {
      case 'direct':
        if (peerCode(id) !== id) throw invalid();
        this.messagePair(owner, id);
        return;
      case 'group': this.groups.joined(owner, id); return;
      case 'shared':
        if (this.agentCards.validReceivedConversations({ code: owner }, [id]).length) return;
        break;
      case 'workspace':
        if (this.mobileSources.hasThread(owner, id, threadId)) return;
        break;
    }
    throw forbidden();
  }

  conversationPreferences(owner) {
    const rows = this.db.prepare('SELECT key,version,pinned,archived,muted FROM friend_conversation_preferences WHERE owner=? ORDER BY key').all(owner);
    return rows.flatMap(({ key, version, pinned, archived, muted }) => {
      try {
        this.requireConversationAccess(owner, key);
      } catch (error) {
        if (error instanceof APIError && [403, 404].includes(error.status)) return [];
        throw error;
      }
      return [{ key, version, pinned: Boolean(pinned), archived: Boolean(archived), muted: Boolean(muted) }];
    });
  }

  conversationPreferenceSources(owner) {
    return this.db.prepare('SELECT source_id FROM mobile_source_thread_indexes WHERE owner=? AND active IS NOT NULL ORDER BY source_id')
      .all(owner).map(row => row.source_id);
  }

  setConversationPreference(owner, { key, version, field, value }) {
    if (!Number.isSafeInteger(version) || version < 0 || !['pinned', 'archived', 'muted'].includes(field) || typeof value !== 'boolean') throw invalid();
    return this.transaction(() => {
      this.requireConversationAccess(owner, key);
      const [scope, id] = key.split('/');
      if (field === 'muted' && !['direct', 'group'].includes(scope)) throw invalid();
      const current = this.db.prepare('SELECT version,pinned,archived,muted FROM friend_conversation_preferences WHERE owner=? AND key=?')
        .get(owner, key);
      const preference = { key, version: current?.version ?? 0, pinned: Boolean(current?.pinned), archived: Boolean(current?.archived), muted: Boolean(current?.muted) };
      if (preference[field] === value) return { preference, revision: this.revision(owner) };
      if (version !== preference.version) throw conflict();
      preference[field] = value;
      preference.version += 1;
      this.db.prepare(`
        INSERT INTO friend_conversation_preferences(owner,key,version,pinned,archived,muted) VALUES (?,?,?,?,?,?)
        ON CONFLICT(owner,key) DO UPDATE SET version=excluded.version,pinned=excluded.pinned,archived=excluded.archived,muted=excluded.muted
      `).run(owner, key, preference.version, Number(preference.pinned), Number(preference.archived), Number(preference.muted));
      if (field === 'muted' && value) this.mobilePush.discardConversation(owner, scope, id);
      this.bump(owner);
      return { preference, revision: this.revision(owner) };
    });
  }

  conversationDraft(owner, key) {
    this.requireConversationAccess(owner, key);
    const draft = this.db.prepare('SELECT version,text FROM friend_conversation_drafts WHERE owner=? AND key=?').get(owner, key);
    return { key, version: draft?.version ?? 0, text: draft?.text ?? '' };
  }

  setConversationDraft(owner, { key, version, text, editId }) {
    if (!Number.isSafeInteger(version) || version < 0 || typeof text !== 'string' ||
        !text.isWellFormed() || text.includes('\0') || text.length > 30_000 ||
        (editId !== undefined && (typeof editId !== 'string' || !draftEditIdentifier.test(editId)))) throw invalid();
    return this.transaction(() => {
      const current = this.conversationDraft(owner, key);
      if (current.text === text && (version === current.version || version + 1 === current.version)) return { draft: current };
      if (current.version !== version) throw conflict();
      return this.advanceConversationDraft(owner, current, text, editId);
    });
  }

  clearDeliveredDraft(owner, { key, version, editId }) {
    if (version === undefined && editId === undefined ||
        version !== undefined && (!Number.isSafeInteger(version) || version < 0) ||
        editId !== undefined && (typeof editId !== 'string' || !draftEditIdentifier.test(editId))) throw invalid();
    return this.transaction(() => {
      const current = this.conversationDraft(owner, key);
      const previous = this.db.prepare('SELECT edit_id FROM friend_conversation_drafts WHERE owner=? AND key=?').get(owner, key);
      if (current.version !== version && (editId === undefined || editId !== previous?.edit_id)) throw conflict();
      if (!current.text && editId === undefined) return { draft: current };
      return this.advanceConversationDraft(owner, current, '');
    });
  }

  advanceConversationDraft(owner, current, text, editId) {
    const draft = { key: current.key, version: current.version + 1, text };
    this.db.prepare(`
      INSERT INTO friend_conversation_drafts(owner,key,version,text,edit_id) VALUES (?,?,?,?,?)
      ON CONFLICT(owner,key) DO UPDATE SET version=excluded.version,text=excluded.text,edit_id=excluded.edit_id
    `).run(owner, draft.key, draft.version, text, editId ?? null);
    this.bump(owner);
    return { draft };
  }

  attachReactions(scope, messages) {
    if (!messages.length) return;
    const byId = new Map(messages.map(message => [message.id, message]));
    const ids = [...byId.keys()];
    const rows = this.db.prepare(`
      SELECT message_id,actor,emoji FROM ${reactionTables[scope]} WHERE message_id IN (${ids.map(() => '?').join(',')})
      ORDER BY message_id,actor
    `).all(...ids);
    for (const { message_id: id, actor, emoji } of rows) (byId.get(id).reactions ??= []).push({ from: actor, emoji });
  }

  setReaction(scope, actor, { messageId, emoji, clientId }) {
    const hash = digest(JSON.stringify([scope, messageId, emoji]));
    const receipt = this.db.prepare('SELECT request_hash FROM friend_message_reaction_receipts WHERE actor=? AND client_id=?').get(actor, clientId);
    if (receipt) {
      if (receipt.request_hash !== hash) throw conflict();
      return false;
    }
    const table = reactionTables[scope];
    const changed = emoji === null ? this.db.prepare(`DELETE FROM ${table} WHERE message_id=? AND actor=?`).run(messageId, actor).changes
      : this.db.prepare(`
        INSERT INTO ${table}(message_id,actor,emoji) VALUES (?,?,?)
        ON CONFLICT(message_id,actor) DO UPDATE SET emoji=excluded.emoji WHERE emoji<>excluded.emoji
      `).run(messageId, actor, emoji).changes;
    this.db.prepare('INSERT INTO friend_message_reaction_receipts VALUES (?,?,?)').run(actor, clientId, hash);
    return Boolean(changed);
  }

  react(code, input) {
    const peer = peerCode(input.code);
    return this.transaction(() => {
      const pair = this.messagePair(code, peer);
      const message = this.db.prepare('SELECT 1 FROM messages WHERE id=? AND low=? AND high=?').get(input.messageId, ...pair);
      if (!message) throw forbidden();
      if (this.setReaction('direct', code, input)) this.bump(code, peer);
      return { ok: true };
    });
  }

  send(code, input, image) {
    const peer = peerCode(input.code), clientId = receiptKey(input.clientId);
    const payload = messageInput(input, 4000);
    const text = validString(payload.text, 4000);
    const requestedReceipt = wantsSendReceipt(input);
    const result = (row, stored) => ({
      message: this.message(row, stored && directImageDescriptor(stored), Boolean(payload.parts)),
      ...(requestedReceipt && { receipt: committedReceipt(clientId, row.id) }),
    });
    const replyTo = input.replyTo ?? null;
    return this.transaction(() => {
      const [low, high] = image || payload.parts ? this.directImagePair(code, peer) : this.messagePair(code, peer);
      const old = this.db.prepare('SELECT * FROM messages WHERE sender=? AND client_id=?').get(code, clientId);
      if (old) {
        const stored = this.db.prepare('SELECT input_hash, width, height, byte_size FROM friend_direct_images WHERE message_id=?').get(old.id);
        if (old.low !== low || old.high !== high || old.text !== text || old.reply_to !== replyTo ||
            stored?.input_hash !== image?.inputHash || !this.media.matches(old.id, payload.parts)) throw conflict();
        return result(old, stored);
      }
      if (replyTo && !this.db.prepare('SELECT 1 FROM messages WHERE id=? AND low=? AND high=?').get(replyTo, low, high)) {
        throw forbidden();
      }
      const message = { id: randomUUID(), sender: code, text, created_at: this.clock(), reply_to: replyTo };
      // Keep the existing message foreign key while allowing a DM to precede a friend request.
      this.db.prepare("INSERT OR IGNORE INTO relationships VALUES (?,?,?,?,'social','follow',0,?)")
        .run(low, high, code, peer, message.created_at);
      this.db.prepare('INSERT INTO messages(id, low, high, sender, client_id, text, created_at, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(message.id, low, high, code, clientId, text, message.created_at, replyTo);
      if (image) {
        const usage = this.db.prepare('SELECT bytes FROM friend_direct_image_usage WHERE owner=?');
        if ((usage.get(code)?.bytes ?? 0) + image.byte_size > directImageAccountLimit ||
            (usage.get('')?.bytes ?? 0) + image.byte_size > directImageServiceLimit) {
          throw failure(409, 'friend_image_storage_full', '图片存储空间不足');
        }
        this.db.prepare('INSERT INTO friend_direct_images VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(message.id, code, image.inputHash, image.width, image.height, image.byte_size, image.data);
      }
      if (payload.parts) this.media.attach(code, this.media.destination(code, { code: peer }), message.id, payload.parts);
      this.mobilePush.enqueue(peer, { kind: 'friend', noticeId: code, eventId: message.id });
      this.bump(code, peer);
      return result(message, image);
    });
  }
}

function checkRate(buckets, key, limit) {
  const now = Date.now();
  if (buckets.size > 10_000) {
    for (const [k, value] of buckets) if (value.reset <= now) buckets.delete(k);
    if (buckets.size > 10_000 && !buckets.has(key)) throw failure(429, 'friends_busy', '操作频繁，请稍后再试');
  }
  const current = buckets.get(key);
  const bucket = current?.reset > now ? current : { used: 0, reset: now + 60_000 };
  if (++bucket.used > limit) throw failure(429, 'friends_busy', '操作频繁，请稍后再试');
  buckets.set(key, bucket);
}

function json(response, status, result, headers = {}) {
  response.writeHead(status, { ...secureHeaders, ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(result));
}

function staticFile(response, directory, pathname) {
  const file = pathname === '/' || pathname === '/app' ? 'web.html'
    : ['/friends', '/privacy'].includes(pathname) ? pathname.slice(1) + '.html'
    : /^\/assets\/[A-Za-z0-9_.-]+$/.test(pathname) ? pathname.slice(1) : null;
  const mime = file && contentTypes[extname(file)];
  const path = file && join(directory, file);
  if (!mime || !existsSync(path) || !statSync(path).isFile()) return false;
  response.writeHead(200, { ...(file.endsWith('.html') ? staticHeaders : secureHeaders), 'Content-Type': mime, ...(file.startsWith('assets/') ? { 'Cache-Control': 'public, max-age=86400' } : {}) });
  const stream = createReadStream(path);
  stream.on('error', () => response.destroy());
  response.on('close', () => stream.destroy());
  stream.pipe(response);
  return true;
}

export async function openFriendsService({ dataDir, port = 0, origin: publicOrigin, staticDir, macDownloadUrl, clock = Date.now, proxyIpHeader = null, sendCode, managedMatrix, sendPush, liveActivityPush, iosAppId, providers, providerFetch, webAgents = [], directImageWrites = false, diningCatalogFile, matrixWebOrigin, matrixWebManagedEligibility = false }) {
  // Desktop uses the request helpers from this module without running the standalone service.
  const { WebAgentService } = await import('./web-agents.mjs');
  const imageCodec = directImageWrites ? await import('./friends-direct-image-codec.mjs') : null;
  const download = macDownloadUrl ? new URL(macDownloadUrl) : null;
  if (download && (download.protocol !== 'https:' || download.username || download.password || download.hash)) {
    throw new Error('客户端安装包需要公开的 HTTPS 下载地址');
  }
  if (proxyIpHeader !== null && !['x-real-ip', 'cf-connecting-ip'].includes(proxyIpHeader)) {
    throw new Error('Invalid trusted proxy IP header');
  }
  if (iosAppId && !/^[A-Z0-9]{10}\.com\.getyak\.agentroom\.ios$/.test(iosAppId)) throw new Error('Invalid AgentRoom iOS app ID');
  const matrixConfig = readManagedMatrixConfig(managedMatrix);
  let origin = publicOrigin && friendsOrigin(publicOrigin);
  const matrixWeb = matrixWebOrigin && friendsOrigin(matrixWebOrigin);
  if (matrixWeb && (!origin?.startsWith('https:') || !matrixWeb.startsWith('https:') ||
      new URL(origin).hostname === new URL(matrixWeb).hostname)) throw new Error('Matrix Web requires separate HTTPS Friends and client hosts');
  const providerConfigs = await configureFriendsProviders(providers, providerFetch);
  if (providerConfigs.size && !origin?.startsWith('https:')) throw new Error('Friends identity providers require a public HTTPS origin');
  let diningCatalog;
  try { diningCatalog = loadDiningCatalog(diningCatalogFile); }
  catch {
    console.warn('Friends dining catalog could not be loaded. Dining is disabled.');
    diningCatalog = loadDiningCatalog();
  }
  const directory = new FriendDirectory(dataDir, clock, diningCatalog);
  directory.groups.dining.expire();
  const accounts = new FriendsAccounts(directory, sendCode, [...providerConfigs.keys()]);
  const providerLogin = providerConfigs.size ? new FriendsProviderLogin(accounts, providerConfigs) : null;
  const mobileSources = new FriendsMobileSources(directory.db, clock, owner => directory.bump(owner));
  directory.mobileSources = mobileSources;
  const ownedWorkspaceRelay = new OwnedWorkspaceRelay(directory);
  const mobilePush = new FriendsMobilePush(directory, sendPush, () => origin);
  directory.mobilePush = mobilePush;
  const matrix = matrixConfig && accounts.required ? new FriendsManagedMatrix(accounts, matrixConfig) : null;
  const managedEligibilityEnabled = matrixWebManagedEligibility === true && matrix?.homeserver.startsWith('https:');
  const matrixWebReservations = matrixWeb && managedEligibilityEnabled ? new FriendsManagedWebReservations(directory.db) : null;
  const pairedRunners = new PairedRunnerService(directory.db, clock);
  let webAgentService, liveActivities;
  try {
    liveActivities = new FriendsLiveActivities(directory, clock, liveActivityPush);
    webAgentService = new WebAgentService(directory, accounts, webAgents, clock);
    directory.webAgents = webAgentService;
  } catch (error) {
    liveActivities?.close();
    mobilePush.close();
    directory.db.close();
    throw error;
  }
  const agentCards = new AgentCardSharing(directory, accounts, ownedWorkspaceRelay);
  directory.agentCards = agentCards;
  const buckets = new Map();
  const shutdown = new AbortController();
  const imageBodies = new Map();
  let activeImageBodies = 0, activeImageEncodes = 0;

  async function readDirectImageRequest(request, response, code, ip) {
    const keys = [`account:${code}`, `ip:${ip}`];
    const [accountBodies = 0, ipBodies = 0] = keys.map(key => imageBodies.get(key));
    if (activeImageBodies >= 16 || accountBodies >= 2 || ipBodies >= 6) {
      response.setHeader('Connection', 'close');
      throw failure(429, 'friends_busy', '操作频繁，请稍后再试');
    }
    imageBodies.set(keys[0], accountBodies + 1);
    imageBodies.set(keys[1], ipBodies + 1);
    activeImageBodies++;
    const deadline = setTimeout(() => request.destroy(), 5000);
    try {
      if (Number(request.headers['content-length']) > directImageBodyLimit) throw imageTooLarge();
      return directImageInput(await readJSON(request, directImageBodyLimit, true));
    } catch (error) {
      if (!request.complete && !response.destroyed) response.setHeader('Connection', 'close');
      throw error;
    } finally {
      clearTimeout(deadline);
      activeImageBodies--;
      for (const key of keys) {
        const count = imageBodies.get(key) - 1;
        if (count) imageBodies.set(key, count);
        else imageBodies.delete(key);
      }
    }
  }

  async function handleDirectImage(request, response, identity, ip) {
    const session = accounts.session(identity);
    if (!session) throw mustLogin();
    checkRate(buckets, `direct-image-ip:${ip}`, 60);
    checkRate(buckets, `direct-image-account:${session.code}`, 24);
    const input = await readDirectImageRequest(request, response, session.code, ip);
    if (!accounts.session(identity)) throw mustLogin();
    if (input.actorCode !== session.code) throw loginChanged();
    const peer = peerCode(input.code);
    if (input.action === 'read-direct-image') {
      return json(response, 200, directory.readDirectImage(session.code, peer, input.messageId));
    }
    if (!imageCodec) throw failure(403, 'friend_image_writes_disabled', '此服务暂未开放图片发送');
    directory.directImagePair(session.code, peer);
    if (input.replyTo !== undefined && (typeof input.replyTo !== 'string' || !messagePattern.test(input.replyTo))) throw invalid();
    receiptKey(input.clientId);
    wantsSendReceipt(input);
    const caption = input.caption === undefined ? '' : profileText(input.caption, 3990);
    const data = directImageBytes(input.base64);
    if (activeImageEncodes >= 2) throw failure(429, 'friends_busy', '操作频繁，请稍后再试');
    let normalized;
    activeImageEncodes++;
    try {
      normalized = await imageCodec.normalizeDirectImage(data);
      if (normalized.data.byteLength > directImageLimit) throw imageTooLarge();
    } catch (error) {
      throw error instanceof APIError ? error : invalid();
    } finally {
      activeImageEncodes--;
    }
    if (response.destroyed) return;
    if (!accounts.session(identity)) throw mustLogin();
    const text = caption ? `[图片]\n${caption}` : '[图片]';
    const result = directory.send(session.code, { code: peer, text, clientId: input.clientId, replyTo: input.replyTo, receiptVersion: input.receiptVersion },
      { ...normalized, inputHash: digest(data), byte_size: normalized.data.byteLength });
    mobilePush.kick();
    return json(response, 200, result);
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 8000 }, async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      if (url.origin !== origin) throw forbidden();
      const realIp = proxyIpHeader && request.headers[proxyIpHeader];
      const ip = typeof realIp === 'string' && isIP(realIp) ? realIp : request.socket.remoteAddress;
      const managedEligibility = url.pathname === matrixWebManagedEligibilityPath;
      const managedReservation = url.pathname === matrixWebManagedReservationPath;
      const managed = managedEligibility || managedReservation;
      if ((url.pathname === matrixWebAdmission || managed) && !url.search && !url.hash) {
        const method = managedEligibility ? 'GET' : 'POST';
        if (!matrixWeb || !['OPTIONS', method].includes(request.method) ||
            (managed && (!matrixWebReservations || request.url !== url.pathname))) {
          throw failure(404, 'not_found', '未找到这个页面');
        }
        const fetchSite = request.headers['sec-fetch-site'];
        if (request.headers.origin !== matrixWeb || ((managed || fetchSite !== undefined) && fetchSite !== 'same-site') ||
            request.headers.authorization !== undefined) throw forbidden();
        checkRate(buckets, `matrix-web-ip:${ip}`, 180);
        response.setHeader('Vary', 'Origin');
        response.setHeader('Access-Control-Allow-Origin', matrixWeb);
        response.setHeader('Access-Control-Allow-Credentials', 'true');
        if (request.method === 'OPTIONS') {
          const allowedHeaders = managedReservation ? ['Content-Type', matrixWebBindingHeader]
            : [managedEligibility ? matrixWebBindingHeader : 'Content-Type'];
          const permitted = allowedHeaders.map(header => header.toLowerCase());
          const headers = (request.headers['access-control-request-headers'] || '').toLowerCase().split(/\s*,\s*/).filter(Boolean);
          if (request.headers['access-control-request-method'] !== method ||
              (managed && (headers.length !== permitted.length || new Set(headers).size !== headers.length)) ||
              headers.some(header => !permitted.includes(header))) throw forbidden();
          response.writeHead(204, { ...secureHeaders, 'Access-Control-Allow-Methods': method,
            'Access-Control-Allow-Headers': allowedHeaders.join(', '), 'Access-Control-Max-Age': '300' }).end();
          return;
        }
        if (!managedEligibility && request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw invalid();
        const identity = readAccountToken(request, `__Host-${accountCookieName}`);
        const initial = identity.browser && accounts.session(identity);
        if (!initial) throw mustLogin();
        checkRate(buckets, `matrix-web-session:${digest(identity.token)}`, 90);
        const sessionBinding = digest(JSON.stringify(['matrix-web-session-v1', origin, matrixWeb, identity.token]));
        if (managed && request.headers[matrixWebBindingHeader.toLowerCase()] !== sessionBinding) throw forbidden();
        if (managedEligibility) {
          if (!matrix.isEnrolled(initial.code)) return json(response, 200, { eligible: false, reason: 'managed_account_required' });
          if (!matrixWebRecentlySignedIn(initial, clock())) {
            return json(response, 200, { eligible: false, reason: 'recent_sign_in_required' });
          }
          return json(response, 200, { eligible: true });
        }
        if (managedReservation) {
          const body = await readJSON(request, 512);
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2 ||
              !['reserve', 'cancel'].includes(body.action) || typeof body.attemptId !== 'string' ||
              !matrixWebAttemptId.test(body.attemptId)) throw invalid();
          if (response.destroyed) return;
          const result = directory.transaction(() => {
            const session = accounts.session(identity);
            if (!session || session.code !== initial.code || session.device !== initial.device) throw mustLogin();
            const now = clock();
            if (!matrixWebRecentlySignedIn(session, now) || !matrix.isEnrolled(session.code)) throw forbidden();
            return matrixWebReservations.act(body, {
              accountScope: accounts.mac('matrix-web-reservation-account-v1', session.code),
              sessionScope: accounts.mac('matrix-web-reservation-session-v1', JSON.stringify([session.code, session.device, sessionBinding])),
              cookieExpiresAt: session.expiresAt,
              recentUntil: session.createdAt + matrixWebRecentSignIn,
              homeserver: matrix.homeserver,
              mxid: matrix.userId(session.code),
            }, now);
          });
          if (result === 'denied') throw forbidden();
          if (result === 'inactive') throw failure(409, 'managed_reservation_inactive', '连接请求已取消或已过期');
          if (result === 'busy') throw failure(409, 'managed_reservation_busy', '此浏览器已有待处理的连接请求');
          if (result === 'limit') throw failure(429, 'managed_reservation_limit', '已达到连接请求上限');
          return json(response, 200, result);
        }
        const body = await readJSON(request, 128);
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) throw invalid();
        const session = accounts.session(identity);
        if (!session || session.code !== initial.code || session.device !== initial.device) throw mustLogin();
        return json(response, 200, { actorCode: session.code, sessionBinding });
      }
      if (providerLogin) {
        const provider = url.pathname.slice(providerCallbackPath.length);
        const callback = url.pathname.startsWith(providerCallbackPath) &&
          (provider === 'apple' && request.method === 'POST' || provider === 'google' && request.method === 'GET');
        if (callback) {
          checkRate(buckets, `provider-callback:${ip}`, 120);
          const params = await providerCallbackParams(request, url);
          const result = await providerLogin.callback(provider, params, origin);
          if (!response.destroyed) writeProviderReturn(response, result, secureHeaders);
          return;
        }
        if (request.method === 'GET' && !url.search && url.pathname.startsWith(providerStartPath)) {
          checkRate(buckets, `provider-redirect:${ip}`, 120);
          const location = providerLogin.authorization(url.pathname.slice(providerStartPath.length), origin);
          response.writeHead(302, { ...secureHeaders, Location: location });
          response.end();
          return;
        }
      }
      if (request.headers['sec-fetch-site'] === 'cross-site' && request.method !== 'GET') throw forbidden();
      if (request.method === 'GET' && iosAppId && url.pathname === '/.well-known/apple-app-site-association' && !url.search) {
        return json(response, 200, { applinks: { details: [{ appIDs: [iosAppId], components: [
          { '/': '/friends', '#': 'invite=*' },
          { '/': '/friends', '#': 'card=*' },
          { '/': '/friends', '#': 'contact=*' },
        ] }] } });
      }
      if (request.method === 'GET' && staticDir && staticFile(response, staticDir, url.pathname)) return;
      const runnerDownload = runnerDownloads.get(url.pathname);
      if (runnerDownload && !url.search && ['GET', 'HEAD'].includes(request.method)) {
        const { pairedRunnerArchive } = await import('./paired-runner-distribution.mjs');
        const archive = await pairedRunnerArchive();
        if (response.destroyed) return;
        const { archiveName, checksum } = runnerDownload;
        const body = checksum ? Buffer.from(`${archive.etag.slice(1, -1)}  ${archiveName}\n`) : archive.body;
        const etag = checksum ? `"sha256-${archive.etag.slice(1, -1)}"` : archive.etag;
        const headers = { ...secureHeaders, 'Cache-Control': 'private, no-cache', ETag: etag };
        if (request.headers['if-none-match'] === etag) {
          response.writeHead(304, headers).end();
          return;
        }
        response.writeHead(200, { ...headers, 'Content-Type': checksum ? 'text/plain; charset=utf-8' : 'application/gzip',
          'Content-Disposition': `attachment; filename="${checksum ? archiveName.replace(/\.tar\.gz$/, '.sha256') : archiveName}"`,
          'Content-Length': body.length });
        response.end(request.method === 'HEAD' ? undefined : body);
        return;
      }
      const runner = url.pathname === runnerAPI && request.method === 'POST';
      const webAgent = url.pathname === webAgentPath && request.method === 'POST';
      const directImage = url.pathname === directImagePath && request.method === 'POST';
      const liveActivity = url.pathname === liveActivityPath && request.method === 'POST' && !url.hash;
      const matrixSession = url.pathname === managedMatrixPath && request.method === 'POST' && !url.hash;
      if (url.search || !runner && !webAgent && !matrixSession && !directImage && !liveActivity && (url.pathname !== API || !['GET', 'POST'].includes(request.method))) throw failure(404, 'not_found', '未找到这个页面');
      const https = origin.startsWith('https:');
      const cookieKey = name => https ? `__Host-${name}` : name;
      const cookie = (name, token, seconds) => `${cookieKey(name)}=${token}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Strict${https ? '; Secure' : ''}`;
      let input;
      if (request.method === 'POST') {
        if (!matrixSession && (runner || webAgent || !request.headers.authorization) && request.headers.origin !== origin) throw forbidden();
        checkRate(buckets, `ingress:${ip}`, 1200);
        if (directImage) return await handleDirectImage(request, response, readAccountToken(request, cookieKey(accountCookieName)), ip);
        if (liveActivity) {
          if (!liveActivities.enabled) throw failure(404, 'not_found', '未找到这个页面');
          const identity = readAccountToken(request, cookieKey(accountCookieName));
          const current = !identity.browser && accounts.session(identity);
          if (!current) throw mustLogin();
          checkRate(buckets, `live-activity:${current.device}`, 90);
          checkRate(buckets, `live-activity-ip:${ip}`, 240);
          const body = await readJSON(request, 4096);
          const session = accounts.session(identity);
          if (!session || session.code !== current.code || session.device !== current.device) throw mustLogin();
          const result = liveActivities.act(body, session, identity.token);
          liveActivities.kick();
          return json(response, 200, result);
        }
        if (matrixSession) {
          if (!request.headers.authorization) throw mustLogin();
          if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) throw forbidden();
          const identity = readAccountToken(request, cookieKey(accountCookieName));
          const current = accounts.session(identity);
          if (!current) throw mustLogin();
          if (!matrix) throw failure(503, 'managed_matrix_not_configured', '此服务尚未提供 Pile In 消息');
          checkRate(buckets, `matrix-ip:${ip}`, 60);
          const body = await readJSON(request, 512);
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
            !Object.hasOwn(body, 'deviceId') || !isManagedDeviceId(body.deviceId)) throw invalid();
          if (!accounts.session(identity)) throw mustLogin();
          checkRate(buckets, `matrix-account:${current.code}`, 8);
          const closed = new AbortController();
          response.once('close', () => closed.abort());
          if (response.destroyed) return;
          const credentials = await matrix.login(current.code, body.deviceId, AbortSignal.any([closed.signal, shutdown.signal]));
          const stillOwnsSession = () => {
            const verified = accounts.session(identity);
            return verified?.code === current.code && verified.device === current.device;
          };
          if (response.destroyed || !stillOwnsSession()) {
            void revokeManagedMatrixDevice(credentials);
            if (response.destroyed) return;
            throw mustLogin();
          }
          await matrix.initializeProfile(current.code, current.name, credentials);
          if (response.destroyed || !stillOwnsSession()) {
            void revokeManagedMatrixDevice(credentials);
            if (response.destroyed) return;
            throw mustLogin();
          }
          matrix.enroll(current.code);
          return json(response, 200, credentials);
        }
        if (webAgent) {
          if (request.headers.authorization) throw forbidden();
          const session = accounts.session(readAccountToken(request, cookieKey(accountCookieName)));
          if (!session) throw mustLogin();
          checkRate(buckets, `web-agent:${session.code}`, 240);
          const body = await readJSON(request, 55_000);
          if (!accounts.session(readAccountToken(request, cookieKey(accountCookieName)))) throw mustLogin();
          if (body?.actorCode !== session.code) throw loginChanged();
          return json(response, 200, webAgentService.act(session.code, body));
        }
        // A verified desktop composer accepts 30,000 UTF-16 units. JSON escaping can require six bytes per unit.
        const signedIn = !runner && accounts.session(readAccountToken(request, cookieKey(accountCookieName)));
        const body = await readJSON(request, signedIn ? 192_000 : undefined);
        if (runner) {
          checkRate(buckets, `ip:${ip}`, 240);
          const authorization = request.headers.authorization;
          const verified = !authorization && accounts.session(readAccountToken(request, cookieKey(accountCookieName)));
          return json(response, 200, await pairedRunners.act(body, { session: verified || null, origin, authorization }));
        }
        input = readFriendAction(body);
      }
      const accountIdentity = readAccountToken(request, cookieKey(accountCookieName));
      const session = accounts.session(accountIdentity);
      const authorizeMobileWrite = scope => {
        if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
            Object.keys(scope).some(key => !['sourceId', 'sourceOrigin', 'proof'].includes(key)) ||
            typeof scope.proof !== 'string' || !tokenPattern.test(scope.proof) ||
            typeof scope.sourceOrigin !== 'string' || scope.sourceOrigin.length > 300) throw invalid();
        let sourceOrigin;
        try { sourceOrigin = friendsOrigin(scope.sourceOrigin); } catch { throw invalid(); }
        if (!session || accountIdentity.browser) throw mustLogin();
        return () => mobileSources.authorizeCardWrite(session, { ...scope, sourceOrigin });
      };
      if (input && Object.hasOwn(ownedWorkspaceRelayActions, input.action)) {
        if (!session) throw mustLogin();
        if (ownedWorkspaceRelay.usesPreviewBudget(input, session, accountIdentity.browser, accountIdentity.token)) {
          checkRate(buckets, `owned-workspace-preview:${session.device}`, 120);
          checkRate(buckets, `owned-workspace-preview-ip:${ip}`, 480);
        } else {
          checkRate(buckets, `owned-workspace:${session.device}`, 180);
        }
        return json(response, 200, ownedWorkspaceRelay.act(input, session, accountIdentity.browser, accountIdentity.token));
      }
      if (input?.action === 'owned-agent-sources') {
        if (!session) throw mustLogin();
        checkRate(buckets, `owned-agent-sources:${session.device}`, 120);
        if (input.actorCode !== session.code) throw loginChanged();
        return json(response, 200, { sources: ownedWorkspaceRelay.browserSources(session.code, mobileSources.list(session.code).sources) });
      }
      if (input?.action === 'owned-agent-thread-index') {
        if (!session) throw mustLogin();
        if (input.actorCode !== session.code) throw loginChanged();
        checkRate(buckets, `owned-agent-thread-index:${session.device}`, 120);
        const sources = ownedWorkspaceRelay.browserSources(session.code, mobileSources.list(session.code).sources);
        return json(response, 200, mobileSources.readThreadIndex(session.code, sources, input.before));
      }
      if (input?.action === 'mobile-source-thread-index') {
        if (accountIdentity.browser || !session) throw mustLogin();
        if (input.actorCode !== session.code) throw loginChanged();
        checkRate(buckets, `mobile-source-thread-index:${session.device}`, 180);
        return json(response, 200, directory.transaction(() => mobileSources.publishThreads(session, input)));
      }
      if (input?.action === 'owned-agent-source-remove') {
        if (!session) throw mustLogin();
        checkRate(buckets, `owned-agent-source-remove:${session.device}`, 30);
        if (input.actorCode !== session.code) throw loginChanged();
        return json(response, 200, directory.transaction(() => mobileSources.remove(session.code, input.sourceId)));
      }
      if (input?.action === 'mobile-history-tail') {
        if (accountIdentity.browser || !session) throw mustLogin();
        if (input.actorCode !== session.code) throw loginChanged();
        checkRate(buckets, `mobile-history-tail:${session.device}`, 120);
        return json(response, 200, directory.mobileHistoryTail(session.code, input));
      }
      if (input?.action === 'mobile-inbox') {
        if (accountIdentity.browser || !session) throw mustLogin();
        checkRate(buckets, `mobile-inbox:${session.device}`, 90);
        return json(response, 200, directory.mobileInbox(session.code, input.revision));
      }
      if (input && ['mobile-push-register', 'mobile-push-unregister', 'mobile-push-event'].includes(input.action)) {
        if (accountIdentity.browser || !session) throw mustLogin();
        checkRate(buckets, `mobile-push:${session.device}`, 120);
        if (input.action === 'mobile-push-register') {
          const result = directory.transaction(() => mobilePush.register(accountIdentity.token, input.token, input.groupMessages));
          return json(response, 200, result);
        }
        if (input.action === 'mobile-push-unregister') return json(response, 200, mobilePush.remove(accountIdentity.token));
        const result = directory.transaction(() => mobilePush.sourceNotice(session, input));
        mobilePush.kick();
        return json(response, 200, result);
      }
      if (input?.action === 'mobile-source-photo-publish') {
        if (accountIdentity.browser || !session) throw mustLogin();
        if (input.actorCode !== session.code) throw loginChanged();
        checkRate(buckets, `mobile-photo-publish:${session.device}`, 180);
        const bytes = nativePortraitBytes(input.portraitPng);
        if (!bytes) throw invalid();
        const png = await nativeContactPhoto(bytes);
        if (!png) throw invalid();
        if (!accounts.session(accountIdentity)) throw mustLogin();
        return json(response, 200, directory.transaction(() => mobileSources.publishAgentPortrait(session, input, png)));
      }
      if (input?.action === 'mobile-source-portrait') {
        if (!session) throw mustLogin();
        if (input.actorCode !== undefined && input.actorCode !== session.code) throw loginChanged();
        checkRate(buckets, `mobile-portrait:${session.device}`, 120);
        const read = () => mobileSources.agentPortrait(session.code, input.sourceId, input.agentId);
        const entry = read();
        const portraitPng = entry.portraitPng ?? await nativeAgentCardPortrait(entry.appearance?.avatar);
        const current = read();
        if (!accounts.session(accountIdentity)) throw mustLogin();
        return json(response, 200, { ...(JSON.stringify(current) === JSON.stringify(entry) && { portraitPng }) });
      }
      if (input?.action === 'mobile-source-discover') {
        if (accountIdentity.browser || !session) throw mustLogin();
        if (input.actorCode !== session.code) throw loginChanged();
        checkRate(buckets, `mobile-source-discover:${session.device}`, 60);
        return json(response, 200, directory.transaction(() => mobileSources.publishDiscovery(session, input)));
      }
      if (input && ['mobile-proof', 'mobile-proof-check', 'mobile-source-publish', 'mobile-source-list', 'mobile-source-remove'].includes(input.action)) {
        if (accountIdentity.browser || input.action !== 'mobile-proof-check' && !session) throw mustLogin();
        checkRate(buckets, session ? `mobile:${session.device}` : `mobile-proof-check:${ip}`, session ? 240 : 1000);
        let sourceOrigin;
        if (input.action === 'mobile-source-publish' && input.sourceOrigin === undefined) {
          // An account workspace uses only the outgoing relay. An empty database origin has no direct access route.
          sourceOrigin = '';
        } else if (['mobile-proof', 'mobile-proof-check', 'mobile-source-publish'].includes(input.action)) {
          try {
            if (typeof input.sourceOrigin !== 'string' || input.sourceOrigin.length > 300) throw invalid();
            sourceOrigin = friendsOrigin(input.sourceOrigin);
          } catch { throw invalid(); }
        }
        if (input.action === 'mobile-proof') return json(response, 200, mobileSources.mint(accountIdentity.token, sourceOrigin));
        if (input.action === 'mobile-proof-check') return json(response, 200, mobileSources.verify(accountIdentity.token, sourceOrigin, input.sourceId));
        if (input.action === 'mobile-source-publish') {
          return json(response, 200, directory.transaction(() => mobileSources.publish(session.code, sourceOrigin, input, session.device)));
        }
        if (input.action === 'mobile-source-remove') {
          return json(response, 200, directory.transaction(() => mobileSources.remove(session.code, input.sourceId)));
        }
        const result = mobileSources.list(session.code, { includeOrigin: true, includeDiscovered: input.includeDiscovered, knownSourceIds: input.knownSourceIds });
        return json(response, 200, { ...result, catalogRevision: mobileSources.catalogRevision(session.code),
          sources: ownedWorkspaceRelay.browserSources(session.code, result.sources) });
      }

      if (input && !publicAgentCardActions.has(input.action)) {
        checkRate(buckets, session && !accountIdentity.browser ? `device:${session.device}` : `ip:${ip}`, 240);
      }
      const identity = session || !accountIdentity.browser ? accountIdentity : readAccountToken(request, cookieKey(cookieName));
      const profile = accounts.required ? session && { code: session.code, name: session.name } : directory.account(identity.token);
      const state = (person, currentSession) => ({
        ...directory.state(person, Boolean(currentSession)),
        cardProfiles: true,
        avatarAppearances: true,
        cardNameLimit: 80,
        cardShareApproval: true,
        cardShareOnboarding: true,
        cardOwnedShares: true,
        cardContactShares: true,
        cardAccessApprovals: true,
        cardSentRequests: true,
        cardShareExpiration: true,
        cardShareRenewal: true,
        messageReplies: true,
        messageReceiptVersion: 1,
        ...(matrix && { managedMatrix: true }),
        ...(accounts.required && { auth: accounts.state(currentSession) }),
        ...(currentSession && person && {
          profileAgents: directory.profileAgents(person.code),
          messageReactions: true,
          ...(!accountIdentity.browser && { agentExcerptDrafts: true, outgoingMessageReceipts: true }),
          friendMediaVersion: 1,
          requestActors: true,
          friendJoinActor: true,
          readPositions: true,
          friendInbox: directory.friendInbox(person.code),
          conversationReads: directory.conversationReads(person.code),
          conversationReadHeads: directory.conversationReadHeads(person.code),
          conversationPreferences: directory.conversationPreferences(person.code), conversationMute: true, conversationDrafts: true,
          conversationPreferenceSources: directory.conversationPreferenceSources(person.code),
          ...(accountIdentity.browser && { boundSessionRevocation: true, receivedAgentResume: true, receivedAgentExcerpt: true }),
          ownedAgentThreads: mobileSources.readThreadIndex(person.code,
            ownedWorkspaceRelay.browserSources(person.code, mobileSources.list(person.code).sources)),
          receivedConversations: agentCards.received({ scope: 'conversations' }, person, origin),
          mobileInboxReadPositions: true, mobileInboxRevisions: true, mobileHistoryTail: true,
          mobileSourceRetirement: true,
          mobileSourceDiscovery: true,
          ...(!accountIdentity.browser && { mobileCatalogRevision: mobileSources.catalogRevision(person.code) }),
          accountWorkspaceAccess: true,
          mobileGroupAgentSharing: true,
          mobileCardWriteScope: true,
          ...(liveActivities.enabled && !accountIdentity.browser && { liveActivityRegistration: true }),
          ...(matrixWeb && accountIdentity.browser && { matrixWebOrigin: matrixWeb }),
          ...(imageCodec && { directImageWrites: true }),
          emailDiscovery: accounts.emailDiscovery(person.code),
          profileNameEditing: true,
          contactPreferences: directory.contactPreferences(person.code),
          contactLabelOverrides: true,
          contactLabelsSet: directory.contactLabelsSet(person.code),
        }),
        ...(person && { socialProfile: directory.socialProfile(person.code, person.code), socialContacts: directory.socialContacts(person.code) }),
      });
      if (!input) {
        if (session) {
          directory.touchProfile(session.code);
          const device = readFriendsLoginDevice(request.headers, accountIdentity.browser);
          if (device) accounts.updateLoginDevice(session.code, accountIdentity, device);
        }
        return json(response, 200, { ...state(profile, session), ...(download && { macDownloadUrl: download.href }) });
      }
      const emailDiscoveryAction = input.action === 'lookup-email' || input.action === 'set-email-discovery';
      const sessionAction = input.action === 'auth-sessions' || input.action === 'auth-revoke-session';
      const mediaAction = Object.hasOwn(friendMediaActions, input.action);
      const mediaSend = input.generatedFiles !== undefined ||
        Array.isArray(input.content?.parts) && input.content.parts.some(part => part?.type === 'media');
      if ((mediaAction || mediaSend) && !session) throw mustLogin();
      const accountAction = emailDiscoveryAction || sessionAction || mediaAction || Object.hasOwn(diningActions, input.action) ||
        ['contact-preferences-set', 'read-position', 'conversation-read', 'message-history', 'conversation-preferences-set',
          'conversation-draft', 'conversation-draft-set', 'conversation-draft-clear', 'group-share-excerpt'].includes(input.action);
      if (accountAction && !session) throw mustLogin();
      const actorPinned = accountAction || (mediaSend && input.action !== 'group-finish') ||
        (input.actorCode !== undefined && ['request', 'respond', 'group-answer', 'invite', 'join', 'auth-logout'].includes(input.action));
      if (actorPinned && (!session || input.actorCode !== session.code)) throw loginChanged();
      if (input.action === 'auth-start') {
        if (session) throw conflict();
        checkRate(buckets, `email-start:${ip}`, 12);
        const usingProvider = 'providerReceipt' in input || 'providerVerifier' in input;
        if (usingProvider && 'email' in input) throw failure(400, 'invalid_input', '请检查填写的内容');
        if (usingProvider && !providerLogin) throw failure(503, 'friend_provider_unavailable', '此登录方式暂时不可用');
        const started = await (usingProvider ? providerLogin.sendEmailCode(input, identity) : accounts.start(input.email, identity));
        if (!response.destroyed) return json(response, 200, started);
        return;
      }
      if (input.action === 'auth-provider-start') {
        if (session) throw conflict();
        if (!providerLogin) throw failure(503, 'friend_provider_unavailable', '此登录方式暂时不可用');
        checkRate(buckets, `provider-start:${ip}`, 24);
        return json(response, 200, providerLogin.start(input, identity, origin));
      }
      if (input.action === 'auth-verify' || input.action === 'auth-provider-finish') {
        if (!accounts.required || session) throw conflict();
        const isProvider = input.action === 'auth-provider-finish';
        if (isProvider && !providerLogin) throw failure(503, 'friend_provider_unavailable', '此登录方式暂时不可用');
        checkRate(buckets, `${isProvider ? 'provider' : 'email'}-verify:${ip}`, 40);
        const linking = !isProvider && ('providerReceipt' in input || 'providerVerifier' in input);
        if (linking && !providerLogin) throw failure(503, 'friend_provider_unavailable', '此登录方式暂时不可用');
        const loginIdentity = { ...identity, deviceInfo: readFriendsLoginDevice(request.headers, identity.browser) };
        const verified = isProvider ? providerLogin.finish(input, loginIdentity) : accounts.verify(input, loginIdentity,
          linking ? (emailKey, now) => providerLogin.confirmEmail(input, identity, emailKey, now) : undefined);
        return json(response, 200, {
          ...state(verified.profile, true),
          ...(!identity.browser && { sessionToken: verified.token, legacyLinked: verified.legacyLinked }),
        }, identity.browser ? { 'Set-Cookie': cookie(accountCookieName, verified.token, sessionSeconds) } : {});
      }
      if (sessionAction) {
        checkRate(buckets, `auth-sessions:${session.code}`, 60);
        return json(response, 200, input.action === 'auth-sessions'
          ? accounts.sessions(session.code, accountIdentity, input.expectedCurrentSessionId)
          : accounts.revokeSession(session.code, accountIdentity, input.sessionId, input.expectedCurrentSessionId));
      }
      if (input.action === 'auth-logout') {
        accounts.logout(identity);
        return json(response, 200, state(null, null), identity.browser ? { 'Set-Cookie': cookie(accountCookieName, '', 0) } : {});
      }
      if (input.action === 'register') {
        if (accounts.required) throw mustLogin();
        const clientId = receiptKey(input.clientId);
        const token = identity.browser && !profile
          ? createHmac('sha256', directory.browserKey).update(clientId).digest('base64url')
          : identity.token;
        if (!profile) checkRate(buckets, `register:${ip}`, 24);
        const account = directory.register(input.name, token);
        return json(response, 200, state(account, null), identity.browser ? { 'Set-Cookie': cookie(cookieName, token, 31536000) } : {});
      }
      if (input.action === 'preview') {
        const invitation = directory.activeInvite(input.token);
        if (invitation.claims >= 20) throw unavailable();
        return json(response, 200, { person: directory.person(invitation.owner), socialProfile: directory.socialProfile(invitation.owner) });
      }
      if (Object.hasOwn(agentCardActions, input.action)) {
        const limit = { 'card-view': 120, 'card-open': 24, 'card-send': 36, 'card-received-send-excerpt': 36, 'card-handoff': 12,
          'card-received-handoff': 12, 'card-work': 40 }[input.action] ?? 60;
        const browserSessionHash = session && accountIdentity.browser && browserBoundAgentCardActions.has(input.action)
          ? digest(accountIdentity.token) : null;
        const actor = browserSessionHash ?? (!accountIdentity.browser && session ? session.device : ip);
        if (!publicAgentCardActions.has(input.action)) checkRate(buckets, `${input.action}:${actor}`, limit);
        const authorizeSource = Object.hasOwn(input, 'mobileSource') ? authorizeMobileWrite(input.mobileSource) : undefined;
        const { headers, ...result } = agentCards.act(input, {
          request, session, browser: accountIdentity.browser, origin, cookie, cookieKey, macDownloadUrl: download?.href,
          authorizeSource,
          accountSessionHash: session && !accountIdentity.browser ? digest(accountIdentity.token) : null,
          browserSessionHash,
          checkCardRate: id => checkRate(buckets, `${input.action}:${id}:${actor}`, limit),
        });
        if (input.action === 'card-preview' && input.nativePortrait === true && result.card?.profile?.avatar) {
          const portraitPng = await nativeAgentCardPortrait(result.card.profile.avatar);
          if (portraitPng) result.card.profile.portraitPng = portraitPng;
        }
        if (input.action === 'card-received-portrait') {
          const portraitPng = await nativeAgentCardPortrait(result.avatar);
          if (!accounts.session(accountIdentity)) throw mustLogin();
          const current = agentCards.act(input, { session, origin });
          return json(response, 200, { ...(JSON.stringify(current.avatar) === JSON.stringify(result.avatar) && { portraitPng }) }, headers);
        }
        return json(response, 200, result, headers);
      }
      if (emailDiscoveryAction) {
        if (input.action === 'set-email-discovery') {
          if (typeof input.enabled !== 'boolean') throw invalid();
          return json(response, 200, accounts.setEmailDiscovery(session.code, input.enabled));
        }
        checkRate(buckets, `email-lookup-account:${session.code}`, 10);
        checkRate(buckets, `email-lookup-ip:${ip}`, 30);
        const person = accounts.lookupEmail(session.code, input.email);
        if (!person) return json(response, 200, { person: null });
        const row = directory.row(session.code, person.code);
        return json(response, 200, row?.state === 'blocked' ? { person: null } : {
          person,
          relationship: row ? directory.relationship(row, session.code, person) : null,
        });
      }
      if (!profile) throw accounts.required ? mustLogin() : failure(401, 'friend_profile_required', '请先创建好友名片');
      const code = profile.code;
      const reacting = input.action === 'react' || input.action === 'group-react';
      const replying = (input.action === 'send' || input.action === 'group-send') && input.replyTo !== undefined;
      if (reacting && !session) throw mustLogin();
      if ((input.actorCode !== undefined || reacting || replying || ['follow', 'profile-view', 'profile-update'].includes(input.action)) &&
          input.actorCode !== code) throw conflict();
      if (reacting) {
        if (typeof input.messageId !== 'string' || !messagePattern.test(input.messageId) || (input.emoji !== null && !reactionEmoji.has(input.emoji))) throw invalid();
        receiptKey(input.clientId);
      }
      if (replying && (typeof input.replyTo !== 'string' || !messagePattern.test(input.replyTo))) throw invalid();
      const device = session?.device || digest(identity.token);
      if (mediaAction) checkRate(buckets, `message-media:${code}`, 900);
      else if (input.action === 'group-work') checkRate(buckets, `group-worker:${code}:${device}`, 40);
      else if (input.action === 'watch') checkRate(buckets, `watch:${digest(identity.token)}`, 36);
      else if (['read-position', 'conversation-read', 'message-history', 'conversation-draft', 'conversation-draft-set', 'conversation-draft-clear'].includes(input.action)) {
        checkRate(buckets, `${input.action}:${digest(identity.token)}`, 90);
      } else checkRate(buckets, `account:${code}`, 90);
      if (['request', 'join', 'lookup', 'invite'].includes(input.action)) checkRate(buckets, `contacts:${code}`, 20);
      let result;
      switch (input.action) {
        case 'contact-preferences-set': result = directory.setContactPreferences(code, input); break;
        case 'conversation-preferences-set': result = directory.setConversationPreference(code, input); break;
        case 'conversation-draft': result = { draft: directory.conversationDraft(code, input.key) }; break;
        case 'conversation-draft-set': result = directory.setConversationDraft(code, input); break;
        case 'conversation-draft-clear': result = directory.clearDeliveredDraft(code, input); break;
        case 'watch': {
          if (session) directory.touchProfile(code);
          const closed = new AbortController();
          response.once('close', () => closed.abort());
          result = await directory.watch(code, input.revision, AbortSignal.any([closed.signal, shutdown.signal]));
          if (accounts.required && !accounts.session(identity)) throw mustLogin();
          break;
        }
        case 'follow': result = directory.setFollow(code, peerCode(input.code), input.following); break;
        case 'profile-view': {
          const peer = peerCode(input.code);
          if (!directory.person(peer)) throw missing();
          result = { socialProfile: directory.socialProfile(peer, code, Boolean(session)) };
          break;
        }
        case 'profile-update':
          if (!session) throw mustLogin();
          result = directory.updateSocialProfile(code, input);
          break;
        case 'lookup': {
          result = directory.lookup(code, input.code);
          if (matrix && session && !identity.browser && !result.self && !result.relationship) {
            const managedMatrixId = matrix.lookup(code, result.person.code);
            if (managedMatrixId) result = { ...result, managedMatrixId };
          }
          break;
        }
        case 'profile-agents':
          if (!session) throw mustLogin();
          result = directory.friendProfileAgents(code, peerCode(input.code));
          break;
        case 'profile-agent-visibility':
          if (!session) throw mustLogin();
          result = directory.setProfileAgent(code, input);
          break;
        case 'request': result = directory.request(code, peerCode(input.code), input.version, 'code'); break;
        case 'respond': result = directory.respond(code, input); break;
        case 'invite': result = directory.invite(code, identity.token, input.clientId, origin, Boolean(session)); break;
        case 'revoke': result = directory.revoke(code, input.inviteId); break;
        case 'join': {
          const invitation = directory.activeInvite(input.token);
          result = directory.request(code, invitation.owner, input.version, 'invite', input.token);
          break;
        }
        case 'messages':
          result = directory.messages(code, peerCode(input.code), Boolean(session), Boolean(imageCodec),
            undefined, input.includeOutgoingReceipts === true);
          break;
        case 'message-history': result = directory.messageHistory(code, input); break;
        case 'read-position': result = directory.readPosition(code, input); break;
        case 'conversation-read': result = directory.setConversationRead(code, input); break;
        case 'media-start': result = directory.media.start(code, input); break;
        case 'media-append': result = directory.media.append(code, input); break;
        case 'media-abandon': result = directory.media.abandon(code, input); break;
        case 'media-read': result = directory.media.read(code, input); break;
        case 'send':
          result = directory.send(code, input);
          mobilePush.kick();
          break;
        case 'react': result = directory.react(code, input); break;
        case 'group-create': result = directory.groups.create(code, input); break;
        case 'group-answer': result = directory.groups.answer(code, input); break;
        case 'group-view':
          result = directory.groups.view(code, input.groupId, Boolean(session), input.includeOutgoingReceipts === true);
          break;
        case 'group-send':
          result = directory.groups.send(code, input);
          mobilePush.kick();
          break;
        case 'group-share-excerpt':
          if (identity.browser) throw forbidden();
          result = directory.groups.send(code, input, true);
          mobilePush.kick();
          break;
        case 'group-react': result = directory.groups.react(code, input); break;
        case 'dining-start': result = directory.groups.dining.start(code, input); break;
        case 'dining-submit': result = directory.groups.dining.submit(code, input); break;
        case 'dining-withdraw': result = directory.groups.dining.withdraw(code, input); break;
        case 'group-agent-portrait': {
          const read = () => directory.groups.agentPortrait(code, input.groupId, input.agentId);
          const entry = read();
          const portraitPng = entry.portraitPng ?? await nativeAgentCardPortrait(entry.appearance?.avatar);
          const current = read();
          if (session && !accounts.session(accountIdentity)) throw mustLogin();
          result = { ...(JSON.stringify(current) === JSON.stringify(entry) && { portraitPng }) };
          break;
        }
        case 'group-agent-appearance': {
          if (identity.browser) throw forbidden();
          const bytes = nativePortraitBytes(input.portraitPng);
          const png = bytes && await nativeContactPhoto(bytes);
          if (input.portraitPng !== undefined && !png) throw invalid();
          if (session && !accounts.session(accountIdentity)) throw mustLogin();
          result = directory.groups.updateAgentAppearance(code, device, input, png);
          break;
        }
        case 'group-agent-add':
        case 'group-agent-remove':
          if (identity.browser) throw forbidden();
          if (input.access === 'source' && !session) throw mustLogin();
          result = directory.groups.agent(code, device, input, input.action === 'group-agent-remove',
            Object.hasOwn(input, 'mobileSource') ? authorizeMobileWrite(input.mobileSource) : undefined);
          break;
        case 'group-reply-status':
          if (identity.browser || !session) throw forbidden();
          result = directory.groups.replyStatus(code, device, input);
          break;
        case 'group-work':
        case 'group-claim':
        case 'group-finish':
          if (identity.browser) throw forbidden();
          result = input.action === 'group-work' ? { ...directory.groups.work(code, device), avatarAppearances: true, messageReceiptVersion: 1, ...(session && { friendMediaVersion: 1 }) } :
            input.action === 'group-claim' ? directory.groups.claim(code, device, input) : directory.groups.finish(code, device, input);
          break;
        case 'group-dining-search':
          if (identity.browser) throw forbidden();
          if (!session) throw mustLogin();
          result = directory.groups.finish(code, device, { ...input, failed: false }, true);
          break;
        default: throw invalid();
      }
      if (!response.destroyed) return json(response, 200, result);
    } catch (error) {
      if (response.destroyed || response.headersSent) return;
      const expected = error instanceof APIError;
      const status = expected ? error.status : 500;
      const code = expected ? error.code : 'friends_unavailable';
      const message = expected ? error.message : '好友服务暂时无法连接';
      const requestId = request.url?.split('?')[0] === API ? randomUUID() : undefined;
      if (requestId && status >= 500) {
        const ray = request.headers['cf-ray'];
        const rayId = typeof ray === 'string' && /^[a-f0-9]{16,32}-[A-Z]{3}$/i.test(ray) ? ray : undefined;
        console.warn('Friends API request failed', { requestId, rayId, status, code });
      }
      json(response, status, { error: { code, message } }, requestId ? { 'X-Request-Id': requestId } : undefined);
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
  } catch (error) { liveActivities.close(); mobilePush.close(); await webAgentService.close(); directory.db.close(); throw error; }
  origin ||= `http://127.0.0.1:${server.address().port}`;
  const diningExpiry = setInterval(() => {
    try { directory.groups.dining.expire(); } catch { /* The expiry is enforced on read and delivery. */ }
  }, 60_000);
  diningExpiry.unref();
  mobilePush.kick();
  liveActivities.kick();
  return {
    origin, port: server.address().port,
    async close() {
      clearInterval(diningExpiry);
      shutdown.abort();
      mobilePush.close();
      liveActivities.close();
      const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await Promise.all([closed, webAgentService.close()]);
      directory.db.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { webAgentsFromEnv } = await import('./web-agents.mjs');
  const appDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const service = await openFriendsService({
    diningCatalogFile: process.env.AGENTROOM_DINING_CATALOG_FILE,
    port: Number(process.env.AGENTROOM_FRIENDS_PORT || 18753),
    sendCode: friendsMailFromEnv(process.env),
    sendPush: mobilePushFromEnv(process.env),
    liveActivityPush: liveActivityPushFromEnv(process.env),
    iosAppId: process.env.AGENTROOM_IOS_APP_ID,
    providers: friendsProvidersFromEnv(process.env),
    managedMatrix: managedMatrixFromEnv(process.env),
    webAgents: webAgentsFromEnv(process.env),
    directImageWrites: process.env.AGENTROOM_FRIENDS_DIRECT_IMAGE_WRITES === '1',
    matrixWebOrigin: process.env.AGENTROOM_WEB_MATRIX_ORIGIN,
    matrixWebManagedEligibility: process.env.AGENTROOM_WEB_MATRIX_MANAGED_ELIGIBILITY === '1',
    origin: process.env.AGENTROOM_FRIENDS_URL,
    dataDir: process.env.AGENTROOM_FRIENDS_DATA_DIR || join(appDir, '..', '..', '.local', 'friends'),
    staticDir: process.env.AGENTROOM_FRIENDS_STATIC_DIR || join(appDir, 'dist'),
    macDownloadUrl: process.env.AGENTROOM_FRIENDS_MAC_DOWNLOAD_URL,
    proxyIpHeader: process.env.AGENTROOM_FRIENDS_TRUST_PROXY === '1'
      ? process.env.AGENTROOM_FRIENDS_PROXY_IP_HEADER || 'x-real-ip'
      : null,
  });
  console.log(`AgentRoom Friends listening on 127.0.0.1:${service.port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void service.close());
}
