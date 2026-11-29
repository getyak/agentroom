import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ArtifactStore } from './artifact-store.mjs';
import { FederatedAgentArtifacts, libraryVisibleAfterFederatedReview } from './federated-agent-artifacts.mjs';
import { PersonalStore } from './store.mjs';

const job = { id: 'callrun_fixture', threadId: 'thr_fixture', runId: 'run_fixture', requestKey: 'request', binding: { contactId: 'agent_codex' } };
const input = { title: 'Design and sample', files: [{ path: 'notes.md', text: '# Fixture\n' }, { path: 'examples/example.mjs', text: 'export const value = 56;\n' }] };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agentroom-federated-artifacts-'));
  const store = new PersonalStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const artifacts = new ArtifactStore(store, { authorize(context) { assert(context.owner); } });
  const drafts = new FederatedAgentArtifacts(store, artifacts);
  const setRun = status => store.put('thread', { id: job.threadId, runs: [{ id: job.runId, federatedCallId: job.id, status }] });
  return { store, artifacts, drafts, setRun };
}

test('a completed scoped run can propose and the owner saves exactly the reviewed files once', t => {
  const f = fixture(t), scope = key => key === job.requestKey;
  f.setRun('running');
  const proposed = f.drafts.propose(job, input);
  assert.deepEqual(f.drafts.propose(job, { ...input, files: [...input.files].reverse() }), proposed);
  assert.deepEqual(f.drafts.list(scope), []);
  assert.throws(() => f.drafts.decide(proposed.draftId, { version: 1, decision: 'save' }, scope), { code: 'federated_artifact_changed' });
  assert.deepEqual(f.store.list('workspace_artifact'), []);
  f.setRun('completed');
  const [draft] = f.drafts.list(scope);
  assert.equal(draft.files.length, 2);
  assert.throws(() => f.drafts.decide(draft.id, { version: 1, decision: 'save' }, () => false), { code: 'federated_artifact_changed' });
  const saved = f.drafts.decide(draft.id, { version: draft.version, decision: 'save' }, scope);
  assert.deepEqual(f.drafts.decide(draft.id, { version: draft.version, decision: 'save' }, scope), saved);
  assert.equal(f.store.list('workspace_artifact').length, 1);
  const artifact = f.store.require('workspace_artifact', saved.artifactId);
  assert.equal(artifact.materializationState, 'clean');
  assert.equal(artifact.deliveredRevisionId, artifact.currentRevisionId);
  const result = f.artifacts.read(artifact.id, artifact.currentRevisionId, { owner: true });
  assert.deepEqual(result.files.map(({ path, text }) => ({ path, text })).sort((a, b) => a.path.localeCompare(b.path)),
    [...input.files].sort((a, b) => a.path.localeCompare(b.path)));
});

test('proposals cannot write arbitrary paths, revise a frozen draft, or save an unsuccessful call', t => {
  const f = fixture(t), scope = key => key === job.requestKey;
  for (const path of ['../outside.md', '/private/notes.md', 'index.html', '.config/skill.md', 'node_modules/notes.md', 'CONSTRUCTOR/sample.js']) {
    assert.throws(() => f.drafts.propose(job, { ...input, files: [{ path, text: 'synthetic' }] }), { code: 'invalid_federated_artifact' });
  }
  const proposed = f.drafts.propose(job, input);
  assert.throws(() => f.drafts.propose(job, { ...input, title: 'Different title' }), { code: 'federated_artifact_changed' });
  f.setRun('failed');
  assert.deepEqual(f.drafts.list(scope), []);
  assert.throws(() => f.drafts.decide(proposed.draftId, { version: 1, decision: 'save' }, scope), { code: 'federated_artifact_changed' });
  assert.deepEqual(f.store.list('workspace_artifact'), []);
});

test('a failed save stays out of Libraries and remains dismissible', t => {
  const f = fixture(t), scope = key => key === job.requestKey;
  f.setRun('completed');
  const draft = f.drafts.propose(job, input);
  f.artifacts.stage = () => { throw new Error('controlled storage failure'); };
  assert.throws(() => f.drafts.decide(draft.draftId, { version: 1, decision: 'save' }, scope), /controlled storage failure/);
  assert.deepEqual(libraryVisibleAfterFederatedReview(f.store, f.store.list('workspace_artifact')), []);
  assert.equal(f.drafts.decide(draft.draftId, { version: 1, decision: 'dismiss' }, scope).state, 'dismissed');
  assert.deepEqual(libraryVisibleAfterFederatedReview(f.store, f.store.list('workspace_artifact')), []);
});
