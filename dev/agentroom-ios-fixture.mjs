import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createServer, request as forwardHTTP } from 'node:http';
import { createServer as reservePort } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { openFriendsService } from '../apps/personal/server/friends-service.mjs';
import { createPersonalServer } from '../apps/personal/server/index.mjs';
import { digest } from '../apps/personal/server/store.mjs';

const model = process.env.AGENTROOM_IOS_REAL_MODEL;
const liveActivityEnabled = process.env.AGENTROOM_IOS_TEST_LIVE_ACTIVITY === '1';
const groupTimelineEnabled = process.env.AGENTROOM_IOS_GROUP_TIMELINE === '1';
const draftSyncEnabled = process.env.AGENTROOM_IOS_DRAFT_SYNC === '1';
const accountWorkspaceEnabled = process.env.AGENTROOM_IOS_ACCOUNT_WORKSPACE === '1';
if (model !== undefined && !model.trim()) throw new Error('Set a Codex model for real iOS inference');
if (model && liveActivityEnabled) throw new Error('Use separate fixtures for Codex inference and held Live Activity runs');

const configuredArtifact = process.env.DEV_ARTIFACT_DIR;
if (!configuredArtifact || !basename(configuredArtifact).startsWith('ai-test-agentroom-ios')) {
  throw new Error('Use a managed AgentRoom iOS acceptance artifact');
}
const artifact = await realpath(configuredArtifact);
if (dirname(artifact) !== '/Volumes/DataSSD/BuildArtifacts/managed') throw new Error('Use the verified external artifact volume');
const run = randomUUID();
const directory = join(artifact, 'fixture-' + run);
await mkdir(directory, { mode: 0o700 });

const engine = model ? 'codex' : 'pi';
const agentId = 'agent_' + engine;
function inferenceTurn(label) {
  const prefix = 'AgentRoom' + label + '-';
  const suffix = randomBytes(5).toString('hex');
  return { prompt: `Return one plain-text identifier. Write the prefix ${prefix} immediately followed by the suffix ${suffix}, with no spaces or other text.`, reply: prefix + suffix };
}
const inference = model ? { agentId, owned: inferenceTurn('Owned'), shared: inferenceTurn('Shared'),
  group: inferenceTurn('Group'), visitor: inferenceTurn('Visitor') } : undefined;
const ownedPrompt = inference?.owned.prompt ?? 'Continue the source conversation.';
const sharedPrompt = inference?.shared.prompt ?? 'Continue this shared conversation.';
const visitorPrompt = inference?.visitor.prompt ?? 'May I talk with this Agent?';
const token = () => randomBytes(32).toString('base64url');
const emails = { phone: 'iphone@example.test', peer: 'desktop@example.test', owner: 'owner@example.test', alternate: 'alternate@example.test' };
const codes = new Map();
let timeOffset = 0;
let workspace, peerWorkspace, cardWorkspace, friends, control, matrix, sourceGateway;
function now() { return Date.now() + timeOffset; }
const responseJSON = (response, result, status = 200) => {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(result));
};
async function call(origin, path, input, { bearer, cookie, originHeader } = {}) {
  const response = await fetch(origin + path, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }),
      ...(originHeader && { Origin: origin }), ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(input),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error('Fixture action ' + input.action + ' failed with HTTP ' + response.status);
    error.code = result.error?.code;
    throw error;
  }
  return { ...result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
async function freePort() {
  const socket = reservePort();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

const gatewayPort = await freePort();
friends = await openFriendsService({
  dataDir: join(directory, 'friends'), clock: now, origin: 'http://127.0.0.1:' + gatewayPort,
  sendCode: async (email, code) => { codes.set(email, code); },
});
let sharedValidationGate;
let accountStateGate;
const imGates = new Map();
let nativeDraftWritesPaused = false;
let rejectedNativeDraftWrites = 0;
let advertiseSignInProviders = false;
let avatarGroupId;
let avatarGroupAgentId;
const deliveredGroupPortraits = new Set();
const activeFriendWatches = new Set();
const watchWaiters = new Set();

async function waitForFriendWatch() {
  if (activeFriendWatches.size) return true;
  const { promise, resolve } = Promise.withResolvers();
  watchWaiters.add(resolve);
  const timeout = setTimeout(() => resolve(false), 5_000);
  try {
    return await promise;
  } finally {
    clearTimeout(timeout);
    watchWaiters.delete(resolve);
  }
}

function releaseSharedValidation() {
  const gate = sharedValidationGate;
  sharedValidationGate = undefined;
  if (!gate) return;
  clearTimeout(gate.timeout);
  gate.arrived.resolve(false);
  gate.release.resolve();
}

function releaseAccountState() {
  const gate = accountStateGate;
  accountStateGate = undefined;
  if (!gate) return;
  clearTimeout(gate.timeout);
  gate.arrived.resolve(false);
  gate.release.resolve();
}

function releaseIM(action) {
  const gate = imGates.get(action);
  if (!gate) return;
  imGates.delete(action);
  clearTimeout(gate.timer);
  gate.release.resolve();
}

const gateway = createServer(async (request, response) => {
  try {
    const body = Buffer.concat(await Array.fromAsync(request));
    let tracksGroupPortrait = false;
    let imGate;
    if (request.method === 'GET' && request.url === '/api/friends') {
      const gate = accountStateGate;
      if (gate && Boolean(request.headers.authorization) === gate.authenticated) {
        gate.arrived.resolve(true);
        await gate.release.promise;
      }
      if (response.destroyed) return;
      if (advertiseSignInProviders && !request.headers.authorization) {
        return responseJSON(response, { enabled: true, relationships: [],
          auth: { required: true, available: true, signedIn: false, providers: ['apple', 'google'] } });
      }
    }
    if (request.method === 'POST' && request.url === '/api/friends') {
      const input = JSON.parse(body);
      tracksGroupPortrait = input.action === 'group-agent-portrait' && input.groupId === avatarGroupId &&
        input.agentId === avatarGroupAgentId;
      if (nativeDraftWritesPaused && request.headers.authorization && input.action === 'conversation-draft-set') {
        rejectedNativeDraftWrites++;
        return responseJSON(response, { error: { code: 'friends_unreachable', message: 'Acceptance connection interrupted' } }, 503);
      }
      imGate = imGates.get(input.action);
      if (imGate && !imGate.afterCommit) {
        imGate.arrived = true;
        await imGate.release.promise;
      }
      const gate = sharedValidationGate;
      if (input.action === 'watch') {
        activeFriendWatches.add(response);
        response.once('close', () => activeFriendWatches.delete(response));
        for (const notify of watchWaiters) notify(true);
      }
      if (gate && input.action === 'card-received' && Array.isArray(input.verifyConversationIds)) {
        gate.arrived.resolve(true);
        await gate.release.promise;
      }
    }
    if (response.destroyed) return;
    const upstream = forwardHTTP({ hostname: '127.0.0.1', port: friends.port, path: request.url,
      method: request.method, headers: request.headers }, async reply => {
      reply.on('error', error => response.destroy(error));
      if (imGate?.afterCommit) {
        imGate.arrived = true;
        await imGate.release.promise;
      }
      if (response.destroyed) { reply.resume(); return; }
      response.writeHead(reply.statusCode, reply.headers);
      if (tracksGroupPortrait && reply.statusCode === 200) {
        const chunks = [];
        reply.on('data', chunk => chunks.push(chunk));
        reply.once('end', () => {
          const { portraitPng } = JSON.parse(Buffer.concat(chunks));
          if (portraitPng?.startsWith('iVBORw0KGgo')) deliveredGroupPortraits.add(digest(portraitPng));
        });
      }
      reply.pipe(response);
    });
    response.once('close', () => upstream.destroy());
    upstream.on('error', error => response.destroy(error));
    upstream.end(body);
  } catch (error) {
    response.destroy(error);
  }
});
await new Promise((resolve, reject) => { gateway.once('error', reject); gateway.listen(gatewayPort, '127.0.0.1', resolve); });
const friend = (input, auth) => call(friends.origin, '/api/friends', input, auth);
async function enroll(email, name) {
  const auth = { bearer: token() };
  const { challengeId } = await friend({ action: 'auth-start', email }, auth);
  return friend({ action: 'auth-verify', challengeId, code: codes.get(email), name }, auth);
}
const phone = await enroll(emails.phone, 'Mobile Tester');
const peer = await enroll(emails.peer, 'Desktop Tester');
const cardOwner = await enroll(emails.owner, 'Agent Owner');
const peerAuth = { bearer: peer.sessionToken };
let groupAgentId = randomUUID();
let acceptedGroupId;
let matrixTextFileEventId;
let matrixNativeReplyOriginalId;
let directReplyTarget;
let receivedCards;
let visitorAccess;
let phoneSharedGroupId;
let phoneGroupGrantId;
let draftBrowserAuth;
const invitation = (await friend({ action: 'invite', clientId: randomUUID(), actorCode: peer.profile.code }, peerAuth)).link.url;
timeOffset += 60_000;

const liveActivity = liveActivityEnabled ? {
  blockerPrompt: 'Hold the source execution lane for the Live Activity test.',
  targetPrompt: 'Track this exact owner Agent run.',
  legacyPrompt: 'This older source still delivers its conversation.',
  result: 'The tracked Agent run completed on the source.',
} : null;
const heldRuns = new Map(liveActivity ? [liveActivity.blockerPrompt, liveActivity.targetPrompt]
  .map(prompt => [prompt, Promise.withResolvers()]) : []);
const runReads = new Map();
let legacySource = false;
const legacyInbox = process.env.AGENTROOM_IOS_TEST_LEGACY_INBOX === '1';
const legacyInboxApprovals = [
  { id: 'pdec_' + 'a'.repeat(40), state: 'pending', originalAppOnly: true, choices: [] },
  { id: 'pdec_' + 'b'.repeat(40), state: 'pending', originalAppOnly: false, choices: [{ key: 'allow', label: 'Allow' }] },
  { id: 'legacy_original_only', state: 'pending', originalAppOnly: true, choices: [] },
  { id: 'pdec_' + 'c'.repeat(40), state: 'decided', originalAppOnly: false, choices: [] },
  { id: 'legacy_empty_choices', state: 'pending', choices: [] },
].map((approval, index) => ({ ...approval, title: 'Legacy internal card ' + (index + 1), summary: '', version: 1 }));
let activityThreadId;
let loseNextShareReply = false;
let withheldShareId;
let loseNextRenewalReply = false;
let renewalReplayStatus;
let sourceUnavailable = false;
sourceGateway = createServer((request, response) => {
  const upstreamPort = workspace?.mobileCompanion.address()?.port;
  if (!upstreamPort || sourceUnavailable) return responseJSON(response, {}, 503);
  const threadPath = '/api/mobile/v1/threads/' + activityThreadId;
  const get = request.method === 'GET';
  const runPrefix = threadPath + '/runs/';
  const runId = liveActivity && activityThreadId && get && request.url.startsWith(runPrefix) ? request.url.slice(runPrefix.length) : null;
  const legacyThread = activityThreadId && get && legacySource && request.url === threadPath;
  const legacyRun = legacySource && runId;
  const legacyState = legacyInbox && get && request.url === '/api/mobile/v1/state';
  const post = request.method === 'POST';
  const share = post && /^\/api\/mobile\/v1\/agents\/[^/]+\/share$/.test(request.url);
  const renew = post && /^\/api\/mobile\/v1\/agents\/[^/]+\/shares\/[^/]+\/renew$/.test(request.url);
  const upstream = forwardHTTP({ hostname: '127.0.0.1', port: upstreamPort, path: request.url,
    method: request.method, headers: request.headers }, async reply => {
    try {
      if (share && loseNextShareReply && reply.statusCode === 200) {
        loseNextShareReply = false;
        ({ cardId: withheldShareId } = JSON.parse(Buffer.concat(await Array.fromAsync(reply))));
        return responseJSON(response, { error: { code: 'lost_reply', message: 'Share receipt unavailable' } }, 502);
      }
      if (renew && loseNextRenewalReply && reply.statusCode === 200) {
        loseNextRenewalReply = false;
        await Array.fromAsync(reply);
        return responseJSON(response, { error: { code: 'lost_reply', message: 'Link extension receipt unavailable' } }, 502);
      }
      if (renew) renewalReplayStatus = reply.statusCode;
      if (reply.statusCode !== 200 || (!runId && !legacyThread && !legacyState)) {
        response.writeHead(reply.statusCode, reply.headers);
        reply.on('error', error => response.destroy(error));
        reply.pipe(response);
        return;
      }
      const result = JSON.parse(Buffer.concat(await Array.fromAsync(reply)));
      if (legacyRun) return responseJSON(response, { error: { code: 'mobile_not_found', message: 'Unavailable' } }, 404);
      if (legacyThread) delete result.thread.trackedRuns;
      if (legacyState) {
        delete result.approvalConsentDigests;
        delete result.approvalConsentLegacyReplacement;
        result.approvals.unshift(...legacyInboxApprovals.map(approval => ({ ...approval, threadId: activityThreadId })));
      }
      responseJSON(response, result);
      if (result.runId === runId && ['queued', 'running'].includes(result.phase)) exactRead(runId, result.phase).resolve();
    } catch (error) {
      response.destroy(error);
    }
  });
  response.once('close', () => upstream.destroy());
  upstream.on('error', error => response.destroy(error));
  request.pipe(upstream);
});
await new Promise((resolve, reject) => {
  sourceGateway.once('error', reject);
  sourceGateway.listen(0, '127.0.0.1', resolve);
});
const pairingCode = token();
let pendingPairingPrompt;
const sourceOrigin = 'http://127.0.0.1:' + sourceGateway.address().port;
const execute = async ({ signal } = {}) => {
  if (heldRuns.size && workspace?.worker.current) {
    const { threadId, runId } = workspace.worker.current;
    const currentThread = workspace.store.get('thread', threadId);
    const messageId = currentThread?.runs.find(run => run.id === runId)?.messageId;
    const prompt = currentThread?.messages.find(message => message.id === messageId)?.text;
    const hold = heldRuns.get(prompt);
    if (hold) {
      await hold.promise;
      signal?.throwIfAborted();
      if (prompt === liveActivity.targetPrompt) return { markdown: liveActivity.result };
    }
  }
  return { markdown: 'Confirmed on the source Agent.' };
};
function findFixtureRun(prompt) {
  const current = workspace.store.get('thread', activityThreadId);
  const messageId = current.messages.findLast(message => message.role === 'user' && message.text === prompt)?.id;
  return messageId ? current.runs.find(run => run.messageId === messageId) : undefined;
}
function exactRead(runId, phase) {
  const key = runId + '/' + phase;
  if (!runReads.has(key)) runReads.set(key, Promise.withResolvers());
  return runReads.get(key);
}
async function waitForExactRead(runId, phase) {
  let timeout;
  try {
    await Promise.race([exactRead(runId, phase).promise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Expected the phone to read the exact run')), 16_000);
    })]);
  } finally {
    clearTimeout(timeout);
  }
}
async function openWorkspace(folder, mobileCompanion) {
  const server = await createPersonalServer({
    dataDir: join(directory, folder), port: 0, friendsOrigin: friends.origin, assistantManager: false,
    mobileCompanion, onMobilePairingPrompt: mobileCompanion ? prompt => { pendingPairingPrompt = prompt; } : undefined,
    ...(!model && {
      discoverLocalAgents: async () => ({ agents: [{ id: 'pi', name: 'Pi', installed: true,
        auth: { status: 'configured' }, execution: { supported: true } }] }),
      executeLocalAgent: execute,
      agentCardBinding: async () => ({ backend: 'pi', execution: { agentId: 'pi', provider: 'fixture', model: 'fixture' }, fingerprint: 'fixture' }),
      agentCardExecutor: { execute, close: async () => {} },
    }),
  });
  try { await server.listen(); }
  catch (error) { await server.close(); throw error; }
  return server;
}
const workspaceAction = (server, path, input) => call('http://127.0.0.1:' + server.address().port, '/api' + path, input);
async function signInWorkspace(server, email, account, name) {
  const { challengeId } = await workspaceAction(server, '/friends', { action: 'auth-start', email });
  const { profile } = await workspaceAction(server, '/friends', { action: 'auth-verify', challengeId, code: codes.get(email) });
  if (profile?.code !== account.profile.code) throw new Error('Unexpected acceptance workspace owner');
  const { contacts: [contact] } = await workspaceAction(server, '/contacts/local', { agentIds: [engine], clientId: randomUUID() });
  if (!model) return;
  const updated = await workspaceAction(server, '/contacts/' + contact.id, { version: contact.version, name, clientId: randomUUID(),
    configuration: { modelMode: 'fixed', provider: 'openai', model, thinking: 'low' } });
  if (updated.id !== agentId || updated.availability !== 'ready' || updated.execution?.model !== model) {
    throw new Error('Requested Codex model is unavailable in the acceptance workspace');
  }
}

try {
  workspace = await openWorkspace('source', {
    port: 0, publicOrigin: sourceOrigin, ownerCode: phone.profile.code, pairingCodeHash: digest(pairingCode),
    sourceName: 'Fixture Mac', agentIds: [agentId], allowApprovals: true, allowSharing: true,
    allowWebChats: accountWorkspaceEnabled,
  });
  await signInWorkspace(workspace, emails.phone, phone, 'Mac Codex');
  if (model) {
    peerWorkspace = await openWorkspace('peer');
    await signInWorkspace(peerWorkspace, emails.peer, peer, 'Desktop Group Agent');
    cardWorkspace = await openWorkspace('card-owner');
    await signInWorkspace(cardWorkspace, emails.owner, cardOwner, 'Research Agent');
  }
} catch (error) {
  if (sourceGateway) await new Promise(resolve => sourceGateway.close(resolve));
  await Promise.allSettled([workspace?.close(), peerWorkspace?.close(), cardWorkspace?.close()]);
  await new Promise(resolve => gateway.close(resolve));
  await friends.close();
  throw error;
}
const desktop = (path, input) => workspaceAction(workspace, path, input);
const thread = await desktop('/chats', { kind: 'direct', memberIds: [agentId], clientId: randomUUID() });
activityThreadId = thread.id;
timeOffset += 60_000;
codes.delete(emails.phone);

if (process.env.AGENTROOM_MATRIX_TEST_PYTHON) {
  const { openMatrixFixture } = await import('./agentroom-ios-matrix-fixture.mjs');
  matrix = await openMatrixFixture(directory, process.env.AGENTROOM_MATRIX_TEST_PYTHON, freePort, {
    prepareBackup: process.env.AGENTROOM_MATRIX_TEST_BACKUP === '1',
    federated: process.env.AGENTROOM_MATRIX_TEST_FEDERATION === '1',
  });
}

const pathSecret = token();
const matchesReply = (text, turn) => typeof text === 'string' && text.trim() === turn.reply;
async function receivedConversation(status = 'accepted') {
  const auth = { bearer: phone.sessionToken };
  const { invitations } = await friend({ action: 'card-received', actorCode: phone.profile.code }, auth);
  const accepted = invitations.find(item => item.id === receivedCards.accepted.id);
  const declined = invitations.find(item => item.id === receivedCards.declined.id);
  if (accepted?.status !== status || declined?.status !== 'declined') throw new Error('Unexpected received invitation state');
  const view = await friend({ action: 'card-view', token: receivedCards.accepted.token, conversationId: accepted.conversationId }, auth);
  return { ...view, revocableConversationId: invitations.find(item => item.id === receivedCards.revocable.id)?.conversationId };
}
async function createPhoneGroup(title) {
  const phoneAuth = { bearer: phone.sessionToken };
  for (const person of [peer, cardOwner]) {
    const lookup = await friend({ action: 'lookup', code: person.profile.code }, phoneAuth);
    if (lookup.relationship?.state !== 'accepted') {
      const { relationship } = await friend({ action: 'request', code: person.profile.code, version: 0 }, phoneAuth);
      await friend({ action: 'respond', code: phone.profile.code, version: relationship.version, decision: 'accept' },
        { bearer: person.sessionToken });
    }
  }
  const { room } = await friend({ action: 'group-create', title,
    people: [peer.profile.code, cardOwner.profile.code], clientId: randomUUID() }, phoneAuth);
  await friend({ action: 'group-answer', groupId: room.id, decision: 'join' }, peerAuth);
  return room.id;
}

let friendLinkOpened = false;
control = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (request.method !== 'GET' || !url.pathname.startsWith('/' + pathSecret + '/')) return responseJSON(response, {}, 404);
  const command = url.pathname.slice(pathSecret.length + 2);
  try {
    if (command === 'contract') {
      return responseJSON(response, { run, email: emails.phone, peerCode: peer.profile.code, invitation,
        messageReplies: phone.messageReplies === true,
        friendsOrigin: friends.origin, sourceOrigin, pairingCode, agentThreadID: thread.id, alternateEmail: emails.alternate,
        agentName: workspace.store.get('contact', agentId)?.name?.slice(0, 64),
        ...(inference && { inference }),
        ...(liveActivity && { liveActivity }),
        ...(groupTimelineEnabled && { groupTimeline: true }),
        ...(draftSyncEnabled && { draftSync: true }),
        ...(accountWorkspaceEnabled && { accountWorkspace: true }),
        ...(legacyInbox && { legacyInbox: true }), ...(matrix && { matrix: matrix.contract }) });
    }
    if (command === 'code') {
      const code = codes.get(emails.phone);
      return responseJSON(response, { code: code ?? null });
    }
    if (command === 'pairing-prompt') {
      if (!pendingPairingPrompt || pendingPairingPrompt.expiresAt <= Date.now()) return responseJSON(response, {}, 404);
      return responseJSON(response, { code: pendingPairingPrompt.code });
    }
    if (command === 'disconnect-source' || command === 'reconnect-source') {
      sourceUnavailable = command === 'disconnect-source';
      return responseJSON(response, { ok: true });
    }
    if (command === 'hold-account-state' && !accountStateGate) {
      advertiseSignInProviders = true;
      accountStateGate = {
        authenticated: url.searchParams.get('authenticated') === '1',
        arrived: Promise.withResolvers(),
        release: Promise.withResolvers(),
        timeout: setTimeout(releaseAccountState, 30_000),
      };
      return responseJSON(response, { ok: true });
    }
    if (command === 'account-state-arrived' && accountStateGate) {
      return responseJSON(response, { ok: await accountStateGate.arrived.promise });
    }
    if (command === 'release-account-state') {
      releaseAccountState();
      return responseJSON(response, { ok: true });
    }
    if (command === 'expire-account-sessions') {
      timeOffset += 31 * 24 * 60 * 60_000;
      return responseJSON(response, { ok: true });
    }
    if (command === 'alternate-code') return responseJSON(response, { code: codes.get(emails.alternate) ?? null });
    if (command === 'follow-directory-contact') {
      const contact = await enroll('directory-following@example.test', 'Casey Brooks');
      await friend({ action: 'follow', actorCode: phone.profile.code, code: contact.profile.code, following: true },
        { bearer: phone.sessionToken });
      return responseJSON(response, { code: contact.profile.code });
    }
    if (command === 'prepare-directories') {
      const auth = { bearer: phone.sessionToken };
      const names = ['Avery Chen', 'Jordan Lee', 'Morgan Park', 'Remy Kim', 'Sam Rivera', 'Taylor Zhao'];
      const contacts = [];
      for (const [index, name] of names.entries()) {
        const contact = await enroll(`directory-${index}@example.test`, name);
        const code = contact.profile.code;
        const { relationship } = await friend({ action: 'request', code, version: 0 }, auth);
        const result = await friend({ action: 'respond', code: phone.profile.code, version: relationship.version,
          decision: 'accept' }, { bearer: contact.sessionToken });
        if (result.relationship?.state !== 'accepted') throw new Error('Could not seed directory contact');
        const favorite = index === 0 || index === 1;
        const hidden = index === 1;
        if (favorite) {
          await friend({ action: 'contact-preferences-set', actorCode: phone.profile.code, code, version: 0, labels: ['Design team'],
            labelsSet: true, favorite, hidden, alias: '', note: '' }, auth);
        }
        if (index === 2 && url.searchParams.get('preview') === '1') {
          await friend({ action: 'send', code: phone.profile.code, text: 'This earlier message should not be in the preview.',
            clientId: randomUUID() }, { bearer: contact.sessionToken });
          await friend({ action: 'send', code: phone.profile.code,
            text: 'Latest message\nwith a second line and enough text to truncate at the trailing edge of the chat list without covering its timestamp.',
            clientId: randomUUID() }, { bearer: contact.sessionToken });
        }
        contacts.push(code);
      }
      return responseJSON(response, { favorite: contacts[0], hidden: contacts[1], other: contacts[2] });
    }
    if (command === 'publish-received') {
      if (!receivedCards) {
        const share = async (name, recipient, localAgentId = randomUUID(), requireApproval = false) => {
          const request = { action: 'card-create', clientId: randomUUID(), localAgentId, name,
            description: 'Shared by the fixture owner.', audience: 'email', recipient, requireApproval,
            ...(name === 'Research Agent' && { onboarding: { welcome: 'Welcome to research.', starters: ['Outline these sources.'] } }) };
          return (inference && localAgentId === agentId
            ? await workspaceAction(cardWorkspace, '/friends', request)
            : await friend(request, { bearer: cardOwner.sessionToken })).card;
        };
        const researchId = inference ? agentId : randomUUID();
        receivedCards = {
          accepted: await share('Research Agent', emails.phone, researchId, Boolean(inference)),
          repeated: await share('Research Agent trial access', emails.phone, researchId),
          declined: await share('Planner Agent', emails.phone),
          revocable: await share('Audit Agent', emails.phone),
          alternate: await share('Alternate Agent', emails.alternate),
        };
      }
      return responseJSON(response, { ownerCode: cardOwner.profile.code, accepted: receivedCards.accepted.id, repeated: receivedCards.repeated.id,
        declined: receivedCards.declined.id, revocable: receivedCards.revocable.id, alternate: receivedCards.alternate.id });
    }
    if (command === 'check-received' && receivedCards) {
      const { conversation, messages, revocableConversationId } = await receivedConversation();
      return responseJSON(response, { conversationId: conversation.id, revocableConversationId,
        hasMessage: messages.some(message => message.role === 'visitor' && message.text === sharedPrompt) });
    }
    if (command === 'approve-shared-request' && inference && receivedCards) {
      const { conversation } = await receivedConversation('awaiting_approval');
      const { requests } = await workspaceAction(cardWorkspace, '/friends', { action: 'card-inbox' });
      const request = requests.find(item => item.id === conversation.id && item.status === 'pending' && item.text === sharedPrompt);
      const db = new DatabaseSync(join(directory, 'friends', 'friends.sqlite'), { readOnly: true });
      try {
        const work = db.prepare('SELECT 1 FROM agent_card_jobs WHERE conversation_id = ?').get(conversation.id);
        if (!request || work) return responseJSON(response, { ok: false });
      } finally {
        db.close();
      }
      await workspaceAction(cardWorkspace, '/friends', {
        action: 'card-decide', conversationId: conversation.id, requestId: request.requestId, decision: '7d',
      });
      return responseJSON(response, { ok: true });
    }
    if (command === 'check-shared-reply' && inference && receivedCards) {
      const { messages } = await receivedConversation();
      const replies = messages.filter(message => message.role === 'agent' && matchesReply(message.text, inference.shared));
      return responseJSON(response, { ok: replies.length === 1 });
    }
    if (command === 'reply-while-verifying' && !inference && receivedCards && !sharedValidationGate) {
      const auth = { bearer: cardOwner.sessionToken };
      const { jobs } = await friend({ action: 'card-work' }, auth);
      const job = jobs.find(item => item.cardId === receivedCards.accepted.id);
      if (!job) return responseJSON(response, {}, 409);
      const claim = { jobId: job.id, claim: token() };
      await friend({ action: 'card-claim', ...claim }, auth);
      const arrived = Promise.withResolvers();
      sharedValidationGate = { arrived, release: Promise.withResolvers(), timeout: setTimeout(releaseSharedValidation, 20_000) };
      try {
        await friend({ action: 'card-finish', ...claim, text: 'Reply from the shared Agent.' }, auth);
        return responseJSON(response, { ok: await arrived.promise });
      } catch (error) {
        releaseSharedValidation();
        throw error;
      }
    }
    if (command === 'release-shared-validation') {
      releaseSharedValidation();
      return responseJSON(response, { ok: true });
    }
    if (command === 'revoke-received' && receivedCards) {
      const { revoked } = await friend({ action: 'card-revoke', cardId: receivedCards.revocable.id }, { bearer: cardOwner.sessionToken });
      return responseJSON(response, { ok: revoked });
    }
    if (command === 'check-login') {
      const db = new DatabaseSync(join(directory, 'friends', 'friends.sqlite'), { readOnly: true });
      try {
        const { count } = db.prepare('SELECT count(*) AS count FROM friend_login_sessions WHERE code = ?').get(phone.profile.code);
        return responseJSON(response, { ok: count === 3 });
      } finally { db.close(); }
    }
    if (command === 'request-friend-on-iphone') {
      const { relationship } = await friend({ action: 'request', code: phone.profile.code, version: 0 }, peerAuth);
      return responseJSON(response, { ok: relationship.state === 'pending' });
    }
    if (command === 'iphone-friend-accepted') {
      const { relationship } = await friend({ action: 'lookup', code: phone.profile.code }, peerAuth);
      return responseJSON(response, { ok: relationship?.state === 'accepted' });
    }
    if (command === 'prepare-im' || command === 'prepare-im-older-quote') {
      timeOffset += 60_001; // Each isolated app signs in with the same test email.
      const phoneAuth = { bearer: phone.sessionToken };
      const lookup = await friend({ action: 'lookup', code: phone.profile.code }, peerAuth);
      if (lookup.relationship?.state !== 'accepted') {
        const { relationship } = await friend({ action: 'request', code: phone.profile.code, version: 0 }, peerAuth);
        await friend({ action: 'respond', code: peer.profile.code, version: relationship.version, decision: 'accept' },
          phoneAuth);
      }
      const scope = { key: 'direct/' + peer.profile.code, actorCode: phone.profile.code };
      const { draft } = await friend({ action: 'conversation-draft', ...scope }, phoneAuth);
      if (draft.text) {
        await friend({ action: 'conversation-draft-set', ...scope, version: draft.version, text: '' }, phoneAuth);
      }
      if (command === 'prepare-im-older-quote') {
        const send = (sender, recipient, auth, text, replyTo) => friend({
          action: 'send', actorCode: sender.profile.code, code: recipient.profile.code,
          text, replyTo, clientId: randomUUID(),
        }, auth);
        const { message: original } = await send(peer, phone, peerAuth, 'An original outside the latest Friends history page.');
        for (let index = 1; index < 100; index++) {
          if (index % 2 === 0) await send(peer, phone, peerAuth, 'History filler ' + index);
          else await send(phone, peer, phoneAuth, 'History filler ' + index);
        }
        await send(peer, phone, peerAuth, 'A recent reply to the earlier original.', original.id);
      }
      return responseJSON(response, { ok: true });
    }
    if (command === 'prepare-conversation-unread') {
      const groupId = await createPhoneGroup('Unread acceptance group');
      return responseJSON(response, { groupId });
    }
    if (command === 'mark-conversation-unread-while-open' || command === 'wait-conversation-unread') {
      const actorCode = phone.profile.code, auth = { bearer: phone.sessionToken };
      const directKey = 'direct/' + peer.profile.code;
      const accountState = async () => (await fetch(friends.origin + '/api/friends', {
        headers: { Authorization: 'Bearer ' + phone.sessionToken },
      })).json();
      if (command === 'mark-conversation-unread-while-open') {
        const state = await accountState();
        const version = state.conversationReads?.find(read => read.key === directKey)?.version ?? 0;
        await friend({ action: 'conversation-read', operation: 'mark-unread', actorCode, key: directKey, version }, auth);
        const { message } = await friend({ action: 'send', code: actorCode, text: 'A new reply while iPhone was open.',
          clientId: randomUUID() }, peerAuth);
        return responseJSON(response, { messageId: message.id });
      }
      const key = url.searchParams.get('key');
      const expected = url.searchParams.get('manual') === 'true';
      const messageId = url.searchParams.get('messageId');
      for (let index = 0; index < 8; index++) {
        const state = await accountState();
        const manualUnread = state.conversationReads?.find(read => read.key === key)?.manualUnread === true;
        const read = messageId && key === directKey ? await friend({ action: 'read-position', code: peer.profile.code, actorCode }, auth) : null;
        if (manualUnread === expected && (!messageId || read?.messageId === messageId)) return responseJSON(response, { ok: true });
        await friend({ action: 'watch', revision: state.revision }, auth);
      }
      return responseJSON(response, { ok: false }, 409);
    }
    if (['hold-im', 'release-im'].includes(command)) {
      const action = url.searchParams.get('action');
      if (!['send', 'messages', 'mobile-inbox'].includes(action)) return responseJSON(response, {}, 400);
      if (command === 'hold-im' && !imGates.has(action)) {
        imGates.set(action, { arrived: false, afterCommit: url.searchParams.get('phase') === 'response',
          release: Promise.withResolvers(), timer: setTimeout(() => releaseIM(action), 30_000) });
      } else if (command === 'release-im') {
        const arrived = imGates.get(action)?.arrived === true;
        releaseIM(action);
        return responseJSON(response, { ok: arrived });
      }
      return responseJSON(response, { ok: true });
    }
    if (command === 'accept-friend') {
      const lookup = await friend({ action: 'lookup', code: phone.profile.code }, peerAuth);
      if (lookup.relationship?.state === 'pending') {
        await friend({ action: 'respond', code: phone.profile.code, version: lookup.relationship.version, decision: 'accept' }, peerAuth);
      }
      const { message } = await friend({ action: 'send', code: phone.profile.code, text: 'Hello from the desktop account.', clientId: randomUUID() }, peerAuth);
      directReplyTarget = message.id;
      return responseJSON(response, { ok: true });
    }
    if (command === 'read-friend') {
      const { messages } = await friend({ action: 'messages', code: phone.profile.code }, peerAuth);
      return responseJSON(response, { ok: messages.some(message => message.text === 'Hello from the iPhone account.') });
    }
    if (command === 'count-im') {
      const { messages } = await friend({ action: 'messages', code: phone.profile.code }, peerAuth);
      return responseJSON(response, { ok: messages.filter(message => message.from === phone.profile.code &&
        message.text === url.searchParams.get('text')).length === 1 });
    }
    if (command === 'read-friend-reply') {
      const { messages } = await friend({ action: 'messages', code: phone.profile.code }, peerAuth);
      return responseJSON(response, { ok: Boolean(directReplyTarget) && messages.some(message =>
        message.from === phone.profile.code && message.replyTo === directReplyTarget && message.text === 'Reply from the iPhone.') });
    }
    if (command === 'live-friend-message') {
      if (!(await waitForFriendWatch())) return responseJSON(response, { ok: false }, 409);
      await friend({ action: 'send', code: phone.profile.code, text: 'Desktop followed up while the chat was open.',
        clientId: randomUUID() }, peerAuth);
      return responseJSON(response, { ok: true });
    }
    if (command === 'send-friend-link') {
      friendLinkOpened = false;
      const target = `http://127.0.0.1:${control.address().port}/${pathSecret}/opened-friend-link`;
      const { message } = await friend({ action: 'send', code: phone.profile.code, clientId: randomUUID(),
        content: { version: 1, parts: [{ type: 'text', text: target }] } }, peerAuth);
      return responseJSON(response, { id: message.id });
    }
    if (command === 'send-friend-file') {
      const id = randomUUID(), bytes = Buffer.from('The original file arrived from the desktop account.');
      const actorCode = peer.profile.code, code = phone.profile.code, name = 'Friend Original.txt';
      const { offset } = await friend({ action: 'media-start', actorCode, code, id, name, mime: 'text/plain',
        bytes: bytes.length, sha256: digest(bytes) }, peerAuth);
      if (offset !== 0) return responseJSON(response, {}, 409);
      await friend({ action: 'media-append', actorCode, id, offset, base64: bytes.toString('base64') }, peerAuth);
      await friend({ action: 'send', actorCode, code, clientId: randomUUID(), receiptVersion: 1,
        content: { version: 1, parts: [{ type: 'media', id }] } }, peerAuth);
      return responseJSON(response, { id, name });
    }
    if (command === 'opened-friend-link') {
      friendLinkOpened = true;
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('Friend link opened');
      return;
    }
    if (command === 'check-opened-friend-link') {
      for (let index = 0; index < 20 && !friendLinkOpened; index++) await delay(250);
      return responseJSON(response, { ok: friendLinkOpened });
    }
    if (command === 'prepare-group-outsider' && inference) {
      const auth = { bearer: cardOwner.sessionToken };
      const { relationship } = await friend({ action: 'request', code: phone.profile.code, version: 0 }, auth);
      const accepted = await friend({ action: 'respond', code: cardOwner.profile.code, version: relationship.version,
        decision: 'accept' }, { bearer: phone.sessionToken });
      return responseJSON(response, { ok: accepted.relationship?.state === 'accepted' });
    }
    if (command === 'accept-group') {
      const state = await fetch(friends.origin + '/api/friends', { headers: { Authorization: 'Bearer ' + peer.sessionToken } }).then(res => res.json());
      const room = state.rooms.find(room => room.title === 'iPhone acceptance group' && room.owner === phone.profile.code);
      if (!room) return responseJSON(response, {}, 404);
      if (room.membership === 'invited') await friend({ action: 'group-answer', groupId: room.id, decision: 'join' }, peerAuth);
      if (inference) {
        ({ agentId: groupAgentId } = await workspaceAction(peerWorkspace, '/friends/group-codex', {
          action: 'add', groupId: room.id, contactId: agentId, recipients: [phone.profile.code],
        }));
      } else {
        await friend({ action: 'group-agent-add', groupId: room.id, agentId: groupAgentId, name: 'Desktop Group Agent' }, peerAuth);
      }
      await friend({ action: 'group-send', groupId: room.id, text: 'Desktop joined the group.', clientId: randomUUID() }, peerAuth);
      acceptedGroupId = room.id;
      return responseJSON(response, { ok: true, id: room.id, agentId: groupAgentId });
    }
    if (command === 'read-group') {
      if (!acceptedGroupId) return responseJSON(response, {}, 404);
      const detail = await friend({ action: 'group-view', groupId: acceptedGroupId }, peerAuth);
      const message = detail.messages.find(item => item.from === phone.profile.code && item.text === 'iPhone joined the conversation.');
      return responseJSON(response, { ok: Boolean(message && !message.targetAgentId && !message.jobState) });
    }
    if (command === 'check-group-agent' && inference && acceptedGroupId) {
      const { messages, agents } = await friend({ action: 'group-view', groupId: acceptedGroupId }, { bearer: phone.sessionToken });
      const scope = agents.some(agent => agent.id === groupAgentId && agent.owner === peer.profile.code &&
        agent.access === 'source' && agent.canCall === true);
      const trigger = messages.find(message => message.from === phone.profile.code && message.targetAgentId === groupAgentId &&
        message.text === inference.group.prompt && message.jobState === 'finished');
      const replies = messages.filter(message => message.from === peer.profile.code && message.agentId === groupAgentId &&
        matchesReply(message.text, inference.group));
      return responseJSON(response, { ok: scope && Boolean(trigger) && replies.length === 1 });
    }
    if (command === 'prepare-phone-group-sharing') {
      if (!phoneSharedGroupId) phoneSharedGroupId = await createPhoneGroup('Group shared from iPhone');
      return responseJSON(response, { ok: true, id: phoneSharedGroupId });
    }
    if (groupTimelineEnabled && ['prepare-group-avatar', 'update-group-avatar'].includes(command)) {
      if (!avatarGroupId) {
        avatarGroupId = await createPhoneGroup('Friends avatar acceptance');
        avatarGroupAgentId = randomUUID();
        await friend({ action: 'group-agent-add', groupId: avatarGroupId, agentId: avatarGroupAgentId,
          name: 'Desktop Portrait Agent', access: 'source', recipients: [phone.profile.code] }, peerAuth);
      }
      const color = command === 'prepare-group-avatar' ? 'violet' : 'orange';
      await friend({ action: 'group-agent-appearance', groupId: avatarGroupId, agentId: avatarGroupAgentId,
        appearance: { color, icon: 'auto', avatar: { version: 1, style: 'bottts', seed: 'fixture-' + color,
          palette: color, eyes: 'happy', mouth: 'smile01', top: 'antenna', motion: false } } }, peerAuth);
      return responseJSON(response, { ok: true, id: avatarGroupId, agentId: avatarGroupAgentId });
    }
    if (groupTimelineEnabled && command === 'wait-native-group-portrait') {
      const count = Number(url.searchParams.get('count'));
      const deadline = Date.now() + 14_000;
      while (deliveredGroupPortraits.size < count && !response.destroyed && Date.now() < deadline) await delay(100);
      if (!response.destroyed) return responseJSON(response, { ok: deliveredGroupPortraits.size >= count });
      return;
    }
    if (command === 'send-group-timeline-messages' && groupTimelineEnabled) {
      const groupId = await createPhoneGroup('Island weekend');
      const outsider = { bearer: cardOwner.sessionToken };
      const phoneAuth = { bearer: phone.sessionToken };
      await friend({ action: 'group-answer', groupId, decision: 'join' }, outsider);
      // Begin near the start of the next minute without moving the fixture clock backwards.
      timeOffset += 65_000 - now() % 60_000;
      await friend({ action: 'group-send', groupId, text: 'Bridge ready.', clientId: randomUUID() }, peerAuth);
      await friend({ action: 'group-send', groupId, text: 'Crew is aboard.', clientId: randomUUID() }, peerAuth);
      timeOffset += 60_000;
      await friend({ action: 'group-send', groupId, text: 'Leaving the dock.', clientId: randomUUID() }, peerAuth);
      timeOffset += 20 * 60_000;
      await friend({ action: 'group-send', groupId, text: 'See you at the island.', clientId: randomUUID() }, outsider);
      const { messages } = await friend({ action: 'group-view', groupId }, phoneAuth);
      const [first, second, nextMinute, otherMember] = messages;
      const minute = message => Math.floor(Date.parse(message.createdAt) / 60_000);
      const ok = messages.length === 4 && first.from === peer.profile.code && second.from === first.from &&
        nextMinute.from === first.from && minute(first) === minute(second) && minute(nextMinute) === minute(first) + 1 &&
        minute(otherMember) === minute(nextMinute) + 20 && otherMember.from === cardOwner.profile.code;
      return responseJSON(response, { ok, id: groupId, messageIDs: messages.map(message => message.id) });
    }
    if (command === 'call-phone-shared-group' && inference && phoneSharedGroupId) {
      const detail = await friend({ action: 'group-view', groupId: phoneSharedGroupId }, peerAuth);
      const agent = detail.agents.find(item => item.owner === phone.profile.code && item.access === 'source' && item.canCall === true);
      if (!agent) return responseJSON(response, { ok: false }, 409);
      phoneGroupGrantId = agent.id;
      await friend({ action: 'group-send', groupId: phoneSharedGroupId, targetAgentId: agent.id,
        clientId: randomUUID(), text: inference.group.prompt }, peerAuth);
      const deadline = Date.now() + 120_000;
      while (!response.destroyed && Date.now() < deadline) {
        const current = await friend({ action: 'group-view', groupId: phoneSharedGroupId }, peerAuth);
        const matching = current.messages.filter(message => message.agentId === agent.id && message.from === phone.profile.code &&
          matchesReply(message.text, inference.group));
        if (matching.length) return responseJSON(response, { ok: matching.length === 1, agentId: agent.id });
        await delay(750);
      }
      if (!response.destroyed) return responseJSON(response, { ok: false }, 409);
      return;
    }
    if (command === 'check-phone-group-audience' && phoneSharedGroupId && phoneGroupGrantId) {
      const outsider = { bearer: cardOwner.sessionToken };
      const waiting = 'Pause this new job when another group member joins.';
      await friend({ action: 'group-send', groupId: phoneSharedGroupId, targetAgentId: phoneGroupGrantId,
        clientId: randomUUID(), text: waiting }, peerAuth);
      await friend({ action: 'group-answer', groupId: phoneSharedGroupId, decision: 'join' }, outsider);
      const [newDetail, oldDetail] = await Promise.all([outsider, peerAuth].map(auth =>
        friend({ action: 'group-view', groupId: phoneSharedGroupId }, auth)));
      const privateForOutsider = !newDetail.agents.some(agent => agent.id === phoneGroupGrantId) &&
        !newDetail.messages.some(message => message.agentId === phoneGroupGrantId);
      const paused = oldDetail.agents.some(agent => agent.id === phoneGroupGrantId && agent.canCall === false);
      const halted = oldDetail.messages.some(message => message.text === waiting && message.jobState === 'failed');
      return responseJSON(response, { ok: privateForOutsider && paused && halted });
    }
    if (command === 'check-phone-group-revoked' && phoneSharedGroupId && phoneGroupGrantId) {
      const detail = await friend({ action: 'group-view', groupId: phoneSharedGroupId }, peerAuth);
      return responseJSON(response, { ok: !detail.agents.some(agent => agent.id === phoneGroupGrantId) });
    }
    if (command === 'check-group-audience-change' && inference && acceptedGroupId) {
      const outsider = { bearer: cardOwner.sessionToken };
      const member = { bearer: phone.sessionToken };
      await friend({ action: 'group-answer', groupId: acceptedGroupId, decision: 'join' }, outsider);
      const [newDetail, memberDetail] = await Promise.all([outsider, member].map(auth =>
        friend({ action: 'group-view', groupId: acceptedGroupId }, auth)));
      const outsiderPrivate = !newDetail.agents.some(agent => agent.id === groupAgentId) &&
        !newDetail.messages.some(message => message.agentId === groupAgentId);
      const memberSuspended = memberDetail.agents.some(agent => agent.id === groupAgentId && agent.canCall === false);
      async function deniesCall(auth) {
        try {
          await friend({ action: 'group-send', groupId: acceptedGroupId, targetAgentId: groupAgentId,
            clientId: randomUUID(), text: 'This Agent should be unavailable for the changed audience.' }, auth);
          return false;
        } catch (error) {
          if (error.code !== 'group_access_denied') throw error;
          return true;
        }
      }
      const denied = await Promise.all([outsider, member].map(deniesCall));
      return responseJSON(response, { ok: outsiderPrivate && memberSuspended && denied.every(Boolean) });
    }
    if (command === 'finish-group-agent' && !inference) {
      if (!acceptedGroupId) return responseJSON(response, {}, 404);
      const { jobs } = await friend({ action: 'group-work' }, peerAuth);
      const job = jobs.find(job => job.groupId === acceptedGroupId && job.agentId === groupAgentId);
      if (!job) return responseJSON(response, {}, 404);
      const claim = token();
      const { context } = await friend({ action: 'group-claim', jobId: job.id, claim }, peerAuth);
      if (context.request !== 'Please reply in this group.') return responseJSON(response, {}, 409);
      const { state } = await friend({ action: 'group-finish', jobId: job.id, claim,
        failed: false, text: 'Confirmed on the Desktop Group Agent.' }, peerAuth);
      return responseJSON(response, { ok: state === 'finished' });
    }
    if (command === 'published-share-guide') {
      const { cards } = await desktop('/friends', { action: 'card-list' });
      const card = cards.find(item => item.audience === 'public');
      if (!card) return responseJSON(response, {}, 404);
      const preview = await friend({ action: 'card-preview', token: card.token }, { originHeader: true });
      return responseJSON(response, { ok: preview.card.onboarding?.welcome === 'Bring your notes.' &&
        preview.card.onboarding?.starters?.[0] === 'Summarize these notes.' });
    }
    if (command === 'visitor-request' || command === 'pairing-visitor-request') {
      if (command === 'pairing-visitor-request') {
        await desktop('/friends', { action: 'card-create', clientId: randomUUID(), localAgentId: agentId,
          audience: 'public', name: 'Pairing test Agent', requireApproval: true });
      }
      const { cards } = await desktop('/friends', { action: 'card-list' });
      const card = cards.find(item => item.audience === 'public');
      if (!card) return responseJSON(response, {}, 404);
      const opened = await friend({ action: 'card-open', token: card.token, nickname: 'Fixture Visitor' }, { originHeader: true });
      await friend({ action: 'card-send', token: card.token, conversationId: opened.conversation.id, clientId: randomUUID(),
        text: visitorPrompt }, { cookie: opened.cookie, originHeader: true });
      visitorAccess = { token: card.token, conversationId: opened.conversation.id, cookie: opened.cookie };
      return responseJSON(response, { ok: true });
    }
    if (command === 'check-visitor-pending' && inference && visitorAccess) {
      const { cookie, ...view } = visitorAccess;
      const { access, busy, messages } = await friend({ action: 'card-view', ...view }, { cookie, originHeader: true });
      const db = new DatabaseSync(join(directory, 'friends', 'friends.sqlite'), { readOnly: true });
      try {
        const { count } = db.prepare('SELECT count(*) AS count FROM agent_card_jobs WHERE conversation_id=?').get(view.conversationId);
        return responseJSON(response, { ok: access === 'pending' && !busy && count === 0 && messages.length === 1 &&
          messages[0].role === 'visitor' && messages[0].text === visitorPrompt });
      } finally { db.close(); }
    }
    if (draftSyncEnabled && ['pause-native-draft-writes', 'resume-native-draft-writes', 'wait-native-draft-write'].includes(command)) {
      if (command === 'wait-native-draft-write') {
        const deadline = Date.now() + 10_000;
        while (!rejectedNativeDraftWrites && !response.destroyed && Date.now() < deadline) await delay(100);
        if (!response.destroyed) return responseJSON(response, { ok: rejectedNativeDraftWrites > 0 });
        return;
      }
      nativeDraftWritesPaused = command === 'pause-native-draft-writes';
      if (nativeDraftWritesPaused) rejectedNativeDraftWrites = 0;
      return responseJSON(response, { ok: true });
    }
    if (draftSyncEnabled && inference && ['seed-browser-draft', 'read-seeded-browser-draft', 'read-browser-draft', 'read-cleared-browser-draft'].includes(command)) {
      const sourceId = workspace.store.get('setting', 'mobile-companion-source')?.sourceId;
      if (!sourceId) return responseJSON(response, { ok: false }, 404);
      if (!draftBrowserAuth) {
        timeOffset += 60_001;
        const { challengeId } = await friend({ action: 'auth-start', email: emails.phone }, { originHeader: true });
        const browser = await friend({ action: 'auth-verify', challengeId, code: codes.get(emails.phone), name: 'Mobile Tester' },
          { originHeader: true });
        if (!browser.cookie || browser.profile.code !== phone.profile.code) throw new Error('Unexpected draft browser account');
        draftBrowserAuth = { originHeader: true, cookie: browser.cookie };
      }
      const key = `workspace/${sourceId}/${thread.id}`, actorCode = phone.profile.code;
      const deadline = Date.now() + 16_000;
      while (!response.destroyed && Date.now() < deadline) {
        try {
          const { draft } = await friend({ action: 'conversation-draft', actorCode, key }, draftBrowserAuth);
          if (command === 'seed-browser-draft' && draft.text === '') {
            const saved = await friend({ action: 'conversation-draft-set', actorCode, key, version: draft.version,
              text: ownedPrompt.slice(0, -1) }, draftBrowserAuth);
            return responseJSON(response, { ok: saved.draft.text === ownedPrompt.slice(0, -1) });
          }
          if (command === 'read-browser-draft' && draft.text === ownedPrompt) return responseJSON(response, { ok: true });
          if (command === 'read-seeded-browser-draft' && draft.text === ownedPrompt.slice(0, -1)) {
            return responseJSON(response, { ok: true });
          }
          if (command === 'read-cleared-browser-draft' && draft.text === '' && draft.version >= 2) {
            return responseJSON(response, { ok: true });
          }
        } catch (error) {
          if (error.code !== 'friend_access_denied') throw error;
        }
        await delay(500);
      }
      if (!response.destroyed) return responseJSON(response, { ok: false }, 409);
      return;
    }
    if (command === 'read-source' || command === 'read-paired-source') {
      const live = workspace.store.get('thread', thread.id);
      const prompts = live?.messages.filter(message => message.role === 'user' && message.text === ownedPrompt) ?? [];
      const ownedRun = model && live?.runs.find(item => item.messageId === prompts[0]?.id &&
        item.status === 'completed' && item.localAgentId === 'codex' && item.executionSnapshot?.model === model);
      const reply = ownedRun && live.messages.some(message => message.role === 'assistant' && message.runId === ownedRun.id &&
        matchesReply(message.text, inference.owned));
      const expectedPairingCount = command === 'read-paired-source' ? 1 : 0;
      const pairingMatches = !accountWorkspaceEnabled ||
        workspace.store.list('mobile_companion_device').length === expectedPairingCount;
      return responseJSON(response, { ok: prompts.length === 1 && (!inference || Boolean(reply)) && pairingMatches });
    }
    if (command === 'source-identity' || command === 'check-source-retired') {
      const sourceId = workspace.store.get('setting', 'mobile-companion-source')?.sourceId;
      if (!sourceId) return responseJSON(response, {}, 404);
      if (command === 'source-identity') return responseJSON(response, { sourceId });
      const { sources } = await friend({ action: 'mobile-source-list' }, { bearer: phone.sessionToken });
      const original = workspace.store.get('thread', thread.id);
      return responseJSON(response, { ok: !sources.some(source => source.id === sourceId) &&
        original?.messages.some(message => message.role === 'user' && message.text === ownedPrompt) === true });
    }
    if (liveActivity && command === 'live-activity-queued') {
      const blocker = findFixtureRun(liveActivity.blockerPrompt);
      const target = findFixtureRun(liveActivity.targetPrompt);
      if (blocker?.status !== 'running' || target?.status !== 'queued') return responseJSON(response, {}, 409);
      return responseJSON(response, { blockerId: blocker.id, runId: target.id });
    }
    if (liveActivity && command === 'live-activity-release-blocker') {
      const target = findFixtureRun(liveActivity.targetPrompt);
      if (target?.status !== 'queued') return responseJSON(response, {}, 409);
      await waitForExactRead(target.id, 'queued');
      heldRuns.get(liveActivity.blockerPrompt).resolve();
      await waitForExactRead(target.id, 'running');
      return responseJSON(response, { ok: true });
    }
    if (liveActivity && command === 'live-activity-legacy-source') {
      if (findFixtureRun(liveActivity.targetPrompt)?.status !== 'running') return responseJSON(response, {}, 409);
      legacySource = true;
      await desktop('/threads/' + thread.id + '/messages', { text: liveActivity.legacyPrompt, clientId: randomUUID() });
      return responseJSON(response, { ok: true });
    }
    if (liveActivity && command === 'live-activity-release-target') {
      heldRuns.get(liveActivity.targetPrompt).resolve();
      return responseJSON(response, { ok: true });
    }
    if (command === 'lose-next-share-reply') {
      loseNextShareReply = true;
      withheldShareId = undefined;
      return responseJSON(response, { ok: true });
    }
    if (command === 'directed-share-expiry') {
      const { cards } = await desktop('/friends', { action: 'card-list' });
      const directed = cards.filter(card => card.audience === 'email');
      const [card] = directed;
      if (directed.length !== 1 || card.id !== withheldShareId || !card.requiresApproval || !card.expiresAt) {
        return responseJSON(response, {}, 404);
      }
      return responseJSON(response, { id: card.id, expiresAt: card.expiresAt });
    }
    if (command === 'lose-next-renewal-reply') {
      loseNextRenewalReply = true;
      renewalReplayStatus = undefined;
      return responseJSON(response, { ok: true });
    }
    if (command === 'check-replayed-renewal') {
      return responseJSON(response, { ok: renewalReplayStatus === 200 });
    }
    if (command === 'check-approval') {
      const { requests } = await desktop('/friends', { action: 'card-inbox' });
      return responseJSON(response, { ok: requests.some(request => request.status === 'allowed' && request.text === visitorPrompt) });
    }
    if (command === 'check-visitor-one-day-approval' && visitorAccess) {
      const { cookie, ...view } = visitorAccess;
      const { access, expiresAt } = await friend({ action: 'card-view', ...view }, { cookie, originHeader: true });
      const oneDay = 24 * 60 * 60 * 1000;
      const elapsed = now() - (expiresAt - oneDay);
      return responseJSON(response, { ok: access === 'allowed' && elapsed >= 0 && elapsed < 120_000 });
    }
    if (command === 'check-visitor-reply' && inference && visitorAccess) {
      const { cookie, ...view } = visitorAccess;
      const deadline = Date.now() + 120_000;
      while (!response.destroyed && Date.now() < deadline) {
        const { messages } = await friend({ action: 'card-view', ...view }, { cookie, originHeader: true });
        if (messages.some(message => message.role === 'agent')) {
          return responseJSON(response, { ok: messages.filter(message => message.role === 'agent' &&
            matchesReply(message.text, inference.visitor)).length === 1 });
        }
        await delay(750);
      }
      if (!response.destroyed) return responseJSON(response, { ok: false });
      return;
    }
    if (command === 'matrix-peer-send' && matrix) return responseJSON(response, { ok: await matrix.send() });
    if (command === 'matrix-peer-prepare-native-reply' && matrix) {
      const targets = await matrix.sendReply('Original for iPhone reply.', 'A reply from the Matrix peer.', 'Fixture quote');
      matrixNativeReplyOriginalId = targets.originalId;
      return responseJSON(response, targets);
    }
    if (command === 'matrix-peer-verify-native-reply' && matrix && matrixNativeReplyOriginalId) {
      return responseJSON(response, { ok: await matrix.verify('Exact iPhone reply.', matrixNativeReplyOriginalId, { nativeReply: true }) });
    }
    if (command === 'matrix-peer-redact-native-reply-original' && matrix && matrixNativeReplyOriginalId) {
      return responseJSON(response, { ok: await matrix.redactOriginal(matrixNativeReplyOriginalId) });
    }
    if (command === 'matrix-peer-send-images' && matrix) return responseJSON(response, await matrix.sendImages());
    if (command === 'matrix-peer-send-unsupported' && matrix) return responseJSON(response, await matrix.sendUnsupportedAttachments());
    if (command === 'matrix-peer-redact-unsupported' && matrix) return responseJSON(response, { ok: await matrix.redactUnsupportedVideo() });
    if (command === 'matrix-peer-redact-image' && matrix) return responseJSON(response, { ok: await matrix.redactImage() });
    if (command === 'matrix-peer-send-text-file' && matrix) {
      const events = await matrix.sendTextFile('federated-notes.md', '# Encrypted notes\n<script>literalFixture()</script>\nEnd of notes', true);
      matrixTextFileEventId = events.eventId;
      return responseJSON(response, events);
    }
    if (command === 'matrix-peer-redact-text-file' && matrix) {
      return responseJSON(response, { ok: Boolean(matrixTextFileEventId && await matrix.redactOriginal(matrixTextFileEventId)) });
    }
    if (command === 'matrix-revoke-preview-device' && matrix) return responseJSON(response, { ok: await matrix.revokePreviewDevice() });
    if (command === 'matrix-peer-verify' && matrix) return responseJSON(response, { ok: await matrix.verify() });
    return responseJSON(response, {}, 404);
  } catch {
    return responseJSON(response, { error: 'Fixture state did not satisfy the requested operation' }, 409);
  }
});
await new Promise((resolve, reject) => { control.once('error', reject); control.listen(0, '127.0.0.1', resolve); });
const fixtureURL = 'http://127.0.0.1:' + control.address().port + '/' + pathSecret;
await writeFile(join(artifact, 'fixture-url'), fixtureURL, { mode: 0o600, flag: 'wx' });
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  releaseSharedValidation();
  releaseAccountState();
  for (const action of imGates.keys()) releaseIM(action);
  for (const hold of heldRuns.values()) hold.resolve();
  try {
    await new Promise(resolve => control.close(resolve));
    if (sourceGateway) await new Promise(resolve => sourceGateway.close(resolve));
    await Promise.all([workspace.close(), peerWorkspace?.close(), cardWorkspace?.close()]);
  } finally {
    try {
      await new Promise(resolve => gateway.close(resolve));
      await friends.close();
    } finally { await matrix?.close(); }
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void close().then(() => process.exit(0), () => process.exit(1)); });
}
