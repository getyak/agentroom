import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openFriendsService } from './friends-service.mjs';
import { createPersonalServer } from './index.mjs';
import { createOwnedWorkspaceWorker } from './owned-workspace-worker.mjs';
import { ChatTools } from './chat-tools.mjs';
import { Messenger } from './messenger.mjs';
import { digest } from './store.mjs';

const token = () => randomBytes(32).toString('base64url');
async function request(url, body, options = {}) {
  const headers = {
    ...(body && { 'Content-Type': 'application/json' }),
    ...(options.token && { Authorization: 'Bearer ' + options.token }),
    ...options.headers,
  };
  const response = await fetch(url, { method: options.method || (body ? 'POST' : 'GET'), headers,
    ...(body && { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
}
async function ok(result) {
  const reply = await result;
  assert.ok(reply.status >= 200 && reply.status < 300, JSON.stringify(reply.body));
  return reply.body;
}

test('iPhone and desktop share a work thread through the opt-in Mac listener with real Friends proof', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-mobile-companion-http-'));
  const codes = new Map();
  let clock = Date.now();
  const sentPush = new EventEmitter(), workspaceEvents = new EventEmitter();
  const pushed = [];
  let pairingPrompt;
  let delayedCardWrite;
  let delayedGroupReply;
  let friends, app;
  t.after(async () => {
    try { await app?.close(); } finally {
      await friends?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  friends = await openFriendsService({ dataDir: join(directory, 'friends'), clock: () => clock,
    sendCode: async (email, code) => { codes.set(email, code); },
    sendPush: async (deviceToken, payload) => { pushed.push({ deviceToken, payload }); sentPush.emit('push'); return 200; },
  });
  const endpoint = friends.origin + '/api/friends';
  const email = 'source-fixture@example.test';
  const friendsAction = (action, input, credential) => request(endpoint, { action, ...input }, { token: credential });
  async function login(address = email, name = 'Fixture Owner') {
    const identity = token();
    const { challengeId } = await ok(friendsAction('auth-start', { email: address }, identity));
    return ok(friendsAction('auth-verify', { challengeId, code: codes.get(address), name }, identity));
  }
  const phone = await login();
  const pushToken = randomBytes(32).toString('hex');
  await ok(friendsAction('mobile-push-register', { token: pushToken }, phone.sessionToken));
  clock += 60_000;
  const sourceOrigin = 'https://source.example.test';
  const pairingCode = token();
  const executed = [];
  const execute = async ({ prompt }) => {
    executed.push(prompt);
    return { markdown: 'Isolated Agent reply' };
  };
  app = await createPersonalServer({
    dataDir: join(directory, 'desktop'), port: 0, friendsOrigin: friends.origin, workspaceDiscovery: true,
    async friendsFetch(url, options) {
      const input = JSON.parse(options?.body ?? 'null');
      const action = input?.action;
      if (delayedCardWrite?.actions.has(action)) {
        delayedCardWrite.arrived.add(action);
        workspaceEvents.emit('held-card-write');
        await delayedCardWrite.resume.promise;
      }
      const upstream = await fetch(url, options);
      const held = delayedGroupReply;
      if (action === 'group-agent-add' && held?.groupId === input.groupId && upstream.ok) {
        if (input.agentId === held.firstId) {
          held.firstCommitted.resolve();
          await held.release.promise;
          if (held.loseReply) throw new Error('Lost committed group share reply');
        } else {
          held.secondCommitted.resolve();
        }
      }
      return upstream;
    },
    discoverLocalAgents: async () => ({ agents: [{ id: 'pi', name: 'Pi', installed: true, auth: { status: 'configured' },
      execution: { supported: true } }] }),
    executeLocalAgent: execute, onChange: () => workspaceEvents.emit('update'),
    onMobilePairingPrompt: prompt => { pairingPrompt = prompt; },
    agentCardBinding: async () => ({ backend: 'pi', execution: { agentId: 'pi', provider: 'fixture', model: 'fixture' }, fingerprint: 'fixture' }),
    agentCardExecutor: { execute, close: async () => {} },
    mobileCompanion: { port: 0, publicOrigin: sourceOrigin, ownerCode: phone.profile.code, pairingCodeHash: digest(pairingCode),
      sourceName: 'Fixture Mac', agentIds: ['agent_pi'], allowApprovals: true, allowSharing: true },
  });
  const macAddress = await app.listen();
  const desktop = (path, body) => request('http://127.0.0.1:' + macAddress.port + '/api' + path, body);
  const macStart = await ok(desktop('/friends', { action: 'auth-start', email }));
  const mac = await ok(desktop('/friends', { action: 'auth-verify', challengeId: macStart.challengeId, code: codes.get(email) }));
  assert.equal(mac.profile.code, phone.profile.code);
  await ok(desktop('/contacts/local', { agentIds: ['pi'], clientId: randomUUID() }));
  const initial = await ok(desktop('/chats', { kind: 'direct', memberIds: ['agent_pi'], clientId: randomUUID() }));

  const mobileAddress = app.mobileCompanion.address();
  const mobileBase = 'http://127.0.0.1:' + mobileAddress.port + '/api/mobile/v1';
  const prove = async (origin = sourceOrigin) => (await ok(friendsAction('mobile-proof', { sourceOrigin: origin }, phone.sessionToken))).proof;
  const wrongProof = await prove('https://other-source.example.test');
  const pairing = { pairingCode, deviceName: 'Fixture Phone', clientId: randomUUID() };
  assert.equal((await request(mobileBase + '/pair', pairing, { token: wrongProof })).status, 401);
  assert.equal((await request(mobileBase + '/pair', pairing, { token: phone.sessionToken })).status, 401);
  const proof = await prove();
  const connection = { deviceName: pairing.deviceName, clientId: randomUUID() };
  assert.equal((await request(mobileBase + '/pair/request', connection, { token: wrongProof })).status, 401);
  assert.equal((await request(mobileBase + '/pair/request', { ...connection, sourceId: randomUUID() }, { token: proof })).status, 404);
  assert.equal(pairingPrompt, undefined);
  const enrollment = await ok(request(mobileBase + '/pair/request', connection, { token: proof }));
  assert.deepEqual(Object.keys(enrollment).sort(), ['expiresAt', 'requestId', 'sourceId', 'sourceName']);
  assert.match(pairingPrompt.code, /^\d{6}$/);
  assert.equal(pairingPrompt.deviceName, connection.deviceName);
  assert.equal(pairingPrompt.expiresAt, Date.parse(enrollment.expiresAt));
  assert.deepEqual(await ok(request(mobileBase + '/pair/request', connection, { token: await prove() })), enrollment);
  const desktopSession = app.store.get('friends_identity', 'friend-login-' + digest(friends.origin));
  const { proof: secondPhoneProof } = await ok(request(endpoint, { action: 'mobile-proof', sourceOrigin }, {
    headers: app.store.vault.authorization(desktopSession),
  }));
  const shortPairing = { requestId: enrollment.requestId, pairingCode: pairingPrompt.code, deviceName: connection.deviceName, clientId: randomUUID() };
  assert.equal((await request(mobileBase + '/pair/request', connection, { token: secondPhoneProof })).status, 429);
  assert.equal((await request(mobileBase + '/pair', shortPairing, { token: secondPhoneProof })).status, 409);
  const wrongCode = shortPairing.pairingCode === '123456' ? '654321' : '123456';
  assert.equal((await request(mobileBase + '/pair', { ...shortPairing, pairingCode: wrongCode }, { token: await prove() })).status, 403);
  const { deviceToken, sourceId } = await ok(request(mobileBase + '/pair', shortPairing, { token: await prove() }));
  assert.equal(pairingPrompt, null);
  assert.equal(sourceId, enrollment.sourceId);
  assert.equal((await ok(request(mobileBase + '/pair', shortPairing, { token: await prove() }))).deviceToken, deviceToken);
  assert.equal((await request(mobileBase + '/pair', { ...shortPairing, clientId: randomUUID() }, { token: proof })).status, 409);
  const mobile = (path, body) => request(mobileBase + path, body, { token: proof, headers: { 'X-AgentRoom-Device': deviceToken } });
  assert.equal((await desktop('/mobile/v1/state')).status, 404);
  const state = await ok(mobile('/state'));
  assert.equal(state.sourceId, sourceId);
  const available = await eventually(() => friendsAction('mobile-source-list', { includeDiscovered: true }, phone.sessionToken),
    reply => reply.body.sources?.some(source => source.id === sourceId && source.webChat?.online));
  assert.equal(available.body.sources.find(source => source.id === sourceId).origin, sourceOrigin);
  assert.equal(state.explicitShareAudience, true);
  assert.equal(state.shareExpiration, true);
  assert.equal(state.shareApproval, true);
  assert.equal(state.textAttachments, true);
  assert.deepEqual(state.agents.map(agent => agent.id), ['agent_pi']);
  assert.deepEqual(state.threads.map(thread => thread.id), [initial.id]);

  const groupPeer = await login('mobile-group-peer@example.test', 'Group Peer');
  const laterPeer = await login('mobile-group-later@example.test', 'Later Peer');
  for (const peer of [groupPeer, laterPeer]) {
    const requested = await ok(friendsAction('request', { code: peer.profile.code, version: 0 }, phone.sessionToken));
    await ok(friendsAction('respond', {
      code: phone.profile.code, version: requested.relationship.version, decision: 'accept',
    }, peer.sessionToken));
  }
  const { room: group } = await ok(friendsAction('group-create', {
    title: 'Paired group sharing', people: [groupPeer.profile.code, laterPeer.profile.code], clientId: randomUUID(),
  }, phone.sessionToken));
  await ok(friendsAction('group-answer', { groupId: group.id, decision: 'join' }, groupPeer.sessionToken));
  const reviewGroup = () => ok(friendsAction('group-view', { groupId: group.id }, phone.sessionToken));
  const groupSharePath = '/agents/agent_pi/group-shares';
  assert.equal(state.groupAgentSharing, true);
  const preview = await reviewGroup();
  const groupCommand = { groupId: group.id, audienceVersion: preview.shareAudience, clientId: randomUUID() };
  const oldGroupAgentId = randomUUID();
  const sourceSession = app.store.get('friends_identity', 'friend-login-' + digest(friends.origin));
  const sourceHeaders = app.store.vault.authorization(sourceSession);
  await ok(request(endpoint, { action: 'group-agent-add', groupId: group.id, agentId: oldGroupAgentId, name: 'Legacy isolated grant' },
    { headers: { ...sourceHeaders, Origin: friends.origin } }));
  app.store.put('friend_group_binding', { id: oldGroupAgentId, groupId: group.id, contactId: 'agent_pi',
    name: 'Legacy isolated grant', origin: friends.origin, accountCode: phone.profile.code, active: true });
  const withdrawingLegacyId = randomUUID();
  await ok(request(endpoint, { action: 'group-agent-add', groupId: group.id, agentId: withdrawingLegacyId, name: 'Withdrawing legacy grant' },
    { headers: { ...sourceHeaders, Origin: friends.origin } }));
  app.store.put('friend_group_binding', { id: withdrawingLegacyId, groupId: group.id, contactId: 'agent_pi',
    name: 'Withdrawing legacy grant', origin: friends.origin, accountCode: phone.profile.code, active: false, pendingRemove: true });
  const withdrawingLegacy = { actions: new Set(['group-agent-remove']), arrived: new Set(), resume: Promise.withResolvers() };
  delayedCardWrite = withdrawingLegacy;
  assert.deepEqual(await ok(mobile(groupSharePath)), { shares: [] });
  assert.equal((await mobile('/agents/other/group-shares', groupCommand)).status, 404);
  let groupGrant;
  try {
    groupGrant = await ok(mobile(groupSharePath, groupCommand));
    const live = await reviewGroup();
    assert.deepEqual(live.agents.map(agent => agent.id), [groupGrant.agentId]);
  } finally {
    withdrawingLegacy.resume.resolve();
    delayedCardWrite = undefined;
  }
  assert.deepEqual(await ok(mobile(groupSharePath, groupCommand)), groupGrant);
  const assertVisible = () => ok(friendsAction('group-view', { groupId: group.id }, groupPeer.sessionToken));
  assert.deepEqual((await assertVisible()).agents.map(({ id, canCall }) => [id, canCall]), [[groupGrant.agentId, true]]);
  const { bindings: desktopGroupBindings } = await ok(desktop('/friends/group-codex', { action: 'list', groupId: group.id }));
  assert.deepEqual(desktopGroupBindings.filter(binding => !binding.pendingRemove).map(binding => binding.agentId), [groupGrant.agentId]);
  const audienceRace = { actions: new Set(['group-agent-add']), arrived: new Set(), resume: Promise.withResolvers() };
  delayedCardWrite = audienceRace;
  const attemptAfterPreview = mobile(groupSharePath, { ...groupCommand, clientId: randomUUID() });
  try {
    await until(workspaceEvents, 'held-card-write', () => audienceRace.arrived.size === 1);
    await ok(friendsAction('group-answer', { groupId: group.id, decision: 'join' }, laterPeer.sessionToken));
  } finally {
    audienceRace.resume.resolve();
    delayedCardWrite = undefined;
  }
  assert.equal((await attemptAfterPreview).body.error.code, 'group_state_changed');
  assert.equal((await mobile(groupSharePath, { ...groupCommand, clientId: randomUUID() })).status, 409);
  assert.equal((await assertVisible()).agents[0].canCall, false);
  assert.deepEqual((await ok(friendsAction('group-view', { groupId: group.id }, laterPeer.sessionToken))).agents, []);
  const groupRevokePath = groupSharePath + '/' + groupGrant.agentId + '/revoke';
  assert.deepEqual(await ok(mobile(groupRevokePath, { groupId: group.id })), { agentId: groupGrant.agentId });
  assert.deepEqual(await ok(mobile(groupRevokePath, { groupId: group.id })), { agentId: groupGrant.agentId });
  assert.deepEqual((await assertVisible()).agents, []);
  assert.deepEqual((await ok(mobile(groupSharePath))).shares, []);
  assert.equal((await mobile(groupSharePath, groupCommand)).status, 409);
  const expanded = { groupId: group.id, audienceVersion: (await reviewGroup()).shareAudience, clientId: randomUUID() };
  const expandedGrant = await ok(mobile(groupSharePath, expanded));

  const { room: orderedGroup } = await ok(friendsAction('group-create', { title: 'Ordered group sharing',
    people: [groupPeer.profile.code, laterPeer.profile.code], clientId: randomUUID() }, phone.sessionToken));
  await ok(friendsAction('group-answer', { groupId: orderedGroup.id, decision: 'join' }, groupPeer.sessionToken));
  const reviewOrdered = () => ok(friendsAction('group-view', { groupId: orderedGroup.id }, phone.sessionToken));
  const first = { groupId: orderedGroup.id, audienceVersion: (await reviewOrdered()).shareAudience, clientId: randomUUID() };
  const replies = { groupId: orderedGroup.id, firstId: first.clientId, firstCommitted: Promise.withResolvers(),
    secondCommitted: Promise.withResolvers(), release: Promise.withResolvers() };
  delayedGroupReply = replies;
  const firstWrite = mobile(groupSharePath, first);
  let second;
  let secondWrite;
  try {
    await Promise.race([replies.firstCommitted.promise, firstWrite.then(() => assert.fail('First grant did not reach the response barrier'))]);
    await ok(friendsAction('group-answer', { groupId: orderedGroup.id, decision: 'join' }, laterPeer.sessionToken));
    second = { groupId: orderedGroup.id, audienceVersion: (await reviewOrdered()).shareAudience, clientId: randomUUID() };
    secondWrite = mobile(groupSharePath, second);
    // Release the old response after a competing commit, or after the queued request has been fenced.
    await Promise.race([replies.secondCommitted.promise, delay(1000)]);
  } finally {
    replies.release.resolve();
    delayedGroupReply = undefined;
  }
  await ok(firstWrite);
  await ok(secondWrite);
  const authoritative = (await ok(mobile(groupSharePath))).shares.filter(item => item.groupId === orderedGroup.id && !item.pendingRemove);
  assert.deepEqual(authoritative.map(item => item.agentId), [second.clientId]);
  assert.equal((await reviewOrdered()).agents.find(item => item.id === second.clientId)?.canCall, true);

  const { room: recoveryGroup } = await ok(friendsAction('group-create', { title: 'Unconfirmed group sharing',
    people: [groupPeer.profile.code], clientId: randomUUID() }, phone.sessionToken));
  await ok(friendsAction('group-answer', { groupId: recoveryGroup.id, decision: 'join' }, groupPeer.sessionToken));
  const recoveredPreview = await ok(friendsAction('group-view', { groupId: recoveryGroup.id }, phone.sessionToken));
  const unconfirmed = { groupId: recoveryGroup.id, audienceVersion: recoveredPreview.shareAudience, clientId: randomUUID() };
  const lost = { groupId: recoveryGroup.id, firstId: unconfirmed.clientId, firstCommitted: Promise.withResolvers(),
    secondCommitted: Promise.withResolvers(), release: Promise.withResolvers(), loseReply: true };
  delayedGroupReply = lost;
  const lostWrite = mobile(groupSharePath, unconfirmed);
  try { await Promise.race([lost.firstCommitted.promise, lostWrite.then(() => assert.fail('Grant did not commit'))]); }
  finally { lost.release.resolve(); delayedGroupReply = undefined; }
  assert.equal((await lostWrite).status, 503);
  assert.equal((await ok(mobile(groupSharePath))).shares.find(item => item.groupId === recoveryGroup.id)?.agentId, unconfirmed.clientId);
  await ok(desktop('/friends/group-codex', { action: 'remove', groupId: recoveryGroup.id, agentId: unconfirmed.clientId }));
  assert.equal((await ok(mobile(groupSharePath))).shares.some(item => item.groupId === recoveryGroup.id), false);
  const reassigned = await ok(mobile(groupSharePath, { ...unconfirmed, clientId: randomUUID() }));
  assert.notEqual(reassigned.agentId, unconfirmed.clientId);

  const opened = await ok(mobile('/agents/agent_pi/open', { clientId: randomUUID() }));
  assert.equal(opened.thread.id, initial.id);
  const file = { name: 'partner-notes.md', text: 'A synthetic note for the selected Agent.\n' };
  const message = { text: 'Continue in the original chat', clientId: randomUUID(), attachments: [file] };
  const messageReceipt = await ok(mobile('/threads/' + initial.id + '/messages', message));
  assert.deepEqual(messageReceipt.thread.messages[0].textAttachments, [{ name: file.name, byteSize: Buffer.byteLength(file.text) }]);
  assert.deepEqual(messageReceipt.sentMessage, { clientId: message.clientId, messageId: messageReceipt.thread.messages[0].id,
    textAttachments: messageReceipt.thread.messages[0].textAttachments });
  assert.ok(!JSON.stringify(messageReceipt).includes(file.text.trim()));
  await ok(mobile('/threads/' + initial.id + '/messages', message));
  await until(workspaceEvents, 'update', () => app.store.get('thread', initial.id).messages
    .some(item => item.role === 'assistant' && item.text === 'Isolated Agent reply'));
  const canonical = await ok(desktop('/threads/' + initial.id));
  assert.deepEqual(canonical.messages.filter(item => item.role === 'user').map(item => item.text), [message.text]);
  const resultFile = canonical.messages.find(item => item.role === 'user').attachments[0];
  assert.equal(resultFile.name, file.name);
  assert.equal(resultFile.text, file.text);
  assert.ok(executed.some(prompt => prompt?.includes(file.text.trim())));
  const desktopRetry = await ok(desktop('/threads/' + initial.id + '/messages', message));
  assert.equal(desktopRetry.id, initial.id);
  assert.deepEqual(desktopRetry.messages.filter(item => item.role === 'user').map(item => item.text), [message.text]);
  const run = app.store.get('thread', initial.id).runs[0];
  const runPath = '/threads/' + initial.id + '/runs/' + run.id;
  assert.deepEqual(await ok(mobile(runPath)), { runId: run.id, phase: 'completed',
    createdAt: run.createdAt, startedAt: run.startedAt, finishedAt: run.finishedAt });
  const detail = await ok(mobile('/threads/' + initial.id));
  assert.deepEqual(detail.thread.trackedRuns, [{ runId: run.id, messageId: run.messageId, phase: 'completed',
    createdAt: run.createdAt, startedAt: run.startedAt, finishedAt: run.finishedAt }]);
  assert.ok(detail.thread.messages.some(item => item.id === run.messageId && item.role === 'user'));
  assert.equal((await request(mobileBase + runPath, null, { token: wrongProof, headers: { 'X-AgentRoom-Device': deviceToken } })).status, 401);

  const typed = { text: 'Retry the same text after reconnecting', clientId: randomUUID() };
  const direct = await ok(mobile('/threads/' + initial.id + '/messages', typed));
  const added = direct.thread.messages.find(item => item.role === 'user' && item.text === typed.text);
  assert.ok(added);
  const scope = { actorCode: phone.profile.code, sourceId };
  const sendThroughAccount = { ...scope, agentId: 'agent_pi', threadId: initial.id, operation: 'send', ...typed };
  const { requestId: replayId } = await ok(friendsAction('owned-workspace-submit', sendThroughAccount, phone.sessionToken));
  const replayed = await eventually(() => friendsAction('owned-workspace-result', { ...scope, requestId: replayId }, phone.sessionToken),
    reply => reply.body.state === 'complete');
  assert.deepEqual(replayed.body.thread?.messages.filter(item => item.role === 'user' && item.text === typed.text).map(item => item.id), [added.id]);
  const oldRelayFingerprint = digest(JSON.stringify({ clientId: typed.clientId, text: typed.text }));
  app.store.db.prepare('UPDATE idempotency SET fingerprint=? WHERE route=? AND key=?')
    .run(oldRelayFingerprint, 'threads:' + initial.id + ':messages', typed.clientId);
  const migrated = await ok(mobile('/threads/' + initial.id + '/messages', typed));
  assert.deepEqual(migrated.thread.messages.filter(item => item.role === 'user' && item.text === typed.text).map(item => item.id), [added.id]);
  const changed = { ...sendThroughAccount, text: 'Different text on the same send' };
  assert.equal((await friendsAction('owned-workspace-submit', changed, phone.sessionToken)).status, 409);
  const { requestId: conflictingId } = await ok(desktop('/friends', { action: 'owned-workspace-submit', ...changed }));
  const rejected = await eventually(() => desktop('/friends', { action: 'owned-workspace-result', ...scope, requestId: conflictingId }),
    reply => reply.body.state === 'complete');
  assert.equal(rejected.body.unavailable, true);
  const persisted = await ok(desktop('/threads/' + initial.id));
  assert.deepEqual(persisted.messages.filter(item => item.role === 'user').map(item => item.text), [message.text, typed.text]);

  const share = await ok(mobile('/agents/agent_pi/share', { clientId: randomUUID() }));
  assert.equal((await ok(mobile('/agents/agent_pi/shares'))).shares[0].id, share.cardId);
  const card = (await ok(desktop('/friends', { action: 'card-list' }))).cards[0];
  assert.equal(card.id, share.cardId);

  const visitor = await request(endpoint, { action: 'card-open', token: card.token, nickname: 'Visitor' },
    { headers: { Origin: friends.origin } });
  const openedCard = await ok(visitor);
  const guestHeaders = { Origin: friends.origin, Cookie: visitor.cookie.split(';')[0] };
  const firstQuestion = 'Private fixture question';
  await ok(request(endpoint, { action: 'card-send', token: card.token, conversationId: openedCard.conversation.id,
    clientId: randomUUID(), text: firstQuestion }, { headers: guestHeaders }));
  const notice = await until(sentPush, 'push', () => pushed.find(record => record.payload.kind === 'approval'));
  assert.equal(notice.deviceToken, pushToken);
  assert.equal(notice.payload.sourceId, sourceId);
  assert.equal(JSON.stringify(notice.payload).includes(firstQuestion), false);
  const approval = (await ok(mobile('/state'))).approvals.find(record => record.id === notice.payload.noticeId);
  assert.equal(approval.preview, firstQuestion);
  const response = await ok(mobile('/decisions/' + approval.id, { choice: 'once', version: approval.version, clientId: randomUUID() }));
  assert.equal(response.thread, null);
  assert.equal((await ok(request(endpoint, { action: 'card-view', token: card.token }, { headers: guestHeaders }))).access, 'allowed');

  const revokePath = '/agents/agent_pi/shares/' + share.cardId + '/revoke';
  assert.equal((await desktop('/friends', { action: 'card-revoke', cardId: share.cardId, localAgentId: 'wrong_agent' })).status, 404);
  await ok(mobile(revokePath, {}));
  await ok(mobile(revokePath, {}));
  assert.deepEqual((await ok(mobile('/agents/agent_pi/shares'))).shares, []);

  const recipientEmail = 'mobile-share-recipient@example.test';
  const recipient = await login(recipientEmail, 'Fixture Recipient');
  const input = { clientId: randomUUID(), audience: 'email', recipient: recipientEmail, shareDuration: '7d', requireApproval: true };
  const restricted = await ok(mobile('/agents/agent_pi/share', input));
  assert.equal(restricted.expiresAt, clock + 7 * 86_400_000);
  assert.equal(restricted.expired, false);
  assert.equal(restricted.requiresApproval, true);
  assert.deepEqual(await ok(mobile('/agents/agent_pi/share', input)), restricted);
  const { cards: [restrictedCard] } = await ok(desktop('/friends', { action: 'card-list' }));
  assert.equal(restricted.cardId, restrictedCard.id);
  assert.deepEqual((await ok(mobile('/agents/agent_pi/shares'))).shares,
    [{ id: restricted.cardId, url: restricted.url, name: restrictedCard.name, audience: 'email', expiresAt: restricted.expiresAt,
      expired: false, requiresApproval: true, renewable: true,
      management: { status: 'awaiting_recipient', recipientHint: 'm•••@e•••.test' } }]);
  assert.equal((await friendsAction('card-open', { token: restrictedCard.token }, phone.sessionToken)).status, 403);
  const recipientChat = await ok(friendsAction('card-open', { token: restrictedCard.token }, recipient.sessionToken));
  assert.equal(recipientChat.access, 'unrequested');
  assert.equal(recipientChat.expiresAt, null);
  const directedQuestion = 'First message from the invited recipient';
  const pendingRecipient = await ok(friendsAction('card-send', { token: restrictedCard.token,
    conversationId: recipientChat.conversation.id, clientId: randomUUID(), text: directedQuestion }, recipient.sessionToken));
  assert.equal(pendingRecipient.access, 'pending');
  assert.equal((await ok(mobile('/agents/agent_pi/shares'))).shares[0].management.status, 'awaiting_approval');
  const directedApproval = (await ok(mobile('/state'))).approvals.find(record => record.preview === directedQuestion);
  assert.ok(directedApproval);
  await ok(mobile('/decisions/' + directedApproval.id, { choice: '7d', version: directedApproval.version, clientId: randomUUID() }));
  const allowedRecipient = await ok(friendsAction('card-view', { token: restrictedCard.token }, recipient.sessionToken));
  assert.equal(allowedRecipient.conversation.id, recipientChat.conversation.id);
  assert.equal(allowedRecipient.access, 'allowed');
  assert.equal(allowedRecipient.expiresAt, restricted.expiresAt);
  assert.deepEqual((await ok(mobile('/agents/agent_pi/shares'))).shares[0].management, {
    status: 'authorized', acceptedAt: clock, authorizedUntil: restricted.expiresAt, recipientHint: 'm•••@e•••.test',
  });
  const renew = { clientId: randomUUID(), expectedExpiresAt: restricted.expiresAt, shareDuration: '1d' };
  const renewPath = '/agents/agent_pi/shares/' + restricted.cardId + '/renew';
  const extended = await ok(mobile(renewPath, renew));
  assert.deepEqual(extended.renewal, {
    cardId: restricted.cardId, previousExpiresAt: restricted.expiresAt, expiresAt: restricted.expiresAt + 86_400_000,
  });
  assert.deepEqual(await ok(mobile(renewPath, renew)), extended);
  const currentShare = (await ok(mobile('/agents/agent_pi/shares'))).shares[0];
  assert.equal(currentShare.url, restricted.url);
  assert.equal(currentShare.expiresAt, extended.renewal.expiresAt);
  assert.equal(currentShare.management.authorizedUntil, restricted.expiresAt);

  await ok(mobile('/agents/agent_pi/shares/' + restricted.cardId + '/revoke', {}));
  const replay = await mobile('/agents/agent_pi/share', input);
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error.code, 'card_share_revoked');
  const conflict = await mobile('/agents/agent_pi/share', { ...input, name: 'Changed while retrying' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'card_request_changed');
  const replacement = await ok(mobile('/agents/agent_pi/share', { ...input, clientId: randomUUID() }));
  assert.notEqual(replacement.cardId, restricted.cardId);

  const pendingCard = (await ok(desktop('/friends', { action: 'card-create', clientId: randomUUID(),
    localAgentId: 'agent_pi', name: 'Pending approval', audience: 'public' }))).card;
  const pendingVisitor = await request(endpoint, { action: 'card-open', token: pendingCard.token, nickname: 'Second visitor' },
    { headers: { Origin: friends.origin } });
  const pendingConversation = (await ok(pendingVisitor)).conversation;
  const pendingGuest = { Origin: friends.origin, Cookie: pendingVisitor.cookie.split(';')[0] };
  await ok(request(endpoint, { action: 'card-send', token: pendingCard.token, conversationId: pendingConversation.id,
    clientId: randomUUID(), text: 'Approval caught at the network boundary' }, { headers: pendingGuest }));
  const { requests: [pendingApproval] } = await ok(desktop('/friends', { action: 'card-inbox' }));
  assert.equal(pendingApproval.id, pendingConversation.id);
  const held = { actions: new Set(['card-create', 'card-decide', 'card-revoke', 'group-agent-add', 'group-agent-remove']),
    arrived: new Set(), resume: Promise.withResolvers() };
  delayedCardWrite = held;
  const inFlightWrites = Promise.all([
    mobile('/agents/agent_pi/share', { clientId: randomUUID(), name: 'Delayed share' }),
    mobile('/decisions/card_' + pendingApproval.requestId, { choice: 'once', version: 1, clientId: randomUUID() }),
    mobile('/agents/agent_pi/shares/' + replacement.cardId + '/revoke', {}),
    mobile(groupSharePath, { ...expanded, clientId: randomUUID() }),
    mobile(groupSharePath + '/' + expandedGrant.agentId + '/revoke', { groupId: group.id }),
  ]);
  try {
    await until(workspaceEvents, 'held-card-write', () => held.arrived.size === held.actions.size);
    await ok(friendsAction('owned-agent-source-remove', { sourceId, actorCode: phone.profile.code }, phone.sessionToken));
  } finally {
    held.resume.resolve();
    delayedCardWrite = undefined;
  }
  for (const rejected of await inFlightWrites) {
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body.error.code, 'mobile_source_retired');
  }
  assert.deepEqual((await assertVisible()).agents.map(({ id }) => id), [expandedGrant.agentId]);
  const afterRetirement = await ok(desktop('/friends', { action: 'card-list' }));
  assert.deepEqual(new Set(afterRetirement.cards.map(item => item.id)), new Set([replacement.cardId, pendingCard.id]));
  assert.equal((await ok(request(endpoint, { action: 'card-view', token: pendingCard.token },
    { headers: pendingGuest }))).access, 'pending');
  const desktopShare = await ok(desktop('/friends', { action: 'card-create', clientId: randomUUID(),
    localAgentId: 'agent_pi', name: 'Desktop share', audience: 'public' }));
  assert.ok(desktopShare.card.id);

  await ok(friendsAction('auth-logout', {}, phone.sessionToken));
  assert.equal((await mobile('/state')).status, 401);
  assert.equal((await mobile(runPath)).status, 401);
});

test('a failed relay epoch write can be retried without stopping the companion', async t => {
  const events = new EventEmitter();
  const sourceId = randomUUID();
  let epochAttempts = 0;
  let claim;
  const worker = createOwnedWorkspaceWorker({
    captureSession: () => ({ id: 'mac-session', current: () => true }),
    source: () => ({ sourceId }),
    nextEpoch() {
      if (++epochAttempts === 1) throw new Error('Temporary epoch persistence failure');
      return 2;
    },
    async send(input) {
      if (input.action === 'owned-workspace-claim') {
        claim = input;
        events.emit('claim');
      }
      return { request: null };
    },
  });
  t.after(() => worker.stop());
  assert.doesNotThrow(() => worker.start());
  const recovered = await until(events, 'claim', () => claim);
  assert.equal(epochAttempts, 2);
  assert.equal(recovered.epoch, 2);
  assert.equal(recovered.sourceId, sourceId);
});

test('a new Mac keeps ordinary Web relay claims on an older Friends service', async t => {
  const events = new EventEmitter();
  const claims = [];
  const worker = createOwnedWorkspaceWorker({
    captureSession: () => ({ id: 'mac-session', current: () => true }),
    source: () => ({ sourceId: 'mac-source' }), nextEpoch: () => 1,
    approvalPreview: () => assert.fail('The legacy broker never requests a preview'),
    async send(input) {
      if (input.action !== 'owned-workspace-claim') return { ok: true };
      claims.push(input);
      if (input.approvalPreview) throw Object.assign(new Error('Unknown field'), { status: 400, code: 'invalid_input' });
      events.emit('legacy');
      return { request: null };
    },
  });
  t.after(() => worker.stop());
  worker.start();
  await until(events, 'legacy', () => claims.find(input => !input.approvalPreview));
  assert.equal(claims.length, 2);
  assert.equal(claims[0].approvalPreview, true);
  const { approvalPreview, ...legacy } = claims[0];
  assert.deepEqual(claims[1], legacy);
});

test('an opted-in Mac reopens its original thread through the Web relay', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-owner-workspace-http-'));
  const codes = new Map();
  const email = 'web-workspace-owner@example.test';
  let clock = Date.now();
  let missWithdrawal = false;
  let missApprovalAuthorization = false;
  const approvalAuthorizations = [];
  const receiptEvents = new EventEmitter();
  const releaseSendResult = Promise.withResolvers();
  let heldSendResult, localInvocations = 0;
  let friends, app;
  t.after(async () => {
    releaseSendResult.resolve();
    try { await app?.close(); } finally {
      await friends?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  friends = await openFriendsService({ dataDir: join(directory, 'friends'), clock: () => clock,
    sendCode: async (email, code) => { codes.set(email, code); } });
  const endpoint = friends.origin + '/api/friends';
  const action = (action, fields, { token, cookie } = {}) => request(endpoint, { action, ...fields }, {
    token, headers: { Origin: friends.origin, ...(cookie && { Cookie: cookie }) },
  });
  const bootstrap = token();
  const start = await ok(action('auth-start', { email }, { token: bootstrap }));
  const source = await ok(action('auth-verify', { challengeId: start.challengeId, code: codes.get(email) }, { token: bootstrap }));
  clock += 61_000;
  const options = {
    dataDir: join(directory, 'mac'), port: 0, friendsOrigin: friends.origin,
    friendsFetch: async (url, options) => {
      const command = options?.body && JSON.parse(options.body);
      if (missWithdrawal && command?.action === 'owned-workspace-withdraw') {
        throw new Error('The source stopped before acknowledging withdrawal');
      }
      if (!heldSendResult && command?.action === 'owned-workspace-finish' &&
          command.result?.thread?.messages.some(message => message.role === 'user' && message.text === 'Continue from Web')) {
        heldSendResult = command.requestId;
        receiptEvents.emit('send-finished');
        await releaseSendResult.promise;
      }
      const response = await fetch(url, options);
      if (command?.action === 'owned-workspace-authorize-answer') {
        approvalAuthorizations.push({ requestId: command.requestId, claim: command.claim, status: response.status });
        if (missApprovalAuthorization && response.ok) {
          missApprovalAuthorization = false;
          await response.arrayBuffer();
          throw new Error('The authorization reply was lost after commit');
        }
      }
      return response;
    },
    discoverLocalAgents: async () => ({ agents: ['pi', 'codex'].map(id => ({ id, name: id === 'pi' ? 'Pi' : 'Codex', installed: true,
      auth: { status: 'configured' }, execution: { supported: true } })) }),
    executeLocalAgent: async () => { localInvocations++; return { markdown: 'Reply in the original workspace' }; },
    mobileCompanion: { port: 0, publicOrigin: 'https://web-workspace.example.test', ownerCode: source.profile.code,
      pairingCodeHash: digest(token()), sourceName: 'Mac workspace', agentIds: ['agent_pi', 'agent_codex'], allowApprovals: true,
      allowWebChats: true, allowWebApprovalPreview: true, allowWebApprovalDecisions: true },
  };
  app = await createPersonalServer(options);
  const local = await app.listen();
  const desktop = (path, body) => request('http://127.0.0.1:' + local.port + '/api' + path, body);
  const macStart = await ok(desktop('/friends', { action: 'auth-start', email }));
  await ok(desktop('/friends', { action: 'auth-verify', challengeId: macStart.challengeId, code: codes.get(email) }));
  await ok(desktop('/contacts/local', { agentIds: ['pi', 'codex'], clientId: randomUUID() }));
  const original = await ok(desktop('/chats', { kind: 'direct', memberIds: ['agent_pi'], clientId: randomUUID() }));
  await ok(desktop('/threads/' + original.id + '/messages', { clientId: randomUUID(), text: 'Message from the Mac' }));

  clock += 61_000;
  const browserStart = await ok(action('auth-start', { email }));
  const browser = await action('auth-verify', { challengeId: browserStart.challengeId, code: codes.get(email) });
  assert.equal(browser.status, 200);
  const cookie = browser.cookie.split(';')[0];
  const settings = { cookie };
  const actorCode = source.profile.code;
  clock += 61_000;
  const otherStart = await ok(action('auth-start', { email }));
  const otherBrowser = await action('auth-verify', { challengeId: otherStart.challengeId, code: codes.get(email) });
  assert.equal(otherBrowser.status, 200);
  assert.equal(otherBrowser.body.profile.code, actorCode);
  const otherSettings = { cookie: otherBrowser.cookie.split(';')[0] };
  const observed = await eventually(() => action('owned-agent-sources', { actorCode }, settings),
    reply => reply.body.sources?.[0]?.agents.some(agent => agent.id === 'agent_pi'));
  const sourceId = observed.body.sources[0].id;
  const scope = { actorCode, sourceId };
  const execute = async operation => {
    const agent = operation.operation === 'approval-answer' ? {} : { agentId: 'agent_pi' };
    const admitted = await eventually(() => action('owned-workspace-submit', { ...scope, ...agent, ...operation }, settings),
      reply => reply.status === 200);
    const { requestId } = admitted.body;
    const result = await eventually(() => action('owned-workspace-result', { ...scope, requestId }, settings),
      reply => reply.body.state === 'complete');
    return { ...result.body, requestId };
  };
  const viewed = await execute({ operation: 'open', clientId: randomUUID() });
  assert.equal(viewed.thread.id, original.id);
  assert.ok(viewed.thread.messages.some(message => message.text === 'Message from the Mac'));
  const send = { operation: 'send', threadId: original.id, clientId: randomUUID(), text: 'Continue from Web' };
  const receipt = { ...scope, agentId: 'agent_pi', threadId: original.id, clientId: send.clientId };
  // The browser drops the submit body and reloads with only its original opaque identifiers.
  const status = await eventually(() => action('owned-workspace-submit', { ...scope, agentId: receipt.agentId, ...send }, settings)
    .then(reply => reply.status), status => status === 200);
  assert.equal(status, 200);
  await until(receiptEvents, 'send-finished', () => heldSendResult);
  try {
    assert.deepEqual(await ok(action('owned-workspace-result', receipt, settings)), { state: 'waiting' });
  } finally { releaseSendResult.resolve(); }
  const recovered = await eventually(() => action('owned-workspace-result', receipt, settings), reply => reply.body.state === 'complete');
  assert.deepEqual(recovered.body, { state: 'complete' });
  assert.deepEqual(await ok(action('owned-workspace-result', receipt, settings)), recovered.body);
  assert.equal((await action('owned-workspace-result', receipt, otherSettings)).status, 404);
  for (const mismatch of [{ threadId: 'differentThread' }, { agentId: 'agent_codex' }, { sourceId: 'otherSource' }, { clientId: randomUUID() }]) {
    assert.equal((await action('owned-workspace-result', { ...receipt, ...mismatch }, settings)).status, 404);
  }
  assert.equal((await action('owned-workspace-result', receipt, { token: source.sessionToken })).status, 404);
  assert.equal((await action('owned-workspace-result', { ...receipt, requestId: heldSendResult }, settings)).status, 400);
  assert.equal((await action('owned-workspace-result', { ...receipt, text: send.text }, settings)).status, 400);
  const nonSend = randomUUID();
  await execute({ operation: 'read', threadId: original.id, clientId: nonSend });
  assert.equal((await action('owned-workspace-result', { ...receipt, clientId: nonSend }, settings)).status, 404);
  const sent = await ok(action('owned-workspace-result', { ...scope, requestId: heldSendResult }, settings));
  assert.equal(sent.thread.id, original.id);
  await execute(send);
  const current = await eventually(() => desktop('/threads/' + original.id), reply =>
    reply.body.messages?.filter(message => message.role === 'assistant' && message.text === 'Reply in the original workspace').length === 2);
  assert.equal(current.body.messages.filter(message => message.text === 'Continue from Web').length, 1);
  assert.equal(localInvocations, 2, 'exactly one Mac invocation and one Web invocation');
  const stored = app.store.get('thread', original.id);
  const privateFields = { title: '/private/folder', preview: 'source credentials', choices: [{ key: 'yes', label: 'Private choice' }] };
  const originalOnly = { ...privateFields, id: 'dec_provider', kind: 'provider_approval', state: 'pending',
    authority: 'original_app_only', createdAt: '2026-01-04T00:00:00.000Z' };
  const ordinary = { ...privateFields, id: 'dec_tool', state: 'pending', operationType: 'mcp', authority: 'agentroom' };
  app.store.put('thread', { ...stored, decisions: [...stored.decisions, originalOnly, ordinary,
    { ...ordinary, id: 'dec_resolved', state: 'decided' }, { ...ordinary, id: 'dec_unknown', operationType: 'unlisted' },
    { ...ordinary, id: 'dec_unlisted_kind', kind: 'future_private' }] });
  app.store.put('thread', { ...stored, id: 'shared_copy', sharedAgent: true, decisions: [{ ...ordinary, id: 'dec_guest' }] });
  const preview = await ok(action('owned-workspace-submit', { ...scope, operation: 'approval-preview', clientId: randomUUID() }, settings));
  const approvals = await eventually(() => action('owned-workspace-result', { ...scope, ...preview }, settings),
    reply => reply.body.state === 'complete');
  assert.deepEqual(approvals.body.approvals, [
    { id: 'dec_provider', threadId: original.id, agentId: 'agent_pi', category: 'provider', originalAppOnly: true, createdAt: originalOnly.createdAt },
    { id: 'dec_tool', threadId: original.id, agentId: 'agent_pi', category: 'tool', originalAppOnly: false },
  ]);
  app.store.delete('thread', 'shared_copy');
  const history = await execute({ operation: 'read', threadId: original.id, clientId: randomUUID() });
  assert.equal('trackedRuns' in history.thread, false);
  assert.deepEqual(history.thread.messages.map(message => message.text), current.body.messages
    .filter(message => ['user', 'assistant'].includes(message.role)).map(message => message.text));
  const tools = new ChatTools(app.store, new Messenger(app.store));
  const runId = 'run_web_local_room';
  app.store.updateThread(original.id, thread => {
    thread.runs.push({ id: runId, mode: 'codex', localAgentId: 'pi', contactId: 'agent_pi', status: 'running',
      messageId: thread.messages.find(message => message.role === 'user').id, participantMemberships: structuredClone(thread.members) });
  });
  const room = title => tools.call({ threadId: original.id, runId }, 'create_room', { name: title, memberIds: ['agent_codex'] }, randomUUID());
  const accepted = room('本机协作');
  const nativeWinner = room('本机先处理');
  app.store.updateThread(original.id, thread => { thread.runs.find(run => run.id === runId).status = 'completed'; });
  await tools.close();
  const catalog = await ok(action('owned-agent-sources', { actorCode }, settings));
  assert.deepEqual(catalog.sources[0].webApprovalDecisions, { online: true });
  const readRoomReview = decisionId => execute({ operation: 'approval-detail', threadId: original.id, decisionId, clientId: randomUUID() });
  const firstReview = await readRoomReview(accepted.decisionId);
  assert.deepEqual(firstReview.approvalDetail.members.map(member => member.id), ['agent_codex', 'agent_pi', 'self']);
  assert.equal(firstReview.approvalDetail.title, '本机协作');
  assert.doesNotMatch(JSON.stringify(firstReview), /source credentials|\/private|reviewTag/);
  missApprovalAuthorization = true;
  const selected = { operation: 'approval-answer', reviewRequestId: firstReview.requestId, version: 1, choice: 'approve', clientId: randomUUID() };
  const acceptedReceipt = await execute(selected);
  assert.equal(acceptedReceipt.approvalReceipt.state, 'recorded');
  assert.equal(acceptedReceipt.approvalReceipt.choice, 'approve');
  assert.equal(approvalAuthorizations.length, 2);
  assert.deepEqual(approvalAuthorizations[0], approvalAuthorizations[1]);
  assert.deepEqual(await execute(selected), acceptedReceipt);
  const secondReview = await readRoomReview(nativeWinner.decisionId);
  await ok(desktop('/decisions/' + nativeWinner.decisionId, { version: 1, choice: 'reject', clientId: randomUUID() }));
  assert.deepEqual((await execute({ ...selected, reviewRequestId: secondReview.requestId, clientId: randomUUID() })).approvalReceipt, { state: 'changed' });
  const actualRooms = app.store.list('thread').filter(thread => thread.kind === 'group');
  assert.equal(actualRooms.length, 1);
  assert.deepEqual(actualRooms[0].messages, []);
  assert.deepEqual(actualRooms[0].runs, []);
  const afterApprovals = await execute({ operation: 'read', threadId: original.id, clientId: randomUUID() });
  missWithdrawal = true;
  await app.close();
  missWithdrawal = false;
  app = undefined;
  const stopped = { ...scope, agentId: 'agent_pi', operation: 'send', threadId: original.id,
    clientId: randomUUID(), text: 'Do not queue while disabled' };
  const leftOver = await action('owned-workspace-submit', stopped, settings);
  assert.equal(leftOver.status, 200);
  app = await createPersonalServer({ ...options, mobileCompanion: {
    ...options.mobileCompanion, allowWebChats: false, allowWebApprovalPreview: false, allowWebApprovalDecisions: false,
    publicOrigin: 'https://moved-source.example.test',
  } });
  await app.listen();
  await eventually(() => action('owned-workspace-result', { ...scope, requestId: leftOver.body.requestId }, settings),
    reply => reply.status === 404);
  assert.equal((await action('owned-workspace-result', receipt, settings)).status, 404);
  assert.equal((await action('owned-workspace-result', { ...receipt, clientId: stopped.clientId }, settings)).status, 404);
  assert.equal((await action('owned-workspace-submit', stopped, settings)).status, 404);
  await app.close();
  app = undefined;
  app = await createPersonalServer(options);
  await app.listen();
  const resumed = await execute({ operation: 'open', clientId: randomUUID() });
  assert.deepEqual(resumed.thread, afterApprovals.thread);
  const threadWithHistory = app.store.get('thread', original.id);
  app.store.put('thread', { ...threadWithHistory, messages: [
    ...Array.from({ length: 101 }, (_, index) => ({
      id: randomUUID(), role: 'user', text: 'Earlier message ' + index, createdAt: new Date(clock).toISOString(),
    })), ...threadWithHistory.messages,
  ] });
  const bounded = await execute({ operation: 'read', threadId: original.id, clientId: randomUUID() });
  assert.equal(bounded.thread.truncated, true);
  assert.equal(bounded.thread.messages.length, 100);
  await app.close();
  app = undefined;
  const offline = await ok(action('mobile-source-list', { includeDiscovered: true }, { token: source.sessionToken }));
  const configuredSource = offline.sources.find(source => source.id === sourceId);
  assert.equal(configuredSource?.origin, options.mobileCompanion.publicOrigin);
  assert.deepEqual(configuredSource.webChat, { online: false });
  assert.equal((await action('owned-workspace-submit', { ...stopped, clientId: randomUUID() }, settings)).status, 503);
});

async function eventually(read, matches) {
  const deadline = Date.now() + 12_000;
  do {
    const response = await read();
    if (matches(response)) return response;
    await delay(125);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the workspace operation');
}

function until(events, event, ready) {
  return new Promise((resolve, reject) => {
    const clean = () => { clearTimeout(timeout); events.off(event, check); };
    const check = () => {
      const result = ready();
      if (result) { clean(); resolve(result); }
    };
    const timeout = setTimeout(() => { clean(); reject(new Error('Fixture event timed out')); }, 6000);
    events.on(event, check);
    check();
  });
}

test('an occupied companion port leaves the desktop workspace available', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-mobile-occupied-'));
  const occupied = createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally {
      await new Promise(resolve => occupied.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });
  app = await createPersonalServer({
    dataDir: directory, port: 0, assistantManager: false,
    discoverLocalAgents: async () => ({ agents: [] }),
    mobileCompanion: {
      port: occupied.address().port, publicOrigin: 'https://source.example.test',
      ownerCode: 'AR-AAAA-BBBB-CCCC', pairingCodeHash: digest(token()),
      sourceName: 'Fixture Mac', agentIds: ['agent_pi'],
    },
  });
  const desktop = await app.listen();
  const workspace = await ok(request('http://127.0.0.1:' + desktop.port + '/api/workspace/status'));
  assert.equal(workspace.mobileCompanion, 'listener_unavailable');
  assert.equal(workspace.blockingRuns, 0);
});

test('a desktop without companion configuration publishes its own catalog after Friends sign-in', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-mobile-discovery-'));
  const codes = new Map();
  const changes = new EventEmitter();
  let published;
  let app;
  const friends = await openFriendsService({ dataDir: join(directory, 'friends'),
    sendCode: (email, code) => { codes.set(email, code); } });
  t.after(async () => {
    try { await app?.close(); } finally {
      await friends.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  app = await createPersonalServer({ dataDir: join(directory, 'desktop'), port: 0, friendsOrigin: friends.origin,
    workspaceDiscovery: true, assistantManager: false,
    discoverLocalAgents: async () => ({ agents: [
      { id: 'codex', name: 'Codex', installed: true, auth: { status: 'configured' }, execution: { supported: true } },
      { id: 'pi', name: 'Pi', installed: false, auth: { status: 'unknown' }, execution: { supported: true } },
    ] }),
    async friendsFetch(url, options) {
      const response = await fetch(url, options);
      const input = JSON.parse(options?.body ?? 'null');
      if (input?.action === 'mobile-source-discover' && response.ok) {
        published = input;
        changes.emit('published');
      }
      return response;
    },
  });
  const address = await app.listen();
  const desktop = body => request('http://127.0.0.1:' + address.port + '/api/friends', body);
  const email = 'auto-owner@example.test';
  const start = await ok(desktop({ action: 'auth-start', email }));
  const owner = await ok(desktop({ action: 'auth-verify', challengeId: start.challengeId, code: codes.get(email), name: 'Owner' }));
  const catalog = await until(changes, 'published', () => published);
  assert.equal(catalog.actorCode, owner.profile.code);
  assert.ok(catalog.sourceId.startsWith('mac-'));
  assert.equal(catalog.sourceOrigin, undefined);
  assert.ok(catalog.agents.some(agent => agent.name === 'Codex'));
  assert.ok(!catalog.agents.some(agent => agent.name === 'Pi'));
  assert.equal(app.mobileCompanion, null);
});

test('signed-in iPhone and Web use an unconfigured Mac Agent on its original thread', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentroom-account-workspace-'));
  const codes = new Map();
  let clock = Date.now();
  let friends, mac;
  t.after(async () => {
    try { await mac?.close(); } finally {
      await friends?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  friends = await openFriendsService({ dataDir: join(directory, 'friends'), clock: () => clock,
    sendCode: (email, code) => { codes.set(email, code); } });
  const endpoint = friends.origin + '/api/friends';
  const email = 'automatic-access-owner@example.test';
  const action = (action, fields, { token, cookie } = {}) => request(endpoint, { action, ...fields }, {
    token, headers: { Origin: friends.origin, ...(cookie && { Cookie: cookie }) },
  });
  async function login(address, browser = false) {
    const credentials = browser ? {} : { token: token() };
    const { challengeId } = await ok(action('auth-start', { email: address }, credentials));
    const verified = await action('auth-verify', { challengeId, code: codes.get(address), name: 'Fixture Account' }, credentials);
    assert.equal(verified.status, 200);
    clock += 61_000;
    const { profile, sessionToken } = verified.body;
    return { actorCode: profile.code, ...(browser ? { cookie: verified.cookie.split(';')[0] } : { token: sessionToken }) };
  }
  const phone = await login(email);
  const secondDevice = await login(email);
  const web = await login(email, true);
  const stranger = await login('automatic-access-outsider@example.test');
  let invocations = 0;
  mac = await createPersonalServer({
    dataDir: join(directory, 'mac'), port: 0, friendsOrigin: friends.origin,
    workspaceDiscovery: true, assistantManager: false,
    discoverLocalAgents: async () => ({ agents: [{ id: 'pi', name: 'Pi', installed: true,
      auth: { status: 'configured' }, execution: { supported: true } }] }),
    executeLocalAgent: async () => { invocations++; return { markdown: 'Reply from the source Mac' }; },
  });
  const local = await mac.listen();
  const desktop = (path, body) => request('http://127.0.0.1:' + local.port + '/api' + path, body);
  const start = await ok(desktop('/friends', { action: 'auth-start', email }));
  const owner = await ok(desktop('/friends', { action: 'auth-verify', challengeId: start.challengeId, code: codes.get(email) }));
  const actorCode = owner.profile.code;
  assert.equal(phone.actorCode, actorCode);
  assert.equal(web.actorCode, actorCode);
  assert.equal((await desktop('/mobile/v1/state')).status, 404);
  await ok(desktop('/contacts/local', { agentIds: ['pi'], clientId: randomUUID() }));
  const connector = mac.store.put('connection', { id: 'fixture-connector', name: 'Fixture connector', type: 'a2a', url: 'https://connector.example.test' });
  const connectorId = 'connection_' + connector.id;
  const imported = mac.store.put('connection', { id: 'fixture-imported', name: 'Imported Agent', type: 'a2a', url: 'https://peer.example.test/agent',
    node: { id: 'peer-device', name: 'Peer Mac', agentId: 'shared-agent', origin: 'https://peer.example.test' } });
  const importedId = 'connection_' + imported.id;
  await ok(desktop('/contacts'));
  await ok(desktop('/chats', { kind: 'direct', memberIds: [connectorId], clientId: randomUUID() }));
  const importedChat = await ok(desktop('/chats', { kind: 'direct', memberIds: [importedId], clientId: randomUUID() }));
  const agentId = 'agent_pi';
  const original = await ok(desktop('/chats', { kind: 'direct', memberIds: [agentId], clientId: randomUUID() }));

  const catalog = await eventually(() => action('mobile-source-list', { includeDiscovered: true }, phone), reply =>
    !!reply.body.sources?.some(source => source.webChat?.online && source.agents.some(agent => agent.id === connectorId)));
  const source = catalog.body.sources.find(source => source.webChat?.online && source.agents.some(agent => agent.id === connectorId));
  assert.ok(source.agents.some(agent => agent.id === agentId));
  assert.ok(source.agents.every(agent => agent.id !== importedId));
  assert.equal(source.origin, undefined);
  const scope = { actorCode, sourceId: source.id };
  const indexed = await eventually(() => action('owned-agent-thread-index', { actorCode }, phone), reply =>
    !!reply.body.threads?.some(thread => thread.sourceId === source.id && thread.id === original.id));
  assert.ok(indexed.body.threads.every(thread => thread.id !== importedChat.id));
  const webCatalog = await ok(action('owned-agent-sources', { actorCode }, web));
  const webSource = webCatalog.sources.find(item => item.id === source.id);
  assert.deepEqual(webSource?.webChat, { online: true });
  assert.equal(webSource.webApprovalPreview, undefined);
  assert.deepEqual((await ok(action('mobile-source-list', { includeDiscovered: true }, stranger))).sources, []);
  const opening = { agentId, operation: 'open', clientId: randomUUID() };
  assert.equal((await action('owned-workspace-submit', { ...scope, ...opening }, stranger)).status, 409);
  assert.equal((await action('owned-workspace-submit', { ...scope, ...opening, actorCode: stranger.actorCode }, stranger)).status, 404);
  assert.equal((await action('owned-workspace-claim', { ...scope, epoch: clock + 1, claim: token() }, phone)).status, 404);

  async function run(command, device) {
    const { requestId } = await ok(action('owned-workspace-submit', { ...scope, agentId, ...command }, device));
    const result = await eventually(() => action('owned-workspace-result', { ...scope, requestId }, device),
      reply => reply.body.state === 'complete');
    assert.equal(result.body.thread.id, original.id);
    return { requestId, thread: result.body.thread };
  }
  const opened = await run(opening, phone);
  assert.equal((await action('owned-workspace-result', { ...scope, requestId: opened.requestId }, secondDevice)).status, 404);
  assert.equal((await action('owned-workspace-result', { ...scope, requestId: opened.requestId }, web)).status, 404);
  const send = { operation: 'send', threadId: original.id, clientId: randomUUID(), text: 'Continue from iPhone' };
  await run(send, phone);
  await run(send, phone);
  const current = await eventually(() => desktop('/threads/' + original.id), reply =>
    !!reply.body.messages?.some(message => message.role === 'assistant' && message.text === 'Reply from the source Mac'));
  assert.equal(current.body.messages.filter(message => message.text === send.text).length, 1);
  assert.equal(invocations, 1);
  const webRead = await run({ operation: 'read', threadId: original.id, clientId: randomUUID() }, web);
  assert.ok(webRead.thread.messages.some(message => message.text === 'Reply from the source Mac'));
  assert.equal(current.body.readSequence, 1);
  assert.equal(current.body.readBaseline, 0);
  assert.equal(current.body.readHeadMessageId, current.body.messages.find(message => message.role === 'assistant').id);
  assert.equal(webRead.thread.readSequence, 1);
  assert.equal(webRead.thread.readBaseline, 0);
  const updatedIndex = await eventually(() => action('owned-agent-thread-index', { actorCode }, phone), reply =>
    reply.body.threads?.some(thread => thread.id === original.id && thread.readSequence === 1));
  assert.equal(updatedIndex.body.threads.find(thread => thread.id === original.id).readBaseline, 0);

  const key = `workspace/${source.id}/${original.id}`;
  const nativeRead = fields => desktop('/friends', { action: 'conversation-read', actorCode, key, ...fields });
  const accountRead = (device, fields) => action('conversation-read', { actorCode, key, ...fields }, device);
  const accountState = device => ok(request(endpoint, undefined, {
    token: device.token, headers: { Origin: friends.origin, ...(device.cookie && { Cookie: device.cookie }) },
  }));
  const readState = async state => (await state).conversationReads.find(read => read.key === key);
  assert.deepEqual((await ok(nativeRead({ operation: 'mark-read', version: 0, sequence: 1 }))).read,
    { key, version: 1, manualUnread: false, sequence: 1 });
  const manual = (await ok(accountRead(phone, { operation: 'mark-unread', version: 1 }))).read;
  assert.deepEqual(manual, { key, version: 2, manualUnread: true, sequence: 1 });
  assert.deepEqual(await readState(ok(desktop('/friends'))), manual);
  assert.deepEqual(await readState(accountState(web)), manual);

  // Web already has this conversation open. A later focused automatic
  // acknowledgement updates the message position and leaves the reminder.
  await run({ ...send, clientId: randomUUID(), text: 'A second message while Web is open' }, phone);
  await eventually(() => action('owned-agent-thread-index', { actorCode }, phone), reply =>
    reply.body.threads?.some(thread => thread.id === original.id && thread.readSequence === 2));
  const nextWebRead = await run({ operation: 'read', threadId: original.id, clientId: randomUUID() }, web);
  assert.equal(nextWebRead.thread.readSequence, 2);
  const observed = (await ok(accountRead(web, { operation: 'observe', sequence: nextWebRead.thread.readSequence }))).read;
  assert.deepEqual(observed, { key, version: 2, manualUnread: true, sequence: 2 });
  assert.deepEqual((await ok(accountRead(web, { operation: 'open', version: 1 }))).read, observed);
  assert.deepEqual(await readState(ok(desktop('/friends'))), observed);
  assert.deepEqual(await readState(accountState(phone)), observed);
  const reopened = (await ok(accountRead(web, { operation: 'open', version: 2 }))).read;
  assert.deepEqual(reopened, { key, version: 3, manualUnread: false, sequence: 2 });
  assert.deepEqual(await readState(ok(desktop('/friends'))), reopened);
  assert.deepEqual(await readState(accountState(phone)), reopened);

  const sessions = await ok(action('auth-sessions', { actorCode }, phone));
  const phoneSession = sessions.sessions.find(session => session.current);
  assert.ok(phoneSession);
  await ok(action('auth-revoke-session', { actorCode, sessionId: phoneSession.id }, web));
  assert.equal((await action('owned-workspace-result', { ...scope, requestId: opened.requestId }, phone)).status, 401);
  assert.equal((await action('owned-workspace-submit', { ...scope, ...opening }, phone)).status, 401);
  await run({ ...opening, clientId: randomUUID() }, secondDevice);

  await ok(action('owned-agent-source-remove', scope, web));
  assert.equal((await action('owned-workspace-submit', { ...scope, ...opening }, secondDevice)).status, 404);
  assert.equal((await action('owned-workspace-submit', { ...scope, ...opening }, web)).status, 404);
  assert.equal((await ok(desktop('/threads/' + original.id))).id, original.id);
});
