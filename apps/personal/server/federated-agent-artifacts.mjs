import { canonical } from './decisions.mjs';
import { APIError, digest, now } from './store.mjs';
import { validateArtifactPath } from './artifact-store.mjs';

const kind = 'federated_call_artifact_draft';
const pathPattern = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,40}\/){0,3}[A-Za-z0-9][A-Za-z0-9_.-]{0,70}\.(?:md|txt|js|mjs|ts|tsx|json|css|py|go|rs|sh)$/;
const invalid = () => new APIError(400, 'invalid_federated_artifact', '需要作品名称和受支持的相对文本文件');
const changed = () => new APIError(409, 'federated_artifact_changed', '作品草稿状态已更新，请重新核对');

export const federatedDraftTool = {
  name: 'library_propose_artifact',
  description: 'Propose a new Library artifact with UTF-8 document or source files from this conversation. The owning user reviews and saves the draft. Include all files in one tool call. Supply relative paths only. Existing artifacts and files are outside this tool.',
  inputSchema: { type: 'object', properties: { title: { type: 'string', maxLength: 120 }, files: { type: 'array', minItems: 1, maxItems: 8,
    items: { type: 'object', properties: { path: { type: 'string', maxLength: 220 }, text: { type: 'string', maxLength: 32768 } },
      required: ['path', 'text'], additionalProperties: false } } }, required: ['title', 'files'], additionalProperties: false },
};

function normalize(store, input) {
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 120 || /[\u0000-\u001f\u007f]/u.test(title) || !Array.isArray(input.files) || input.files.length < 1 || input.files.length > 8 ||
      Object.keys(input).some(key => key !== 'title' && key !== 'files')) throw invalid();
  const names = new Set(), prefixes = new Map();
  const files = input.files.map(file => {
    if (typeof file?.path !== 'string' || !pathPattern.test(file.path) || names.has(file.path.toLowerCase()) ||
        typeof file.text !== 'string' || !file.text.trim() || file.text.includes('\0') || Buffer.byteLength(file.text) > 32768 ||
        Object.keys(file).some(key => key !== 'path' && key !== 'text')) throw invalid();
    const parts = file.path.split('/');
    try { validateArtifactPath(file.path.toLowerCase()); } catch { throw invalid(); }
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/'), folded = prefix.toLowerCase();
      if (prefixes.has(folded) && prefixes.get(folded) !== prefix) throw invalid();
      prefixes.set(folded, prefix);
    }
    names.add(file.path.toLowerCase());
    return { path: file.path, text: store.vault.redactString(file.text) };
  }).sort((a, b) => a.path.localeCompare(b.path));
  if (files.reduce((size, file) => size + Buffer.byteLength(file.text), 0) > 131072) throw invalid();
  return { title: store.vault.redactString(title), files };
}

const view = draft => ({ id: draft.id, title: draft.title, requestKey: draft.requestKey, state: draft.state, version: draft.version,
  files: draft.state === 'proposed' ? draft.files : draft.files.map(file => ({ path: file.path })),
  ...(draft.state === 'saved' ? { artifactId: draft.artifactId } : {}) });

export function libraryVisibleAfterFederatedReview(store, artifacts) {
  const pending = new Set(store.list(kind).filter(draft => draft.state !== 'saved' && draft.artifactId).map(draft => draft.artifactId));
  return artifacts.filter(artifact => !pending.has(artifact.id));
}

export class FederatedAgentArtifacts {
  constructor(store, artifacts) { this.store = store; this.artifacts = artifacts; }

  propose(job, input) {
    const normalized = normalize(this.store, input);
    const id = `fart_${digest(job.id).slice(0, 40)}`;
    const fingerprint = digest(canonical(normalized));
    const previous = this.store.get(kind, id);
    if (previous && previous.inputHash !== fingerprint) throw changed();
    if (!previous) this.store.put(kind, { id, ...normalized, inputHash: fingerprint, jobId: job.id, requestKey: job.requestKey,
      threadId: job.threadId, runId: job.runId, agentId: job.binding.contactId, state: 'proposed', version: 1, createdAt: now() });
    return { draftId: id, state: 'awaiting_owner_review', paths: normalized.files.map(file => file.path) };
  }

  list(matchesRequest) {
    const drafts = this.store.list(kind).filter(draft => draft.state !== 'dismissed' && matchesRequest(draft.requestKey) && this.completed(draft));
    return [...drafts.filter(draft => draft.state === 'proposed').reverse(), ...drafts.filter(draft => draft.state === 'saved')].slice(0, 30).map(view);
  }

  completed(draft) {
    const run = this.store.get('thread', draft.threadId)?.runs.find(run => run.id === draft.runId);
    return run?.status === 'completed' && run.federatedCallId === draft.jobId;
  }

  decide(draftId, { version, decision }, matchesRequest) {
    const entry = this.store.get(kind, draftId);
    if (!entry || !matchesRequest(entry.requestKey) || !this.completed(entry)) throw changed();
    if (entry.version === version + 1 && ((decision === 'save' && entry.state === 'saved') || (decision === 'dismiss' && entry.state === 'dismissed'))) return view(entry);
    if (entry.state !== 'proposed' || entry.version !== version || !['save', 'dismiss'].includes(decision)) throw changed();
    if (decision === 'dismiss') {
      return view(this.store.put(kind, { ...entry, state: 'dismissed', version: version + 1 }));
    }
    return view(this.save(entry));
  }

  save(entry) {
    const context = { owner: true, groupArtifact: true, contactId: entry.agentId, runId: entry.runId };
    let draft = entry;
    if (!draft.artifactId) {
      draft = this.store.transaction(() => {
        const artifact = this.artifacts.create({ title: draft.title, kind: 'document' }, context);
        return this.store.put(kind, { ...draft, artifactId: artifact.id });
      });
    }
    if (!draft.contributionId) {
      const stage = this.artifacts.stage(draft.artifactId, draft.id, null, context);
      const existing = new Map(this.artifacts.readStage(stage.id, context).files.map(file => [file.path, file]));
      if ([...existing.keys()].some(path => !draft.files.some(file => file.path === path))) throw changed();
      for (const file of draft.files) {
        const before = existing.get(file.path);
        if (before && before.sha256 !== digest(file.text)) throw changed();
        if (!before) this.artifacts.write(stage.id, { ...file, expectedHash: null }, context);
      }
      draft = this.store.transaction(() => {
        const submission = this.artifacts.submit(stage.id, context);
        if (Object.keys(submission.changes).length !== draft.files.length ||
            draft.files.some(file => submission.changes[file.path]?.after?.sha256 !== digest(file.text))) throw changed();
        return this.store.put(kind, { ...draft, contributionId: submission.id });
      });
    }
    const integrated = this.artifacts.integrate(draft.contributionId, context);
    let artifact = integrated.artifact;
    if (artifact.materializationState === 'pending') artifact = this.artifacts.materialize(artifact.id);
    if (artifact.materializationState !== 'clean' || artifact.currentRevisionId !== integrated.revision.id) throw changed();
    if (artifact.deliveredRevisionId !== integrated.revision.id) this.artifacts.markDelivered(artifact.id, integrated.revision.id);
    return this.store.put(kind, { ...draft, state: 'saved', version: draft.version + 1, revisionId: integrated.revision.id });
  }
}
