import { assistantReadPosition } from './unread.mjs';

export function projectWorkspaceAgentThread(store, thread, agentId, { includeReadPosition = true } = {}) {
  const { id, title, summary, updatedAt, status } = thread;
  const result = { id, agentId, title, summary, updatedAt, status };
  if (!includeReadPosition) return result;
  const { readSequence, readBaseline } = assistantReadPosition(store, thread);
  return { ...result, readSequence, readBaseline };
}

export function createWorkspaceAgentChats({ store, messenger, selectedAgents, appendMessage, onThreadChanged, missing }) {
  function availableAgent(id) {
    const contact = selectedAgents.has(id) && store.get('contact', id);
    return contact?.kind === 'agent' && contact.added !== false && !contact.systemRole && !contact.externalGuest && !contact.groupLegacy
      ? contact : null;
  }

  function requireAgent(id) {
    const contact = availableAgent(id);
    if (!contact) throw missing();
    return contact;
  }

  function threadAgent(thread) {
    if (thread?.kind !== 'direct' || thread.purpose || thread.memberIds?.length !== 2 || !thread.memberIds.includes('self')) return null;
    const agentId = thread.memberIds.find(member => member !== 'self');
    return availableAgent(agentId) ? agentId : null;
  }

  function requireThread(id) {
    const thread = store.get('thread', id);
    if (!threadAgent(thread)) throw missing();
    return thread;
  }

  function threadDetail(thread, beforeMessageId) {
    const messages = (thread.messages || []).filter(message => ['user', 'assistant'].includes(message.role) && typeof message.text === 'string');
    const end = beforeMessageId === undefined ? messages.length : messages.findIndex(message => message.id === beforeMessageId);
    if (end < 0) throw missing();
    const start = Math.max(0, end - 100);
    const page = messages.slice(start, end).map(({ id, role, text, createdAt }) => ({ id, role, text, createdAt }));
    // Read metadata belongs to the newest page, where the current reply can be visible.
    const summary = projectWorkspaceAgentThread(store, thread, threadAgent(thread), { includeReadPosition: beforeMessageId === undefined });
    return { thread: { ...summary, ...(start > 0 && { truncated: true, historyCursor: page[0].id }), messages: page } };
  }

  function open(agentId, clientId) {
    requireAgent(agentId);
    const command = { kind: 'direct', memberIds: [agentId], clientId };
    const result = store.idempotent('chats:create', clientId, command, () => messenger.createChat(command));
    onThreadChanged(result.id, false);
    return threadDetail(requireThread(result.id));
  }

  function send(threadId, command) {
    requireThread(threadId);
    const attached = Boolean(command.attachments?.length);
    const ownerMessageId = thread => thread.messages.findLast(message => message.role === 'user' && message.contactId === 'self')?.id;
    // Previous relay releases serialized text-only sends with the client ID first.
    const previousInput = attached ? undefined : { clientId: command.clientId, text: command.text };
    const receipt = store.idempotent('threads:' + threadId + ':messages', command.clientId, command, () => {
      const accepted = appendMessage(requireThread(threadId), command);
      return attached ? { ownedMessageId: ownerMessageId(accepted) } : accepted;
    }, previousInput);
    onThreadChanged(threadId, true);
    const detail = threadDetail(requireThread(threadId));
    const ownedMessageId = receipt.ownedMessageId ?? ownerMessageId(receipt);
    return { ...detail, thread: { ...detail.thread, ...(ownedMessageId && { sentMessageId: ownedMessageId }) },
      ...(attached && { ownedMessageId }) };
  }

  function run(request) {
    if (request.operation === 'open') return open(request.agentId, request.clientId);
    const thread = requireThread(request.threadId);
    if (threadAgent(thread) !== request.agentId) throw missing();
    if (request.operation === 'read') return threadDetail(thread);
    if (request.operation === 'history') return threadDetail(thread, request.beforeMessageId);
    if (request.operation === 'send') return send(thread.id, { text: request.text, clientId: request.clientId });
    throw missing();
  }

  return { availableAgent, requireAgent, threadAgent, requireThread, threadDetail, open, send, run };
}
