import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { api } from "./api";
import type { FriendsState } from "./Friends";
import { startBrowserFriendsWatch } from "./friends-account-live";
import { createFriendsAccountState } from "./friends-account-state";
import { desktopBridge } from "./native";
import { RequestError, retryFriendsRead } from "./friends-diagnostics";

const FriendsAccountContext = createContext<ReturnType<typeof createFriendsAccountState> | null>(null);

export function FriendsAccountProvider({ children, keepFresh = false, liveBrowser = false, watchBrowserAuth = false }: {
  children: ReactNode; keepFresh?: boolean; liveBrowser?: boolean; watchBrowserAuth?: boolean;
}) {
  const [account] = useState(() => createFriendsAccountState(active => retryFriendsRead(async () => {
    const state = await api<FriendsState>("/friends");
    if (typeof state?.enabled !== "boolean" || !Array.isArray(state.relationships)) {
      throw new RequestError("好友服务返回了无法读取的账号状态。", "friends_invalid_response", 200);
    }
    return state;
  }, active)));

  useEffect(() => {
    void account.refresh();
    const stopWatch = liveBrowser || watchBrowserAuth ? startBrowserFriendsWatch(account, liveBrowser) : undefined;
    const unsubscribe = keepFresh ? desktopBridge()?.onChanged(change => {
      if (change?.friendsAccountChanged) void account.refresh({ fresh: true });
    }) : undefined;
    const refresh = () => { void account.refresh(); };
    const timer = keepFresh ? window.setInterval(refresh, 10000) : undefined;
    window.addEventListener("focus", refresh);
    return () => {
      stopWatch?.();
      unsubscribe?.();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [account, keepFresh, liveBrowser, watchBrowserAuth]);

  return <FriendsAccountContext.Provider value={account}>{children}</FriendsAccountContext.Provider>;
}

export function useFriendsAccount() {
  const account = useContext(FriendsAccountContext);
  if (!account) throw new Error("Friends account provider is missing");
  const snapshot = useSyncExternalStore(account.subscribe, account.getSnapshot);
  const { browserAuthEpoch } = snapshot;
  const setState = useCallback((update: Parameters<typeof account.setState>[0]) =>
    account.setState(update, browserAuthEpoch), [account, browserAuthEpoch]);
  return { ...snapshot, getSnapshot: account.getSnapshot, setState, refresh: account.refresh, unconfirmedRequests: account.unconfirmedRequests };
}
