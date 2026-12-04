import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createPersonalServer } from './index.mjs';

const detected = { agents: [{ id: 'codex', name: 'Codex', installed: true, auth: { status: 'configured' },
  execution: { supported: true }, profile: { agentId: 'codex', defaults: { provider: 'openai', model: 'fixture', thinking: 'low' },
    providers: ['openai'], models: [], thinkingLevels: ['low'], version: 'fixture' } }] };

async function fixture(t, backend = 'codex') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentroom-execution-project-')));
  const projects = { first: join(root, 'first'), second: join(root, 'second') };
  await Promise.all(Object.values(projects).map(path => mkdir(path)));
  const executions = [], changes = new EventEmitter();
  const app = await createPersonalServer({ dataDir: join(root, 'app'), port: 0, localExecutionProjects: true,
    discoverLocalAgents: async () => backend === 'codex' ? detected : { agents: [{ ...detected.agents[0],
      id: backend, name: backend, profile: { ...detected.agents[0].profile, agentId: backend,
        models: [{ provider: 'openai', id: 'fixture', reasoning: true, thinkingLevels: ['low'] }] } }] },
    autoGroupNetwork: false,
    executeLocalAgent: async request => {
      const child = spawnSync(process.execPath, ['-p', 'process.cwd()'], { cwd: request.workspace, encoding: 'utf8' });
      assert.equal(child.status, 0);
      let projectRead;
      if (backend === 'claude') {
        const response = await fetch(request.toolSession.endpoint, { method: 'POST',
          headers: { authorization: `Bearer ${request.toolSession.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'project_read', arguments: { path: 'README.md' }, callId: 'project-read' }) });
        projectRead = await response.json();
      }
      executions.push({ ...request, childDirectory: child.stdout.trim(), projectRead });
      return { markdown: 'Result' };
    },
    onChange: () => changes.emit('change') });
  await app.listen();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  let sequence = 0;
  const request = async (path, body) => {
    const reply = await fetch(`http://127.0.0.1:${app.address().port}/api${path}`, {
      method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify({ clientId: `execution-test-${++sequence}`, ...body }) : undefined,
    });
    return { status: reply.status, body: await reply.json() };
  };
  const api = async (path, body) => {
    const reply = await request(path, body);
    assert.ok(reply.status < 300, JSON.stringify(reply));
    return reply.body;
  };
  await api('/contacts');
  const contact = await api('/contacts', { kind: 'agent', name: 'Project Agent', handle: 'projectagent', binding: { type: 'local', localAgentId: backend } });
  const thread = await api('/chats', { kind: 'direct', memberIds: [contact.id] });
  const wait = runId => new Promise((resolve, reject) => {
    const check = () => {
      const run = app.store.get('thread', thread.id)?.runs.find(item => item.id === runId);
      if (!run || ['queued', 'running', 'verifying'].includes(run.status)) return;
      clearTimeout(timer); changes.off('change', check); resolve(run);
    };
    const timer = setTimeout(() => { changes.off('change', check); reject(new Error('Run did not finish')); }, 6000);
    changes.on('change', check); check();
  });
  return { app, api, request, thread, contact, projects, executions, wait };
}

test('desktop private chat inherits the Agent directory and stages files outside it', async t => {
  const f = await fixture(t);
  const path = `/threads/${f.thread.id}`;
  assert.equal((await f.api(`${path}/working-directory`)).effectiveProject, null);
  const project = await f.app.registerExecutionProject(f.projects.first);
  await f.api(`/contacts/${f.contact.id}/working-directory`, { selection: project.id });
  const staleManaged = await f.request(`${path}/messages`, { text: 'Use the old managed default', workingProjectId: null });
  assert.equal(staleManaged.status, 409);
  assert.equal(staleManaged.body.error.code, 'working_directory_changed');
  const choice = await f.api(`${path}/working-directory`);
  assert.equal(choice.selection, 'inherit');
  assert.equal(choice.effectiveProject.id, project.id);
  const uploaded = await f.api(`${path}/attachments`, { clientId: undefined, name: 'diagram.png', mime: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+YPioAAAAASUVORK5CYII=' });
  const clientId = 'working-project-next-message';
  const result = await f.api(`${path}/messages`, { text: 'Read this project', workingProjectId: project.id, clientId,
    attachments: [{ mediaId: uploaded.media.id }] });
  assert.ok((await f.api(path)).localTextSendClientIds.includes(clientId));
  const run = await f.wait(result.runs.at(-1).id);
  assert.equal(run.status, 'completed', run.error);
  assert.equal(f.executions[0].childDirectory, f.projects.first);
  assert.ok(f.executions[0].mediaFiles[0].path.startsWith(join(f.app.store.dataDir, 'workspaces') + '/'));
  assert.deepEqual(await readdir(f.projects.first), []);
});

test('a changed selection rejects stale sends, and a replaced directory is never executed', async t => {
  const f = await fixture(t);
  const path = `/threads/${f.thread.id}`;
  const first = await f.app.registerExecutionProject(f.projects.first);
  const second = await f.app.registerExecutionProject(f.projects.second);
  await f.api(`${path}/working-directory`, { selection: first.id });
  await f.api(`${path}/working-directory`, { selection: second.id });
  const stale = await f.request(`${path}/messages`, { text: 'Use the previous selection', workingProjectId: first.id });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'working_directory_changed');
  await rename(f.projects.second, `${f.projects.second}-original`);
  await mkdir(f.projects.second);
  const changed = await f.api(`${path}/messages`, { text: 'Use the selected directory', workingProjectId: second.id });
  const failed = await f.wait(changed.runs.at(-1).id);
  assert.equal(failed.status, 'blocked', failed.error);
  assert.match(failed.error, /工作目录已移动、替换/);
  assert.deepEqual(f.executions, []);
});

test('a read-only project and a group cannot acquire execution-directory access', async t => {
  const f = await fixture(t);
  const readOnly = await f.api('/roomie/projects', { path: f.projects.first });
  const path = `/threads/${f.thread.id}/working-directory`;
  assert.equal((await f.request(path, { selection: readOnly.id })).status, 409);
  const other = await f.api('/contacts', { kind: 'agent', name: 'Another Agent', handle: 'anotheragent', binding: { type: 'local', localAgentId: 'codex' } });
  const group = await f.api('/chats', { kind: 'group', title: 'Project group', memberIds: [f.contact.id, other.id] });
  assert.equal((await f.request(`/threads/${group.id}/working-directory`)).status, 409);
});

test('oversized text materials are rejected before adding a remote chat message', async t => {
  const f = await fixture(t);
  const connection = f.app.store.put('connection', { id: 'fixture_a2a', type: 'a2a', name: 'Fixture endpoint', url: 'http://127.0.0.1:9' });
  const peer = await f.api('/contacts', { kind: 'agent', name: 'Remote Agent', handle: 'remoteagent', binding: { type: 'connection', connectionId: connection.id } });
  const chat = await f.api('/chats', { kind: 'direct', memberIds: [peer.id] });
  const response = await f.request(`/threads/${chat.id}/messages`, { text: 'Analyze this file',
    attachments: [{ name: 'sample.swift', text: '目录'.repeat(1500) }] });
  assert.equal(response.status, 413);
  assert.equal(response.body.error.code, 'remote_project_material_limit');
  assert.equal(f.app.store.require('thread', chat.id).messages.length, 0);
});

test('Claude can read selected project files through its existing scoped tool broker', async t => {
  const f = await fixture(t, 'claude');
  const path = `/threads/${f.thread.id}`;
  await writeFile(join(f.projects.first, 'README.md'), 'Public synthetic project contents');
  const project = await f.app.registerExecutionProject(f.projects.first);
  await f.api(`${path}/working-directory`, { selection: project.id });
  const result = await f.api(`${path}/messages`, { text: 'Read the project', workingProjectId: project.id });
  const run = await f.wait(result.runs.at(-1).id);
  assert.equal(run.status, 'completed', run.error);
  assert.ok(f.executions[0].toolSession.toolNames.includes('project_read'));
  assert.match(JSON.stringify(f.executions[0].projectRead), /Public synthetic project contents/);
});

test('Pi cannot launch a selected project with a pending legacy directory migration', async t => {
  const f = await fixture(t, 'pi');
  const path = `/threads/${f.thread.id}`;
  await mkdir(join(f.projects.second, 'commands'));
  await symlink(f.projects.second, join(f.projects.first, '.pi'));
  const project = await f.app.registerExecutionProject(f.projects.first);
  await f.api(`${path}/working-directory`, { selection: project.id });
  const result = await f.api(`${path}/messages`, { text: 'Read the selected directory', workingProjectId: project.id });
  const run = await f.wait(result.runs.at(-1).id);
  assert.equal(run.status, 'blocked', run.error);
  assert.match(run.error, /Pi.*迁移/);
  assert.deepEqual(f.executions, []);
  assert.deepEqual(await readdir(f.projects.second), ['commands']);
});
