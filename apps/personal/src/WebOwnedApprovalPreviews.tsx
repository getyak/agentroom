import { useEffect, useRef, useState } from "react";
import { RequestError } from "./api";
import { useFriendsAccount } from "./FriendsAccount";
import { WebOwnedApprovalReview } from "./WebOwnedApprovalReview";
import { readOwnedAgentSources, readOwnedApprovalPreview, webSessionChanged,
  type OwnedAgentSource, type OwnedApprovalPreview, type OwnedApprovalReceipt } from "./web-agent-api";

const labels: Record<OwnedApprovalPreview["category"], string> = {
  tool: "工具调用授权", agent: "Agent 操作授权", provider: "应用确认", permission: "本机权限申请", action: "会话操作确认",
};
const dates = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
type Preview = { source: OwnedAgentSource } & ({ state: "loading" | "unsupported" | "offline" | "failed" | "deferred" }
  | { state: "ready"; approvals: OwnedApprovalPreview[] });

export function WebOwnedApprovalPreviews({ actorCode, reloadVersion, onSessionChanged }: {
  actorCode: string; reloadVersion: number; onSessionChanged: () => void;
}) {
  const { getSnapshot } = useFriendsAccount();
  const [previews, setPreviews] = useState<Preview[]>();
  const [catalogError, setCatalogError] = useState("");
  const [reviewing, setReviewing] = useState<{ actorCode: string; sourceId: string; approval: OwnedApprovalPreview }>();
  const [notice, setNotice] = useState<{ actorCode: string; text: string }>();
  const [answerRefresh, setAnswerRefresh] = useState(0);
  const openButton = useRef<HTMLButtonElement>(null);
  const result = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let inFlight = false;
    let retryAfter = 0;
    let refreshDelay = 20_000;
    const current = () => {
      const { state } = getSnapshot();
      return !signal.aborted && state?.auth?.signedIn === true && state.profile?.code === actorCode;
    };
    const sessionChanged = () => {
      controller.abort();
      setPreviews(undefined);
      setReviewing(undefined);
      setNotice(undefined);
      onSessionChanged();
    };
    const update = (next: Preview) => setPreviews(previous => previous?.map(item => item.source.id === next.source.id ? next : item));
    const readPreview = async (source: OwnedAgentSource) => {
      try {
        const approvals = await readOwnedApprovalPreview(actorCode, source.id, signal);
        if (current()) update({ source, state: "ready", approvals });
      } catch (error) {
        if (!current()) return;
        if (webSessionChanged(error)) { sessionChanged(); return; }
        if (error instanceof RequestError && error.status === 429) {
          retryAfter = Date.now() + 60_000;
          update({ source, state: "deferred" });
          return;
        }
        const offline = error instanceof RequestError && error.code === "owned_workspace_offline";
        update({ source, state: offline ? "offline" : "failed" });
      }
    };
    const refresh = async () => {
      if (!current() || document.hidden || inFlight || Date.now() < retryAfter) return;
      clearTimeout(timer);
      inFlight = true;
      try {
        const sources = await readOwnedAgentSources(actorCode, signal);
        if (!current()) return;
        setCatalogError("");
        setPreviews(previous => sources.map<Preview>(source => {
          if (!source.webApprovalPreview) return { source, state: "unsupported" };
          if (!source.webApprovalPreview.online) return { source, state: "offline" };
          const earlier = previous?.find(item => item.source.id === source.id);
          if (earlier?.state !== "ready") return { source, state: "loading" };
          const available = new Set(source.agents.map(agent => agent.id));
          return { ...earlier, source, approvals: earlier.approvals.filter(approval => available.has(approval.agentId)) };
        }));
        const online = sources.filter(source => source.webApprovalPreview?.online === true);
        refreshDelay = Math.max(20_000, online.length * 3_000);
        let index = 0;
        for (; index < online.length && current() && Date.now() >= retryAfter; index += 3) {
          await Promise.all(online.slice(index, index + 3).map(readPreview));
        }
        if (current() && index < online.length && Date.now() < retryAfter) {
          const deferred = new Set(online.slice(index).map(source => source.id));
          setPreviews(previous => previous?.map(item => deferred.has(item.source.id)
            ? { source: item.source, state: "deferred" } : item));
        }
      } catch (error) {
        if (!current()) return;
        if (webSessionChanged(error)) { sessionChanged(); return; }
        setPreviews(undefined);
        if (error instanceof RequestError && error.status === 429) {
          retryAfter = Date.now() + 60_000;
          setCatalogError("预览请求较多，稍后自动重试。");
        } else {
          setCatalogError(error instanceof RequestError && [400, 404].includes(error.status)
            ? "此好友服务尚不支持工作区审批预览。" : "暂时无法读取工作区，请刷新重试。");
        }
      } finally {
        inFlight = false;
        if (current()) timer = window.setTimeout(wake, Math.max(refreshDelay, retryAfter - Date.now()));
      }
    };
    const wake = () => { void refresh(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    wake();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [actorCode, answerRefresh, getSnapshot, onSessionChanged, reloadVersion]);

  const reviewSource = previews?.find(item => item.source.id === reviewing?.sourceId);
  const sourceStillShares = Boolean(reviewSource?.source.webApprovalDecisions && reviewSource.source.agents
    .some(agent => agent.id === reviewing?.approval.agentId));
  const approvalStillPending = reviewSource?.state === "ready" && reviewSource.approvals
    .some(approval => approval.id === reviewing?.approval.id && approval.agentId === reviewing.approval.agentId &&
      approval.threadId === reviewing.approval.threadId && approval.canReview === true && !approval.originalAppOnly);

  useEffect(() => {
    if (reviewing && (reviewing.actorCode !== actorCode || previews !== undefined && !sourceStillShares)) setReviewing(undefined);
  }, [actorCode, previews, reviewing, sourceStillShares]);

  const closeReview = () => {
    setReviewing(undefined);
    requestAnimationFrame(() => {
      if (getSnapshot().state?.profile?.code === actorCode) openButton.current?.focus();
    });
  };
  const finishReview = (sourceId: string, approvalId: string, receipt: OwnedApprovalReceipt) => {
    if (getSnapshot().state?.profile?.code !== actorCode) return;
    const text = receipt.state === "recorded"
      ? receipt.choice === "approve" ? "来源 Mac 已记录创建群聊的决定。" : "来源 Mac 已记录不执行。"
      : receipt.state === "changed" ? "审批已变更，请从来源核对。" : "来源无法确认这次审批，请从原应用核对。";
    setNotice({ actorCode, text });
    setReviewing(undefined);
    if (receipt.state !== "unavailable") setPreviews(previous => previous?.map(item =>
      item.source.id === sourceId && item.state === "ready"
        ? { ...item, approvals: item.approvals.filter(approval => approval.id !== approvalId) } : item));
    setAnswerRefresh(count => count + 1);
    requestAnimationFrame(() => {
      if (getSnapshot().state?.profile?.code === actorCode) result.current?.focus();
    });
  };

  return <section className="friends-list" aria-labelledby="web-owned-approval-heading" data-testid="web-owned-approval-preview">
    <h2 id="web-owned-approval-heading">工作区审批</h2>
    {notice?.actorCode === actorCode && <p role="status" tabIndex={-1} ref={result} data-testid="web-owned-approval-answer-status">{notice.text}</p>}
    {catalogError ? <p role="status" className="friends-muted">{catalogError}</p> : !previews
      ? <p role="status" className="friends-muted">正在读取工作区审批…</p>
      : previews.length === 0 ? <p className="friends-muted">当前账号没有发布的工作区。</p> : previews.map(item =>
        <section key={item.source.id} className="friends-card web-approval-source"
          data-testid="web-owned-approval-source" data-source-id={item.source.id}>
          <h3>{item.source.name}</h3>
          {item.state === "unsupported" && <p className="friends-muted">未启用审批预览。</p>}
          {item.state === "offline" && <p className="friends-muted">来源离线。可在来源 Mac 处理。</p>}
          {item.state === "loading" && <p role="status" className="friends-muted">正在读取来源…</p>}
          {item.state === "failed" && <p role="status" className="friends-muted">暂时无法读取审批。请刷新重试。</p>}
          {item.state === "deferred" && <p role="status" className="friends-muted">预览请求较多，稍后自动重试。</p>}
          {item.state === "ready" && (item.approvals.length === 0
            ? <p className="friends-muted">没有待处理的工作区审批。</p>
            : <ul>{item.approvals.map(approval => {
              const canReview = item.source.webApprovalDecisions?.online === true && approval.canReview === true && !approval.originalAppOnly;
              const reviewOpen = canReview && reviewing?.actorCode === actorCode &&
                reviewing.sourceId === item.source.id && reviewing.approval.id === approval.id;
              return <li key={approval.id} className="web-owned-approval-item"
                data-testid="web-owned-approval-row" data-approval-id={approval.id}>
                <div className="friends-row">
                  <span><strong>{labels[approval.category]}</strong><small>{item.source.agents.find(agent => agent.id === approval.agentId)?.name ?? "工作区 Agent"}
                    {approval.createdAt && Number.isFinite(Date.parse(approval.createdAt)) &&
                      <> · <time dateTime={approval.createdAt}>{dates.format(new Date(approval.createdAt))}</time></>}</small></span>
                  {approval.originalAppOnly ? <small>在原应用处理</small> : <div className="friends-actions">
                    {canReview && <button type="button" className="web-button" aria-expanded={reviewOpen}
                      disabled={Boolean(reviewing && !reviewOpen)} data-testid="web-owned-approval-review-open"
                      onClick={event => {
                        openButton.current = event.currentTarget;
                        setNotice(undefined);
                        setReviewing({ actorCode, sourceId: item.source.id, approval });
                      }}>查看详情</button>}
                    <a className="web-button" data-testid="web-owned-approval-open"
                      href={`/app?workspace=${encodeURIComponent(`${item.source.id}.${approval.agentId}`)}&thread=${encodeURIComponent(approval.threadId)}`}>
                      查看原会话
                    </a>
                  </div>}
                </div>
              </li>;
            })}</ul>)}
        </section>)}
    {reviewing?.actorCode === actorCode && (previews === undefined || sourceStillShares) &&
      <WebOwnedApprovalReview key={JSON.stringify([actorCode, reviewing.sourceId, reviewing.approval.id])}
        actorCode={actorCode} sourceId={reviewing.sourceId} approval={reviewing.approval}
        sourceAvailable={reviewSource?.source.webApprovalDecisions?.online === true} approvalStillPending={Boolean(approvalStillPending)}
        onClose={closeReview} onFinish={receipt => finishReview(reviewing.sourceId, reviewing.approval.id, receipt)}
        onSessionChanged={onSessionChanged} />}
  </section>;
}
