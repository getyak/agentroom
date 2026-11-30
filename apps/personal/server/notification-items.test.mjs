import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notificationItems } from './unread.mjs';

const now = Date.parse('2026-11-30T10:00:00Z');
const at = new Date(now).toISOString();

test('uses the live decision, input and reconciliation targets and ignores obsolete states', () => {
  const thread = { id: 'thr_a', title: 'Project', decisions: [
    { id: 'dec_open', state: 'pending', runId: 'run_a' },
    { id: 'dec_question', state: 'pending', requestType: 'question' },
    { id: 'dec_unknown', state: 'unknown', kind: 'provider_approval' },
    { id: 'dec_cancelled', state: 'cancelled' },
    { id: 'dec_expired', state: 'pending', expiresAt: now - 1 },
  ], runs: [
    { id: 'run_a', status: 'needs_input', contactId: 'agent_a' },
    { id: 'run_old', status: 'blocked', phase: 'planning_input', contactId: 'agent_b' },
    { id: 'run_next', status: 'completed', contactId: 'agent_b' },
    { id: 'run_input', status: 'blocked', phase: 'planning_input', contactId: 'agent_c' },
    { id: 'run_unknown', status: 'unknown', contactId: 'agent_d' },
    { id: 'run_retry', status: 'running', requiresReconciliation: true },
    { id: 'run_failed', status: 'failed' },
    { id: 'run_work_a', status: 'unknown', collaboration: { workId: 'work_a' } },
    { id: 'run_work_b', status: 'unknown', collaboration: { workId: 'work_a' } },
  ], messages: [] };
  assert.equal(notificationItems(thread, [], now).title, '');
  assert.deepEqual(notificationItems(thread, [], now).attention.map(({ kind, id }) => [kind, id]), [
    ['approval', 'dec_open'], ['decision', 'dec_question'], ['decision-recovery', 'dec_unknown'], ['input', 'run_input'], ['recovery', 'run_unknown'], ['work-recovery', 'work_a'],
  ]);
});

test('uses unread completed replies for manually initiated work and sends no message content', () => {
  const message = (id, runId, role = 'assistant') => ({ id, runId, role, createdAt: at, text: 'private body' });
  const runs = [
    { id: 'run_done', status: 'completed' }, { id: 'run_live', status: 'running' },
    { id: 'run_timer', status: 'completed', agentSchedule: { trigger: 'timer' } },
    { id: 'run_manual', status: 'completed', agentSchedule: { trigger: 'manual' } },
    { id: 'run_heartbeat', status: 'completed', workspaceTrigger: { kind: 'heartbeat' } },
  ];
  const thread = { id: 'thr_a', title: 'Project', kind: 'group', decisions: [], runs, messages: [] };
  const replies = [message('msg_read', 'run_done'), message('msg_a', 'run_done'), message('msg_live', 'run_live'),
    message('msg_timer', 'run_timer'), message('msg_manual', 'run_manual'), message('msg_tick', 'run_heartbeat')];
  const result = notificationItems(thread, replies.slice(1), now);
  assert.deepEqual(result.results.map(({ id }) => id), ['msg_a', 'msg_manual']);
  assert.equal(result.group, true);
  assert.ok(!JSON.stringify(result).includes('private body'));
});
