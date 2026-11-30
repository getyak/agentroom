import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

export function pairedRunnerOrigin(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请填写 AgentRoom 的 HTTPS 源站地址');
  }
  return url.origin;
}

export function createPairedRunnerClient(origin, token, fetchRequest = fetch) {
  origin = pairedRunnerOrigin(origin);
  return {
    async act(action, fields = {}, signal) {
      const timeout = AbortSignal.timeout(8_000);
      const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
      const response = await fetchRequest(`${origin}/api/agent-runner`, {
        method: 'POST', redirect: 'error', signal: requestSignal,
        headers: { Origin: origin, 'Content-Type': 'application/json', ...(token && { Authorization: 'Runner ' + token }) },
        body: JSON.stringify({ action, ...fields }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload || typeof payload !== 'object') {
        const error = new Error('运行器服务暂时不可用');
        error.status = response.ok ? 502 : response.status;
        throw error;
      }
      return payload;
    },
  };
}

const definitive = error => error?.status >= 400 && error.status < 500 && error.status !== 429;

async function retry(client, action, fields, signal, retryMs) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try { return await client.act(action, fields, signal); }
    catch (error) {
      if (attempt >= 2 || definitive(error) || signal.aborted) throw error;
      await wait(retryMs, undefined, { signal });
    }
  }
}

async function watchLease(client, lease, controller, signal, pollMs) {
  let failedAt;
  try {
    while (!signal.aborted) {
      await wait(pollMs, undefined, { signal });
      try {
        await client.act('heartbeat', lease, signal);
        failedAt = undefined;
      } catch (error) {
        if (signal.aborted) return;
        failedAt ??= Date.now();
        if (definitive(error) || Date.now() - failedAt > 16_000) return controller.abort(error);
      }
    }
  } catch (error) {
    if (!signal.aborted) controller.abort(error);
  }
}

async function runTurn(client, jobId, execute, signal, pollMs, retryMs) {
  const lease = { jobId, claim: randomBytes(32).toString('base64url') };
  const job = await retry(client, 'claim', lease, signal, retryMs);
  if (job.id !== jobId || !Array.isArray(job.messages)) throw new Error('运行器收到无效任务');
  const controller = new AbortController();
  const stopHeartbeat = new AbortController();
  const executionSignal = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(90_000)]);
  const heartbeatSignal = AbortSignal.any([signal, controller.signal, stopHeartbeat.signal]);
  const heartbeat = watchLease(client, lease, controller, heartbeatSignal, pollMs);
  let result;
  let unconfirmed;
  try {
    executionSignal.throwIfAborted();
    const reply = await execute(job, executionSignal);
    executionSignal.throwIfAborted();
    result = typeof reply === 'string' && reply.trim() ? { text: reply.trim().slice(0, 12_000) } : { failed: true };
  } catch (error) {
    result = { failed: true };
    if (error?.code === 'stop_unconfirmed') unconfirmed = error;
  } finally {
    stopHeartbeat.abort();
    await heartbeat;
  }
  const outcome = { ...lease, ...result };
  if (unconfirmed) {
    if (!controller.signal.aborted) {
      try {
        if (signal.aborted) await client.act('finish', outcome, AbortSignal.timeout(2500));
        else await retry(client, 'finish', outcome, signal, retryMs);
      } catch { /* The service lease expires if a failure receipt cannot be delivered. */ }
    }
    throw unconfirmed;
  }
  if (!signal.aborted && !controller.signal.aborted) await retry(client, 'finish', outcome, signal, retryMs);
}

export async function runPairedRunner({ client, execute, signal, pollMs = 5000, retryMs = 800, onConnectionState }) {
  let connected;
  try {
    while (!signal.aborted) {
      try {
        const { job } = await client.act('poll', {}, signal);
        if (connected !== true) {
          connected = true;
          onConnectionState?.(true);
        }
        if (job) {
          await runTurn(client, job.id, execute, signal, pollMs, retryMs);
          continue;
        }
      } catch (error) {
        if (error?.code === 'stop_unconfirmed' || error?.status === 401 || error?.status === 403) throw error;
        if (signal.aborted) return;
        if (connected !== false) {
          connected = false;
          onConnectionState?.(false);
        }
      }
      await wait(pollMs, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted || error?.code === 'stop_unconfirmed') throw error;
  }
}
