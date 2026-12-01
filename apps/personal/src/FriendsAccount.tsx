import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { api } from "./api";
import type { FriendsState } from "./Friends";
import { createFriendsAccountState } from "./friends-account-state";
import { desktopBridge } from "./native";

const FriendsAccountContext = createContext<ReturnType<typeof createFriendsAccountState> | null>(null);

export function FriendsAccountProvider({ children, keepFresh = false }: { children: ReactNode; keepFresh?: boolean }) {
  const [account] = useState(() => createFriendsAccountState(() => api<FriendsState>("/friends")));

  useEffect(() => {
    void account.refresh();
    const unsubscribe = keepFresh ? desktopBridge()?.onChanged(change => {
      if (change?.friendsAccountChanged) void account.refresh({ fresh: true });
    }) : undefined;
    const refresh = () => { void account.refresh(); };
    const timer = keepFresh ? window.setInterval(refresh, 10000) : undefined;
    window.addEventListener("focus", refresh);
    return () => {
      unsubscribe?.();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [account, keepFresh]);

  return <FriendsAccountContext.Provider value={account}>{children}</FriendsAccountContext.Provider>;
}

export function useFriendsAccount() {
  const account = useContext(FriendsAccountContext);
  if (!account) throw new Error("Friends account provider is missing");
  const snapshot = useSyncExternalStore(account.subscribe, account.getSnapshot);
  return { ...snapshot, getSnapshot: account.getSnapshot, setState: account.setState, refresh: account.refresh };
}
