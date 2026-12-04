import { lazy, Suspense, useCallback } from "react";
import type { FriendsState } from "./Friends";
import { useFriendsAccount } from "./FriendsAccount";
import { FriendsSignIn } from "./FriendsSignIn";
import { FriendsFailure } from "./FriendsFailure";
import { friendsUnconfigured } from "./friends-diagnostics";
import { Brand } from "./WebBrand";

const WebSignedWorkspace = lazy(() => import("./WebSignedWorkspace").then(module => ({ default: module.WebSignedWorkspace })));

export function WebWorkspace() {
  const { state, error, failure, browserAuthEpoch, browserAuthPending, setState, refresh } = useFriendsAccount();
  const refreshAccount = useCallback(() => { void refresh({ fresh: true }); }, [refresh]);
  const sessionChanged = useCallback(() => {
    setState(null);
    refreshAccount();
  }, [refreshAccount, setState]);
  const profile = state?.auth?.signedIn === true ? state.profile : null;
  if (profile && state) return <Suspense fallback={<main className="web-entry"><p role="status">正在打开工作区…</p></main>}>
    <WebSignedWorkspace key={`${profile.code}/${browserAuthEpoch}`} state={state} profile={profile} onSessionChanged={sessionChanged} />
  </Suspense>;

  const disabled = state?.enabled === false;
  const failureMessage = error || (disabled ? friendsUnconfigured.message : "");
  return <main className="web-entry" data-testid="web-sign-in">
    <div className="web-entry-grid">
      <section className="web-entry-intro">
        <Brand />
        <div className="web-entry-copy">
          <h1>和你的 Agent 开始对话</h1>
          <p>打开浏览器联系好友、与远程 Agent 聊天，或连接自己电脑上的 Agent。</p>
        </div>
      </section>
      <section className="friends-panel web-entry-account" aria-label="AgentRoom 账号">
        {failureMessage && <FriendsFailure message={failureMessage} error={failure ?? friendsUnconfigured}
          step="读取账号" origin={location.origin} retry={refreshAccount} testId={error ? "friends-error" : "friends-unconfigured"} />}
        {!state && !error && <p role="status">{browserAuthPending ? "正在核对当前账号…" : "正在连接 AgentRoom…"}</p>}
        {state?.enabled && <>
          {state.sessionExpired && <p role="status">登录已过期，请重新登录以继续。</p>}
          <FriendsSignIn<FriendsState> available={state.enabled && state.auth?.available === true} providers={state.auth?.providers} ownerName="" onSignedIn={setState} />
        </>}
      </section>
    </div>
  </main>;
}
