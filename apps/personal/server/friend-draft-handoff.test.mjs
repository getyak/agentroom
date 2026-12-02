import assert from 'node:assert/strict';
import test from 'node:test';
import { canDraftToFriend, friendDraftRecipients, friendDraftScope } from '../src/friend-draft-handoff.ts';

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
