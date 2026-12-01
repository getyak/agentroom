import assert from 'node:assert/strict';
import test from 'node:test';
import { getProfileAccountStatus, previewSocialProfile } from '../src/profile-home.ts';

const base = { enabled: true, profile: null, relationships: [], invitation: null };
const signedOut = { ...base, auth: { required: true, available: true, signedIn: false } };

test('account setup distinguishes loading, offline, unconfigured and expired sessions', () => {
  assert.equal(getProfileAccountStatus(), 'loading');
  assert.equal(getProfileAccountStatus(undefined, true), 'offline');
  assert.equal(getProfileAccountStatus({ ...base, enabled: false }), 'unconfigured');
  assert.equal(getProfileAccountStatus(signedOut), 'signed-out');
  assert.equal(getProfileAccountStatus({ ...signedOut, auth: { ...signedOut.auth, available: false } }), 'login-unavailable');
  assert.equal(getProfileAccountStatus({ ...signedOut, sessionExpired: true }), 'expired');
});

test('a stale signed-in response cannot enable network actions during an outage', () => {
  const profile = { code: 'AR-1111-2222-3333', name: '林遥' };
  const state = { ...base, profile, auth: { ...signedOut.auth, signedIn: true } };
  assert.equal(getProfileAccountStatus(state), 'signed-in');
  assert.equal(getProfileAccountStatus(state, true), 'offline');
  assert.equal(getProfileAccountStatus({ ...base, profile }), 'legacy');
});

test('profile preview contains only the fields and agents shown to the selected audience', () => {
  const profile = {
    person: { code: 'AR-1111-2222-3333', name: '林遥' }, bio: '阅读与研究',
    agents: [{ id: 'featured', name: '读书助手', description: '索引阅读笔记', sample: '按主题整理' }],
    options: [{ id: 'internal', name: '本机助手' }],
    counts: { following: 0, followers: 1 }, following: false, followsYou: false, canMessage: false,
    presencePreference: 'busy',
  };
  const published = [{ id: 'featured', name: '读书助手' }, { id: 'friend', name: '复盘助手' }];
  const visitor = previewSocialProfile(profile, published, 'visitor');
  assert.deepEqual(visitor.agents, [{ name: '读书助手', description: '索引阅读笔记', sample: '按主题整理' }]);
  assert.equal(visitor.options, undefined);
  assert.equal(visitor.presencePreference, undefined);
  assert.equal(visitor.presence, undefined);
  assert.equal(visitor.friendAgents, undefined);
  const friend = previewSocialProfile(profile, published, 'friend');
  assert.deepEqual(friend.friendAgents, ['复盘助手']);
  assert.equal(friend.presence, 'busy');
  assert.equal(friend.canMessage, true);
});
