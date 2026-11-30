import test from 'node:test';
import assert from 'node:assert/strict';
import { contactStatus, presenceText } from '../src/contact-presence.ts';

const local = { kind: 'agent', binding: { type: 'local', localAgentId: 'codex' }, availability: 'ready',
  presence: { state: 'online', deviceName: '这台 Mac' } };
const peer = { kind: 'agent', agentOrigin: 'remote-device', availability: 'ready',
  presence: { state: 'online', deviceName: '工作室 Mac mini', lastSeenAt: '2026-11-30T02:00:00.000Z' } };

test('local configuration and unobserved service connectivity do not imply online presence', () => {
  assert.equal(presenceText(local), '配置可用 · 这台 Mac');
  assert.equal(presenceText({ kind: 'agent', agentOrigin: 'service', availability: 'ready',
    presence: { state: 'unknown', deviceName: '' } }), '在线状态未知');
});

test('retained device activity does not make a reconnecting or offline contact look busy', () => {
  assert.equal(presenceText(peer), '在线 · 工作室 Mac mini');
  assert.equal(presenceText({ ...peer, presence: { ...peer.presence, running: 2 } }), '正在处理 2 项任务 · 工作室 Mac mini');
  assert.equal(presenceText({ ...peer, presence: { ...peer.presence, running: 2, waiting: 1 } }), '有待处理请求 · 工作室 Mac mini');
  const stale = { ...peer, avatarActivity: { state: 'working' } };
  assert.equal(presenceText({ ...stale, presence: { ...peer.presence, running: 2, state: 'reconnecting' } }), '正在重连 · 工作室 Mac mini');
  const offline = { ...stale, presence: { ...peer.presence, running: 2, state: 'offline' } };
  assert.equal(presenceText(offline), '离线 · 工作室 Mac mini');
  assert.equal(contactStatus(offline).lastSeenAt, '2026-11-30T02:00:00.000Z');
  assert.equal(contactStatus(peer).lastSeenAt, undefined);
});

test('tracked Agent activity is shown without requiring an Agent presence signal', () => {
  assert.equal(presenceText({ ...local, avatarActivity: { state: 'thinking' } }), '正在处理 · 这台 Mac');
  assert.equal(presenceText({ ...local, avatarActivity: { state: 'waiting' } }), '等待你处理 · 这台 Mac');
  assert.equal(presenceText({ ...local, availability: 'login_required',
    presence: { ...local.presence, state: 'attention' } }), '需要登录 · 这台 Mac');
});

test('a locally saved person does not inherit Agent presence', () => {
  assert.equal(presenceText({ kind: 'human', availability: 'local_only', presence: peer.presence }), '本地联系人');
});
