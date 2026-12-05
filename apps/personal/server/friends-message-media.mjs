import { createHash, randomUUID } from 'node:crypto';
import { APIError, digest } from './store.mjs';

const identifier = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;
const chunkBytes = 48 * 1024;
const maxFileBytes = 16 * 1024 * 1024;
const accountLimit = 128 * 1024 * 1024;
const serviceLimit = 2 * 1024 * 1024 * 1024;
const draftLifetime = 24 * 60 * 60 * 1000;
const mimeTypes = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'video/mp4', 'video/quicktime', 'video/webm',
  'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav',
  'application/pdf', 'text/plain',
]);
const invalid = () => new APIError(400, 'invalid_friend_media', '无法识别附件内容');
const denied = () => new APIError(403, 'friend_media_denied', '无法访问此附件');
const conflict = () => new APIError(409, 'friend_media_changed', '附件或会话已变化');
const expired = () => new APIError(409, 'friend_media_expired', '附件已过期，请重新选择原件');
const audienceChanged = () => new APIError(409, 'friend_media_audience_changed', '收件范围已变化，请重新选择附件');

export const friendMediaActions = {
  'media-start': ['actorCode', 'code', 'groupId', 'id', 'name', 'mime', 'bytes', 'sha256'],
  'media-append': ['actorCode', 'id', 'offset', 'base64'],
  'media-abandon': ['actorCode', 'id'],
  'media-read': ['actorCode', 'code', 'groupId', 'id', 'messageId', 'offset'],
};

function checkedId(value) {
  if (typeof value !== 'string' || !identifier.test(value)) throw invalid();
  return value;
}

function partsDescriptor(row) {
  const type = row.mime.startsWith('image/') ? 'image' : row.mime.startsWith('video/') ? 'video'
    : row.mime.startsWith('audio/') ? 'audio' : 'file';
  return { type, id: row.id, name: row.name, mime: row.mime, bytes: row.bytes, sha256: row.sha256 };
}

export const maximumGeneratedReplyBytes = 80 * 1024;

export function generatedReplyFiles(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length < 1 || input.length > 3) throw invalid();
  const names = new Set();
  const files = input.map(file => {
    if (typeof file?.name !== 'string' || file.name.length > 120 ||
        !/^[^\\/\p{Cc}\p{Bidi_Control}]+\.(?:md|txt|csv|json)$/iu.test(file.name) || names.has(file.name) ||
        typeof file.base64 !== 'string' || file.base64.length > Math.ceil(chunkBytes / 3) * 4 ||
        Object.keys(file).length !== 2) throw invalid();
    const data = Buffer.from(file.base64, 'base64');
    if (!data.length || data.toString('base64') !== file.base64 || !Buffer.from(data.toString()).equals(data) ||
        data.includes(0)) throw invalid();
    names.add(file.name);
    return { name: file.name, data, sha256: digest(data) };
  });
  if (files.reduce((total, file) => total + file.data.length, 0) > maximumGeneratedReplyBytes) throw invalid();
  return files;
}

export class FriendMessageMedia {
  constructor(directory) {
    this.directory = directory;
    this.db = directory.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS friend_message_media (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES people(code),
        destination TEXT NOT NULL, audience TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
        bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0,
        expires INTEGER NOT NULL, message_id TEXT
      );
      CREATE INDEX IF NOT EXISTS friend_message_media_by_owner ON friend_message_media(owner,message_id);
      CREATE INDEX IF NOT EXISTS friend_message_media_by_expiry ON friend_message_media(expires) WHERE message_id IS NULL;
      CREATE TABLE IF NOT EXISTS friend_message_media_chunks (
        media_id TEXT NOT NULL REFERENCES friend_message_media(id) ON DELETE CASCADE,
        offset INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(media_id,offset)
      );
      CREATE TABLE IF NOT EXISTS friend_message_parts (message_id TEXT PRIMARY KEY, parts TEXT NOT NULL);
    `);
  }

  destination(owner, input) {
    if (Object.hasOwn(input, 'groupId') === Object.hasOwn(input, 'code')) throw invalid();
    if (input.groupId !== undefined) {
      const group = this.directory.groups.joined(owner, input.groupId);
      return { key: group.id, audience: this.directory.groups.mediaAudience(group.id), group };
    }
    const { pair, audience } = this.directory.mediaDirectAccess(owner, input.code);
    return { key: pair.join('/'), audience, pair };
  }

  start(owner, input) {
    const id = checkedId(input.id);
    const { name, bytes, sha256: hash } = input;
    if (typeof name !== 'string' || !name.trim() || name.length > 180 ||
        /[\\/\p{Cc}\p{Bidi_Control}]/u.test(name) || !name.isWellFormed() || name === '.' || name === '..' ||
        !Number.isSafeInteger(bytes) || bytes < 1 || bytes > maxFileBytes ||
        typeof hash !== 'string' || !sha256.test(hash)) throw invalid();
    const mime = mimeTypes.has(input.mime) ? input.mime : 'application/octet-stream';
    return this.directory.transaction(() => {
      const destination = this.destination(owner, input), now = this.directory.clock();
      this.db.prepare('DELETE FROM friend_message_media WHERE message_id IS NULL AND expires<=?').run(now);
      const old = this.db.prepare('SELECT * FROM friend_message_media WHERE id=?').get(id);
      if (old) {
        if (old.owner !== owner || old.destination !== destination.key || old.audience !== destination.audience ||
            old.sha256 !== hash || old.mime !== mime || old.name !== name || old.bytes !== bytes) throw conflict();
        return { id, offset: old.received };
      }
      this.requireCapacity(owner, bytes, true);
      this.db.prepare(`
        INSERT INTO friend_message_media(id,owner,destination,audience,name,mime,bytes,sha256,expires)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run(id, owner, destination.key, destination.audience, name, mime, bytes, hash, now + draftLifetime);
      return { id, offset: 0 };
    });
  }

  requireCapacity(owner, bytes, draft) {
    const own = this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS bytes FROM friend_message_media WHERE owner=?').get(owner).bytes;
    const total = this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS bytes FROM friend_message_media').get().bytes;
    const pending = draft && this.db.prepare('SELECT COUNT(*) AS count FROM friend_message_media WHERE owner=? AND message_id IS NULL').get(owner).count;
    if (own + bytes > accountLimit || total + bytes > serviceLimit || pending >= 20) {
      throw new APIError(409, 'friend_media_quota', '附件存储空间不足');
    }
  }

  commitGeneratedReply(owner, destination, messageId, caption, files) {
    this.requireCapacity(owner, files.reduce((sum, file) => sum + file.data.length, 0), false);
    const parts = caption ? [{ type: 'text', text: caption }] : [];
    for (const file of files) {
      const media = { id: randomUUID(), name: file.name, mime: 'text/plain', bytes: file.data.length, sha256: file.sha256 };
      this.db.prepare(`
        INSERT INTO friend_message_media(id,owner,destination,audience,name,mime,bytes,sha256,received,expires,message_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
      `).run(media.id, owner, destination.key, destination.audience, media.name, media.mime, media.bytes,
        media.sha256, media.bytes, this.directory.clock(), messageId);
      this.db.prepare('INSERT INTO friend_message_media_chunks VALUES (?,?,?)').run(media.id, 0, file.data);
      parts.push(partsDescriptor(media));
    }
    this.db.prepare('INSERT INTO friend_message_parts VALUES (?,?)').run(messageId, JSON.stringify(parts));
  }

  append(owner, { id, offset, base64 }) {
    checkedId(id);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % chunkBytes !== 0 ||
        typeof base64 !== 'string' || base64.length > Math.ceil(chunkBytes / 3) * 4) throw invalid();
    const chunk = Buffer.from(base64, 'base64');
    if (!chunk.length || chunk.toString('base64') !== base64) throw invalid();
    return this.directory.transaction(() => {
      const row = this.db.prepare('SELECT * FROM friend_message_media WHERE id=? AND owner=?').get(id, owner);
      if (!row || !row.message_id && row.expires <= this.directory.clock()) throw denied();
      if (offset < row.received) {
        const previous = this.db.prepare('SELECT data FROM friend_message_media_chunks WHERE media_id=? AND offset=?').get(id, offset);
        if (!previous || !Buffer.from(previous.data).equals(chunk)) throw conflict();
        return { id, offset: offset + chunk.length };
      }
      if (row.message_id || offset !== row.received || chunk.length !== Math.min(chunkBytes, row.bytes - offset)) throw conflict();
      const end = offset + chunk.length;
      this.db.prepare('INSERT INTO friend_message_media_chunks VALUES (?,?,?)').run(id, offset, chunk);
      if (end === row.bytes) {
        const hash = createHash('sha256');
        for (const part of this.db.prepare('SELECT data FROM friend_message_media_chunks WHERE media_id=? ORDER BY offset').iterate(id)) {
          hash.update(part.data);
        }
        if (hash.digest('hex') !== row.sha256) throw invalid();
      }
      this.db.prepare('UPDATE friend_message_media SET received=? WHERE id=?').run(end, id);
      return { id, offset: end };
    });
  }

  abandon(owner, { id }) {
    this.db.prepare('DELETE FROM friend_message_media WHERE owner=? AND id=? AND message_id IS NULL').run(owner, checkedId(id));
    return { ok: true };
  }

  attach(owner, destination, messageId, parts) {
    const content = parts.map(part => {
      if (part.type === 'text') return part;
      const row = this.db.prepare('SELECT * FROM friend_message_media WHERE id=? AND owner=?').get(part.id, owner);
      if (!row || (!row.message_id && row.expires <= this.directory.clock())) throw expired();
      if (row.destination !== destination.key || row.received !== row.bytes || row.message_id) throw denied();
      if (row.audience !== destination.audience) throw audienceChanged();
      this.db.prepare('UPDATE friend_message_media SET message_id=? WHERE id=?').run(messageId, row.id);
      return partsDescriptor(row);
    });
    this.db.prepare('INSERT INTO friend_message_parts VALUES (?,?)').run(messageId, JSON.stringify(content));
    return { version: 1, parts: content };
  }

  content(messageId) {
    const row = this.db.prepare('SELECT parts FROM friend_message_parts WHERE message_id=?').get(messageId);
    return row && { version: 1, parts: JSON.parse(row.parts) };
  }

  matches(messageId, requested) {
    const previous = this.content(messageId)?.parts.map(part => part.type === 'text' ? part : { type: 'media', id: part.id });
    return JSON.stringify(previous) === JSON.stringify(requested);
  }

  read(owner, input) {
    const id = checkedId(input.id), messageId = checkedId(input.messageId), offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % chunkBytes !== 0) throw invalid();
    return this.directory.transaction(() => {
      const destination = this.destination(owner, input);
      const permitted = destination.group ? this.directory.groups.visibleMessage(destination.group, messageId)
        : this.directory.visibleDirectMessage(destination.pair, messageId);
      if (!permitted) throw denied();
      const row = this.db.prepare('SELECT * FROM friend_message_media WHERE id=? AND message_id=? AND destination=?').get(id, messageId, destination.key);
      const chunk = row && this.db.prepare('SELECT data FROM friend_message_media_chunks WHERE media_id=? AND offset=?').get(id, offset);
      if (!chunk) throw denied();
      return { file: partsDescriptor(row), offset, base64: Buffer.from(chunk.data).toString('base64') };
    }, false);
  }
}
