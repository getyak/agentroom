import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const root = new URL('../../../', import.meta.url);
const prefix = 'agentroom-runner/';
const entry = 'paired-runner-cli.mjs';
const runtimeFiles = [
  'acp-client.mjs', 'agent-binding-identity.mjs', 'agent-info.mjs', 'agent-profiles.mjs', 'agent-workspaces.mjs',
  'agentroom-pi-receipt.mjs', 'agentroom-pi-tools.mjs', 'agentroom-tool-proxy.mjs', 'artifact-store.mjs',
  'codex-isolation.mjs', 'conversation-codex.mjs', 'conversation-pi.mjs', 'decision-views.mjs', 'decisions.mjs',
  'chat-attachments.mjs', 'federated-agent-artifacts.mjs', 'federated-workspace-edits.mjs', 'library-material-index.mjs', 'local-agents.mjs', 'mcp-access.mjs', entry,
  'friends-message-media.mjs', 'paired-runner-worker.mjs', 'pi-isolation.mjs', 'play-executor.mjs', 'store.mjs', 'tool-sessions.mjs', 'vault.mjs',
];
const compress = promisify(gzip);
const blockSize = 512;
let archive;

// The downloadable package contains only fixed regular-file paths from this checkout.
function tarMember(name, contents, mode) {
  const header = Buffer.alloc(blockSize);
  const octal = (offset, width, value) => header.write(value.toString(8).padStart(width - 1, '0') + '\0', offset, width, 'ascii');
  header.write(prefix + name, 0, 100, 'ascii');
  octal(100, 8, mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, contents.length);
  octal(136, 12, 0);
  header.fill(32, 148, 156);
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0' + '00', 257, 8, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return [header, contents, Buffer.alloc((blockSize - contents.length % blockSize) % blockSize)];
}

async function buildArchive() {
  const sources = await Promise.all([
    ...runtimeFiles.map(async name => tarMember(name, await readFile(new URL(name, import.meta.url)), 0o644)),
    readFile(new URL('LICENSE', root)).then(contents => tarMember('LICENSE', contents, 0o644)),
    readFile(new URL('docs/personal/paired-runner.md', root)).then(contents => tarMember('README.md', contents, 0o644)),
  ]);
  const launcher = tarMember('runner.mjs', Buffer.from(`#!/usr/bin/env node\nimport './${entry}';\n`), 0o755);
  const codeRevision = createHash('sha256').update(Buffer.concat(sources.flat())).digest('hex');
  const version = tarMember('VERSION', Buffer.from(`AgentRoom Runner protocol 1\nSource SHA-256: ${codeRevision}\n`), 0o644);
  const body = await compress(Buffer.concat([...launcher, ...version, ...sources.flat(), Buffer.alloc(2 * blockSize)]));
  return { body, etag: `"${createHash('sha256').update(body).digest('hex')}"` };
}

export async function pairedRunnerArchive() {
  archive ??= buildArchive().catch(error => { archive = undefined; throw error; });
  return archive;
}
