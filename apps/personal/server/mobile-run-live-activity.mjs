import { digest } from './store.mjs';

const heartbeatInterval = 25_000;
const maxActivityLifetime = 8 * 60 * 60_000;
const bindReservationLifetime = 120_000;
const kind = 'mobile_run_live_activity';
const definitiveFailure = error => [401, 403, 404, 409, 410].includes(error?.status);

export function createMobileRunActivityRelay({ store, relay, source, ownerCode, enabledDevice, readRun, isTerminal, guard, clock = Date.now }) {
  let running, timer, interval, queued = false, stopped = false;
  const inFlightBindings = new Map();

  function retire(row) {
    if (row.bindDeadline > clock()) store.put(kind, { id: row.id, retired: true, expiresAt: row.bindDeadline });
    else store.delete(kind, row.id);
  }

  async function write(input, session) {
    const receipt = await relay.send(input, session);
    if (receipt?.ok !== true) throw new Error('The Live Activity relay receipt is invalid');
  }

  async function sendSample(row, session) {
    let status;
    const mayPublish = row.ownerCode === ownerCode && row.sourceId === source().sourceId && row.publisher === session.id;
    if (!mayPublish) {
      retire(row);
      return;
    }
    if (enabledDevice(row.deviceId)) {
      try { status = readRun(row.threadId, row.runId); }
      catch (error) { if (error?.status !== 404) throw error; }
    }
    if (!status) {
      await write({ action: 'withdraw', sourceId: row.sourceId, registrationId: row.id }, session);
      retire(row);
      return;
    }
    const now = clock();
    const elapsed = now - row.lastSentAt;
    if (!row.pending && status.phase === row.phase && elapsed >= 0 && elapsed < heartbeatInterval) return;
    const version = row.pending && status.phase === row.phase ? row.version : row.version + 1;
    const pending = store.put(kind, { ...row, phase: status.phase, version, pending: true });
    await write({ action: 'sample', sourceId: row.sourceId, registrationId: row.id, version, phase: pending.phase }, session);
    if (isTerminal(pending.phase)) retire(row);
    else store.put(kind, { ...pending, lastSentAt: now, pending: false });
  }

  async function sample() {
    if (stopped) return;
    guard();
    const session = relay.captureSession();
    for (const row of store.list(kind)) {
      if (stopped) return;
      guard();
      if (row.expiresAt <= clock()) {
        if (!inFlightBindings.has(row.id)) store.delete(kind, row.id);
        continue;
      }
      if (row.retired || row.bound === false || !session?.current()) continue;
      try { await sendSample(row, session); }
      catch (error) { if (definitiveFailure(error)) retire(row); }
    }
  }

  async function confirmBinding(row, session, bindSecret, phoneProof, verifyCurrent) {
    await write({ action: 'bind', sourceId: row.sourceId, registrationId: row.id, bindSecret, phoneProof }, session);
    try {
      await verifyCurrent();
      if (stopped || !session.current() || row.bindDeadline <= clock()) throw relay.unavailable();
      const current = readRun(row.threadId, row.runId);
      if (isTerminal(current.phase)) throw relay.unavailable();
      store.put(kind, { ...row, bound: true, version: 0, pending: false, lastSentAt: 0,
        expiresAt: clock() + maxActivityLifetime });
    } catch (error) {
      retire(row);
      if (session.current()) void relay.send({ action: 'withdraw', sourceId: row.sourceId, registrationId: row.id }, session).catch(() => {});
      throw error;
    }
    wake();
    return { ok: true };
  }

  function wake() {
    if (stopped || timer) return;
    if (running) { queued = true; return; }
    timer = setTimeout(() => {
      timer = undefined;
      running = sample().catch(() => {}).finally(() => {
        running = undefined;
        if (queued) { queued = false; wake(); }
      });
    }, 100);
    timer.unref();
  }

  return {
    wake,
    start() {
      if (interval) return;
      interval = setInterval(wake, 10_000);
      interval.unref();
      wake();
    },
    async bind({ registrationId, bindSecret, phoneProof, threadId, runId, deviceId, verifyCurrent }) {
      const session = relay.captureSession();
      if (stopped || !session?.current()) throw relay.unavailable();
      const { sourceId } = source();
      const bindHash = digest(bindSecret);
      const now = clock();
      let row = store.get(kind, registrationId);
      if (row) {
        if (row.retired || row.expiresAt <= now || row.ownerCode !== ownerCode || row.sourceId !== sourceId ||
            row.deviceId !== deviceId || row.threadId !== threadId || row.runId !== runId ||
            row.publisher !== session.id || row.bindHash !== bindHash) throw relay.unavailable();
        if (row.bound) return { ok: true };
      } else {
        const pending = store.list(kind).filter(item => item.bound === false && item.expiresAt > now);
        if (pending.length >= 32 || pending.filter(item => item.deviceId === deviceId).length >= 8) throw relay.unavailable();
        const bindDeadline = now + bindReservationLifetime;
        row = store.put(kind, { id: registrationId, ownerCode, sourceId, publisher: session.id, deviceId,
          threadId, runId, bindHash, bindDeadline, bound: false, expiresAt: bindDeadline });
      }
      const existing = inFlightBindings.get(registrationId);
      if (existing) return existing;
      const confirming = confirmBinding(row, session, bindSecret, phoneProof, verifyCurrent)
        .finally(() => inFlightBindings.delete(registrationId));
      inFlightBindings.set(registrationId, confirming);
      return confirming;
    },
    async close() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(interval);
      await running;
      await Promise.allSettled(inFlightBindings.values());
    },
  };
}
