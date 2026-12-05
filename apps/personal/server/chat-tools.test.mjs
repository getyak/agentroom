import { bindChatAttachments, readChatAttachment, stageChatAttachment } from './chat-attachments.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalStore } from './store.mjs';
import { Messenger } from './messenger.mjs';
import { ChatTools, CHAT_TOOLS } from './chat-tools.mjs';
import { threadContext } from './runtime.mjs';
import { Decisions } from './decisions.mjs';
import { CreationService } from './creation-service.mjs';
import { createOwnedRoomApprovals } from './owned-workspace-approval.mjs';

function fixture(t, localAgentId = 'codex', actorId = 'planner') {
  const dir = mkdtempSync(join(tmpdir(), 'agentroom-chat-tools-')), store = new PersonalStore(dir), messenger = new Messenger(store);
  for (const [id, name] of [['planner', '规划师'], ['writer', '编辑'], ['hidden', '未采用']]) store.put('contact', {
    id, name, handle: id, kind: 'agent', added: id !== 'hidden', binding: { type: 'local', localAgentId }, version: 1, instructions: 'PRIVATE_INSTRUCTIONS', profile: null,
  });
  store.put('contact', { id: 'friend', name: '朋友', handle: 'friend', kind: 'human', version: 1 });
  const thread = messenger.createChat({ kind: 'direct', memberIds: [actorId] });
  thread.messages.push({ id: 'input', role: 'user', text: '帮我建群', contactId: 'self', recipientIds: thread.memberIds, attachments: [] });
  thread.runs.push({ id: 'run', mode: 'codex', localAgentId, contactId: actorId, contactSnapshot: { id: actorId, name: actorId },
    status: 'running', messageId: 'input', memoryIds: [], artifactReads: [], participantSnapshot: thread.memberIds.map(id => ({ id })), participantMemberships: structuredClone(thread.members) });
  store.put('thread', thread);
  const tools = new ChatTools(store, messenger), context = { threadId: thread.id, runId: 'run' };
  const decisions = new Decisions(store, { chatTools: tools });
  t.after(async () => { await tools.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  let n = 0;
  const call = (name, args = {}, key = `call-${++n}`) => tools.call(context, name, args, key);
  const approve = result => decisions.respond(result.decisionId, { clientId: `approve-${result.decisionId}`, version: 1, choice: 'approve' }, { type: 'owner' });
  return { store, messenger, thread, tools, context, call, approve, decisions };
}

test('directory exposes adopted public identities, not instructions, bindings or credentials', t => {
  const f = fixture(t), result = f.call('list_contacts');
  assert.deepEqual(result.contacts.map(c => c.id).sort(), ['friend', 'planner', 'self', 'writer']);
  assert.equal(result.contacts.find(c => c.id === 'friend').availability, 'local_only');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_INSTRUCTIONS|binding|credential/);
  assert.equal(CHAT_TOOLS.length, 9);
});

test('guest and legacy group identities stay out of global discovery and invitations', t => {
  const f = fixture(t);
  for (const flag of ['externalGuest', 'groupLegacy']) f.store.put('contact', { id: flag, handle: flag, name: flag, kind: 'agent', [flag]: true });
  assert.ok(!f.call('list_contacts').contacts.some(c => ['externalGuest', 'groupLegacy'].includes(c.id)));
  for (const contactId of ['externalGuest', 'groupLegacy']) assert.throws(() => f.call('create_room', { name: '不可邀请', memberIds: [contactId] }), e => e.code === 'contact_not_available');
});

test('pending private actions cannot cross a publication or replacement invitation boundary', t => {
  const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: '目标', memberIds: ['planner', 'writer'] });
  const pending = f.call('send_message', { roomId: target.id, text: '私有资料' });
  f.store.put('play_room', { id: 'published', threadId: target.id, state: 'published', scopeVersion: 1 });
  assert.throws(() => f.approve(pending), e => e.code === 'chat_scope_changed');
  assert.equal(f.store.require('thread', target.id).messages.length, 0);
  assert.throws(() => f.call('send_message', { roomId: target.id, text: '另一个申请' }), e => e.code === 'room_not_visible');
  f.store.put('play_room', { ...f.store.require('play_room', 'published'), closedAt: 'closed' });
  assert.throws(() => f.approve(pending), e => e.code === 'chat_scope_changed');
  const sourcePending = f.call('create_room', { name: '候选群', memberIds: ['writer'] });
  f.store.put('play_room', { id: 'source-public', threadId: f.thread.id, state: 'published', scopeVersion: 1 });
  assert.throws(() => f.approve(sourcePending), e => e.code === 'chat_scope_changed');
});

test('group request is attributed and creates nothing before owner approval; duplicate approval creates one room', t => {
  const f = fixture(t), result = f.call('create_room', { name: '尼泊尔旅行', memberIds: ['writer'], text: '来规划路线' }, 'create-once');
  assert.equal(result.status, 'pending_approval'); assert.equal(f.store.list('thread').length, 1);
  assert.deepEqual(f.call('create_room', { name: '尼泊尔旅行', memberIds: ['writer'], text: '来规划路线' }, 'create-once'), result);
  f.store.updateThread(f.thread.id, thread => { thread.runs[0].status = 'completed'; });
  f.approve(result); f.approve(result);
  const group = f.store.list('thread').find(thread => thread.kind === 'group');
  assert.deepEqual(group.memberIds.sort(), ['self', 'planner', 'writer'].sort());
  assert.equal(group.messages[0].contactId, 'planner'); assert.equal(group.runs.length, 0);
  const decision = f.store.require('thread', f.thread.id).decisions[0];
  assert.equal(decision.result.threadId, group.id); assert.equal(decision.actionState, 'completed');
});

test('rejection has no side effects and callers cannot self-approve', t => {
  const f = fixture(t), result = f.call('create_room', { name: '研究', memberIds: ['writer'] });
  assert.throws(() => f.decisions.respond(result.decisionId, { clientId: 'agent-approval', version: 1, choice: 'approve' }, { type: 'agent' }), e => e.code === 'not_approver');
  f.decisions.respond(result.decisionId, { clientId: 'reject-once', version: 1, choice: 'reject' }, { type: 'owner' });
  assert.equal(f.store.list('thread').length, 1);
});

test('Web room approval binds the exact local room and reports only its durable decision receipt', t => {
  const f = fixture(t);
  const local = createOwnedRoomApprovals({ store: f.store, decisions: f.decisions,
    availableAgent: id => f.store.get('contact', id), threadAgent: thread => thread?.kind === 'direct' ? 'planner' : null });
  const detail = decisionId => local.detail({ threadId: f.thread.id, agentId: 'planner', decisionId });
  const pending = f.call('create_room', { name: '本机协作', memberIds: ['writer'] });
  const unsafe = f.call('create_room', { name: '附带消息', memberIds: ['writer'], text: 'SECRET_TRANSCRIPT' });
  const unsafeTitle = f.call('create_room', { name: '/private/path', memberIds: ['writer'] });
  assert.deepEqual(detail(unsafe.decisionId), { unavailable: true });
  assert.deepEqual(detail(unsafeTitle.decisionId), { unavailable: true });
  const review = detail(pending.decisionId);
  assert.deepEqual(review.approvalDetail, { id: pending.decisionId, threadId: f.thread.id, agentId: 'planner', version: 1,
    kind: 'create-local-group', title: '本机协作', members: [{ id: 'planner', name: '规划师' }, { id: 'self', name: '本人' }, { id: 'writer', name: '编辑' }] });
  assert.doesNotMatch(JSON.stringify(review), /PRIVATE_INSTRUCTIONS|SECRET_TRANSCRIPT|binding|credential/);
  const command = { threadId: f.thread.id, agentId: 'planner', decisionId: pending.decisionId, version: 1,
    choice: 'approve', reviewTag: review.reviewTag, receiptKey: 'a'.repeat(64) };
  assert.equal(local.replay(command), undefined);
  const received = local.answer(command);
  assert.equal(received.approvalReceipt.state, 'recorded');
  assert.equal(received.approvalReceipt.version, 2);
  assert.deepEqual(local.replay(command), received);
  assert.deepEqual(local.answer(command), received);
  assert.deepEqual(local.answer({ ...command, receiptKey: 'b'.repeat(64) }), { approvalReceipt: { state: 'changed' } });
  const rooms = f.store.list('thread').filter(thread => thread.kind === 'group');
  assert.equal(rooms.length, 1);
  assert.deepEqual(rooms[0].messages, []);
  assert.deepEqual(rooms[0].runs, []);

  const native = f.call('create_room', { name: '本机先处理', memberIds: ['writer'] });
  const before = detail(native.decisionId);
  f.decisions.respond(native.decisionId, { clientId: 'native-decision', version: 1, choice: 'reject' }, { type: 'owner' });
  assert.deepEqual(local.answer({ ...command, decisionId: native.decisionId, reviewTag: before.reviewTag, receiptKey: 'c'.repeat(64) }),
    { approvalReceipt: { state: 'changed' } });

  const drift = f.call('create_room', { name: '成员有变化', memberIds: ['writer'] });
  const old = detail(drift.decisionId);
  f.store.put('contact', { ...f.store.require('contact', 'writer'), name: '改名的编辑' });
  assert.deepEqual(local.answer({ ...command, decisionId: drift.decisionId, reviewTag: old.reviewTag, receiptKey: 'd'.repeat(64) }),
    { approvalReceipt: { state: 'changed' } });
});

test('stopped runs, changed bindings, bad schemas and reused call IDs fail closed', t => {
  const f = fixture(t);
  f.call('create_room', { name: '研究', memberIds: ['writer'] }, 'one');
  assert.throws(() => f.call('create_room', { name: '不同群', memberIds: ['writer'] }, 'one'), e => e.code === 'idempotency_conflict');
  assert.throws(() => f.call('create_room', { name: '研究', memberIds: ['hidden'] }), e => e.status === 403);
  assert.throws(() => f.call('list_contacts', { arbitrary: true }), e => e.code === 'invalid_tool_input');
  f.store.updateThread(f.thread.id, thread => { thread.runs[0].status = 'cancelled'; });
  assert.throws(() => f.call('list_contacts'), e => e.status === 403);
});

test('pending actions reject source membership and target identity changes', t => {
  const f = fixture(t), result = f.call('create_room', { name: '研究', memberIds: ['writer'] });
  f.store.put('contact', { ...f.store.require('contact', 'writer'), binding: { type: 'local', localAgentId: 'pi' } });
  assert.throws(() => f.approve(result), e => e.code === 'chat_scope_changed');
  assert.equal(f.store.list('thread').length, 1);
});

test('shared-room reads honor all audience join boundaries and accepted input cutoff', t => {
  const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: '共同研究', memberIds: ['planner', 'writer'] });
  target.messages = [
    { id: 'old', role: 'user', text: 'OLD_PRIVATE', recipientIds: target.memberIds, attachments: [] },
    { id: 'new', role: 'user', text: '新资料', recipientIds: target.memberIds, attachments: [] },
  ];
  target.members.find(m => m.contactId === 'self').visibleAfterMessageId = 'old'; f.store.put('thread', target);
  const result = f.call('read_messages', { roomId: target.id });
  assert.deepEqual(result.messages.map(m => m.id), ['new']);
  f.store.updateThread(f.thread.id, thread => { thread.messages.push({ id: 'later', role: 'user', text: 'FUTURE_PRIVATE', recipientIds: thread.memberIds }); });
  assert.doesNotMatch(JSON.stringify(f.call('read_messages')), /FUTURE_PRIVATE/);
  f.store.updateThread(target.id, thread => { thread.members.find(m => m.contactId === 'self').membershipId = 'rejoined'; });
  assert.throws(() => f.tools.assertPublishable(f.context), e => e.code === 'chat_scope_changed');
});

test('owned Agent group audiences discover owner groups without gaining history access', t => {
  const f = fixture(t), secret = f.messenger.createChat({ kind: 'group', title: 'PRIVATE_ROOM', memberIds: ['planner', 'friend'] });
  f.store.updateThread(f.thread.id, thread => {
    thread.kind = 'group'; thread.memberIds.push('writer'); thread.members.push({ contactId: 'writer', membershipId: 'writer-member', visibleAfterMessageId: null });
    thread.runs[0].participantMemberships = structuredClone(thread.members); thread.runs[0].participantSnapshot.push({ id: 'writer' }); thread.messages[0].recipientIds.push('writer');
  });
  assert.match(JSON.stringify(f.call('list_rooms')), /PRIVATE_ROOM/);
  assert.throws(() => f.call('read_messages', { roomId: secret.id }), e => e.status === 403);
});

for (const agent of ['codex', 'claude', 'pi']) for (const actor of ['planner', 'writer']) test(`${agent}/${actor} discovers unjoined owner groups and members without reading or joining`, t => {
  const f = fixture(t, agent, actor), peer = actor === 'planner' ? 'writer' : 'planner';
  const target = f.messenger.createChat({ kind: 'group', title: '目录群聊', memberIds: [peer, 'friend'] });
  target.messages.push({ id: 'hidden-history', text: 'PRIVATE_GROUP_BODY', role: 'user', recipientIds: target.memberIds }); f.store.put('thread', target);
  const otherDM = f.messenger.createChat({ kind: 'direct', memberIds: [peer] });
  const foreign = f.messenger.createChat({ kind: 'group', title: 'NOT_OWNER_GROUP', memberIds: [peer, 'friend'] });
  foreign.memberIds = foreign.memberIds.filter(id => id !== 'self'); foreign.members = foreign.members.filter(m => m.contactId !== 'self'); f.store.put('thread', foreign);
  const listed = f.call('list_rooms');
  assert.deepEqual(listed.rooms.find(room => room.id === target.id), { id: target.id, name: '目录群聊', kind: 'group', version: 1, memberCount: 3, joined: false, canReadMessages: false });
  assert.ok(!listed.rooms.some(room => [otherDM.id, foreign.id].includes(room.id)));
  const members = f.call('get_room_members', { roomId: target.id });
  assert.deepEqual(members.members.map(m => m.id).sort(), ['self', peer, 'friend'].sort());
  assert.equal(members.joined, false); assert.equal(members.canReadMessages, false);
  assert.doesNotMatch(JSON.stringify({ listed, members }), /PRIVATE_GROUP_BODY|PRIVATE_INSTRUCTIONS|binding|credential/);
  for (const name of ['read_messages', 'search_messages']) assert.throws(() => f.call(name, { roomId: target.id, ...(name === 'search_messages' ? { query: 'PRIVATE' } : {}) }), e => e.code === 'room_not_visible');
  assert.throws(() => f.call('send_message', { roomId: target.id, text: '不能直接发' }), e => e.code === 'room_not_visible');
  assert.throws(() => f.call('add_room_member', { roomId: target.id, contactId: actor }), e => e.code === 'room_not_visible');
  assert.equal(f.store.require('thread', target.id).messages.length, 1);
  assert.equal(f.store.require('thread', target.id).memberIds.includes(actor), false);
  assert.doesNotThrow(() => f.tools.assertPublishable(f.context));
});

test('owner group directory pagination reaches every group and rejects invisible cursors', t => {
  const f = fixture(t);
  for (let i = 0; i < 57; i++) f.messenger.createChat({ kind: 'group', title: `目录-${i}`, memberIds: ['writer', 'friend'] });
  const first = f.call('list_rooms', { query: '目录-' }); assert.equal(first.rooms.length, 50); assert.ok(first.nextAfter);
  const second = f.call('list_rooms', { query: '目录-', after: first.nextAfter }); assert.equal(second.rooms.length, 7); assert.equal(second.nextAfter, null);
  assert.equal(new Set([...first.rooms, ...second.rooms].map(room => room.id)).size, 57);
  assert.equal(f.call('list_rooms', { query: '目录-', limit: 1 }).rooms.length, 1);
  const privateDM = f.messenger.createChat({ kind: 'direct', memberIds: ['writer'] });
  assert.throws(() => f.call('list_rooms', { after: privateDM.id }), e => e.code === 'invalid_cursor');
});

test('mixed human, guest, legacy and unadopted audiences retain jointly visible directory scope', t => {
  for (const flag of ['human', 'externalGuest', 'groupLegacy', 'unadopted']) {
    const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: 'OWNER_DIRECTORY_PRIVATE', memberIds: ['planner', 'writer'] });
    const audience = { id: 'observer', kind: flag === 'human' ? 'human' : 'agent', name: '观察者', handle: 'observer', version: 1,
      ...(flag === 'unadopted' ? { added: false } : flag === 'human' ? {} : { [flag]: true }) };
    f.store.put('contact', audience);
    f.store.updateThread(f.thread.id, thread => {
      thread.kind = 'group'; thread.memberIds.push('observer'); thread.members.push({ contactId: 'observer', membershipId: 'observer-member', visibleAfterMessageId: null });
      thread.runs[0].participantMemberships = structuredClone(thread.members); thread.runs[0].participantSnapshot.push({ id: 'observer' });
    });
    assert.doesNotMatch(JSON.stringify(f.call('list_rooms')), /OWNER_DIRECTORY_PRIVATE/);
    assert.throws(() => f.call('get_room_members', { roomId: target.id }), e => e.code === 'room_not_visible');
  }
});

test('directory provenance permits owned Agents, preserves transcript boundaries and revokes changed ownership', t => {
  const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: '目录来源', memberIds: ['writer', 'friend'] });
  f.store.put('contact', { id: 'another', kind: 'agent', name: '另一个伙伴', handle: 'another', version: 1 });
  f.call('list_rooms', { query: '目录来源' });
  const dependencies = f.store.require('thread', f.thread.id).runs[0].chatToolReads;
  assert.equal(dependencies[0].scope, 'owner_group_directory');
  assert.equal(f.tools.canReadMessage({ chatToolReads: dependencies }, ['self', 'another']), true);
  assert.equal(f.tools.canReadMessage({ chatToolReads: dependencies }, ['self', 'planner', 'another', 'friend']), false);
  f.store.put('contact', { ...f.store.require('contact', 'another'), added: false });
  assert.equal(f.tools.canReadMessage({ chatToolReads: dependencies }, ['self', 'another']), false);
  f.store.updateThread(target.id, thread => { thread.memberIds = thread.memberIds.filter(id => id !== 'self'); thread.members = thread.members.filter(m => m.contactId !== 'self'); });
  assert.throws(() => f.tools.assertPublishable(f.context), e => e.code === 'chat_scope_changed');
});

test('published owner groups expose directory metadata only and directory permission changes block publication', t => {
  const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: '已发布目录', memberIds: ['writer', 'friend'] });
  f.store.put('play_room', { id: 'published-directory', threadId: target.id, state: 'published', scopeVersion: 1 });
  const listed = f.call('list_rooms', { query: '已发布目录' }); assert.equal(listed.rooms.length, 1); assert.equal(listed.rooms[0].canReadMessages, false);
  assert.equal(f.call('get_room_members', { roomId: target.id }).members.length, 3);
  assert.throws(() => f.call('read_messages', { roomId: target.id }), e => e.code === 'room_not_visible');
  f.store.put('contact', { ...f.store.require('contact', 'planner'), added: false });
  assert.throws(() => f.tools.assertPublishable(f.context), e => e.code === 'chat_scope_changed');
});

for (const adapter of ['acp_fixture']) test(`${adapter} receives the owner group directory in ordinary context without a tool transport`, t => {
  const f = fixture(t, adapter), target = f.messenger.createChat({ kind: 'group', title: '上下文群目录', memberIds: ['writer', 'friend'] });
  target.messages.push({ id: 'hidden', role: 'user', text: 'UNJOINED_PRIVATE_BODY', recipientIds: target.memberIds }); f.store.put('thread', target);
  if (adapter.startsWith('acp_')) f.store.updateThread(f.thread.id, thread => { thread.runs[0].executionSnapshot = { runtime: { protocol: 'acp' } }; });
  const thread = f.store.require('thread', f.thread.id), run = thread.runs[0];
  const context = threadContext(f.store, thread, run, { options: { chatTools: f.tools }, captureContextReads() {} });
  assert.equal(context.groupDirectory.rooms.length, 1); assert.equal(context.groupDirectory.metadataOnly, true);
  assert.equal(context.groupDirectory.rooms[0].id, target.id); assert.equal(context.groupDirectory.rooms[0].joined, false);
  assert.equal(context.groupDirectory.rooms[0].canReadMessages, false); assert.equal(context.groupDirectory.rooms[0].memberCount, 3);
  assert.equal(context.groupDirectory.complete, true); assert.equal(context.groupDirectory.totalGroups, 1);
  assert.doesNotMatch(JSON.stringify(context.groupDirectory), /UNJOINED_PRIVATE_BODY|PRIVATE_INSTRUCTIONS|binding|credential/);
  assert.equal(f.store.require('thread', thread.id).runs[0].chatToolReads[0].scope, 'owner_group_directory');
  assert.doesNotThrow(() => f.tools.assertPublishable(f.context));
  if (adapter.startsWith('acp_')) assert.throws(() => f.call('list_rooms'), e => e.code === 'chat_scope_changed');
});

test('directory metadata does not weaken transcript provenance when both are read', t => {
  const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: '正文来源', memberIds: ['planner', 'friend'] });
  f.store.put('contact', { id: 'another', kind: 'agent', name: '伙伴', version: 1 });
  f.call('get_room_members', { roomId: target.id });
  let dependencies = f.store.require('thread', f.thread.id).runs[0].chatToolReads;
  assert.equal(f.tools.canReadMessage({ chatToolReads: dependencies }, ['self', 'another']), true);
  f.call('read_messages', { roomId: target.id }); dependencies = f.store.require('thread', f.thread.id).runs[0].chatToolReads;
  assert.ok(dependencies.some(dep => !dep.scope));
  assert.equal(f.tools.canReadMessage({ chatToolReads: dependencies }, ['self', 'another']), false);
});

test('ACP directory projection has an explicit byte budget and completeness instead of silently truncating', t => {
  const f = fixture(t, 'acp_fixture');
  f.store.updateThread(f.thread.id, thread => { thread.runs[0].executionSnapshot = { runtime: { protocol: 'acp' } }; });
  for (let i = 0; i < 100; i++) f.messenger.createChat({ kind: 'group', title: `${'长'.repeat(75)}-${i}`, memberIds: ['writer', 'friend'] });
  const thread = f.store.require('thread', f.thread.id), context = threadContext(f.store, thread, thread.runs[0], { options: { chatTools: f.tools }, captureContextReads() {} });
  assert.equal(context.groupDirectory.totalGroups, 100); assert.equal(context.groupDirectory.complete, false);
  assert.ok(context.groupDirectory.rooms.length > 0 && context.groupDirectory.rooms.length < 100);
  assert.ok(Buffer.byteLength(JSON.stringify(context.groupDirectory)) < 16300);
  assert.ok(context.groupDirectory.rooms.every(room => !room.members && room.memberCount === 3));
});

test('Agent messages keep their sender and never wake other Agents; human delivery is not fabricated', t => {
  const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: '研究', memberIds: ['planner', 'writer'] });
  const sent = f.call('send_message', { roomId: target.id, text: '已完成研究' }); f.approve(sent);
  const saved = f.store.require('thread', target.id);
  assert.equal(saved.messages[0].contactId, 'planner'); assert.equal(saved.messages[0].role, 'assistant'); assert.equal(saved.runs.length, 0);
  assert.throws(() => f.call('send_direct_message', { contactId: 'friend', text: '你好' }), e => e.code === 'human_delivery_unavailable');
  const dm = f.call('send_direct_message', { contactId: 'writer', text: '请看研究' }); f.approve(dm);
  const room = f.store.list('thread').find(thread => thread.agentDirect?.fromContactId === 'planner');
  assert.deepEqual(room.memberIds.sort(), ['self', 'planner', 'writer'].sort()); assert.equal(room.messages[0].contactId, 'planner');
});

test('invites require a current group version and preserve the post-join history boundary', t => {
  const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: '研究', memberIds: ['planner', 'friend'] });
  target.messages.push({ id: 'private-before', role: 'assistant', text: '加入前', recipientIds: target.memberIds }); f.store.put('thread', target);
  const request = f.call('add_room_member', { roomId: target.id, contactId: 'writer', version: 1 });
  f.approve(request);
  const saved = f.store.require('thread', target.id);
  assert.equal(saved.version, 2); assert.equal(saved.members.find(m => m.contactId === 'writer').visibleAfterMessageId, 'private-before');
});

test('a stale source membership blocks approval; cancelled runs cannot approve old actions', t => {
  const f = fixture(t), request = f.call('create_room', { name: '研究', memberIds: ['writer'] });
  f.store.updateThread(f.thread.id, thread => { thread.members[0].membershipId = 'rejoined'; });
  assert.throws(() => f.approve(request), e => e.code === 'chat_scope_changed');
  assert.equal(f.store.list('thread').length, 1);
  const other = fixture(t), pending = other.call('create_room', { name: '研究', memberIds: ['writer'] });
  other.store.updateThread(other.thread.id, thread => { thread.runs[0].status = 'cancelled'; });
  assert.throws(() => other.approve(pending), e => e.code === 'inactive_decision');
});

test('completed chat action receipts survive recovery while the source model is still running', t => {
  const f = fixture(t), pending = f.call('create_room', { name: '研究', memberIds: ['writer'] }); f.approve(pending);
  f.store.recover();
  const decision = f.store.require('thread', f.thread.id).decisions[0];
  assert.equal(decision.actionState, 'completed'); assert.equal(decision.deliveryState, 'delivered'); assert.equal(decision.verificationState, 'verified');
  assert.equal(f.store.list('thread').filter(t => t.kind === 'group').length, 1);
});

test('artifact scope is frozen and checked before proposing and again before approving chat writes', t => {
  const f = fixture(t); let allowed = false;
  f.tools.options.creation = { readDependenciesAllowed: () => allowed };
  f.store.updateThread(f.thread.id, thread => { thread.runs[0].artifactReads = [{ artifactId: 'private-artifact', revisionId: 'rev-1', paths: ['private.md'] }]; });
  assert.throws(() => f.call('create_room', { name: '研究', memberIds: ['writer'], text: 'PRIVATE_ARTIFACT' }), e => e.code === 'artifact_scope_changed');
  allowed = true;
  const pending = f.call('create_room', { name: '研究', memberIds: ['writer'], text: 'PRIVATE_ARTIFACT' });
  allowed = false;
  assert.throws(() => f.approve(pending), e => e.code === 'artifact_scope_changed');
  assert.equal(f.store.list('thread').length, 1);
});

test('approved exact-text forwarding is readable and propagates its revocable provenance into later replies', t => {
  const f = fixture(t); f.call('read_messages');
  const pending = f.call('send_direct_message', { contactId: 'writer', text: '批准分享的摘要' }); f.approve(pending);
  const target = f.store.list('thread').find(t => t.agentDirect);
  const sent = target.messages[0];
  assert.ok(f.tools.canReadMessage(sent, target.memberIds));
  const forwarded = { ...sent, id: 'derived-reply', chatActionId: undefined };
  assert.ok(f.tools.canReadMessage(forwarded, target.memberIds));
  target.members[0].membershipId = 'rejoined'; f.store.put('thread', target);
  assert.equal(f.tools.canReadMessage(sent, target.memberIds), false);
  assert.equal(f.tools.canReadMessage(forwarded, target.memberIds), false);
});

test('later thread context excludes replies and reactions whose source room membership changed', t => {
  const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: '来源', memberIds: ['planner', 'friend'] });
  target.messages.push({ id: 'visible-source', role: 'user', text: '资料', recipientIds: target.memberIds }); f.store.put('thread', target);
  f.call('read_messages', { roomId: target.id });
  const dependencies = f.store.require('thread', f.thread.id).runs[0].chatToolReads;
  f.store.updateThread(f.thread.id, thread => {
    thread.runs[0].status = 'completed';
    thread.messages.push({ id: 'derived', role: 'assistant', text: 'DERIVED_PRIVATE', contactId: 'planner', recipientIds: thread.memberIds, chatToolReads: dependencies });
    thread.messages[0].reactions = [{ emoji: '👍', contactId: 'planner', recipientIds: thread.memberIds, chatToolReads: dependencies }];
    thread.messages.push({ id: 'next-input', role: 'user', text: '下一条', recipientIds: thread.memberIds });
    thread.runs.push({ ...thread.runs[0], id: 'next-run', status: 'running', messageId: 'next-input', chatToolReads: [] });
  });
  f.store.updateThread(target.id, thread => { thread.members[0].membershipId = 'rejoined'; });
  const thread = f.store.require('thread', f.thread.id), run = thread.runs.at(-1);
  const context = threadContext(f.store, thread, run, { options: { chatTools: f.tools }, captureContextReads() {} });
  assert.doesNotMatch(JSON.stringify(context), /DERIVED_PRIVATE|👍/);
});

test('only durably prepared, unsent remote continuations are requeued after recovery', t => {
  const f = fixture(t);
  f.store.updateThread(f.thread.id, thread => Object.assign(thread.runs[0], { mode: 'connection', phase: 'prepare', deliveryState: 'not_sent', externalTaskId: null,
    remoteToolRound: 1, remoteToolResults: [{}], remoteRounds: [{}] }));
  f.store.recover(); assert.equal(f.store.require('thread', f.thread.id).runs[0].status, 'queued');
});

test('scheduled runs can publish valid inherited reads but cannot initiate chat tool calls', t => {
  const f = fixture(t); f.call('read_messages');
  f.store.updateThread(f.thread.id, thread => { thread.runs[0].agentSchedule = { mode: 'autonomous' }; });
  assert.doesNotThrow(() => f.tools.assertPublishable(f.context));
  assert.throws(() => f.call('read_messages'), e => e.code === 'inactive_chat_tool');
});

test('chat-source revocation blocks creation cards and already approved work through the shared authorization gate', async t => {
  const f = fixture(t), creation = new CreationService(f.store, { chatTools: f.tools });
  t.after(() => creation.close());
  const target = f.messenger.createChat({ kind: 'group', title: '来源', memberIds: ['planner', 'friend'] });
  target.messages.push({ id: 'visible', role: 'user', text: '资料', recipientIds: target.memberIds }); f.store.put('thread', target);
  f.call('read_messages', { roomId: target.id });
  const dependencies = f.store.require('thread', f.thread.id).runs[0].chatToolReads;
  assert.equal(creation.canPublishConversation(f.thread.id, 'run'), true);
  f.store.put('collaboration', { id: 'work', chatToolReads: dependencies });
  f.store.put('capability_grant', { id: 'grant', workId: 'work', threadId: f.thread.id, audienceIds: f.thread.memberIds });
  f.store.updateThread(target.id, thread => { thread.members[0].membershipId = 'rejoined'; });
  assert.equal(creation.canPublishConversation(f.thread.id, 'run'), false);
  assert.equal(creation.cardAllowed(f.thread.id, 'run', f.thread.memberIds), false);
  assert.throws(() => creation.grant({ grantId: 'grant', contactId: 'planner' }), e => e.code === 'grant_revoked');
});

test('message previews and remote transcripts have explicit text budgets', t => {
  const f = fixture(t), target = f.messenger.createChat({ kind: 'group', title: '长资料', memberIds: ['planner', 'friend'] });
  target.messages = Array.from({ length: 30 }, (_, i) => ({ id: `long-${i}`, role: 'user', text: '长'.repeat(3000), recipientIds: target.memberIds })); f.store.put('thread', target);
  const page = f.call('read_messages', { roomId: target.id, limit: 50 });
  assert.ok(JSON.stringify(page).length < 30000); assert.ok(page.nextBefore); assert.ok(page.messages.some(m => m.truncated));
  const history = Array.from({ length: 8 }, (_, i) => ({ callId: `call-${i}`, result: { text: '长'.repeat(24000) } }));
  const bounded = f.tools.remoteResults(history);
  assert.ok(JSON.stringify(bounded.results).length < 40000); assert.equal(bounded.omitted, 7);
});


test('attachment reader is scoped to the current accepted message', t => {
  const f = fixture(t);
  const previous = { id: 'previous', role: 'user', contactId: 'self', recipientIds: f.thread.memberIds, attachments: [] };
  const attach = (message, name, text) => {
    const attachment = stageChatAttachment(f.store, f.thread.id, { name, mime: 'application/octet-stream', data: Buffer.from(text).toString('base64') });
    message.attachments.push({ ...attachment, id: name });
    bindChatAttachments(f.store, f.thread.id, message);
  };
  attach(previous, 'old', 'history');
  const current = f.thread.messages[0];
  attach(current, 'current', 'a'.repeat(11999) + '你好');
  f.thread.messages.unshift(previous);
  f.store.put('thread', f.thread);
  assert.deepEqual(f.tools.attachmentTools(f.context).map(tool => tool.name), ['read_message_attachment', 'reply_with_files']);
  assert.throws(() => f.tools.readMessageAttachment(f.context, { attachmentId: 'old', encoding: 'base64' }), { code: 'attachment_not_found' });
  const first = f.tools.readMessageAttachment(f.context, { attachmentId: 'current', encoding: 'utf8' });
  assert.equal(first.text.length, 11999);
  const rest = f.tools.readMessageAttachment(f.context, { attachmentId: 'current', offset: first.nextOffset, encoding: 'utf8' });
  assert.equal(rest.text, '你好');
  assert.equal(rest.nextOffset, null);
});

function attachAcceptedFiles(f) {
  const message = f.thread.messages[0];
  for (const [name, text] of [['itinerary.txt', 'synthetic route'], ['map.bin', 'synthetic map']]) {
    const attachment = stageChatAttachment(f.store, f.thread.id, { name, mime: 'application/octet-stream', data: Buffer.from(text).toString('base64') });
    message.attachments.push({ ...attachment, id: name });
  }
  bindChatAttachments(f.store, f.thread.id, message);
  f.store.put('thread', f.thread);
  return message.attachments;
}

test('Agent file sharing freezes the exact approved files, preserves order and delivers once with its caption', t => {
  const f = fixture(t), files = attachAcceptedFiles(f);
  const target = f.messenger.createChat({ kind: 'group', title: '旅行群', memberIds: ['planner', 'writer'] });
  const pending = f.call('send_message', { roomId: target.id, text: '看这两份地图资料', attachmentIds: ['map.bin', 'itinerary.txt'] });
  assert.equal(f.store.require('thread', target.id).messages.length, 0);
  const preview = f.store.require('thread', f.thread.id).decisions[0].preview;
  assert.match(preview, /map\.bin/);
  assert.match(preview, /itinerary\.txt/);
  assert.doesNotMatch(preview, /synthetic route|synthetic map/);
  f.approve(pending); f.approve(pending);
  const saved = f.store.require('thread', target.id);
  assert.equal(saved.messages.length, 1);
  assert.equal(saved.runs.length, 0);
  const [message] = saved.messages;
  assert.equal(message.contactId, 'planner');
  assert.equal(message.text, '看这两份地图资料');
  assert.deepEqual(message.attachments.map(item => item.name), ['map.bin', 'itinerary.txt']);
  assert.notEqual(message.attachments[0].media.id, files[1].media.id);
  assert.equal(message.attachments[0].media.threadId, target.id);
  assert.equal(readChatAttachment(f.store, target.id, message.attachments[0].media.id, message.id).bytes.toString(), 'synthetic map');
  assert.throws(() => readChatAttachment(f.store, target.id, files[1].media.id), { code: 'attachment_not_found' });
});

test('Agent file sharing rejects unrelated, duplicate and changed sources and rolls back a partial copy', t => {
  const f = fixture(t), files = attachAcceptedFiles(f);
  const target = f.messenger.createChat({ kind: 'group', title: '旅行群', memberIds: ['planner', 'writer'] });
  const roomId = target.id;
  assert.throws(() => f.call('send_message', { roomId, attachmentIds: ['other-file'] }), { code: 'attachment_not_found' });
  assert.throws(() => f.call('send_message', { roomId, attachmentIds: ['map.bin', 'map.bin'] }), { code: 'invalid_tool_input' });
  const pending = f.call('send_message', { roomId, attachmentIds: ['itinerary.txt', 'map.bin'] });
  f.store.db.prepare('UPDATE chat_attachments SET bytes=? WHERE id=?').run(Buffer.from('Synthetic MAP'), files[1].media.id);
  assert.throws(() => f.approve(pending), { code: 'attachment_source_changed' });
  assert.equal(f.store.require('thread', target.id).messages.length, 0);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS count FROM chat_attachments WHERE thread_id=?').get(target.id).count, 0);
});

test('Agent can send a file without a caption to an adopted peer after approval', t => {
  const f = fixture(t);
  attachAcceptedFiles(f);
  const pending = f.call('send_direct_message', { contactId: 'writer', text: '', attachmentIds: ['itinerary.txt'] });
  f.approve(pending);
  const thread = f.store.list('thread').find(item => item.agentDirect?.toContactId === 'writer');
  assert.equal(thread.messages[0].text, '');
  assert.equal(thread.messages[0].attachments[0].name, 'itinerary.txt');
  assert.equal(thread.runs.length, 0);
});

test('Agent can propose generated text files with exact contents and send them with approved source files', t => {
  const f = fixture(t);
  attachAcceptedFiles(f);
  const pending = f.call('send_message', {
    text: '整理过的路线资料', attachmentIds: ['itinerary.txt'],
    files: [{ name: '.. .report.csv', text: 'stop,cost\nstation,12\n' }],
  });
  const trace = f.store.require('thread', f.thread.id);
  assert.equal(trace.messages.length, 1);
  assert.match(trace.decisions[0].preview, /生成文件 1 · report\.csv/);
  assert.match(trace.decisions[0].preview, /station,12/);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS count FROM chat_attachments').get().count, 2);
  f.approve(pending); f.approve(pending);
  const message = f.store.require('thread', f.thread.id).messages.find(item => item.chatActionId === pending.decisionId);
  assert.deepEqual(message.attachments.map(item => item.name), ['itinerary.txt', 'report.csv']);
  const [source, generated] = message.attachments;
  assert.equal(readChatAttachment(f.store, f.thread.id, source.media.id, message.id).bytes.toString(), 'synthetic route');
  const file = readChatAttachment(f.store, f.thread.id, generated.media.id, message.id);
  assert.equal(file.bytes.toString(), 'stop,cost\nstation,12\n');
  assert.equal(file.media.mime, 'text/csv');
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS count FROM chat_attachments').get().count, 4);
});

test('Agent attachment approval refuses a peer conversation that has become a published room', t => {
  const f = fixture(t);
  attachAcceptedFiles(f);
  const peerThread = f.messenger.createChat({ kind: 'group', title: '伙伴会话', memberIds: ['planner', 'writer'] });
  peerThread.agentDirect = { fromContactId: 'planner', toContactId: 'writer' };
  f.store.put('thread', peerThread);
  const pending = f.call('send_direct_message', { contactId: 'writer', attachmentIds: ['itinerary.txt'] });
  f.store.put('play_room', { id: 'published-peer-room', threadId: peerThread.id, state: 'published', scopeVersion: 1 });
  assert.throws(() => f.approve(pending), { code: 'attachment_chat_scope' });
  assert.equal(f.store.require('thread', peerThread.id).messages.length, 0);
});

test('generated files without a caption still check artifact scope and frozen bytes before delivery', t => {
  const f = fixture(t);
  let targetAllowed = true;
  f.tools.options.creation = { readDependenciesAllowed: (_thread, _reads, audience) => !audience.includes('writer') || targetAllowed };
  f.store.updateThread(f.thread.id, thread => {
    thread.runs[0].artifactReads = [{ artifactId: 'sample', revisionId: 'rev-1', paths: ['notes.md'] }];
  });
  const request = { contactId: 'writer', files: [{ name: 'notes.md', text: 'approved text' }] };
  const pending = f.call('send_direct_message', request);
  targetAllowed = false;
  assert.throws(() => f.approve(pending), { code: 'artifact_not_shared' });
  targetAllowed = true;
  const action = f.store.require('chat_action', pending.decisionId);
  action.generatedFiles[0].text = 'changed bytes';
  f.store.put('chat_action', action);
  assert.throws(() => f.approve(pending), { code: 'attachment_source_changed' });
  assert.ok(f.store.list('thread').every(thread => !thread.agentDirect));
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS count FROM chat_attachments').get().count, 0);
});

test('file approval never serializes credentials even when the known token is escaped in JSON', t => {
  const f = fixture(t);
  const secret = String.raw`synthetic"vault\token`;
  f.store.vault.secrets.add(secret);
  assert.throws(() => f.call('send_message', { files: [{ name: 'notes.txt', text: `line ${secret}` }] }),
    { code: 'credential_in_chat_files' });
  assert.throws(() => f.call('send_message', { text: secret, files: [{ name: 'notes.txt', text: 'harmless' }] }),
    { code: 'credential_in_chat_files' });
  assert.equal(f.store.require('thread', f.thread.id).decisions.length, 0);
  const textMessage = f.call('send_message', { text: `summary ${secret}` });
  const persisted = f.store.require('thread', f.thread.id).decisions.find(decision => decision.id === textMessage.decisionId);
  assert.equal(JSON.parse(persisted.preview).params.arguments.内容, 'summary [REDACTED]');
});

test('a credential registered after the proposal still blocks generated file delivery', t => {
  const f = fixture(t);
  const synthetic = String.raw`newly-registered"vault\token`;
  const pending = f.call('send_message', { files: [{ name: 'notes.txt', text: synthetic }] });
  f.store.vault.secrets.add(synthetic);
  assert.throws(() => f.approve(pending), { code: 'credential_in_chat_files' });
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS count FROM chat_attachments').get().count, 0);
});

test('approval checks the destination again when a copied file has an artifact-derived caption', t => {
  const f = fixture(t);
  attachAcceptedFiles(f);
  let targetAllowed = true;
  f.tools.options.creation = { readDependenciesAllowed: (_thread, _reads, audience) => !audience.includes('writer') || targetAllowed };
  f.store.updateThread(f.thread.id, thread => {
    thread.runs[0].artifactReads = [{ artifactId: 'sample', revisionId: 'rev-1', paths: ['notes.md'] }];
  });
  const pending = f.call('send_direct_message', { contactId: 'writer', text: '作品摘要', attachmentIds: ['itinerary.txt'] });
  targetAllowed = false;
  assert.throws(() => f.approve(pending), { code: 'artifact_not_shared' });
  assert.ok(f.store.list('thread').every(thread => !thread.agentDirect));
});
