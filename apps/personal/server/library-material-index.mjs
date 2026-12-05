import { extname } from 'node:path';

const textExtensions = new Set(['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.log']);
const documentExtensions = new Set([...textExtensions, '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.rtf', '.odt', '.ods', '.epub']);
const documentMime = /pdf|officedocument|msword|ms-excel|ms-powerpoint|opendocument|rtf|epub/;
const idPattern = /^[a-zA-Z0-9_-]{1,160}$/;

export function ownerMaterialThread(thread) {
  return thread && !thread.purpose && !thread.sharedAgent && !thread.federatedAgentScope &&
    (thread.kind ? ['direct', 'group'].includes(thread.kind) && thread.memberIds?.includes('self') : !thread.memberIds || thread.memberIds.includes('self'));
}

export function ownerMaterialMessage(thread, message, run) {
  if (!message || !['user', 'assistant'].includes(message.role) || message.groupShareId || message.contactId?.startsWith('guest_') ||
      run?.sharedGroup || run?.federatedCallId || run?.agentSchedule || run?.workspaceTrigger || run?.collaboration) return false;
  if (message.recipientIds) return message.recipientIds.includes('self');
  // Pre-Messenger runs had a single implicit owner audience.
  return !thread.kind || (message.role === 'user' && (!message.contactId || message.contactId === 'self'));
}

export function editableText(name, mimeType) {
  return (mimeType?.startsWith('text/') && mimeType !== 'text/rtf') ||
    ['application/json', 'application/xml', 'application/yaml', 'application/x-yaml'].includes(mimeType) ||
    ((!mimeType || mimeType === 'application/octet-stream') && textExtensions.has(extname(name).toLowerCase()));
}

function mediaKind(attachment) {
  const { name, media } = attachment;
  if (media?.kind === 'image' || media?.kind === 'audio') return media.kind;
  if (!media || editableText(name, media.mime) || documentExtensions.has(extname(name).toLowerCase()) || documentMime.test(media.mime)) return 'document';
  return 'file';
}

export function materialPromotionVisible(store, artifact) {
  return !artifact?.materialPromotionId || store.get('library_material_promotion', artifact.materialPromotionId)?.state === 'saved';
}

export function selectedTaskReport(thread) {
  if (!thread.taskTeam?.finishedAt) return undefined;
  const completed = new Set((thread.runs || []).filter(run => run.status === 'completed').map(run => run.id));
  return (thread.messages || []).findLast(message => message.artifactId &&
    thread.taskTeam.runIds.includes(message.runId) && completed.has(message.runId))?.artifactId;
}

// Project only stable identifiers and metadata from committed thread records. The
// original message attachment and saved report remain the only content sources.
function threadMaterials(thread) {
  if (!idPattern.test(thread.id) || !ownerMaterialThread(thread)) return [];
  const runs = new Map((thread.runs || []).map(run => [run.id, run]));
  const taskReport = selectedTaskReport(thread), materials = [];
  const reports = new Map((thread.artifacts || []).filter(report => report.source === 'local' || report.id === taskReport)
    .map(report => [report.id, report]));
  for (const message of thread.messages || []) {
    const run = runs.get(message.runId);
    if (!idPattern.test(message.id) || !ownerMaterialMessage(thread, message, run)) continue;
    const report = reports.get(message.artifactId);
    if (!message.attachments?.length && !report) continue;
    const source = { threadId: thread.id, messageId: message.id, threadTitle: thread.title };
    const authorId = message.contactId || (message.role === 'user' ? 'self' : null);
    const author = message.contactSnapshot?.name;
    for (const [index, attachment] of (message.attachments || []).entries()) {
      if (typeof attachment?.name !== 'string' || !attachment.name.trim() ||
          (attachment.media ? attachment.media.threadId !== thread.id || !idPattern.test(attachment.media.id) : typeof attachment.text !== 'string')) continue;
      materials.push({ id: `file:${thread.id}:${message.id}:${index}`, type: 'file', kind: mediaKind(attachment),
        title: attachment.name, source, createdAt: message.createdAt, mimeType: attachment.media?.mime || 'text/plain',
        size: attachment.media?.size ?? attachment.size ?? Buffer.byteLength(attachment.text), authorId, author,
        attachmentIndex: index, mediaId: attachment.media?.id });
    }
    if (report?.verifiedAt && run?.status === 'completed' && report.runId === run.id) {
      materials.push({ id: `report:${thread.id}:${report.id}`, type: 'report', kind: 'document', title: report.title,
        source, authorId, author, createdAt: report.createdAt, mimeType: report.mimeType, size: report.size, reportId: report.id, sha256: report.sha256 });
    }
  }
  return materials;
}

export class LibraryMaterialIndex {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS library_materials (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at TEXT NOT NULL, metadata TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS library_materials_thread ON library_materials(thread_id);
      CREATE INDEX IF NOT EXISTS library_materials_date ON library_materials(created_at DESC, id);
      CREATE INDEX IF NOT EXISTS library_collaboration_work
        ON documents(json_extract(body,'$.artifactId')) WHERE kind='collaboration';
    `);
    this.rows = this.db.prepare('SELECT id, metadata FROM library_materials WHERE thread_id=?');
    this.put = this.db.prepare('INSERT INTO library_materials(id,thread_id,created_at,metadata) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,metadata=excluded.metadata');
    this.remove = this.db.prepare('DELETE FROM library_materials WHERE id=?');
    this.removeThread = this.db.prepare('DELETE FROM library_materials WHERE thread_id=?');
    if (this.db.prepare('PRAGMA user_version').get().user_version < 2) {
      store.transaction(() => {
        this.db.exec('DELETE FROM library_materials');
        for (const row of this.db.prepare("SELECT body FROM documents WHERE kind='thread'").iterate()) this.update(JSON.parse(row.body));
        this.db.exec('PRAGMA user_version=2');
      });
    }
  }

  update(thread) {
    const previous = new Map(this.rows.all(thread.id).map(row => [row.id, row.metadata]));
    for (const item of threadMaterials(thread)) {
      const metadata = JSON.stringify(item);
      if (previous.get(item.id) !== metadata) this.put.run(item.id, thread.id, item.createdAt || '', metadata);
      previous.delete(item.id);
    }
    for (const id of previous.keys()) this.remove.run(id);
  }
}
