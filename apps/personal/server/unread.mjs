import { APIError } from './store.mjs';

export function notificationItems(thread, unread, now, control = () => null) {
  const attention = [], results = [];
  const target = (kind, id, timestamp) => {
    const at = Date.parse(timestamp);
    return { kind, id, threadId: thread.id, ...(Number.isFinite(at) && { at }) };
  };
  const pendingRuns = new Set();
  for (const decision of thread.decisions) {
    if (decision.state === 'unknown') {
      attention.push(target('decision-recovery', decision.id, decision.observedAt || decision.createdAt));
      pendingRuns.add(decision.runId);
      continue;
    }
    if (decision.state !== 'pending' || (decision.expiresAt && +new Date(decision.expiresAt) <= now)) continue;
    const inline = ['provider_approval', 'acp_permission'].includes(decision.kind) ||
      (decision.authority && decision.authority !== 'agentroom') ||
      (decision.requestType && decision.requestType !== 'authorization');
    attention.push(target(inline ? 'decision' : 'approval', decision.id, decision.createdAt));
    pendingRuns.add(decision.runId);
  }

  const latest = new Map(), runs = new Map();
  for (const run of thread.runs) {
    latest.set(run.contactId, run.id);
    runs.set(run.id, run);
  }
  const attentionRuns = new Set();
  for (const run of thread.runs) {
    if (pendingRuns.has(run.id)) continue;
    const needsRecovery = run.status === 'unknown' ||
      (run.requiresReconciliation && !['queued', 'running', 'verifying'].includes(run.status));
    const blockedInput = run.phase === 'planning_input' && run.status === 'blocked' && latest.get(run.contactId) === run.id;
    const blockedGoal = run.agentSchedule && latest.get(run.contactId) === run.id && control(run.contactId);
    const needsGoalInput = blockedGoal?.state === 'blocked' && blockedGoal.lastProcessedRunId === run.id;
    if (needsRecovery || blockedInput || needsGoalInput) {
      const needsInput = blockedInput || run.goalDecision?.goalStatus === 'needs_input';
      const question = needsInput && thread.messages.findLast(message => message.runId === run.id && message.role === 'assistant');
      if (question) attention.push(target('message-input', question.id, question.createdAt));
      else if (run.collaboration?.workId) {
        if (!attention.some(item => item.kind === 'work-recovery' && item.id === run.collaboration.workId)) {
          attention.push(target('work-recovery', run.collaboration.workId, run.finishedAt));
        }
      } else attention.push(target(needsInput ? 'input' : 'recovery', run.id, run.finishedAt));
      attentionRuns.add(run.id);
    }
  }

  for (const message of unread) {
    const run = runs.get(message.runId);
    if (message.role !== 'assistant' || !message.text?.trim() || !run || run.status !== 'completed' ||
        attentionRuns.has(run.id) || pendingRuns.has(run.id) || run.agentSchedule?.trigger === 'timer' ||
        run.workspaceTrigger?.kind === 'heartbeat') continue;
    const at = Date.parse(message.createdAt);
    if (Number.isFinite(at) && at >= now - 15 * 60_000) results.push({ ...target('result', message.id), at });
  }
  return { id: thread.id, title: thread.kind === 'group' || thread.kind === 'direct' ? thread.title : '', group: thread.kind === 'group', attention, results };
}

// Agent replies are appended to the persisted transcript. Count only assistant
// messages, so activity updates and the owner's sends never advance this position.
export function assistantReadPosition(store, thread) {
  const seen = store.get('thread_read', thread.id)?.messageId;
  let readSequence = 0, readBaseline = 0, readHeadMessageId;
  for (const message of thread.messages ?? []) {
    if (message.role !== 'assistant') continue;
    readSequence++;
    readHeadMessageId = message.id;
    if (message.id === seen) readBaseline = readSequence;
  }
  return { readSequence, readBaseline, ...(readHeadMessageId && { readHeadMessageId }) };
}

/** Workspace-owned read cursors. Message IDs bound acknowledgments to a rendered snapshot. */
export class UnreadMessages {
  constructor(store) {
    this.store = store;
    if (!store.get('setting', 'unread-migration-v1')) store.transaction(() => {
      // Historical reading is unknown. Do not turn an existing archive into new notifications.
      for (const thread of store.list('thread')) {
        const message = thread.messages.findLast(item => item.role === 'assistant');
        if (message) store.put('thread_read', { id: thread.id, messageId: message.id });
      }
      store.put('setting', { id: 'unread-migration-v1', completed: true });
    });
  }

  incoming(thread) {
    const cursor = this.store.get('thread_read', thread.id);
    const index = cursor ? thread.messages.findIndex(message => message.id === cursor.messageId) : -1;
    return thread.messages.slice(index + 1).filter(message => message.role === 'assistant');
  }

  state(thread) {
    return { unreadCount: this.incoming(thread).length };
  }

  projection(thread) {
    const position = assistantReadPosition(this.store, thread);
    return { ...position, unreadCount: position.readSequence - position.readBaseline };
  }

  markRead(threadId, messageId) {
    return this.store.transaction(() => {
      const thread = this.store.require('thread', threadId);
      const index = typeof messageId === 'string' ? thread.messages.findIndex(message => message.id === messageId && message.role === 'assistant') : -1;
      if (index < 0) throw new APIError(400, 'bad_request', '请选择这段聊天中已显示的回复');
      const cursor = this.store.get('thread_read', threadId);
      const previous = cursor ? thread.messages.findIndex(message => message.id === cursor.messageId) : -1;
      const changed = index > previous;
      if (changed) this.store.put('thread_read', { id: threadId, messageId });
      return { ...this.state(thread), changed };
    });
  }
}
