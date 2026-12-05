import { isUtf8 } from 'node:buffer';
import { extname } from 'node:path';
import { APIError, digest, now } from './store.mjs';
import { captureChatAttachment, chatAttachmentName, readChatAttachment } from './chat-attachments.mjs';
import { validateArtifactPath } from './artifact-store.mjs';
import { editableText, ownerMaterialMessage, ownerMaterialThread, selectedTaskReport } from './library-material-index.mjs';

const maxEditableBytes = 1_048_576;
const previewBytes = 4096;
const favoriteRecord = 'library_material_favorite';
const promotionRecord = 'library_material_promotion';
const fail = (status, code, message) => { throw new APIError(status, code, message); };
const missing = () => fail(404, 'material_not_found', '找不到这份资料');
const unsupported = () => fail(415, 'material_not_editable', '只能把不超过 1 MiB 的 UTF-8 文本保存为作品');
const invalid = () => fail(400, 'bad_request', '资料库请求包含无效选项');
const fields = (body, allowed) => { if (Object.keys(body).some(key => !allowed.includes(key))) invalid(); };
const itemId = /^[a-zA-Z0-9_:-]{1,490}$/;
const threadIdPattern = /^[a-zA-Z0-9_-]{1,160}$/;
const fold = value => String(value ?? '').normalize('NFKC').toLowerCase();

function dateFilter(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > 35 || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value) ||
      !Number.isFinite(Date.parse(value))) invalid();
  return new Date(value).toISOString();
}

function paging(value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value;
}

function inlineText(attachment) {
  if (typeof attachment.text !== 'string' || !attachment.text.isWellFormed()) unsupported();
  return Buffer.from(attachment.text);
}

function decodePrefix(bytes, complete = false) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: !complete });
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

// Scope and binding predicates run before counting, filtering and page slicing.
const visibleMaterials = `WITH chat AS (
  SELECT i.id, i.created_at, i.metadata, NULL AS work,
    json_extract(i.metadata,'$.source.threadId') AS thread_id,
    json_extract(i.metadata,'$.source.threadTitle') AS thread_title,
    COALESCE(json_extract(i.metadata,'$.author'),json_extract(contact.body,'$.name')) AS author,
    f.id IS NOT NULL AS favorite, json_extract(p.body,'$.artifactId') AS promoted_id
  FROM library_materials i
  LEFT JOIN documents f ON f.kind='library_material_favorite' AND f.id=i.id
  LEFT JOIN documents p ON p.kind='library_material_promotion' AND p.id=i.id AND json_extract(p.body,'$.state')='saved'
  LEFT JOIN documents contact ON contact.kind='contact' AND contact.id=json_extract(i.metadata,'$.authorId')
  LEFT JOIN chat_attachments a ON a.id=json_extract(i.metadata,'$.mediaId') AND a.thread_id=i.thread_id
    AND a.message_id=json_extract(i.metadata,'$.source.messageId') AND a.name=json_extract(i.metadata,'$.title')
    AND a.mime=json_extract(i.metadata,'$.mimeType') AND a.size=json_extract(i.metadata,'$.size')
  LEFT JOIN documents report ON report.kind='artifact' AND report.id=json_extract(i.metadata,'$.reportId') AND report.thread_id=i.thread_id
  WHERE (json_extract(i.metadata,'$.mediaId') IS NULL OR a.id IS NOT NULL)
    AND (json_extract(i.metadata,'$.reportId') IS NULL OR report.id IS NOT NULL)
    AND COALESCE(json_extract(contact.body,'$.externalGuest'),0)=0
), works AS (
  SELECT w.id,w.body,
    COALESCE(json_extract(w.body,'$.deliveredRevisionId'),json_extract(w.body,'$.headRevisionId')) AS revision_id,
    json_extract(w.body,'$.origin') AS origin,
    c.thread_id AS collaboration_thread_id,
    json_extract(c.body,'$.messageId') AS collaboration_message_id,
    json_extract(t.body,'$.title') AS collaboration_thread_title
  FROM documents w
  LEFT JOIN documents c ON c.rowid=(
    SELECT rowid FROM documents WHERE kind='collaboration' AND json_extract(body,'$.artifactId')=w.id ORDER BY rowid LIMIT 1
  )
  LEFT JOIN documents t ON t.kind='thread' AND t.id=c.thread_id
  LEFT JOIN documents g ON g.kind='group_artifact' AND g.id=w.id
  LEFT JOIN documents p ON p.kind='library_material_promotion' AND p.id=json_extract(w.body,'$.materialPromotionId')
  WHERE w.kind='workspace_artifact' AND json_extract(w.body,'$.ownerId')='self'
    AND (g.id IS NULL OR (json_extract(g.body,'$.shareId') IS NULL AND json_extract(g.body,'$.createdBy') NOT GLOB 'guest_*'))
    AND (json_extract(w.body,'$.materialPromotionId') IS NULL OR json_extract(p.body,'$.state')='saved')
    AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.kind='federated_call_artifact_draft'
      AND json_extract(d.body,'$.artifactId')=w.id AND json_extract(d.body,'$.state')<>'saved')
    AND (c.id IS NULL OR (t.id IS NOT NULL AND json_extract(t.body,'$.purpose') IS NULL
      AND COALESCE(json_extract(t.body,'$.sharedAgent'),0)=0 AND json_extract(t.body,'$.federatedAgentScope') IS NULL
      AND EXISTS (SELECT 1 FROM json_each(t.body,'$.memberIds') WHERE value='self')
      AND EXISTS (SELECT 1 FROM json_each(c.body,'$.audienceIds') WHERE value='self')))
), library AS (
  SELECT * FROM chat
  UNION ALL
  SELECT 'artifact:'||works.id AS id,json_extract(works.body,'$.createdAt') AS created_at,
    json_object('id','artifact:'||works.id,'type','artifact','kind',json_extract(works.body,'$.kind'),
      'title',json_extract(works.body,'$.title'),'artifactId',works.id,
      'revisionId',CASE WHEN r.id IS NOT NULL THEN works.revision_id END,
      'createdAt',json_extract(works.body,'$.createdAt'),'updatedAt',json_extract(works.body,'$.updatedAt'),
      'archived',json_extract(works.body,'$.status')='archived') AS metadata,
    COALESCE(origin,CASE WHEN collaboration_message_id IS NOT NULL THEN json_object('threadId', collaboration_thread_id,
      'messageId', collaboration_message_id, 'threadTitle', collaboration_thread_title) END) AS work,
    COALESCE(json_extract(origin,'$.threadId'),collaboration_thread_id) AS thread_id,
    COALESCE(json_extract(origin,'$.threadTitle'),collaboration_thread_title) AS thread_title,
    NULL AS author,f.id IS NOT NULL AS favorite,NULL AS promoted_id
  FROM works
  LEFT JOIN documents f ON f.kind='library_material_favorite' AND f.id='artifact:'||works.id
  LEFT JOIN documents r ON r.kind='artifact_revision' AND r.id=works.revision_id
    AND json_extract(r.body,'$.artifactId')=works.id AND json_extract(r.body,'$.state')='committed'
)`;

// Apply cheap scope and date filters before reading text. The first 4 KiB
// of original bytes per item is enough to search most headings and excerpts.
const contentPrefix = `CASE
  WHEN json_extract(metadata,'$.type')='artifact' THEN (
    SELECT library_work_prefix(json_extract(metadata,'$.artifactId'),json_extract(r.body,'$.files'),json_extract(r.body,'$.entryPath'))
    FROM documents r WHERE r.kind='artifact_revision' AND r.id=json_extract(metadata,'$.revisionId')
  )
  WHEN json_extract(metadata,'$.reportId') IS NOT NULL THEN (
    SELECT library_utf8_prefix(substr(CAST(json_extract(body,'$.body') AS BLOB),1,${previewBytes}))
    FROM documents WHERE kind='artifact' AND id=json_extract(metadata,'$.reportId')
  )
  WHEN json_extract(metadata,'$.mediaId') IS NOT NULL THEN (
    SELECT library_utf8_prefix(substr(bytes,1,${previewBytes})) FROM chat_attachments
    WHERE id=json_extract(metadata,'$.mediaId') AND library_text_mime(name,mime)
  )
  ELSE (
    SELECT library_utf8_prefix(substr(CAST(json_extract(message.value,'$.attachments[' ||
      json_extract(metadata,'$.attachmentIndex') || '].text') AS BLOB),1,${previewBytes}))
    FROM documents AS t,json_each(t.body,'$.messages') AS message
    WHERE t.kind='thread' AND t.id=library.thread_id AND json_extract(message.value,'$.id')=json_extract(metadata,'$.source.messageId')
  ) END`;

export class MaterialAPI {
  constructor(creation) {
    this.creation = creation;
    this.store = creation.store;
    this.db = this.store.db;
    this.db.function('library_utf8_prefix', { deterministic: true }, value => value ? decodePrefix(value) : null);
    this.db.function('library_text_mime', { deterministic: true }, (name, mime) => Number(editableText(name, mime)));
    this.db.function('library_fold', { deterministic: true }, fold);
    this.db.function('library_work_prefix', (artifactId, fileJSON, entryPath) => this.workPrefix(artifactId, fileJSON, entryPath));
    this.byId = this.db.prepare(`${visibleMaterials} SELECT * FROM library WHERE id=?`);
    this.threads = this.db.prepare(`${visibleMaterials} SELECT thread_id AS id,MAX(thread_title) AS title FROM library
      WHERE thread_id IS NOT NULL AND thread_title IS NOT NULL GROUP BY thread_id ORDER BY title,id`);
    this.mediaPreview = this.db.prepare(`SELECT substr(bytes,1,?) AS bytes FROM chat_attachments WHERE id=? AND thread_id=? AND message_id=?`);
    this.inlinePreview = this.db.prepare(`SELECT substr(json_extract(message.value,?),1,?) AS text
      FROM documents AS t,json_each(t.body,'$.messages') AS message
      WHERE t.kind='thread' AND t.id=? AND json_extract(message.value,'$.id')=?`);
    this.reportPreview = this.db.prepare(`SELECT substr(json_extract(body,'$.body'),1,?) AS text FROM documents WHERE kind='artifact' AND id=?`);
  }

  workPrefix(artifactId, fileJSON, entryPath) {
    if (!fileJSON) return null;
    const files = Object.entries(JSON.parse(fileJSON));
    const authorFiles = files.filter(([path]) => path === entryPath || !['brief.md', 'decisions.md'].includes(path));
    const preferred = authorFiles.sort(([left], [right]) => Number(right === entryPath) - Number(left === entryPath));
    let remaining = previewBytes;
    const parts = [];
    for (const [path, file] of (preferred.length ? preferred : files).slice(0, 4)) {
      if (remaining <= 0) break;
      try {
        const bytes = this.creation.artifacts.readPreviewBytes(artifactId, file, remaining);
        remaining -= bytes.length;
        parts.push(path, decodePrefix(bytes) || '');
      } catch { /* An unavailable content object remains discoverable by its work title. */ }
    }
    return parts.join(' ');
  }

  metadata(row) {
    const meta = JSON.parse(row.metadata);
    if (row.work) meta.source = JSON.parse(row.work);
    const { authorId, author, mediaId, attachmentIndex, sha256, reportId, ...item } = meta;
    item.favorite = Boolean(row.favorite);
    if (row.author) item.author = row.author;
    if (row.promoted_id) item.promotedArtifactId = row.promoted_id;
    if (item.type === 'artifact') {
      item.archived = Boolean(item.archived);
      if (!item.revisionId) delete item.revisionId;
      return item;
    }
    const { threadId, messageId } = item.source;
    const { kind, mimeType, size, title } = item;
    const supported = kind === 'document' && editableText(title, mimeType) && (size ?? 0) <= maxEditableBytes;
    let text;
    if (reportId) text = this.reportPreview.get(previewBytes, reportId)?.text;
    else if (!mediaId) text = this.inlinePreview.get(`$.attachments[${attachmentIndex}].text`, previewBytes, threadId, messageId)?.text;
    else if (supported) {
      const prefix = this.mediaPreview.get(previewBytes, mediaId, threadId, messageId)?.bytes;
      if (prefix) text = decodePrefix(prefix, prefix.length === size);
    }
    if (text?.trim()) item.snippet = text.trim().replace(/\s+/gu, ' ').slice(0, 240);
    item.canPromote = supported && typeof text === 'string' && text.isWellFormed() && !text.includes('\0');
    return item;
  }

  search(body) {
    fields(body, ['query', 'scope', 'threadId', 'kind', 'after', 'before', 'limit', 'offset']);
    const { query = '', scope = 'all', threadId, kind } = body;
    if (typeof query !== 'string' || query.length > 240 || !['all', 'favorites', 'works'].includes(scope) ||
        (threadId !== undefined && (typeof threadId !== 'string' || !threadIdPattern.test(threadId))) ||
        (kind !== undefined && !['document', 'image', 'audio', 'file', 'website'].includes(kind))) invalid();
    const limit = paging(body.limit, 30, 1, 60), offset = paging(body.offset, 0, 0, 1_000_000);
    const where = [], values = [];
    if (scope === 'favorites') where.push('favorite');
    if (scope === 'works') where.push("json_extract(metadata,'$.type')='artifact'");
    if (threadId !== undefined) { where.push('thread_id=?'); values.push(threadId); }
    if (kind !== undefined) { where.push("json_extract(metadata,'$.kind')=?"); values.push(kind); }
    for (const [key, comparison] of [['after', '>='], ['before', '<']]) {
      const date = dateFilter(body[key]);
      if (date) { where.push(`created_at${comparison}?`); values.push(date); }
    }
    const words = fold(query).trim().split(/\s+/u).filter(Boolean);
    const scopeFilter = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    let from = `${visibleMaterials}, filtered AS (SELECT * FROM library${scopeFilter})`;
    if (words.length) {
      from = `${visibleMaterials}, searchable AS MATERIALIZED (
        SELECT *,library_fold(json_extract(metadata,'$.title') || ' ' || COALESCE(thread_title,'') ||
          ' ' || COALESCE(author,'') || ' ' || COALESCE(json_extract(metadata,'$.mimeType'),'')
          || ' ' || COALESCE(${contentPrefix},'')) AS keywords FROM library${scopeFilter}
      ), filtered AS (SELECT * FROM searchable WHERE ${words.map(() => 'instr(keywords,?)>0').join(' AND ')})`;
      values.push(...words);
    }
    const rows = this.db.prepare(`${from} SELECT *,COUNT(*) OVER() AS total FROM filtered ORDER BY created_at DESC,id LIMIT ? OFFSET ?`)
      .all(...values, limit, offset);
    const total = rows[0]?.total ?? (offset ? this.db.prepare(`${from} SELECT COUNT(*) AS n FROM filtered`).get(...values).n : 0);
    return { items: rows.map(row => this.metadata(row)), threads: this.threads.all(), total, hasMore: offset + rows.length < total };
  }

  require(id) {
    if (typeof id !== 'string' || !itemId.test(id)) invalid();
    const row = this.byId.get(id);
    if (!row) missing();
    return row;
  }

  source(meta) {
    const { threadId, messageId } = meta.source;
    const thread = this.store.get('thread', threadId);
    if (!ownerMaterialThread(thread)) missing();
    const message = thread.messages.find(message => message.id === messageId);
    const run = message?.runId && thread.runs.find(run => run.id === message.runId);
    if (!ownerMaterialMessage(thread, message, run) || this.store.get('contact', message.contactId || 'self')?.externalGuest) missing();
    if (!meta.reportId) {
      const attachment = message.attachments?.[meta.attachmentIndex];
      if (!attachment || attachment.media?.id !== meta.mediaId) missing();
      if (attachment.media) {
        const captured = captureChatAttachment(this.store, threadId, messageId, attachment.media.id);
        return { attachment, captured };
      }
      return { attachment };
    }
    const report = this.store.get('artifact', meta.reportId);
    if (!report || report.threadId !== threadId || report.runId !== run?.id || run?.status !== 'completed' ||
        message.artifactId !== report.id || (report.source !== 'local' && selectedTaskReport(thread) !== report.id)) missing();
    if (digest(report.body) !== report.sha256 || report.sha256 !== meta.sha256) fail(500, 'artifact_corrupted', '成果哈希校验失败，无法作为已验证结果返回');
    return { report };
  }

  open(row) {
    const item = this.metadata(row);
    if (item.type === 'artifact') return { item, artifactId: item.artifactId, ...(item.revisionId && { revisionId: item.revisionId }) };
    const { attachment, report } = this.source(JSON.parse(row.metadata));
    return { item, ...(report ? { report } : { attachment }) };
  }

  favorite(row, active) {
    if (typeof active !== 'boolean') invalid();
    // require() has already checked the live message-media binding and owner scope.
    if (active) this.store.put(favoriteRecord, { id: row.id, createdAt: now() });
    else this.store.delete(favoriteRecord, row.id);
    this.creation.notify();
    return { favorite: active };
  }

  promote(row) {
    const meta = JSON.parse(row.metadata);
    if (meta.type === 'artifact') unsupported();
    const { report, attachment, captured } = this.source(meta);
    const previous = this.store.get(promotionRecord, row.id);
    if (previous?.state === 'saved') return { artifactId: previous.artifactId, revisionId: previous.revisionId };
    if (!editableText(meta.title, meta.mimeType) || (meta.size ?? 0) > maxEditableBytes) unsupported();
    const bytes = report ? Buffer.from(report.body) : captured
      ? readChatAttachment(this.store, meta.source.threadId, captured.id, meta.source.messageId).bytes : inlineText(attachment);
    if (bytes.length > maxEditableBytes || !isUtf8(bytes) || bytes.includes(0)) unsupported();
    const sha256 = digest(bytes), text = bytes.toString('utf8');
    if (captured && (captured.sha !== sha256 || captured.size !== bytes.length)) fail(409, 'material_source_changed', '原附件校验失败，未保存作品');
    if (this.store.vault.redactString(text) !== text) fail(409, 'material_contains_credentials', '这份文件包含工作区凭据，已保留原附件');
    const context = { owner: true, libraryImport: true, contactId: 'self', runId: `material_${digest(row.id).slice(0, 40)}` };
    const name = report ? 'report.md' : chatAttachmentName(attachment.name).normalize('NFC');
    let path = name;
    try {
      validateArtifactPath(path);
      // Imported HTML is a document. Keep its bytes available as text.
      if (extname(path).toLowerCase() === '.html') path = name + '.txt';
    } catch { path = 'document.txt'; }
    let operation = previous;
    if (!operation) {
      operation = this.store.transaction(() => {
        const artifact = this.creation.artifacts.create({ title: meta.title.trim().slice(0, 120), kind: 'document' }, context);
        const promoted = this.store.put('workspace_artifact', { ...artifact, origin: meta.source, materialPromotionId: row.id });
        this.creation.artifacts.project(promoted);
        return this.store.put(promotionRecord, { id: row.id, artifactId: artifact.id, state: 'pending', sha256, path });
      });
    }
    if (operation.sha256 !== sha256 || operation.path !== path) fail(409, 'material_source_changed', '原资料已经变化，已保留第一次导入记录');
    const artifacts = this.creation.artifacts;
    if (!operation.contributionId) {
      const stage = artifacts.stage(operation.artifactId, context.runId, null, context);
      const files = artifacts.readStage(stage.id, context).files;
      if (files.length && (files.length !== 1 || files[0].path !== path || files[0].sha256 !== sha256)) {
        fail(409, 'material_import_conflict', '导入工作副本已有修改，已保留副本');
      }
      if (!files.length) artifacts.write(stage.id, { path, text, expectedHash: null }, context);
      operation = this.store.transaction(() => {
        const contribution = artifacts.submit(stage.id, context);
        if (Object.keys(contribution.changes).length !== 1 || contribution.changes[path]?.after?.sha256 !== sha256) {
          fail(409, 'material_import_conflict', '导入内容与原始资料不一致');
        }
        return this.store.put(promotionRecord, { ...operation, contributionId: contribution.id });
      });
    }
    const { artifact: integrated, revision } = artifacts.integrate(operation.contributionId, context);
    let artifact = integrated;
    if (artifact.materializationState === 'pending') artifact = artifacts.materialize(artifact.id);
    if (artifact.currentRevisionId !== revision.id || artifact.materializationState !== 'clean') {
      fail(409, 'material_import_pending', '作品版本已保留，当前工作副本待核对');
    }
    if (artifact.deliveredRevisionId !== revision.id) artifacts.markDelivered(artifact.id, revision.id);
    this.store.put(promotionRecord, { ...operation, state: 'saved', revisionId: revision.id });
    this.creation.notify();
    return { artifactId: artifact.id, revisionId: revision.id };
  }

  async route(method, path, readBody) {
    const match = /^\/api\/library\/materials\/(search|open|favorite|promote)$/.exec(path);
    if (method !== 'POST' || !match) return undefined;
    const action = match[1], body = await readBody();
    if (action === 'search') return this.search(body);
    fields(body, action === 'favorite' ? ['id', 'favorite'] : ['id']);
    const row = this.require(body.id);
    if (action === 'open') return this.open(row);
    if (action === 'favorite') return this.favorite(row, body.favorite);
    return this.promote(row);
  }
}
