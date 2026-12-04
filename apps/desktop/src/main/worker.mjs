// Copied beside the backend ESM modules. No browser sessions or
// renderer-provided paths are read here; only the owning main process configures it.
import { createPersonalServer } from './index.mjs';
import { FederatedAgentUtility } from './federated-agent-utility.mjs';
import { APIError } from './store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

let application, federated, ownerId, starting = false, closing = false;
let friendsAccountGeneration = 0;
const send = (message) => process.parentPort?.postMessage({ ...message, ownerId });
const pendingReceipts = new Map();
const pendingPortraits = new Map();
const requestIdentifier = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);

function prepareContactPortrait(png) {
  if (!png || closing) return undefined;
  const requestId = randomUUID();
  return new Promise(resolvePortrait => {
    const finish = portraitPng => {
      clearTimeout(timeout);
      pendingPortraits.delete(requestId);
      resolvePortrait(portraitPng);
    };
    const timeout = setTimeout(finish, 5000);
    timeout.unref();
    pendingPortraits.set(requestId, finish);
    try { send({ type: 'contact-portrait', requestId, png }); }
    catch { finish(); }
  });
}

function publishFederatedReceipt(payload, signal) {
  if (closing || signal?.aborted) return Promise.reject(new Error('Federated publisher stopped'));
  const { signal: _signal, ...receipt } = payload;
  const requestId = randomUUID();
  return new Promise((resolveReceipt, reject) => {
    const finish = ack => {
      clearTimeout(timer); signal?.removeEventListener('abort', stop); pendingReceipts.delete(requestId);
      if (ack?.transactionId === receipt.transactionId && typeof ack.eventId === 'string' &&
          (ack.eventId.startsWith('$') || ack.eventId === `olm:${receipt.transactionId}`)) resolveReceipt(ack);
      else reject(new Error('Federated publication not confirmed'));
    };
    const stop = () => {
      try { send({ type: 'federated-agent-receipt-cancel', requestId }); }
      catch { /* The parent may already be gone. */ }
      finally { finish(); }
    };
    const timer = setTimeout(stop, 18_000);
    timer.unref();
    signal?.addEventListener('abort', stop, { once: true });
    pendingReceipts.set(requestId, { finish, stop });
    try { send({ type: 'federated-agent-receipt', requestId, receipt }); }
    catch { stop(); }
  });
}

async function close() {
  if (closing) return;
  closing = true;
  for (const pending of pendingReceipts.values()) pending.stop();
  for (const finish of pendingPortraits.values()) finish();
  if (starting && !application) return;
  await application?.close(); send({ type: 'stopped' }); process.exit(0);
}

process.parentPort.on('message', async ({ data }) => {
  if (data?.type === 'contact-portrait-reply' && data.ownerId === ownerId) {
    pendingPortraits.get(data.requestId)?.(data.portraitPng);
    return;
  }
  if (data?.type === 'federated-agent-receipt-ack' && data.ownerId === ownerId && requestIdentifier(data.requestId)) {
    pendingReceipts.get(data.requestId)?.finish(data.ack);
    return;
  }
  if (data?.type === 'federated-agent-command' && application && federated && data.ownerId === ownerId && requestIdentifier(data.requestId) && !closing) {
    try {
      const result = await federated.command(data.command);
      send({ type: 'federated-agent-reply', requestId: data.requestId, result });
    } catch (error) {
      const safe = error instanceof APIError ? { status: error.status, code: error.code } : { status: 503, code: 'federated_agent_unavailable' };
      send({ type: 'federated-agent-reply', requestId: data.requestId, error: safe });
    }
    return;
  }
  if (data?.type === 'managed-matrix-command' && application && data.ownerId === ownerId && requestIdentifier(data.requestId) && !closing) {
    const { requestId, deviceId } = data;
    try {
      const result = deviceId === undefined ? await application.managedMatrixAccount()
        : typeof deviceId === 'string' && /^[A-F0-9]{32}$/.test(deviceId) ? await application.openManagedMatrix(deviceId) : undefined;
      if (closing) return;
      if (result) send({ type: 'managed-matrix-reply', requestId, result });
      else send({ type: 'managed-matrix-reply', requestId, error: true });
    } catch {
      if (!closing) send({ type: 'managed-matrix-reply', requestId, error: true });
    }
    return;
  }
  if (data?.type === 'received-agent-card-command' && application && data.ownerId === ownerId && requestIdentifier(data.requestId) && !closing) {
    const { requestId, input } = data;
    try {
      const { handoff } = await application.openReceivedAgentCard(input);
      if (!closing) send({ type: 'received-agent-card-reply', requestId, handoff });
    } catch {
      if (!closing) send({ type: 'received-agent-card-reply', requestId });
    }
    return;
  }
  if (data?.type === 'register-execution-project' && application && data.ownerId === ownerId && requestIdentifier(data.requestId) && !closing) {
    const { requestId, path } = data;
    const assertCurrent = () => {
      if (closing || data.ownerId !== ownerId || data.friendsAccountGeneration !== friendsAccountGeneration) {
        throw new Error('Execution project context changed');
      }
    };
    try {
      assertCurrent();
      const result = await application.registerExecutionProject(path, assertCurrent);
      assertCurrent();
      send({ type: 'execution-project-registered', requestId, result });
    } catch {
      if (!closing) send({ type: 'execution-project-registered', requestId,
        error: data.friendsAccountGeneration === friendsAccountGeneration ? 'directory_unavailable' : 'account_changed' });
    }
    return;
  }
  if (data?.type === 'workspace-matrix-connection' && application && data.ownerId === ownerId && !closing) {
    application.updateWorkspaceMatrixConnection(data.connection);
    return;
  }
  if (data?.type === 'artifact-preview-result' && application && !closing) {
    try { application.creation.runtime.recordPreviewCheck(data.workId, data.revisionId, data.checks); } catch { /* An old check cannot complete a changed work. */ }
    return;
  }
  if (data?.type === 'register-native-source' && application && data.ownerId === ownerId && !closing) {
    try { application.registerNativeSource(data.source); send({ type: 'native-source-ready', requestId: data.requestId }); }
    catch { send({ type: 'native-source-ready', requestId: data.requestId, error: true }); }
    return;
  }
  if (data?.type === 'sync-native-services' && application && data.ownerId === ownerId && !closing) {
    try { const instances = application.syncNativeServices(data.snapshot); send({ type: 'native-services-ready', requestId: data.requestId, instances }); }
    catch { send({ type: 'native-services-ready', requestId: data.requestId, error: true }); }
    return;
  }
  if (data?.type === 'cancel-switch') { application?.cancelWorkspaceSwitch(); return; }
  if (data?.type === 'prepare-switch' && application && !closing) {
    try { send({ type: 'switch-ready', requestId: data.requestId, ...await application.prepareWorkspaceSwitch() }); }
    catch { send({ type: 'switch-ready', requestId: data.requestId, error: true }); }
    return;
  }
  if (data?.type === 'stop') { await close(); return; }
  if (data?.type !== 'start' || starting || application || closing) return;
  starting = true; ownerId = data.ownerId;
  try {
    const probe = new DatabaseSync(':memory:');
    const sqlite = probe.prepare('SELECT sqlite_version() AS version').get().version; probe.close();
    federated = new FederatedAgentUtility({ publish: publishFederatedReceipt });
    application = await createPersonalServer({ dataDir: data.dataDir, port: 0, host: '127.0.0.1', staticDir: data.staticDir,
      ...(data.staticDir ? { staticAssetsDir: resolve(data.staticDir, '..', 'assets') } : {}),
      buildRef: data.buildRef, codexCommand: data.codexCommand, workspaceDiscovery: true, localExecutionProjects: true,
      prepareContactPortrait,
      federatedAgentCalls: federated.hostOptions(),
      onMobilePairingPrompt: (prompt) => { if (!closing) send({ type: 'mobile-pairing-prompt', prompt }); },
      onChange: (event) => {
        if (event.friendsAccountChanged === true) friendsAccountGeneration++;
        if (!closing) send({ type: 'changed', event });
      } });
    federated.attach(application);
    starting = false;
    if (closing) { await application.close(); process.exit(0); return; }
    const address = await application.listen();
    send({ type: 'ready', workspace: application.store.dataDir, port: address.port, friendsAccountGeneration, runtime: { electron: process.versions.electron, node: process.versions.node, sqlite } });
    application.creation.runtime.resumePreviews();
  } catch (error) {
    starting = false;
    await application?.close();
    send({ type: 'startup_error', code: error?.code || 'personal_start_failed',
      message: error?.code || /already open/.test(error?.message || '') ? String(error.message).slice(0, 600) : '本机后台无法启动，请检查运行环境与工作区占用后重试' });
    process.exit(1);
  }
});

for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void close(); });
process.parentPort.once('close', () => { void close(); });
