export function projectWorkspaceAgentThread(thread, agentId) {
  const { id, title, summary, updatedAt, status } = thread;
  return { id, agentId, title, summary, updatedAt, status };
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

  function threadDetail(thread) {
    const messages = (thread.messages || []).filter(message => ['user', 'assistant'].includes(message.role) && typeof message.text === 'string');
    return { thread: { ...projectWorkspaceAgentThread(thread, threadAgent(thread)), messages: messages.slice(-100)
      .map(({ id, role, text, createdAt }) => ({ id, role, text, createdAt })) } };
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
    store.idempotent('threads:' + threadId + ':messages', command.clientId, command, () => appendMessage(requireThread(threadId), command));
    onThreadChanged(threadId, true);
    return threadDetail(requireThread(threadId));
  }

  return { availableAgent, requireAgent, threadAgent, requireThread, threadDetail, open, send };
}
