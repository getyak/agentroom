import { canonical } from './decisions.mjs';
import { APIError, digest } from './store.mjs';

export const minimumRoomMembers = 3;
export const maximumRoomMembers = 8;
export const approvalChoices = new Set(['approve', 'reject']);
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
export const reviewFingerprint = /^[a-f0-9]{64}$/;

export const originalOnly = decision => decision.originalAppOnly === true || decision.authority === 'original_app_only'
  || decision.providerSource === 'original' || decision.capabilities?.response === 'original_app';

export function approvalLabel(value) {
  return typeof value === 'string' && value === value.trim()
    && /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} .()·&+_-]{0,59}$/u.test(value)
    && !/[A-Za-z0-9_-]{24,}/.test(value);
}

const unavailable = () => ({ unavailable: true });
const changed = () => ({ approvalReceipt: { state: 'changed' } });
const localAgent = contact => contact?.kind === 'agent' && contact.added !== false && !contact.externalGuest
  && !contact.groupLegacy && !contact.systemRole && contact.binding?.type === 'local'
  && (!contact.chatBackend || contact.chatBackend.type === 'local');
const identity = contact => ({ id: contact.id, name: contact.name, binding: contact.binding,
  chatBackend: contact.chatBackend, configuration: contact.configuration, version: contact.version });

export function createOwnedRoomApprovals({ store, decisions, availableAgent, threadAgent, afterDecision = () => {} }) {
  function detail({ threadId, agentId, decisionId }) {
    const thread = store.get('thread', threadId);
    if (!thread || thread.sharedAgent || threadAgent(thread) !== agentId || !localAgent(availableAgent(agentId))
        || store.list('play_room').some(room => room.threadId === threadId && room.state === 'published' && !room.closedAt)) return unavailable();
    const decision = thread.decisions.find(item => item.id === decisionId);
    if (!decision || decision.kind !== 'chat_action' || originalOnly(decision) || decision.state !== 'pending'
        || !Number.isSafeInteger(decision.version) || decision.version < 1) return unavailable();
    const action = store.get('chat_action', decisionId);
    if (action?.name !== 'create_room' || action.actorId !== agentId || action.source?.roomId !== threadId
        || action.target || action.task || action.artifactReads?.length || decision.taskTeamDraft || action.sourceRunId !== decision.runId
        || !action.input || !Array.isArray(action.input.memberIds) || !approvalLabel(action.input.name)
        || Object.keys(action.input).some(key => key !== 'name' && key !== 'memberIds')) return unavailable();
    const run = thread.runs.find(item => item.id === decision.runId);
    if (!run || run.contactId !== agentId || ['cancelled', 'failed', 'unknown'].includes(run.status) || run.stopUnconfirmed) return unavailable();

    const ids = [...new Set(['self', agentId, ...action.input.memberIds])].sort();
    if (ids.length < minimumRoomMembers || ids.length > maximumRoomMembers || !ids.every(id => typeof id === 'string' && identifier.test(id))
        || canonical(ids) !== canonical(Object.keys(action.identities || {}).sort())) return unavailable();
    const contacts = ids.filter(id => id !== 'self').map(availableAgent);
    if (contacts.some(contact => !localAgent(contact) || !approvalLabel(contact.name))) return unavailable();
    const members = ids.map(id => ({ id, name: id === 'self' ? '本人' : contacts.find(contact => contact.id === id).name }));
    const approvalDetail = { id: decisionId, threadId, agentId, version: decision.version,
      kind: 'create-local-group', title: action.input.name, members };
    if (canonical(store.vault.redact(approvalDetail)) !== canonical(approvalDetail)) return unavailable();
    const membership = (thread.members || []).map(({ contactId, membershipId, visibleAfterMessageId }) =>
      ({ contactId, membershipId, visibleAfterMessageId: visibleAfterMessageId || null })).sort((a, b) => a.contactId.localeCompare(b.contactId));
    if (canonical(membership) !== canonical(action.source.members)) return unavailable();
    return { approvalDetail, reviewTag: digest(canonical({ approvalDetail, action, membership, contacts: contacts.map(identity) })) };
  }

  function command(request) {
    if (!reviewFingerprint.test(request.receiptKey ?? '') || !reviewFingerprint.test(request.reviewTag ?? '')
        || !approvalChoices.has(request.choice) || !Number.isSafeInteger(request.version) || request.version < 1) {
      throw new APIError(400, 'owned_workspace_invalid', '请检查工作区操作');
    }
    return { choice: request.choice, version: request.version, clientId: `web-approval-${request.receiptKey}` };
  }

  function receipt(thread, request) {
    const decision = thread.decisions.find(item => item.id === request.decisionId);
    if (thread.id !== request.threadId || decision?.kind !== 'chat_action' || decision.state !== 'decided'
        || decision.decision?.choice !== request.choice || decision.version !== request.version + 1) return changed();
    return { approvalReceipt: { state: 'recorded', choice: request.choice, version: decision.version, decidedAt: decision.decision.decidedAt } };
  }

  function replay(request) {
    const thread = store.get('thread', request.threadId);
    if (!thread || thread.sharedAgent || threadAgent(thread) !== request.agentId) return changed();
    const response = command(request);
    const previous = store.replay(`decisions:${request.decisionId}`, response.clientId, response);
    return previous.found ? receipt(previous.value, request) : undefined;
  }

  function answer(request) {
    const previous = replay(request);
    if (previous) return previous;
    const review = detail(request);
    if (review.approvalDetail?.version !== request.version || review.reviewTag !== request.reviewTag) return changed();
    let result;
    try { result = decisions.respond(request.decisionId, command(request), { type: 'owner' }); }
    catch (error) {
      const recorded = replay(request);
      if (recorded) return recorded;
      if (error instanceof APIError && [403, 404, 409].includes(error.status)) return changed();
      throw error;
    }
    try { afterDecision(); } catch { /* The source's decision receipt is already durable. */ }
    return receipt(result, request);
  }

  return { detail, replay, answer };
}
