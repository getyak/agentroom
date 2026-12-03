import { randomBytes } from 'node:crypto';
import { release } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';

export function pairedRunnerPlatform(platform = process.platform, kernel = release()) {
  if (platform === 'darwin') return 'darwin';
  if (platform !== 'linux') return null;
  if (/wsl2|microsoft-standard/i.test(kernel)) return 'wsl2';
  return /microsoft/i.test(kernel) ? null : 'linux';
}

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
        if (typeof payload?.error?.code === 'string') error.code = payload.error.code;
        throw error;
      }
      return payload;
    },
  };
}

const definitive = error => error?.status >= 400 && error.status < 500 && error.status !== 429;

async function retry(client, action, fields, signal, retryMs, attempts = 3) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try { return await client.act(action, fields, signal); }
    catch (error) {
      if (attempt + 1 >= attempts || definitive(error) || signal.aborted) throw error;
      await wait(retryMs, undefined, { signal });
    }
  }
}

async function watchLease(client, lease, controller, cancellation, signal, pollMs) {
  let failedAt;
  try {
    while (!signal.aborted) {
      await wait(pollMs, undefined, { signal });
      try {
        const { cancel } = await client.act('heartbeat', lease, signal);
        if (cancel === true) {
          cancellation.abort();
          return;
        }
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
  const receiptDeadline = AbortSignal.timeout(120_000);
  const job = await retry(client, 'claim', lease, signal, retryMs);
  if (job.id !== jobId || !Array.isArray(job.messages)) throw new Error('运行器收到无效任务');
  const controller = new AbortController();
  const cancellation = new AbortController();
  const stopHeartbeat = new AbortController();
  const timeout = AbortSignal.timeout(90_000);
  const executionSignal = AbortSignal.any([signal, controller.signal, cancellation.signal, timeout]);
  const heartbeatSignal = AbortSignal.any([signal, controller.signal, stopHeartbeat.signal]);
  if (job.cancel === true) cancellation.abort();
  const heartbeat = watchLease(client, lease, controller, cancellation, heartbeatSignal, pollMs);
  let result;
  let unconfirmed;
  try {
    executionSignal.throwIfAborted();
    const reply = await execute(job, executionSignal);
    executionSignal.throwIfAborted();
    result = typeof reply === 'string' && reply.trim() ? { text: reply.trim().slice(0, 12_000) } : { failed: true };
  } catch (error) {
    const reason = error?.code === 'stop_unconfirmed' ? 'stop_unconfirmed' : signal.aborted ? 'runner_stopped'
      : timeout.aborted || error?.code === 'timeout' ? 'execution_timeout' : 'execution_failed';
    result = { failed: true, reason };
    if (error?.code === 'stop_unconfirmed') unconfirmed = error;
  } finally {
    stopHeartbeat.abort();
    await heartbeat;
  }
  const outcome = { ...lease, ...result };
  if (!controller.signal.aborted) {
    if (signal.aborted || unconfirmed) {
      try { await client.act('finish', outcome, AbortSignal.timeout(2500)); }
      catch { /* The service lease expires if the final receipt cannot be delivered. */ }
    } else {
      await retry(client, 'finish', outcome, AbortSignal.any([signal, receiptDeadline]), retryMs, Infinity);
    }
  }
  if (unconfirmed) throw unconfirmed;
}

export async function runPairedRunner({ client, execute, signal, pollMs = 5000, retryMs = 800, beforePoll, onConnectionState }) {
  let connected;
  try {
    while (!signal.aborted) {
      try {
        await beforePoll?.();
        signal.throwIfAborted();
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
        if (error?.status !== 409 && connected !== false) {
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
