import assert from 'node:assert/strict';
import test from 'node:test';
import { canDraftToFriend, friendDraftRecipients, friendDraftScope } from '../src/friend-draft-handoff.ts';
import * as draftHandoff from '../src/friend-draft-handoff.ts';

const sender = { code: 'AR-1111-1111-1111', name: 'Owner' };
const first = { code: 'AR-2222-2222-2222', name: '小林', email: 'private@example.invalid' };
const second = { code: 'AR-3333-3333-3333', name: '小林' };
const unconfirmed = { code: 'AR-4444-4444-4444', name: '未确认' };
const state = {
  enabled: true, origin: 'https://friends.example.test', profile: sender,
  auth: { signedIn: true }, relationships: [
    { person: second, state: 'accepted' }, { person: first, state: 'accepted' },
    { person: unconfirmed, state: 'pending' },
  ],
  socialContacts: [
    { person: first, canMessage: true }, { person: sender, canMessage: true },
    { person: unconfirmed, canMessage: false },
  ],
};

test('draft contact choices expose only names and exact distinct recipient codes', () => {
  assert.deepEqual(friendDraftRecipients(state), [
    { name: first.name, code: first.code }, { name: second.name, code: second.code },
  ]);
});

test('an independently eligible mutual follow can receive the draft after selection', () => {
  assert.deepEqual(friendDraftRecipients({ ...state, relationships: [], socialContacts: [{ person: second, canMessage: true }] }), [second]);
});

test('sender scope is cleared on signout and is distinct for accounts or service changes', () => {
  const original = friendDraftScope(state);
  assert.ok(original);
  assert.equal(friendDraftScope({ ...state, auth: { signedIn: false } }), undefined);
  assert.equal(friendDraftScope({ ...state, profile: null }), undefined);
  assert.equal(friendDraftScope({ ...state, origin: undefined }), undefined);
  assert.equal(friendDraftScope({ ...state, sessionExpired: true }), undefined);
  assert.notEqual(friendDraftScope({ ...state, origin: 'https://another.example.test' }), original);
  assert.notEqual(friendDraftScope({ ...state, profile: second }), original);
  assert.deepEqual(friendDraftRecipients({ ...state, auth: { signedIn: false } }), []);
});

const thread = { kind: 'direct', memberIds: ['self', 'agent-a'] };
const run = { id: 'run-a', contactId: 'agent-a', status: 'completed', contactSnapshot: { kind: 'agent' } };
const reply = { role: 'assistant', runId: run.id, text: '介绍草稿', contactId: run.contactId };

test('only a completed assistant reply whose body is visible in an owner private chat can be drafted', () => {
  assert.equal(canDraftToFriend(thread, reply, run), true);
  for (const hidden of [
    { ...thread, kind: 'group' },
    { ...thread, sharedAgent: true },
    { ...thread, purpose: 'device_request' },
    { ...thread, memberIds: ['self', 'someone-else'] },
    { ...thread, memberIds: ['not-owner', 'agent-a'] },
  ]) assert.equal(canDraftToFriend(hidden, reply, run), false);
  for (const message of [
    { ...reply, role: 'user' },
    { ...reply, noteStatistics: {} },
    { ...reply, text: '  ' },
    { ...reply, runId: 'another-run' },
  ]) assert.equal(canDraftToFriend(thread, message, run), false);
  assert.equal(canDraftToFriend(thread, reply, { ...run, status: 'running' }), false);
});

const draftRequest = { id: 'msg-request', role: 'user', text: '帮我写一段发给小林的介绍' };
const draftReply = { ...reply, id: 'msg-draft-case18' };
const draftThread = { ...thread, messages: [draftRequest, draftReply], runs: [{ ...run, messageId: draftRequest.id }] };

test('an explicit send continuation binds the exact completed draft and keeps both same-name codes', () => {
  assert.equal(typeof draftHandoff.friendDraftSendIntent, 'function');
  const intent = draftHandoff.friendDraftSendIntent(draftThread, '发送。');
  assert.deepEqual(intent, { recipientName: '小林', text: draftReply.text, clientId: 'agent-draft-msg-draft-case18' });
  assert.deepEqual(friendDraftRecipients(state, intent.recipientName), [
    { code: first.code, name: first.name }, { code: second.code, name: second.name },
  ]);
  assert.deepEqual(friendDraftRecipients(state, '小李'), []);
  assert.deepEqual(draftHandoff.friendDraftSendIntent(draftThread, '就发给小林吧'), intent);
});

test('drafting, quoted send words, and unrelated replies cannot arm a direct send', () => {
  assert.equal(typeof draftHandoff.friendDraftSendIntent, 'function');
  for (const text of ['帮我写一段发给小林的介绍', '先别发送', '可以发送吗？', '“发送”', '再写一段发给小林吧']) {
    assert.equal(draftHandoff.friendDraftSendIntent(draftThread, text), undefined);
  }
  assert.equal(draftHandoff.friendDraftSendIntent({ ...draftThread, kind: 'group' }, '发送'), undefined);
  assert.equal(draftHandoff.friendDraftSendIntent({ ...draftThread, messages: [...draftThread.messages,
    { id: 'msg-followup', role: 'user', text: '记得等我确认' }] }, '发送'), undefined);
  assert.equal(draftHandoff.friendDraftSendIntent({ ...draftThread, messages: [{ ...draftRequest, text: '解释发送按钮' }, draftReply] }, '发送'), undefined);
  assert.equal(draftHandoff.friendDraftSendIntent({ ...draftThread, runs: [{ ...run, messageId: 'different-turn' }] }, '发送'), undefined);
  assert.equal(draftHandoff.friendDraftSendIntent(draftThread, '发送', 'another-reply'), undefined);
});
