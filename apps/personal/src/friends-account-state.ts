import type { FriendsState } from "./Friends";

type Snapshot = { state: FriendsState | null; error: string; refreshCount: number };
type StateUpdate = FriendsState | null | ((state: FriendsState | null) => FriendsState | null);

export function createFriendsAccountState(load: () => Promise<FriendsState>) {
  let snapshot: Snapshot = { state: null, error: "", refreshCount: 0 };
  let version = 0;
  let pending: Promise<FriendsState | null> | undefined;
  const listeners = new Set<() => void>();

  const publish = (state: FriendsState | null, error = "", refreshCount = snapshot.refreshCount) => {
    snapshot = { state, error, refreshCount };
    for (const listener of listeners) listener();
  };
  const withOrigin = (state: FriendsState | null) =>
    state && !state.origin && snapshot.state?.origin ? { ...state, origin: snapshot.state.origin } : state;

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setState(update: StateUpdate) {
      const state = typeof update === "function" ? update(snapshot.state) : update;
      if (state === snapshot.state) return;
      version++;
      pending = undefined;
      publish(withOrigin(state));
    },
    refresh({ fresh = false } = {}) {
      if (pending && !fresh) return pending;
      const current = ++version;
      const request = Promise.resolve().then(load).then(
        state => {
          if (current !== version) return null;
          const next = withOrigin(state);
          publish(next, "", snapshot.refreshCount + 1);
          return next;
        },
        error => {
          if (current === version) {
            publish(snapshot.state, error instanceof Error ? error.message : "好友服务暂时无法连接，请重试。");
          }
          return null;
        },
      ).finally(() => {
        if (pending === request) pending = undefined;
      });
      pending = request;
      return request;
    },
  };
}
