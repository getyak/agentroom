import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { ProjectResources } from './project-resources.mjs';
import { APIError, digest, now } from './store.mjs';

const receiptKind = 'caller_project_result_save';
const ownerKind = 'caller_project_result_owner';
const denied = () => new APIError(403, 'project_scope', '请选择已在你的工作区登记的项目目录');
const changed = () => new APIError(409, 'project_export_changed', '原保存请求或项目文件已变化，请核对后重试');

const sameProject = (a, b) => a.root === b.root && a.inode === b.inode && a.device === b.device;
const publicReceipt = ({ projectId, projectName, filename, sha256, savedAt }) => ({ projectId, projectName, filename, sha256, savedAt });

export function callerProjectReceipt(store, callId) {
  const receipt = store.get(receiptKind, callId);
  if (receipt?.savedAt) return publicReceipt(receipt);
}

export async function selectedCallerProject(store, directory) {
  const checked = await new ProjectResources(store).inspect(directory);
  const project = store.list('project_resource').find(project => sameProject(project, checked));
  if (!project) throw denied();
  return project;
}

function assertRoot(project) {
  try {
    const info = lstatSync(project.root);
    if (info.isDirectory() && realpathSync(project.root) === project.root &&
        String(info.ino) === project.inode && String(info.dev) === project.device) return;
  } catch { /* Project unavailable. */ }
  throw denied();
}

// This child inherits a directory inode as its working directory. Every
// subsequent operation uses a relative name, even if that directory is moved.
function pinnedFileOperation() {
  const fs = require('node:fs');
  const { createHash } = require('node:crypto');
  const [device, inode, filename, tmp, expectedHash, saved] = process.argv.slice(1);
  const root = fs.statSync('.');
  if (!root.isDirectory() || String(root.dev) !== device || String(root.ino) !== inode) process.exit(3);
  const data = fs.readFileSync(0);
  const matchingFile = () => {
    let fd;
    try {
      fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.dev !== root.dev || info.size !== data.length ||
          createHash('sha256').update(fs.readFileSync(fd)).digest('hex') !== expectedHash) throw new Error('file changed');
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
  try {
    if (!matchingFile()) {
      if (saved === 'saved') process.exit(2);
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
        try { fs.linkSync(tmp, filename); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      } finally {
        fs.closeSync(fd);
        fs.unlinkSync(tmp);
      }
    }
    if (!matchingFile()) process.exit(2);
    const dir = fs.openSync('.', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } catch { process.exit(2); }
}

function materialize(project, receipt, text) {
  assertRoot(project);
  const result = spawnSync(process.execPath, ['-e', `(${pinnedFileOperation.toString()})()`, '--',
    project.device, project.inode, receipt.filename, `.agentroom-${randomUUID()}.tmp`, receipt.sha256,
    receipt.savedAt ? 'saved' : 'pending'], {
    cwd: project.root, input: Buffer.from(text), env: { ELECTRON_RUN_AS_NODE: '1' },
    timeout: 5000, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
  });
  if (result.status === 3) throw denied();
  if (result.error || result.status !== 0) throw changed();
  assertRoot(project);
}

export function registerCallerProjectOwner(store, project, callerMxid) {
  const current = store.get('project_resource', project.id);
  if (!current || !sameProject(current, project) || current.version !== project.version) throw denied();
  const binding = store.get(ownerKind, project.id);
  if (binding && binding.callerMxid !== callerMxid) throw denied();
  if (!binding) store.put(ownerKind, { id: project.id, callerMxid });
  return { accepted: true };
}

export function saveCallerProjectResult(store, { project, callId, callerMxid, sourceMxid, text }) {
  const current = store.get('project_resource', project.id);
  if (!current || !sameProject(current, project) || current.version !== project.version) throw denied();
  const projectOwner = store.get(ownerKind, project.id);
  if (projectOwner?.callerMxid !== callerMxid) throw denied();
  const sha256 = digest(text);
  const original = store.get(receiptKind, callId);
  if (original && (original.projectId !== project.id || original.callerMxid !== callerMxid ||
      original.sourceMxid !== sourceMxid || original.sha256 !== sha256)) throw changed();
  assertRoot(project);
  const receipt = original || store.put(receiptKind, {
    id: callId, callerMxid, sourceMxid, projectId: project.id, projectName: project.name, sha256,
    filename: `AgentRoom-result-${callId.slice(0, 24)}.md`,
  });
  // A lost receipt can be recovered from the original file without rewriting it.
  materialize(project, receipt, text);
  return publicReceipt(receipt.savedAt ? receipt : store.put(receiptKind, { ...receipt, savedAt: now() }));
}
