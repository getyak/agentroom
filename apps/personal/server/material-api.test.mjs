import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPersonalServer } from './index.mjs';
import { bindChatAttachments, stageChatAttachment } from './chat-attachments.mjs';
import { PersonalStore, digest } from './store.mjs';

const stamp = '2026-10-09T10:00:00.000Z';
const mime = 'text/plain';

function thread(id, title, extra = {}) {
  return { id, kind: 'direct', memberIds: ['self', 'agent_example'], title, messages: [], runs: [], artifacts: [], decisions: [], events: [],
    status: 'completed', createdAt: stamp, updatedAt: stamp, ...extra };
}

function message(id, attachments, extra = {}) {
  return { id, role: 'user', contactId: 'self', text: 'Ordinary chat body', createdAt: stamp, recipientIds: ['self', 'agent_example'], attachments, ...extra };
}

function savedReply(store, chat, { source = 'codex', title = 'Ordinary Markdown copy', text = 'Ordinary generated body', runId = 'run_reply' } = {}) {
  const artifact = store.saveArtifact(chat.id, runId, title, text, source);
  chat.artifacts.push(artifact);
  chat.runs.push({ id: runId, status: 'completed' });
  chat.messages.push(message('msg_' + runId, [], { role: 'assistant', contactId: 'agent_example', text,
    contactSnapshot: { name: '示例助手' }, runId, artifactId: artifact.id }));
  store.put('thread', chat);
  return artifact;
}

async function fixture(t, legacy) {
  const dir = await mkdtemp(join(tmpdir(), 'pile-in-materials-'));
  if (legacy) {
    const store = new PersonalStore(dir);
    try { legacy(store); } finally { store.close(); }
  }
  let app;
  const start = async () => {
    app = await createPersonalServer({ dataDir: dir, port: 0, autoGroupNetwork: false, discoverLocalAgents: async () => ({ agents: [] }) });
    await app.listen();
  };
  t.after(async () => { await app?.close(); await rm(dir, { recursive: true, force: true }); });
  const request = async (path, body, headers = {}) => {
    const response = await fetch('http://127.0.0.1:' + app.address().port + '/api/' + path, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  await start();
  return { get app() { return app; }, request, api: (action, body) => request('library/materials/' + action, body),
    async restart() { await app.close(); app = null; await start(); } };
}

test('committed attachments are searchable by source and date while drafts and reply copies stay out', async t => {
  let explicit;
  const f = await fixture(t, store => {
    const chat = thread('thr_old', '旅行小组');
    chat.messages.push(message('msg_old', [{ name: '路线.md', text: '第一站' + '甲'.repeat(1500) + '超出前缀' }]));
    const generated = savedReply(store, chat);
    assert.ok(generated.id);
    explicit = savedReply(store, chat, { source: 'local', title: '本地整理报告', text: '已保存的明确成果', runId: 'run_explicit' });
    const team = thread('thr_team', '临时组队');
    savedReply(store, team, { title: '上一步草稿', text: 'intermediate draft', runId: 'run_first' });
    savedReply(store, team, { title: '最后成果', text: 'selected final report', runId: 'run_last' });
    team.taskTeam = { sourceThreadId: chat.id, runIds: ['run_first', 'run_last'], finishedAt: stamp };
    store.put('thread', team);
    stageChatAttachment(store, chat.id, { name: '尚未提交.txt', mime, data: 'YQ==' });
    // Reopen an existing pre-library database so the backfill reads these sources.
    store.db.exec('PRAGMA user_version=1');
  });
  const result = await f.api('search', { threadId: 'thr_old', after: stamp, limit: 1 });
  assert.equal(result.status, 200);
  assert.equal(result.body.total, 2);
  assert.equal(result.body.hasMore, true);
  assert.deepEqual(new Set(result.body.threads.map(item => item.id)), new Set(['thr_old', 'thr_team']));
  const found = await f.api('search', { query: '旅行 路线', kind: 'document' });
  assert.equal(found.body.total, 1);
  assert.deepEqual(found.body.items[0].source, { threadId: 'thr_old', messageId: 'msg_old', threadTitle: '旅行小组' });
  assert.equal(found.body.items[0].id, 'file:thr_old:msg_old:0');
  assert.equal((await f.api('search', { query: '第一站' })).body.items[0].id, found.body.items[0].id);
  assert.equal((await f.api('search', { query: '明确成果' })).body.items[0].type, 'report');
  assert.equal((await f.api('search', { query: '超出前缀' })).body.total, 0);
  assert.equal((await f.api('search', { query: 'Ordinary generated body' })).body.total, 0);
  const all = (await f.api('search', {})).body;
  assert.deepEqual(new Set(all.items.map(item => item.title)), new Set(['路线.md', '本地整理报告', '最后成果']));
  const opened = await f.api('open', { id: 'report:thr_old:' + explicit.id });
  assert.equal(opened.body.item.type, 'report');
  assert.equal(opened.body.report.body, '已保存的明确成果');
  assert.equal((await f.api('search', { before: stamp })).body.total, 0);
});

test('favorites and open stay owner scoped even with forged ids, changes to the audience and restart', async t => {
  const f = await fixture(t);
  const store = f.app.store;
  for (const [threadId, scope] of [['own', {}], ['device', { purpose: 'device_request' }], ['federated', { federatedAgentScope: { jobId: 'hidden' } }],
    ['guest', { sharedAgent: true }], ['other', { memberIds: ['other', 'agent_example'] }]]) {
    store.put('thread', thread(threadId, threadId, { ...scope, messages: [message('msg', [{ name: 'alpha.txt', text: 'needle' }])] }));
  }
  const own = 'file:own:msg:0';
  assert.equal((await f.api('search', { query: 'alpha' })).body.total, 1);
  for (const threadId of ['device', 'federated', 'guest', 'other']) {
    for (const action of ['open', 'favorite', 'promote']) {
      const result = await f.api(action, { id: 'file:' + threadId + ':msg:0', ...(action === 'favorite' && { favorite: true }) });
      assert.equal(result.status, 404, action + ' must verify the owner boundary');
    }
  }
  assert.equal((await f.request('library/materials/search', {}, { origin: 'https://foreign.example' })).status, 403);
  assert.deepEqual((await f.api('favorite', { id: own, favorite: true })).body, { favorite: true });
  await f.restart();
  assert.equal((await f.api('search', { scope: 'favorites' })).body.items[0].id, own);
  f.app.store.updateThread('own', chat => { chat.messages[0].recipientIds = ['agent_example']; });
  assert.equal((await f.api('search', { scope: 'favorites' })).body.total, 0);
  assert.equal((await f.api('open', { id: own })).status, 404);
});

test('promotion keeps the committed UTF-8 bytes in editable v1 and converges on one work across retries', async t => {
  const f = await fixture(t);
  const store = f.app.store;
  const chat = thread('thr_files', '原件');
  const original = Buffer.from('\ufeff# 原文\r\n\r\n尾部空白  \r\n');
  const staged = stageChatAttachment(store, chat.id, { name: '原件.md', mime: 'text/markdown', data: original.toString('base64') });
  const binary = stageChatAttachment(store, chat.id, { name: '二进制.txt', mime, data: '/wA=' });
  const input = message('msg_files', [staged, binary]);
  bindChatAttachments(store, chat.id, input);
  chat.messages.push(input);
  store.put('thread', chat);
  const sourceId = 'file:thr_files:msg_files:0';
  const unsupportedId = 'file:thr_files:msg_files:1';
  const search = (await f.api('search', {})).body;
  assert.equal(search.items.find(item => item.id === unsupportedId).canPromote, false);
  assert.equal((await f.api('search', { query: '尾部空白' })).body.items[0].id, sourceId);
  assert.equal((await f.api('open', { id: unsupportedId })).body.attachment.media.id, binary.media.id);
  assert.equal((await f.api('promote', { id: unsupportedId })).status, 415);
  const [first, second] = await Promise.all([f.api('promote', { id: sourceId }), f.api('promote', { id: sourceId })]);
  assert.equal(first.status, 200);
  assert.deepEqual(second, first);
  const { artifactId, revisionId } = first.body;
  const detail = (await f.request('library/artifacts/' + artifactId)).body;
  assert.equal(detail.revisions.length, 1);
  assert.equal(detail.revisions[0].parentRevisionId, null);
  assert.equal(detail.artifact.headRevisionId, revisionId);
  assert.deepEqual(detail.artifact.origin, { threadId: 'thr_files', messageId: 'msg_files', threadTitle: '原件' });
  assert.deepEqual(detail.links, []);
  const files = (await f.request('library/artifacts/' + artifactId + '/files', { revisionId })).body.files;
  assert.equal(files[0].sha256, digest(original));
  assert.deepEqual(Buffer.from(files[0].text), original);
  // The data and v1 were committed, but the owner reply can still be lost.
  const operation = store.require('library_material_promotion', sourceId);
  store.put('library_material_promotion', { ...operation, state: 'pending', revisionId: undefined });
  assert.equal((await f.api('search', { scope: 'works' })).body.total, 0);
  assert.equal((await f.request('library/artifacts')).body.artifacts.length, 0);
  assert.equal((await f.request('library/artifacts/' + artifactId)).status, 404);
  await f.restart();
  assert.deepEqual((await f.api('promote', { id: sourceId })).body, first.body);
  assert.equal((await f.api('open', { id: sourceId })).body.item.promotedArtifactId, artifactId);
  const works = (await f.api('search', { scope: 'works', threadId: chat.id })).body;
  assert.equal(works.total, 1);
  assert.equal(works.items[0].id, 'artifact:' + artifactId);
  assert.equal((await f.api('search', { scope: 'works', query: '尾部空白' })).body.items[0].id, 'artifact:' + artifactId);
});

test('a guarded work handoff verifies the reviewed group version before writing a link', async t => {
  const f = await fixture(t);
  const store = f.app.store;
  for (const id of ['peer', 'other_peer']) store.put('contact', { id, name: id, handle: id, kind: 'human', version: 1 });
  store.put('thread', thread('owner', '原始资料', { messages: [message('msg', [{ name: 'source.txt', text: 'exact' }])] }));
  const { artifactId, revisionId } = (await f.api('promote', { id: 'file:owner:msg:0' })).body;
  const group = (await f.request('chats', { kind: 'group', title: '审阅范围', memberIds: ['peer', 'other_peer'], clientId: 'create-reviewed-group' })).body;
  const path = 'library/artifacts/' + artifactId + '/share';
  const body = { threadId: group.id, revisionId, follow: false, expectedThreadVersion: group.version };
  store.updateThread(group.id, value => { value.version++; });
  assert.equal((await f.request(path, { ...body, clientId: 'review-stale-audience' })).status, 409);
  assert.equal(store.list('artifact_link').length, 0);
  const shared = await f.request(path, { ...body, expectedThreadVersion: group.version + 1, clientId: 'review-current-audience' });
  assert.equal(shared.status, 200);
  assert.equal(shared.body.revisionId, revisionId);
  assert.equal(shared.body.follow, false);
  assert.deepEqual(new Set(shared.body.audienceIds), new Set(['self', 'peer', 'other_peer']));
  store.put('collaboration', { id: 'running', threadId: group.id, artifactId, status: 'running', steps: [] });
  const replay = await f.request(path, { ...body, expectedThreadVersion: group.version + 1, clientId: 'review-same-audience' });
  assert.deepEqual(replay, shared);
  assert.equal(store.require('collaboration', 'running').publishRevoked, undefined);
  const change = await f.request(path, { ...body, expectedThreadVersion: group.version + 1, follow: true, clientId: 'review-changed-audience' });
  assert.equal(change.status, 409);
  assert.equal(change.body.error.code, 'artifact_share_in_use');
  assert.equal(store.require('artifact_link', shared.body.id).follow, false);
  assert.equal(store.require('collaboration', 'running').publishRevoked, undefined);
});

test('a guarded work handoff supports an ordinary private chat and rejects temporary team scope', async t => {
  const f = await fixture(t);
  const store = f.app.store;
  store.put('contact', { id: 'agent_codex', kind: 'agent', availability: 'ready', version: 1 });
  store.put('contact', { id: 'agent_example', name: '合成测试伙伴', kind: 'agent', binding: { type: 'local', localAgentId: 'codex' }, version: 2 });
  store.put('thread', thread('private', '私聊', { version: 1, messages: [message('msg', [{ name: 'private.txt', text: 'source' }])] }));
  const { artifactId, revisionId } = (await f.api('promote', { id: 'file:private:msg:0' })).body;
  const path = 'library/artifacts/' + artifactId + '/share';
  const reviewed = { threadId: 'private', revisionId, expectedThreadVersion: 1 };
  const changedAgent = await f.request(path, { ...reviewed, handoffAgent: { id: 'agent_example', version: 1 }, clientId: 'stale-reviewed-agent' });
  assert.equal(changedAgent.status, 409);
  assert.equal(store.list('artifact_link').length, 0);
  const direct = await f.request(path, { ...reviewed, handoffAgent: { id: 'agent_example', version: 2 }, clientId: 'with-private-version' });
  assert.equal(direct.status, 200);
  assert.deepEqual(direct.body.audienceIds, ['self', 'agent_example']);
  store.put('thread', thread('team', '临时组队', { kind: 'group', version: 1, taskTeam: { runIds: [] } }));
  const temporary = await f.request(path, { threadId: 'team', revisionId, expectedThreadVersion: 1, clientId: 'with-team-version' });
  assert.equal(temporary.status, 403);
});

test('a prepared chat draft sends only to the selected Agent and fences changes to its fixed revision', async t => {
  const f = await fixture(t), { store, worker, creation } = f.app;
  worker.kick = () => {};
  for (const [id, runner] of [['agent_codex', 'codex'], ['agent_pi', 'pi']]) {
    store.put('contact', { id, name: runner, handle: runner, kind: 'agent', binding: { type: 'local', localAgentId: runner },
      availability: 'ready', version: 1 });
  }
  store.put('thread', thread('origin', '原件', { messages: [message('msg', [{ name: 'source.txt', text: 'v1' }])] }));
  const { artifactId, revisionId } = (await f.api('promote', { id: 'file:origin:msg:0' })).body;
  const group = (await f.request('chats', { kind: 'group', title: '请一位 Agent 修改', memberIds: ['agent_codex', 'agent_pi'], clientId: 'create-agent-target' })).body;
  const sharePath = 'library/artifacts/' + artifactId + '/share', messagePath = 'threads/' + group.id + '/messages';
  const approved = await f.request(sharePath, { threadId: group.id, revisionId, expectedThreadVersion: group.version,
    handoffAgent: { id: 'agent_codex', version: 1 }, clientId: 'agent-draft-prepare' });
  assert.equal(approved.status, 200);
  const draft = { artifactHandoff: { artifactId, revisionId, agentId: 'agent_codex' }, text: '@all 请修改原件', clientId: 'send-agent-draft' };
  for (const artifactHandoff of [{ ...draft.artifactHandoff, revisionId: 'rev_wrong' }, { ...draft.artifactHandoff, agentId: 'agent_pi' }]) {
    const result = await f.request(messagePath, { ...draft, artifactHandoff });
    assert.equal(result.status, 409);
    assert.equal(store.require('thread', group.id).messages.length, 0);
    assert.equal(store.require('thread', group.id).runs.length, 0);
  }
  const send = await f.request(messagePath, draft);
  assert.equal(send.status, 200);
  const [run] = store.require('thread', group.id).runs;
  assert.equal(store.require('thread', group.id).runs.length, 1);
  assert.equal(run.contactId, 'agent_codex');
  assert.equal(run.artifactHandoff.revisionId, revisionId);
  const changed = await f.request(sharePath, { threadId: group.id, revisionId, expectedThreadVersion: group.version,
    handoffAgent: { id: 'agent_codex', version: 1 }, follow: true, clientId: 'change-queued-draft' });
  assert.equal(changed.status, 409);
  assert.equal(store.require('artifact_link', approved.body.id).follow, false);
  store.updateThread(group.id, thread => { thread.runs[0].status = 'running'; });
  assert.equal(creation.context(group.id, run.id).artifactHandoff.revisionId, revisionId);
  store.put('artifact_link', { ...store.require('artifact_link', approved.body.id), state: 'revoked' });
  assert.throws(() => creation.context(group.id, run.id), { status: 409, code: 'artifact_handoff_changed' });
});

test('revoking a fixed handoff before approval prevents a grant even without an explicit tool read', async t => {
  const f = await fixture(t), { store, worker, creation } = f.app;
  worker.kick = () => {};
  store.put('contact', { id: 'agent_codex', kind: 'agent', name: 'Codex', handle: 'codex', version: 1,
    availability: 'ready', binding: { type: 'local', localAgentId: 'codex' } });
  store.put('thread', thread('origin', '原件', { messages: [message('msg', [{ name: 'source.txt', text: 'v1' }])] }));
  const { artifactId, revisionId } = (await f.api('promote', { id: 'file:origin:msg:0' })).body;
  const created = await f.request('chats', { kind: 'direct', memberIds: ['agent_codex'], clientId: 'create-proposal-chat' });
  assert.equal(created.status, 201);
  const chat = created.body, sharePath = 'library/artifacts/' + artifactId + '/share';
  const share = await f.request(sharePath, { threadId: chat.id, revisionId, expectedThreadVersion: chat.version,
    handoffAgent: { id: 'agent_codex', version: 1 }, clientId: 'share-proposal-source' });
  assert.equal(share.status, 200);
  const sent = await f.request('threads/' + chat.id + '/messages', { artifactHandoff: { artifactId, revisionId, agentId: 'agent_codex' },
    text: '请修改原件', clientId: 'send-proposal-source' });
  assert.equal(sent.status, 200);
  const run = sent.body.runs[0], threadId = chat.id;
  store.updateThread(threadId, thread => { thread.runs[0].status = 'running'; });
  const { proposalId } = await creation.call({ threadId, runId: run.id }, 'creation_propose', {
    artifactId, title: '原件', kind: 'document', goal: '更新原件', task: '修订措辞', writePaths: ['source.txt'],
  }, 'propose-with-known-id');
  assert.equal(store.require('thread', threadId).runs[0].artifactReads?.length || 0, 0);
  store.updateThread(threadId, thread => { thread.runs[0].status = 'completed'; });
  const proposal = creation.seal(threadId, run.messageId);
  assert.equal(proposal.state, 'ready');
  const revoke = await f.request(sharePath, { threadId, revoke: true, expectedVersion: share.body.version, clientId: 'revoke-proposal-source' });
  assert.equal(revoke.status, 200);
  const cards = await f.request('threads/' + threadId + '/creation');
  assert.equal(cards.body.proposals[0].state, 'restricted');
  const denied = await f.request('creation-proposals/' + proposalId + '/decision', { choice: 'approve', version: proposal.version, clientId: 'approve-after-revoke' });
  assert.equal(denied.status, 403);
  const rebound = await f.request(sharePath, { threadId, revisionId, follow: false, clientId: 'rebind-proposal-source' });
  assert.equal(rebound.status, 200);
  assert.equal((await f.request('creation-proposals/' + proposalId + '/decision', {
    choice: 'approve', version: proposal.version, clientId: 'approve-after-rebind',
  })).status, 403);
  assert.equal(store.list('collaboration').length, 0);
  assert.equal(store.list('capability_grant').length, 0);
});
