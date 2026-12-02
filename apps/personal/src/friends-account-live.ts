import { api, RequestError } from "./api";
import type { createFriendsAccountState } from "./friends-account-state";

type Account = ReturnType<typeof createFriendsAccountState>;
const fallbackInterval = 5000;
const isRevision = (revision: unknown): revision is number =>
  typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0;

function waitForRetry(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = window.setTimeout(done, fallbackInterval);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function follow(account: Account, signal: AbortSignal) {
  let watchSupported = true;
  while (!signal.aborted) {
    const revision = account.getSnapshot().state?.revision;
    if (!watchSupported || !isRevision(revision)) {
      await waitForRetry(signal);
      if (!signal.aborted) await account.refresh();
      continue;
    }
    let observedRevision: number | undefined;
    try {
      const update = await api<{ revision: number }>("/friends", { action: "watch", revision }, undefined, signal);
      if (isRevision(update?.revision)) observedRevision = update.revision;
      else watchSupported = false;
    } catch (error) {
      if (error instanceof RequestError && ([404, 405, 501].includes(error.status) || error.code === "invalid_input")) {
        watchSupported = false;
      }
    }
    if (signal.aborted) return;
    // A watch only wakes the reader. A fresh snapshot confirms the account
    // and the revision, even after a heartbeat or an authorization error.
    const state = await account.refresh({ fresh: true });
    if (watchSupported && !signal.aborted &&
        (observedRevision === undefined || !isRevision(state?.revision) || state.revision < observedRevision)) {
      await waitForRetry(signal);
    }
  }
}

export function startBrowserFriendsWatch(account: Account) {
  let active: { code: string; controller: AbortController } | undefined;
  const reconcile = () => {
    const state = account.getSnapshot().state;
    const code = !document.hidden && state?.auth?.signedIn === true ? state.profile?.code : undefined;
    if (active?.code === code) return;
    active?.controller.abort();
    if (!code) {
      active = undefined;
      return;
    }
    const controller = new AbortController();
    active = { code, controller };
    void follow(account, controller.signal);
  };
  const onVisibility = () => {
    reconcile();
    if (!document.hidden) void account.refresh({ fresh: true });
  };
  const unsubscribe = account.subscribe(reconcile);
  document.addEventListener("visibilitychange", onVisibility);
  reconcile();
  return () => {
    unsubscribe();
    document.removeEventListener("visibilitychange", onVisibility);
    active?.controller.abort();
  };
}
