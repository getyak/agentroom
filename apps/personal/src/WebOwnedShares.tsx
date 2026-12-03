import { useEffect, useRef, useState } from "react";
import { api, RequestError } from "./api";
import { subscribeLegacyBrowserFriendsAuth } from "./friends-browser-auth";
import { agentShareAudiences, agentShareDate, AgentShareStatusDetails, type AgentShareManagement } from "./AgentShareStatus";

type Share = AgentShareManagement & {
  id: string;
  name: string;
  audience: keyof typeof agentShareAudiences;
  createdAt: number;
  expiresAt?: number;
  requiresApproval?: boolean;
};
type Cursor = { createdAt: number; id: string };
type Page = { shares: Share[]; nextCursor?: Cursor };

export function WebOwnedShares({ actorCode, revision, onSessionChanged }: {
  actorCode: string; revision?: number; onSessionChanged: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [before, setBefore] = useState<Cursor>();
  const [page, setPage] = useState<Page>();
  const [problem, setProblem] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [sessionChanging, setSessionChanging] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => subscribeLegacyBrowserFriendsAuth(event => {
    request.current?.abort();
    setPage(undefined);
    setProblem("");
    if (event === "changing") setSessionChanging(true);
    else onSessionChanged();
  }), [onSessionChanged]);

  useEffect(() => {
    if (!expanded || sessionChanging) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    void api<Page>("/friends", { action: "card-owned-shares", actorCode, ...(before && { before }) }, "POST", signal)
      .then(result => {
        if (signal.aborted) return;
        setPage(result);
        setProblem("");
      }).catch(error => {
        if (signal.aborted) return;
        if (error instanceof RequestError && (error.status === 401 || error.code === "friend_login_changed")) {
          setPage(undefined);
          onSessionChanged();
          return;
        }
        setProblem(error instanceof Error ? error.message : "暂时无法读取分享记录。");
      });
    return () => controller.abort();
  }, [actorCode, before, expanded, onSessionChanged, refresh, revision, sessionChanging]);

  useEffect(() => {
    if (!expanded || sessionChanging) return;
    const update = () => { if (!document.hidden) setRefresh(value => value + 1); };
    const timer = window.setInterval(update, 30_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [expanded, sessionChanging]);

  return <section className="friends-panel friends-list" aria-label="分享管理" data-testid="web-owned-share-list">
    <div className="friends-row">
      <h2>分享管理</h2>
      <button type="button" className="friends-button" aria-expanded={expanded}
        data-testid="web-owned-shares-toggle" onClick={() => {
          setExpanded(value => !value);
          setBefore(undefined);
          setPage(undefined);
          setProblem("");
        }}>{expanded ? "收起" : "查看分享记录"}</button>
    </div>
    {expanded && <div className="friends-list">
      {problem && <p role="alert" className="friends-error">{problem}</p>}
      {!page && !problem && <p role="status">正在读取分享记录…</p>}
      {page?.shares.length === 0 && <p className="friends-muted">这个账号还没有分享记录。</p>}
      {page?.shares.map(share => <article className="friends-row" key={share.id} data-testid="web-owned-share" data-share-id={share.id}>
        <span>
          <strong dir="auto">{share.name}</strong>
          <small>{agentShareAudiences[share.audience]}{(share.recipientName || share.recipientHint) &&
            <> · <bdi>{share.recipientName || share.recipientHint}</bdi></>}</small>
          <AgentShareStatusDetails management={share} />
          <small>创建于 {agentShareDate(share.createdAt)}</small>
          {share.expiresAt !== undefined && <small>分享截止 <time dateTime={new Date(share.expiresAt).toISOString()} data-testid="web-owned-share-expiry">
            {agentShareDate(share.expiresAt)}</time></small>}
          {share.requiresApproval && <small>首问需要审批</small>}
        </span>
      </article>)}
      <div className="friends-actions">
        {before && <button type="button" className="friends-button" onClick={() => { setBefore(undefined); setPage(undefined); }}>返回最新</button>}
        {page?.nextCursor && <button type="button" className="friends-button" data-testid="web-owned-shares-more"
          onClick={() => { setBefore(page.nextCursor); setPage(undefined); }}>查看更早的分享</button>}
        <button type="button" className="friends-button" data-testid="web-owned-shares-refresh"
          onClick={() => setRefresh(value => value + 1)}>刷新</button>
        <a href="/app?view=requests" className="friends-button">查看审批</a>
      </div>
      <p className="friends-muted">可在发布这份分享的 Mac 或已配对的 iPhone 上管理链接。</p>
    </div>}
  </section>;
}
