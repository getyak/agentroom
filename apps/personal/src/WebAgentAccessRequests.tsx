import { useEffect, useRef, useState } from "react";
import { api, RequestError } from "./api";
import { friendError } from "./friend-api";
import { useFriendsAccount } from "./FriendsAccount";
import { webSessionChanged } from "./web-agent-api";

const options = {
  once: "允许本次对话（最多 1 小时）",
  "1d": "允许 1 天",
  "7d": "允许 7 天",
  "30d": "允许 30 天",
  deny: "拒绝这次申请",
} as const;
const statuses = { pending: "待处理", approved: "已批准", denied: "已拒绝", withdrawn: "已撤回", expired: "已失效" } as const;
const audiences = { public: "公开链接", friend: "好友定向分享", email: "邮箱定向分享" };
type Decision = keyof typeof options;
type Cursor = { createdAt: number; id: string };
type AccessRequest = {
  requestId: string; conversationId: string; agentName: string; audience: keyof typeof audiences; requester: string;
  summary: string; requestedAt: number; shareExpiresAt: number | null;
  status: keyof typeof statuses; decision?: Decision; decidedAt?: number; expiresAt?: number;
};
type Page = { requests: AccessRequest[]; nextCursor?: Cursor };
type Receipt = { requestId: string; decision: Decision; decidedAt: number; expiresAt?: number };
type Review = { request: AccessRequest; decision: Decision | ""; submitted: boolean };
const date = (time: number) => new Date(time).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const call = <T,>(action: string, fields: Record<string, unknown>, signal?: AbortSignal) =>
  api<T>("/friends", { action, ...fields }, "POST", signal);

export function WebAgentAccessRequests({ actorCode, revision, reloadVersion, onSessionChanged }: {
  actorCode: string; revision?: number; reloadVersion: number; onSessionChanged: () => void;
}) {
  const { getSnapshot, browserAuthEpoch } = useFriendsAccount();
  const [scope, setScope] = useState<"pending" | "history">("pending");
  const [before, setBefore] = useState<Cursor>();
  const [page, setPage] = useState<Page>();
  const [review, setReview] = useState<Review>();
  const [readError, setReadError] = useState("");
  const [decisionError, setDecisionError] = useState("");
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const mutation = useRef<AbortController>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const current = () => {
    const snapshot = getSnapshot();
    return snapshot.browserAuthEpoch === browserAuthEpoch && snapshot.state?.auth?.signedIn === true &&
      snapshot.state.profile?.code === actorCode;
  };

  useEffect(() => () => mutation.current?.abort(), [actorCode, browserAuthEpoch]);
  useEffect(() => {
    const controller = new AbortController();
    const live = () => !controller.signal.aborted && getSnapshot().browserAuthEpoch === browserAuthEpoch &&
      getSnapshot().state?.profile?.code === actorCode && getSnapshot().state?.auth?.signedIn === true;
    void call<Page>("card-access-requests", { actorCode, status: scope, ...(before && { before }) }, controller.signal)
      .then(next => {
        if (!live()) return;
        setPage(next);
        setReadError("");
      }, error => {
        if (!live()) return;
        if (webSessionChanged(error)) {
          setPage(undefined);
          setReview(undefined);
          onSessionChanged();
        } else {
          setReadError(friendError(error));
        }
      });
    return () => controller.abort();
  }, [actorCode, before, browserAuthEpoch, getSnapshot, onSessionChanged, refresh, reloadVersion, revision, scope]);
  useEffect(() => {
    const wake = () => {
      if (!document.hidden) setRefresh(value => value + 1);
    };
    const interval = window.setInterval(wake, 30_000);
    document.addEventListener("visibilitychange", wake);
    return () => { window.clearInterval(interval); document.removeEventListener("visibilitychange", wake); };
  }, []);

  const changeScope = (next: typeof scope) => {
    if (next === scope) return;
    setReview(undefined);
    setDecisionError("");
    setReadError("");
    setBefore(undefined);
    setPage(undefined);
    setScope(next);
  };
  const decide = async (draft: Review) => {
    if (!draft.decision || mutation.current || !current()) return;
    const { request, decision } = draft;
    const controller = new AbortController();
    mutation.current = controller;
    setReview({ ...draft, submitted: true });
    setDecisionError("");
    setNotice("");
    setBusy(true);
    try {
      const { receipt } = await call<{ receipt: Receipt }>("card-access-answer", {
        actorCode, requestId: request.requestId, conversationId: request.conversationId, decision,
        expectedShareExpiresAt: request.shareExpiresAt,
      }, controller.signal);
      if (!current() || controller.signal.aborted) return;
      const { expiresAt } = receipt;
      const hasDeadline = typeof expiresAt === "number" && Number.isFinite(expiresAt);
      if (receipt.requestId !== request.requestId || receipt.decision !== decision ||
          !Number.isFinite(receipt.decidedAt) || (decision === "deny" ? expiresAt !== undefined : !hasDeadline)) {
        throw new Error("暂时无法确认决定回执，请重试原决定。");
      }
      setNotice(expiresAt === undefined ? "已拒绝申请。" : `已批准申请。授权至 ${date(expiresAt)}，由发布这份分享的设备处理。`);
      setPage(previous => previous && { ...previous, requests: previous.requests.filter(item => item.requestId !== request.requestId) });
      setReview(undefined);
      setRefresh(value => value + 1);
      heading.current?.focus();
    } catch (error) {
      if (!current() || controller.signal.aborted) return;
      if (webSessionChanged(error)) {
        setPage(undefined);
        setReview(undefined);
        onSessionChanged();
      } else {
        setDecisionError(friendError(error));
        if (error instanceof RequestError && [403, 404, 409].includes(error.status)) {
          setReview(undefined);
          setRefresh(value => value + 1);
          heading.current?.focus();
        }
      }
    } finally {
      mutation.current = null;
      if (current() && !controller.signal.aborted) setBusy(false);
    }
  };

  if (!current()) return null;
  return <section className="friends-list web-agent-access" aria-labelledby="web-agent-access-heading" data-testid="web-agent-access">
    <h2 id="web-agent-access-heading" tabIndex={-1} ref={heading}>别人申请使用我的 Agent</h2>
    <div className="friends-actions" role="group" aria-label="申请状态">
      <button type="button" className="web-button" aria-pressed={scope === "pending"} disabled={busy}
        data-testid="web-agent-access-pending" onClick={() => changeScope("pending")}>待处理</button>
      <button type="button" className="web-button" aria-pressed={scope === "history"} disabled={busy}
        data-testid="web-agent-access-history" onClick={() => changeScope("history")}>历史</button>
    </div>
    {notice && <p className="friends-notice" role="status" data-testid="web-agent-access-receipt">{notice}</p>}
    {decisionError && <p className="friends-error" role="alert">{decisionError}</p>}
    {readError && <p className="friends-error" role="alert">{readError}</p>}
    {!page && !readError && <p className="friends-muted" role="status">正在读取申请…</p>}
    {page?.requests.length === 0 && <p className="friends-muted">{scope === "pending" ? "没有待处理的 Agent 访问申请。" : "暂无申请历史。"}</p>}
    {page?.requests.map(item => <article className="friends-row" key={item.requestId}
      data-testid="web-agent-access-row" data-request-id={item.requestId} data-status={item.status}>
      <span><strong>{item.agentName}</strong>
        <small>{item.requester} · {audiences[item.audience]} · {date(item.requestedAt)}</small>
        <small className="web-agent-access-summary" dir="auto">{item.summary}</small>
        {item.status !== "pending" && <small>{statuses[item.status]}{item.expiresAt !== undefined && ` · 原授权至 ${date(item.expiresAt)}`}</small>}
        {item.decidedAt !== undefined && <small>处理于 {date(item.decidedAt)}</small>}
      </span>
      {item.status === "pending" && <button type="button" className="web-button" aria-expanded={review?.request.requestId === item.requestId}
        disabled={Boolean(review) || busy || Boolean(readError)} data-testid="web-agent-access-review-open" onClick={() => {
          setReview({ request: item, decision: "", submitted: false });
          setNotice("");
          setDecisionError("");
          requestAnimationFrame(() => reviewHeading.current?.focus());
        }}>查看申请</button>}
    </article>)}
    {review && <section className="web-owned-approval-review" aria-labelledby="web-agent-access-review-heading" data-testid="web-agent-access-review">
      <header>
        <h3 id="web-agent-access-review-heading" tabIndex={-1} ref={reviewHeading}>{review.request.agentName}</h3>
        <button type="button" className="web-button" disabled={busy} onClick={() => {
          setReview(undefined); setDecisionError(""); heading.current?.focus();
        }}>返回</button>
      </header>
      <dl>
        <div><dt>申请人</dt><dd>{review.request.requester}</dd></div>
        <div><dt>首问</dt><dd dir="auto">{review.request.summary}</dd></div>
        {review.request.shareExpiresAt !== null && <div><dt>分享链接截止</dt><dd>{date(review.request.shareExpiresAt)}</dd></div>}
      </dl>
      <label className="friends-field">访问决定
        <select value={review.decision} disabled={review.submitted} data-testid="web-agent-access-choice"
          onChange={event => setReview({ ...review, decision: event.target.value as Review["decision"] })}>
          <option value="">选择允许范围或拒绝</option>
          {Object.entries(options).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <div className="friends-actions">
        <button type="button" className="web-button web-button-primary" disabled={busy || !review.decision}
          data-testid="web-agent-access-confirm" onClick={() => void decide(review)}>
          {busy ? "正在提交…" : review.submitted ? "重试原决定" : "确认决定"}
        </button>
      </div>
    </section>}
    {(before || page?.nextCursor) && <div className="friends-actions">
      {before && <button type="button" className="web-button" disabled={busy || Boolean(review)}
        onClick={() => { setBefore(undefined); setPage(undefined); }}>返回最新</button>}
      {page?.nextCursor && <button type="button" className="web-button" disabled={busy || Boolean(review)}
        data-testid="web-agent-access-more" onClick={() => { setBefore(page.nextCursor); setPage(undefined); }}>查看更早的申请</button>}
    </div>}
  </section>;
}
