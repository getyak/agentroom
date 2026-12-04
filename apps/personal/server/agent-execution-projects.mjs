import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { APIError } from './store.mjs';

const ownerId = 'self';
const inherit = 'inherit';
const cliAgents = new Set(['codex', 'claude', 'pi']);
const unavailable = (message = '这段会话无法使用本机工作目录') => new APIError(409, 'working_directory_unavailable', message);
const bindingOf = contact => JSON.stringify(contact?.binding || null);
const view = ({ id, name, root }) => ({ id, name, root });

async function exists(path) {
  try { await stat(path); return true; }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
}

export class AgentExecutionProjects {
  constructor(store, projects, enabled) {
    this.store = store;
    this.projects = projects;
    this.enabled = enabled;
  }

  assertEnabled() {
    if (!this.enabled) throw new APIError(404, 'not_found', '本机桌面工作区才提供运行目录设置');
  }

  contact(contactId) {
    this.assertEnabled();
    const contact = this.store.get('contact', contactId);
    if (contact?.kind !== 'agent' || contact.binding?.type !== 'local' ||
        contact.added === false || contact.systemRole || contact.externalGuest || contact.groupLegacy) throw unavailable();
    const backendId = contact.binding.localAgentId;
    const backend = this.store.get('contact', `agent_${backendId}`);
    if (!cliAgents.has(backendId) && backend?.profile?.runtime?.protocol !== 'acp') throw unavailable();
    return contact;
  }

  peer(thread) {
    if (thread.kind !== 'direct' || thread.purpose || thread.sharedAgent || thread.federatedAgentScope || thread.taskTeam ||
        thread.memberIds?.length !== 2 || !thread.memberIds.includes(ownerId)) throw unavailable();
    return this.contact(thread.memberIds.find(id => id !== ownerId));
  }

  project(projectId) {
    const permitted = typeof projectId === 'string' && this.store.get('agent_execution_project', projectId);
    const project = permitted && this.store.get('project_resource', projectId);
    if (!project) throw unavailable('请通过桌面的目录选择器登记这个项目');
    return project;
  }

  async register(path, assertCurrent) {
    this.assertEnabled();
    const checked = await this.projects.inspect(path);
    assertCurrent();
    return this.store.transaction(() => {
      const project = this.projects.save(checked);
      this.store.put('agent_execution_project', { id: project.id });
      return view(project);
    });
  }

  selection(scope, id, contact) {
    const saved = this.store.get('agent_execution_preference', `${scope}:${id}`);
    if (saved?.binding === bindingOf(contact)) return saved.selection;
    return scope === 'threads' ? inherit : null;
  }

  effective(threadId, contact) {
    const selection = this.selection('threads', threadId, contact);
    return selection === inherit ? this.selection('contacts', contact.id, contact) : selection;
  }

  preference(scope, id, body) {
    const contact = scope === 'threads' ? this.peer(this.store.require('thread', id)) : this.contact(id);
    if (body !== undefined) {
      const { selection } = body;
      if (selection !== null && (selection !== inherit || scope !== 'threads')) this.project(selection);
      this.store.put('agent_execution_preference', { id: `${scope}:${id}`, binding: bindingOf(contact), selection });
    }
    const selection = this.selection(scope, id, contact);
    const effectiveId = scope === 'threads' ? this.effective(id, contact) : selection;
    return { selection, effectiveProject: effectiveId ? view(this.project(effectiveId)) : null,
      projects: this.choices() };
  }

  choices() {
    const projects = new Map();
    for (const { id } of this.store.list('agent_execution_project')) {
      const project = this.store.get('project_resource', id);
      if (project && !projects.has(project.root)) projects.set(project.root, view(project));
    }
    return [...projects.values()].sort((left, right) => left.root.localeCompare(right.root));
  }

  accept(thread, projectId) {
    const contact = this.peer(thread);
    if (projectId !== this.effective(thread.id, contact)) {
      throw new APIError(409, 'working_directory_changed', '工作目录已调整，请核对后重新发送');
    }
    return projectId === null ? null : { projectId: this.project(projectId).id, binding: bindingOf(contact) };
  }

  authorize(thread, run) {
    const contact = this.peer(this.store.require('thread', thread.id));
    const project = this.project(run.workingProject.projectId);
    if (contact.id !== run.contactId || run.mode !== 'codex' || run.sharedGroup || run.agentSchedule || run.workspaceTrigger ||
        contact.binding.localAgentId !== run.localAgentId || bindingOf(contact) !== run.workingProject.binding) {
      throw unavailable('本机 Agent 的运行绑定已变化，请重新发送');
    }
    return { project, contact };
  }

  async directory(thread, run) {
    const { project } = this.authorize(thread, run);
    const directory = await this.projects.target(project.id, '', true).catch(() => null);
    if (!directory || String(directory.info.dev) !== project.device || String(directory.info.ino) !== project.inode) {
      throw unavailable('工作目录已移动、替换或暂时不可访问，请重新选择');
    }
    if (run.localAgentId === 'pi' && run.executionSnapshot?.runtime?.protocol !== 'acp') {
      // Pi migrates legacy project commands before it checks project trust.
      const [commands, prompts] = await Promise.all([
        exists(join(directory.path, '.pi', 'commands')),
        exists(join(directory.path, '.pi', 'prompts')),
      ]).catch(() => { throw unavailable('暂时无法核对 Pi 的项目目录，请检查目录权限'); });
      if (commands && !prompts) throw unavailable('这个项目的 Pi 命令目录需要迁移，请先在 Pi 中处理');
    }
    return directory.path;
  }

  toolScope(thread, run) {
    const { project, contact } = this.authorize(thread, run);
    return { projectId: project.id, version: project.version, audienceIds: [ownerId, contact.id],
      audienceBindings: { [ownerId]: bindingOf(null), [contact.id]: bindingOf(contact) } };
  }
}
