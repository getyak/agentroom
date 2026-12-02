import { useEffect, useRef, useState } from "react";
import { RequestError } from "./api";
import { useFriendsAccount } from "./FriendsAccount";
import { answerOwnedApproval, readOwnedApprovalDetail, webSessionChanged,
  type OwnedApprovalAnswer, type OwnedApprovalChoice, type OwnedApprovalPreview, type OwnedApprovalReceipt } from "./web-agent-api";

const detailLifetime = 45_000;
type Review = Awaited<ReturnType<typeof readOwnedApprovalDetail>> & { expiresAt: number; wallExpiry: number };

export function WebOwnedApprovalReview({ actorCode, sourceId, approval, sourceAvailable, approvalStillPending, onClose, onFinish, onSessionChanged }: {
  actorCode: string; sourceId: string; approval: OwnedApprovalPreview;
  sourceAvailable: boolean; approvalStillPending: boolean;
  onClose: () => void; onFinish: (receipt: OwnedApprovalReceipt) => void; onSessionChanged: () => void;
}) {
  const { getSnapshot } = useFriendsAccount();
  const heading = useRef<HTMLHeadingElement>(null);
  const answerRequest = useRef<AbortController>(null);
  const [foreground, setForeground] = useState(() => !document.hidden && navigator.onLine);
  const [detailAttempt, setDetailAttempt] = useState(() => crypto.randomUUID());
  const [review, setReview] = useState<Review>();
  const [answer, setAnswer] = useState<OwnedApprovalAnswer>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    heading.current?.focus();
    const deactivate = () => {
      setForeground(false);
      setReview(undefined);
      answerRequest.current?.abort();
    };
    const syncForeground = () => {
      if (document.hidden || !navigator.onLine) { deactivate(); return; }
      setForeground(true);
      setDetailAttempt(crypto.randomUUID());
    };
    document.addEventListener("visibilitychange", syncForeground);
    document.addEventListener("freeze", deactivate);
    window.addEventListener("pagehide", deactivate);
    window.addEventListener("offline", deactivate);
    window.addEventListener("online", syncForeground);
    window.addEventListener("pageshow", syncForeground);
    return () => {
      document.removeEventListener("visibilitychange", syncForeground);
      document.removeEventListener("freeze", deactivate);
      window.removeEventListener("pagehide", deactivate);
      window.removeEventListener("offline", deactivate);
      window.removeEventListener("online", syncForeground);
      window.removeEventListener("pageshow", syncForeground);
      answerRequest.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!sourceAvailable) answerRequest.current?.abort();
  }, [sourceAvailable]);

  useEffect(() => {
    if (!foreground || answer || !sourceAvailable || !approvalStillPending) {
      if (!answer) setReview(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const expiresAt = performance.now() + detailLifetime;
    const wallExpiry = Date.now() + detailLifetime;
    let expiry: number | undefined;
    const current = () => {
      const { state } = getSnapshot();
      return !signal.aborted && !document.hidden && navigator.onLine &&
        state?.auth?.signedIn === true && state.profile?.code === actorCode;
    };
    setReview(undefined);
    setStatus("");
    setLoading(true);
    void readOwnedApprovalDetail(actorCode, sourceId, approval, detailAttempt, signal).then(result => {
      if (!current()) return;
      if (performance.now() >= expiresAt || Date.now() >= wallExpiry) {
        setStatus("详情已过期，请重新读取。");
        return;
      }
      setReview({ ...result, expiresAt, wallExpiry });
      expiry = window.setTimeout(() => {
        setReview(undefined);
        setStatus("详情已过期，请重新读取。");
      }, Math.max(0, expiresAt - performance.now()));
    }).catch(error => {
      if (!current()) return;
      if (webSessionChanged(error)) onSessionChanged();
      else setStatus("暂时无法读取审批详情。");
    }).finally(() => { if (current()) setLoading(false); });
    return () => {
      controller.abort();
      window.clearTimeout(expiry);
    };
  }, [actorCode, approval.agentId, approval.id, approval.threadId, answer, approvalStillPending, detailAttempt, foreground, getSnapshot, onSessionChanged,
    sourceAvailable, sourceId]);

  async function confirm(choice?: OwnedApprovalChoice) {
    const isCurrent = () => {
      const { state } = getSnapshot();
      return !document.hidden && navigator.onLine && state?.auth?.signedIn === true && state.profile?.code === actorCode;
    };
    if (answerRequest.current || !sourceAvailable || !isCurrent()) return;
    const command = answer ?? (approvalStillPending && review && choice && performance.now() < review.expiresAt && Date.now() < review.wallExpiry
      ? { reviewRequestId: review.reviewRequestId, version: review.detail.version, choice, clientId: crypto.randomUUID() } : undefined);
    if (!command) return;
    const controller = new AbortController();
    answerRequest.current = controller;
    setAnswer(command);
    setBusy(true);
    setStatus("");
    try {
      const receipt = await answerOwnedApproval(actorCode, sourceId, command, controller.signal);
      if (!controller.signal.aborted && isCurrent()) onFinish(receipt);
    } catch (error) {
      if (controller.signal.aborted || !isCurrent()) return;
      if (webSessionChanged(error)) onSessionChanged();
      else if (error instanceof RequestError && [400, 403, 404, 409].includes(error.status)) onFinish({ state: "unavailable" });
      else setStatus("来源尚未确认。重试会沿用原决定。");
    } finally {
      if (answerRequest.current === controller) {
        answerRequest.current = null;
        setBusy(false);
      }
    }
  }

  return <section className="web-owned-approval-review" aria-labelledby="web-owned-approval-review-heading" data-testid="web-owned-approval-review">
    <header>
      <h4 id="web-owned-approval-review-heading" tabIndex={-1} ref={heading}>创建空的本机群聊</h4>
      <button type="button" className="web-button" onClick={onClose} disabled={busy} data-testid="web-owned-approval-review-back">返回</button>
    </header>
    {!foreground ? <p role="status">恢复网络并返回此页后可继续。</p>
      : !sourceAvailable ? <p role="status">来源暂不可用。</p> : <>
      {status && <p role="status" data-testid="web-owned-approval-review-status">{status}</p>}
      {answer ? <div className="friends-actions">
        {busy ? <p role="status">正在核对来源回执…</p> :
          <button type="button" className="web-button" onClick={() => void confirm()} data-testid="web-owned-approval-answer-retry">重试原决定</button>}
      </div> : !approvalStillPending ? <p role="status">审批已移出待处理列表。</p> : review ? <>
        <dl>
          <div><dt>群名</dt><dd data-testid="web-owned-approval-room-title">{review.detail.title}</dd></div>
          <div><dt>群成员</dt><dd><ul aria-label="群成员">{review.detail.members.map(member =>
            <li key={member.id} data-testid="web-owned-approval-room-member">{member.name}</li>)}</ul></dd></div>
        </dl>
        <div className="friends-actions">
          <button type="button" className="web-button web-button-primary" onClick={() => void confirm("approve")}
            data-testid="web-owned-approval-approve">创建本机群聊</button>
          <button type="button" className="web-button" onClick={() => void confirm("reject")}
            data-testid="web-owned-approval-reject">不执行</button>
        </div>
      </> : loading ? <p role="status">正在读取审批详情…</p> :
        <button type="button" className="web-button" onClick={() => setDetailAttempt(crypto.randomUUID())}
          data-testid="web-owned-approval-detail-retry">重新读取详情</button>}
    </>}
  </section>;
}
