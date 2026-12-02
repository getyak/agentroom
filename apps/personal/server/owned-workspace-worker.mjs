import { randomBytes } from 'node:crypto';
import { maximumWorkspaceResultBytes } from './owned-workspace-relay.mjs';

function boundedResult(value) {
  const { id, title, agentId, messages } = value.thread;
  const thread = { id, title, agentId, messages: [] };
  let remaining = maximumWorkspaceResultBytes - Buffer.byteLength(JSON.stringify({ thread })) - 32;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const size = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (remaining < size) break;
    thread.messages.unshift(message);
    remaining -= size;
  }
  return { thread };
}

export function createOwnedWorkspaceWorker({ captureSession, send, source, epoch, authorize, refreshAgents, beginMutation, chats }) {
  let stopped = false;
  let timer;
  let task;
  const proof = randomBytes(32).toString('base64url');
  const tick = () => {
    if (stopped || task) return;
    const current = captureSession();
    if (!current) return;
    const { sourceId } = source();
    const scope = { sourceId, epoch, claim: proof };
    const claim = () => send({ action: 'owned-workspace-claim', ...scope });
    task = (async () => {
      const initial = await claim();
      if (!initial.request || stopped || !current()) return;
      await refreshAgents();
      const { request } = await claim();
      if (request?.id !== initial.request.id || stopped) return;
      authorize(current);
      const done = beginMutation();
      let result;
      try {
        result = boundedResult(chats.run(request));
      } catch {
        result = { unavailable: true };
      } finally {
        done();
      }
      if (current()) await send({ action: 'owned-workspace-finish', ...scope, requestId: request.id, result });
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
    },
  };
}
