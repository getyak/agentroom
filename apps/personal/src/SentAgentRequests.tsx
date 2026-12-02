import { useEffect, useRef, useState } from "react";
import { api, friendsBrowserAuthChannel, RequestError } from "./api";
import { friendError } from "./friend-api";
import { desktopBridge } from "./native";
import "./friends.css";

const labels = { pending: "等待审批", approved: "已批准", denied: "已拒绝", withdrawn: "已撤回", expired: "已过期" } as const;
type Status = keyof typeof labels;
type Cursor = { createdAt: number; id: string };
type SentRequest = {
  requestId: string; conversationId: string; agentName: string; owner: { code: string; name: string };
  summary: string; requestedAt: number; decidedAt?: number; expiresAt?: number; status: Status; canOpen: boolean;
};
type Page = { requests: SentRequest[]; nextCursor?: Cursor };
type Destination = { conversationId: string; url: string };
const date = (value: number) => new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const request = <T,>(action: string, fields: Record<string, unknown>, signal?: AbortSignal) =>
  api<T>("/friends", { action, ...fields }, "POST", signal);

export function SentAgentRequests({ actorCode, revision, reloadVersion, onSessionChanged }: {
  actorCode: string; revision?: number; reloadVersion?: number; onSessionChanged?: () => void;
}) {
  const [status, setStatus] = useState<Status | "">("");
  const [query, setQuery] = useState("");
  const [before, setBefore] = useState<Cursor>();
  const [page, setPage] = useState<Page>();
  const [refresh, setRefresh] = useState(0);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const mutation = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    mutation.current = false;
    setBusy(false);
    const clearAccount = () => {
      controller.abort();
      setPage(undefined);
      setProblem("");
      setBusy(false);
    };
    const desktop = desktopBridge();
    const unlisten = desktop?.onChanged(event => {
      if (event?.friendsAccountChanged) clearAccount();
    });
    const authChannel = !desktop && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(friendsBrowserAuthChannel) : undefined;
    if (authChannel) authChannel.onmessage = event => {
      if (event.data === "changing") clearAccount();
      if (event.data === "changed") onSessionChanged?.();
    };
    return () => { controller.abort(); unlisten?.(); authChannel?.close(); };
  }, [actorCode, onSessionChanged]);

  useEffect(() => {
    const scope = active.current;
    if (!scope || scope.signal.aborted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([scope.signal, controller.signal]);
    const fields = { actorCode, ...(status && { status }), ...(query.trim() && { query: query.trim() }), ...(before && { before }) };
    const timer = window.setTimeout(() => void request<Page>("card-sent-requests", fields, signal).then(next => {
      if (!signal.aborted) {
        setPage(next);
        setProblem("");
      }
    }).catch(error => {
      if (signal.aborted) return;
      if (error instanceof RequestError && (error.status === 401 || error.code === "friend_login_changed")) {
        setPage(undefined);
        onSessionChanged?.();
      }
      setProblem(friendError(error));
    }), query.trim() ? 200 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [actorCode, before, status, query, revision, reloadVersion, refresh, onSessionChanged]);

  useEffect(() => {
    const readIfVisible = () => {
      if (!document.hidden && !mutation.current) setRefresh(count => count + 1);
    };
    const timer = window.setInterval(readIfVisible, 30000);
    document.addEventListener("visibilitychange", readIfVisible);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", readIfVisible); };
  }, [actorCode]);

  const act = async (item: SentRequest, kind: "open" | "withdraw") => {
    const controller = active.current;
    if (!controller || controller.signal.aborted || mutation.current) return;
    mutation.current = true;
    setBusy(true);
    setProblem("");
    const fields = { actorCode, requestId: item.requestId };
    try {
      if (kind === "withdraw") {
        await request("card-sent-request-withdraw", fields, controller.signal);
        if (!controller.signal.aborted) setRefresh(count => count + 1);
      } else {
        const destination = await request<Destination>("card-sent-request-open", fields, controller.signal);
        if (controller.signal.aborted) return;
        if (destination.conversationId !== item.conversationId) throw new Error("对话已变更，请刷新后重试。");
        const openNative = desktopBridge()?.openReceivedAgentCard;
        if (openNative) await openNative({ actorCode, ...destination });
        else location.assign(destination.url);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && (error.status === 401 || error.code === "friend_login_changed")) {
        setPage(undefined);
        onSessionChanged?.();
      }
      setProblem(friendError(error));
      if (error instanceof RequestError && [404, 409].includes(error.status)) setRefresh(count => count + 1);
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = false;
        setBusy(false);
      }
    }
  };

  return <section className="friends-panel friends-list sent-agent-requests" aria-label="我发出的 Agent 申请" data-testid="sent-agent-requests">
    <h2>我发出的 Agent 申请</h2>
    <div className="friends-actions">
      <label className="friends-field">搜索<input type="search" value={query} maxLength={80} placeholder="Agent 或分享者" data-testid="sent-agent-search" onChange={event => {
        setQuery(event.target.value); setBefore(undefined); setPage(undefined);
      }} /></label>
      <label className="friends-field">状态<select data-testid="sent-agent-status-filter" value={status} onChange={event => {
        setStatus(event.target.value as Status | ""); setBefore(undefined); setPage(undefined);
      }}><option value="">全部</option>{Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
    </div>
    {problem && <p className="friends-error" role="alert">{problem}</p>}
    {!page && !problem && <p role="status">正在读取申请…</p>}
    {page?.requests.length === 0 && <p className="friends-muted">没有符合条件的申请。</p>}
    {page?.requests.map(item => <article key={item.requestId} className="friends-row"
      data-testid="sent-agent-request" data-request-id={item.requestId} data-status={item.status}>
      <span><strong>{item.agentName}</strong><small>{item.owner.name} · {date(item.requestedAt)}</small>
        <small className="sent-agent-request-summary" dir="auto">{item.summary}</small>
        <small>{labels[item.status]}{item.expiresAt !== undefined && ` · 授权至 ${date(item.expiresAt)}`}</small>
        {item.decidedAt !== undefined && item.status !== "pending" && <small>处理于 {date(item.decidedAt)}</small>}
        {!item.canOpen && <small>原会话的访问已结束</small>}
      </span>
      {item.canOpen && <div className="friends-actions">
        <button type="button" className="friends-button" data-testid="sent-agent-open" disabled={busy} onClick={() => void act(item, "open")}>打开原会话</button>
        {item.status === "pending" && <button type="button" className="friends-text" data-testid="sent-agent-withdraw" disabled={busy} onClick={() => void act(item, "withdraw")}>撤回申请</button>}
      </div>}
    </article>)}
    {(before || page?.nextCursor) && <div className="friends-actions">
      {before && <button type="button" className="friends-button" onClick={() => { setBefore(undefined); setPage(undefined); }}>返回最新</button>}
      {page?.nextCursor && <button type="button" className="friends-button" data-testid="sent-agent-more" onClick={() => { setBefore(page.nextCursor); setPage(undefined); }}>查看更早的申请</button>}
    </div>}
  </section>;
}
