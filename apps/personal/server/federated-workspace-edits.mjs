import { APIError, digest, now } from './store.mjs';

const kind = 'federated_call_workspace_edit';
const draftKey = (jobId, path) => `fedit_${digest(JSON.stringify([jobId, path])).slice(0, 40)}`;
const invalid = () => new APIError(400, 'invalid_workspace_edit', '只能为获准的工作区文档提出纯文本修改');
const changed = () => new APIError(409, 'workspace_edit_changed', '修改草稿已更新，请重新核对');

export function editableWorkspaceDocument(path) {
  return typeof path === 'string' && /^(docs|blogs|canvas)\//.test(path);
}

export const workspaceEditTool = {
  name: 'workspace_propose_edit',
  description: 'Propose a replacement for an approved text document. Read its exact version first. The draft is private to its owner until reviewed and does not change the workspace.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' }, revision: { type: 'integer' }, text: { type: 'string', maxLength: 65536 } },
    required: ['path', 'revision', 'text'], additionalProperties: false },
};

const view = (draft, preview = false) => ({ id: draft.id, path: draft.path, agentId: draft.agentId, agentName: draft.agentName, requesterMxid: draft.requesterMxid,
  baseRevision: draft.baseRevision, state: draft.state, version: draft.version,
  ...(preview && (draft.state === 'proposed' || draft.state === 'conflict') ? { beforeText: draft.beforeText, text: draft.text } : {}),
  ...(draft.appliedRevision ? { appliedRevision: draft.appliedRevision } : {}),
  ...(draft.currentRevision ? { currentRevision: draft.currentRevision } : {}) });

export class FederatedWorkspaceEdits {
  constructor(store, workspaces) { this.store = store; this.workspaces = workspaces; }

  propose(job, input) {
    const { path, revision, text } = input ?? {};
    if (!editableWorkspaceDocument(path) || typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > 65536 ||
        Object.keys(input).length !== 3) throw invalid();
    const agentId = job.binding.contactId;
    const before = this.workspaces.readForAgentCall(agentId, job.workspaceFiles ?? [], { path, revision });
    const replacement = this.store.vault.redactString(text);
    if (replacement === before.text) throw invalid();
    const id = draftKey(job.id, path);
    const previous = this.store.get(kind, id);
    if (previous && (previous.baseRevision !== revision || previous.text !== replacement)) throw changed();
    if (!previous) {
      const requesterMxid = this.store.require('agent_call_request', job.requestKey).scope.callerMxid;
      this.store.put(kind, { id, path, baseRevision: revision, baseHash: digest(before.text), beforeText: before.text, text: replacement,
        jobId: job.id, runId: job.runId, threadId: job.threadId, requestKey: job.requestKey, agentId, agentName: job.agentName,
        requesterMxid, state: 'proposed', version: 1, createdAt: now() });
    }
    return { draftId: id, state: 'awaiting_owner_review', path, baseRevision: revision };
  }

  hasDraft(job) {
    return job.workspaceFiles?.some(({ path }) => this.store.get(kind, draftKey(job.id, path))) ?? false;
  }

  completed(draft) {
    const run = this.store.get('thread', draft.threadId)?.runs.find(item => item.id === draft.runId);
    return run?.status === 'completed' && run.federatedCallId === draft.jobId;
  }

  list(matchesRequest) {
    const drafts = this.store.list(kind).filter(draft => draft.state !== 'dismissed' && matchesRequest(draft.requestKey) && this.completed(draft));
    return [...drafts.filter(draft => draft.state !== 'applied').reverse(), ...drafts.filter(draft => draft.state === 'applied')].slice(0, 30).map(draft => view(draft));
  }

  require(id, matchesRequest) {
    const draft = this.store.get(kind, id);
    if (!draft || !matchesRequest(draft.requestKey) || !this.completed(draft)) throw changed();
    return draft;
  }

  preview(id, matchesRequest) {
    return view(this.require(id, matchesRequest), true);
  }

  decide(id, { version, decision }, matchesRequest) {
    if (!['apply', 'dismiss'].includes(decision)) throw invalid();
    return this.store.transaction(() => {
      const draft = this.require(id, matchesRequest);
      if (draft.version === version + 1 && draft.decision === decision) return view(draft);
      if (draft.version !== version || (draft.state !== 'proposed' && !(draft.state === 'conflict' && decision === 'dismiss'))) throw changed();
      const next = { ...draft, decision, version: version + 1, decidedAt: now() };
      if (decision === 'dismiss') return view(this.store.put(kind, { ...next, state: 'dismissed' }));
      const current = this.workspaces.index(draft.agentId).find(file => file.path === draft.path);
      if (current?.revision !== draft.baseRevision ||
          this.workspaces.pinForAgentCall(draft.agentId, [current])[0].contentHash !== draft.baseHash) {
        return view(this.store.put(kind, { ...next, state: 'conflict', currentRevision: current?.revision ?? null }));
      }
      const saved = this.workspaces.save(draft.agentId, { path: draft.path, expectedRevision: draft.baseRevision, text: draft.text });
      return view(this.store.put(kind, { ...next, state: 'applied', appliedRevision: saved.revision }));
    });
  }
}
