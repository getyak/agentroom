import type { FriendsState } from "./Friends";
import type { RequestError } from "./friends-diagnostics";

export type FriendContactPreference = {
  code: string;
  version: number;
  alias: string;
  note: string;
  labels: string[];
  labelsSet?: boolean;
  favorite: boolean;
  hidden: boolean;
};

export function hasSyncedContactLabels(preference: FriendContactPreference | undefined, envelope?: boolean) {
  return (envelope ?? preference?.labelsSet) === true || Boolean(preference?.labels.length);
}

export function contactPreferenceRequest(value: FriendContactPreference, labelsEdited: boolean, state: FriendsState) {
  const { code, version, alias, note, labels, favorite, hidden } = value;
  const contact = { code, version, alias, note, favorite, hidden };
  if (state.contactLabelOverrides) return { ...contact, labels: labelsEdited ? labels : [], labelsSet: labelsEdited };
  const previous = state.contactPreferences?.find(item => item.code === code)?.labels ?? [];
  return { ...contact, labels: labelsEdited ? labels : previous };
}

type Relationship = FriendsState["relationships"][number];
export function applyFriendDecision(state: FriendsState | null, actorCode: string, receipt: Relationship) {
  if (!state || state.profile?.code !== actorCode || (state.auth?.required && !state.auth.signedIn)) return state;
  const previous = state.relationships.find(item => item.person.code === receipt.person.code);
  if (!previous || previous.version !== receipt.version - 1) return state;
  return { ...state, relationships: state.relationships.map(item => item === previous ? receipt : item) };
}

type Snapshot = {
  state: FriendsState | null;
  error: string;
  failure?: unknown;
  refreshCount: number;
  browserAuthEpoch: number;
  browserAuthPending: boolean;
};
type StateUpdate = FriendsState | null | ((state: FriendsState | null) => FriendsState | null);

export function createFriendsAccountState(load: (active: () => boolean) => Promise<FriendsState>) {
  let snapshot: Snapshot = { state: null, error: "", refreshCount: 0, browserAuthEpoch: 0, browserAuthPending: false };
  let version = 0;
  let pending: Promise<FriendsState | null> | undefined;
  let browserAuthPending = false;
  let browserAuthEpoch = 0;
  const listeners = new Set<() => void>();
  const unconfirmedRequests = new Map<string, { version: number; error: RequestError }>();

  const publish = (state: FriendsState | null, error = "", refreshCount = snapshot.refreshCount, failure?: unknown) => {
    if (state?.profile?.code !== snapshot.state?.profile?.code || state?.origin !== snapshot.state?.origin) unconfirmedRequests.clear();
    snapshot = { state, error, failure, refreshCount, browserAuthEpoch, browserAuthPending };
    for (const listener of listeners) listener();
  };
  const withOrigin = (state: FriendsState | null) =>
    state && !state.origin && snapshot.state?.origin ? { ...state, origin: snapshot.state.origin } : state;

  return {
    getSnapshot: () => snapshot,
    unconfirmedRequests,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setBrowserAuthPending(active: boolean) {
      if (browserAuthPending === active) return;
      browserAuthPending = active;
      if (!active) return;
      browserAuthEpoch++;
      version++;
      pending = undefined;
      publish(null);
    },
    setState(update: StateUpdate, expectedBrowserAuthEpoch = browserAuthEpoch) {
      if (browserAuthPending || expectedBrowserAuthEpoch !== browserAuthEpoch) return;
      const state = typeof update === "function" ? update(snapshot.state) : update;
      if (state === snapshot.state) return;
      version++;
      pending = undefined;
      publish(withOrigin(state));
    },
    refresh({ fresh = false } = {}) {
      if (browserAuthPending) return Promise.resolve(null);
      if (pending && !fresh) return pending;
      const current = ++version;
      const request = Promise.resolve().then(() => load(() => current === version)).then(
        state => {
          if (current !== version) return null;
          const next = withOrigin(state);
          publish(next, "", snapshot.refreshCount + 1);
          return next;
        },
        error => {
          if (current === version) {
            const message = error instanceof Error ? error.message : "好友服务暂时无法连接，请重试。";
            publish(snapshot.state, message, snapshot.refreshCount, error);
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
