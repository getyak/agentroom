import { randomBytes } from 'node:crypto';
import { maximumWorkspaceResultBytes } from './owned-workspace-relay.mjs';

function boundedResult(value) {
  const { id, title, agentId, messages } = value.thread;
  const thread = { id, title, agentId, messages: [], truncated: value.thread.truncated === true };
  let remaining = maximumWorkspaceResultBytes - Buffer.byteLength(JSON.stringify({ thread })) - 32;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const size = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (remaining < size) {
      thread.truncated = true;
      if (!thread.messages.length) {
        const shorter = { ...message, text: message.text.slice(0, 6000).toWellFormed() };
        if (Buffer.byteLength(JSON.stringify(shorter)) + 1 <= remaining) thread.messages.unshift(shorter);
      }
      break;
    }
    thread.messages.unshift(message);
    remaining -= size;
  }
  return { thread };
}

export function createOwnedWorkspaceWorker({ captureSession, send, source, nextEpoch, authorize, refreshAgents, beginMutation, chats, approvalPreview }) {
  let stopped = false;
  let timer;
  let task;
  let active;
  const tick = () => {
    if (stopped || task) return;
    task = (async () => {
      const session = captureSession();
      if (!session) return;
      if (active?.sessionId !== session.id) {
        active = { sessionId: session.id, preview: Boolean(approvalPreview),
          scope: { sourceId: source().sourceId, epoch: nextEpoch(), claim: randomBytes(32).toString('base64url') } };
      }
      const { scope } = active;
      const current = session.current;
      const claim = async () => {
        const input = { action: 'owned-workspace-claim', ...scope };
        if (!active.preview) return send(input);
        try { return await send({ ...input, approvalPreview: true }); }
        catch (error) {
          if (error?.status !== 400 || error.code !== 'invalid_input' || !current() || stopped) throw error;
          active.preview = false;
          return send(input);
        }
      };
      const initial = await claim();
      if (!initial.request || stopped || !current()) return;
      await refreshAgents();
      const { request } = await claim();
      if (request?.id !== initial.request.id || stopped) return;
      authorize(current);
      const preview = request.operation === 'approval-preview';
      const done = preview ? null : beginMutation();
      let result;
      try {
        result = preview ? (active.preview ? approvalPreview() : { unavailable: true }) : boundedResult(chats.run(request));
      } catch {
        result = { unavailable: true };
      } finally {
        done?.();
      }
      if (!stopped && current()) await send({ action: 'owned-workspace-finish', ...scope, requestId: request.id, result });
    })().catch(() => {}).finally(() => { task = null; });
  };

  return {
    start() {
      if (timer || stopped) return;
      tick();
      timer = setInterval(tick, 1500);
      timer.unref();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await task;
      if (active) {
        const { sourceId, epoch } = active.scope;
        await send({ action: 'owned-workspace-withdraw', sourceId, epoch }).catch(() => {});
      }
    },
  };
}
