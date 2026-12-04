import type { createFriendsAccountState } from "./friends-account-state";
import { subscribeBrowserFriendsAuth } from "./friends-browser-auth";

type Account = ReturnType<typeof createFriendsAccountState>;
type WatchResult = number | "expired" | "unsupported" | "retry";
const fallbackInterval = 5000;
const browserAuthDeadline = 18_000;
const isRevision = (revision: unknown): revision is number =>
  typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0;

async function watchRevision(revision: number, signal: AbortSignal): Promise<WatchResult> {
  const response = await fetch("/api/friends", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "watch", revision }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if ([204, 404, 405, 501].includes(response.status)) return "unsupported";
  const result: { revision?: unknown; error?: { code?: unknown } } | null = await response.json();
  if (response.status === 401 && result?.error?.code === "friend_login_required") return "expired";
  if (response.status === 400 && result?.error?.code === "invalid_input") return "unsupported";
  if (!response.ok) return "retry";
  return isRevision(result?.revision) ? result.revision : "unsupported";
}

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

async function follow(account: Account, code: string, signal: AbortSignal) {
  let watchSupported = true;
  while (!signal.aborted) {
    const revision = account.getSnapshot().state?.revision;
    if (!watchSupported || !isRevision(revision)) {
      await waitForRetry(signal);
      if (!signal.aborted) await account.refresh();
      continue;
    }
    const result = await watchRevision(revision, signal).catch(() => "retry" as const);
    if (signal.aborted) return;
    if (result === "expired") {
      const current = account.getSnapshot().state;
      if (current?.profile?.code !== code || current.auth?.signedIn !== true) return;
      // Fence older reads before removing private data and checking the current cookie.
      account.setState({
        enabled: current.enabled, profile: null, relationships: [], invitation: null,
        auth: { ...current.auth, signedIn: false }, sessionExpired: true,
      });
      await account.refresh({ fresh: true });
      return;
    }
    if (result === "unsupported") watchSupported = false;
    // A fresh snapshot confirms the current revision after delivery or heartbeat.
    const state = await account.refresh({ fresh: true });
    if (watchSupported && !signal.aborted &&
        (!isRevision(result) || !isRevision(state?.revision) || state.revision < result)) {
      await waitForRetry(signal);
    }
  }
}

export function startBrowserFriendsWatch(account: Account, watchRevisions = true) {
  let active: { code: string; controller: AbortController } | undefined;
  const reconcile = () => {
    const state = account.getSnapshot().state;
    const code = watchRevisions && !document.hidden && state?.auth?.signedIn === true ? state.profile?.code : undefined;
    if (active?.code === code) return;
    active?.controller.abort();
    if (!code) {
      active = undefined;
      return;
    }
    const controller = new AbortController();
    active = { code, controller };
    void follow(account, code, controller.signal);
  };
  const onVisibility = () => {
    reconcile();
    if (!document.hidden) void account.refresh({ fresh: true });
  };
  const unsubscribe = account.subscribe(reconcile);
  const pendingAuth = new Map<string, number>();
  const refreshAuth = () => {
    if (pendingAuth.size) return;
    account.setBrowserAuthPending(false);
    if (!document.hidden) void account.refresh({ fresh: true });
  };
  const settleAuth = (id: string) => {
    const timer = pendingAuth.get(id);
    if (timer === undefined) account.setBrowserAuthPending(true);
    else {
      window.clearTimeout(timer);
      pendingAuth.delete(id);
    }
    refreshAuth();
  };
  const restored = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    account.setBrowserAuthPending(true);
    refreshAuth();
  };
  const unsubscribeBrowserAuth = subscribeBrowserFriendsAuth(event => {
    if (event.phase === "settled") {
      settleAuth(event.id);
    } else if (!pendingAuth.has(event.id)) {
      account.setBrowserAuthPending(true);
      pendingAuth.set(event.id, window.setTimeout(() => settleAuth(event.id), browserAuthDeadline));
    }
  });
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pageshow", restored);
  reconcile();
  return () => {
    unsubscribe();
    unsubscribeBrowserAuth?.();
    for (const timer of pendingAuth.values()) window.clearTimeout(timer);
    account.setBrowserAuthPending(false);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", restored);
    active?.controller.abort();
  };
}
