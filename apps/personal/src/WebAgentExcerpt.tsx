import { useEffect, useRef, useState, type FormEvent } from "react";
import { Modal } from "./ConversationPanels";
import { useFriendsAccount } from "./FriendsAccount";
import { RequestError } from "./api";
import { friendShareUrl, readFriendShareUrl } from "./friend-share-links";
import { receivedAgentAccess } from "./received-agent-access";
import { receivedAgentExcerptReceipt, receivedAgentExcerptTarget, sendReceivedAgentExcerpt,
  type ReceivedAgentInvitation } from "./received-agent-api";
import { openOwnedWorkspaceThread, webSessionChanged } from "./web-agent-api";
import type { OwnedExcerptReceipt } from "./owned-workspace-excerpt-receipts";

export type WebExcerptSource = { threadId: string; messageId: string; reviewedReadId: string; text: string };
type Target = { conversationId: string; cardId: string; ownerCode: string; name: string; detail: string; href: string };
type Review = { target: Target; start: number; end: number };
type Receipt = Pick<OwnedExcerptReceipt, "clientId" | "conversationId"> & { accepted: boolean };
const shareDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });
const maximumExcerptLength = 2000;
const rejectedSendCodes = new Set(["card_access_denied", "card_busy", "card_rate_limited", "card_request_changed",
  "card_share_expired", "card_unavailable", "friend_login_changed", "friend_login_required", "invalid_input",
  "owned_workspace_invalid", "owned_workspace_unavailable", "rate_limited"]);

function sourceOffset(text: string, textareaOffset: number) {
  // A textarea exposes LF offsets even when the authenticated source uses CRLF.
  if (!text.includes("\r\n")) return textareaOffset;
  let raw = 0;
  for (let displayed = 0; displayed < textareaOffset; displayed++) {
    raw += text[raw] === "\r" && text[raw + 1] === "\n" ? 2 : 1;
  }
  return raw;
}

function excerptTargets(conversations: readonly ReceivedAgentInvitation[], now: number): Target[] {
  const counts = new Map<string, number>();
  return [...conversations].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).flatMap(invitation => {
    const { audience, conversationId, url, createdAt, owner, agent } = invitation;
    const { action, expiresAt } = receivedAgentAccess(invitation, now);
    const link = url && readFriendShareUrl(url, location.origin);
    if (audience !== "friend" || !conversationId || !link || link.kind !== "card" || action !== "chat" || !expiresAt ||
        !Number.isFinite(createdAt) || Math.abs(createdAt) > 8.64e15) return [];
    const received = `${owner.name} · ${shareDate.format(createdAt)} 收到`;
    const label = `${agent.name} · ${received}`;
    const ordinal = 1 + (counts.get(label) ?? 0);
    counts.set(label, ordinal);
    return [{ conversationId, cardId: invitation.id, ownerCode: owner.code, name: agent.name,
      detail: ordinal === 1 ? received : `${received}（${ordinal}）`, href: friendShareUrl(location.origin, link) }];
  });
}

export function WebAgentExcerpt({ actorCode, sourceId, agentId, source, recovery, conversations, hasMore, onMore,
  onBegin, onFinished, onClose, onSessionChanged }: {
  actorCode: string; sourceId: string; agentId: string;
  conversations: readonly ReceivedAgentInvitation[]; hasMore: boolean; onMore: () => void;
  onBegin: (threadId: string, conversationId: string, clientId: string) => boolean;
  onFinished: (clientId: string) => void;
  onClose: () => void; onSessionChanged: () => void;
} & ({ source: WebExcerptSource; recovery?: never } | { source?: never; recovery: OwnedExcerptReceipt })) {
  const { browserAuthEpoch, getSnapshot } = useFriendsAccount();
  const scope = useRef({ epoch: browserAuthEpoch, url: location.href });
  const request = useRef<AbortController | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const stageFocus = useRef<HTMLElement | null>(null);
  const sourceInput = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [conversationId, setConversationId] = useState("");
  const [review, setReview] = useState<Review>();
  const [receipt, setReceipt] = useState<Receipt | undefined>(() => recovery &&
    ({ clientId: recovery.clientId, conversationId: recovery.conversationId, accepted: false }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const targets = excerptTargets(conversations, Date.now());
  const target = targets.find(item => item.conversationId === conversationId);
  const receiptTarget = review?.target ?? targets.find(item => item.conversationId === receipt?.conversationId);
  const excerpt = source?.text.slice(selection.start, selection.end) ?? "";
  const selectionValid = Boolean(excerpt.trim()) && excerpt.length <= maximumExcerptLength && !/\p{Surrogate}/u.test(excerpt);
  const stage = receipt ? (receipt.accepted ? "accepted" : "receipt") : review ? "review" : "edit";

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (body.current) body.current.scrollTop = 0;
    stageFocus.current?.focus({ preventScroll: true });
  }, [stage]);
  useEffect(() => {
    const input = sourceInput.current;
    if (!source || !input || stage !== "edit") return;
    const select = () => {
      const { selectionStart, selectionEnd } = input;
      const start = sourceOffset(source.text, selectionStart);
      const end = sourceOffset(source.text, selectionEnd);
      setSelection(current => current.start === start && current.end === end ? current : { start, end });
    };
    input.addEventListener("select", select);
    input.addEventListener("selectionchange", select);
    return () => {
      input.removeEventListener("select", select);
      input.removeEventListener("selectionchange", select);
    };
  }, [stage, source]);

  function inScope(signal: AbortSignal) {
    const { browserAuthPending, browserAuthEpoch, state } = getSnapshot();
    return !signal.aborted && scope.current.url === location.href && !browserAuthPending && browserAuthEpoch === scope.current.epoch &&
      state?.auth?.signedIn === true && state.profile?.code === actorCode && state.receivedAgentExcerpt === true;
  }

  function preview(event: FormEvent) {
    event.preventDefault();
    if (!target || !selectionValid) return;
    setError("");
    setReview({ target, ...selection });
  }

  function run(operation: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    if (!inScope(signal)) return;
    request.current = controller;
    setBusy(true);
    setError("");
    void operation(signal).catch(failure => {
      if (!inScope(signal)) return;
      if (webSessionChanged(failure)) { onSessionChanged(); return; }
      setError(failure instanceof RequestError ? failure.message : "暂时无法核对，请重试。");
    }).finally(() => {
      if (request.current !== controller) return;
      request.current = null;
      if (inScope(signal)) setBusy(false);
    });
  }

  function send(event: FormEvent) {
    event.preventDefault();
    if (!source || !review || receipt) return;
    run(async signal => {
      const destination = { actorCode, conversationId: review.target.conversationId };
      const proof = await receivedAgentExcerptTarget(destination, signal);
      if (!inScope(signal)) return;
      if (proof.cardId !== review.target.cardId || proof.ownerCode !== review.target.ownerCode || !proof.targetBinding) {
        throw new RequestError("好友 Agent 的原会话已改变。", "card_conversation_changed", 409);
      }
      const fresh = await openOwnedWorkspaceThread(actorCode, sourceId, agentId,
        { operation: "read", threadId: source.threadId, clientId: crypto.randomUUID() }, signal);
      if (!inScope(signal)) return;
      const matches = fresh.messages.filter(message => message.id === source.messageId);
      const [message] = matches;
      if (fresh.id !== source.threadId || fresh.truncated || !fresh.readRequestId ||
          matches.length !== 1 || message?.role !== "assistant" || message.text !== source.text) {
        throw new RequestError("来源回复已改变。请关闭后重新选择摘录。", "owned_workspace_changed", 409);
      }
      const clientId = crypto.randomUUID();
      const attempt = { clientId, conversationId: destination.conversationId, accepted: false };
      if (!onBegin(source.threadId, destination.conversationId, clientId)) {
        throw new RequestError("当前无法保存发送回执。请关闭后重新打开摘录。", "card_excerpt_receipt_unavailable", 409);
      }
      try {
        const result = await sendReceivedAgentExcerpt({ ...destination, sourceId, agentId, threadId: source.threadId,
          messageId: source.messageId, reviewedReadId: source.reviewedReadId, freshReadId: fresh.readRequestId,
          start: review.start, end: review.end, targetBinding: proof.targetBinding, clientId }, signal);
        if (!inScope(signal)) return;
        setReceipt(attempt);
        if (result.accepted !== true) return;
      } catch (failure) {
        if (!inScope(signal)) return;
        if (failure instanceof RequestError && rejectedSendCodes.has(failure.code)) {
          onFinished(clientId);
          throw failure;
        }
        setReceipt(attempt);
        return;
      }
      await confirmReceipt(attempt, signal);
    });
  }

  async function confirmReceipt(received: Receipt, signal: AbortSignal) {
    const result = await receivedAgentExcerptReceipt({ actorCode, conversationId: received.conversationId }, received.clientId, signal);
    if (!inScope(signal) || result.accepted !== true) return;
    onFinished(received.clientId);
    setReceipt({ ...received, accepted: true });
  }

  function checkReceipt() {
    if (!receipt || receipt.accepted) return;
    run(signal => confirmReceipt(receipt, signal));
  }

  return <Modal title="发送回复摘录" className="web-excerpt-dialog" onClose={() => { request.current?.abort(); onClose(); }}>
    <div ref={body} className="web-excerpt" data-testid="web-owned-excerpt">
      {error && <p role="alert">{error}</p>}
      {receipt ? <>
        <p ref={node => { stageFocus.current = node; }} tabIndex={-1} role="status" data-testid="web-owned-excerpt-result">{receipt.accepted
          ? "摘录已加入原会话。" : "暂时无法确认是否已提交。可核对发送结果或查看原会话。"}</p>
        {receiptTarget && <p>{receiptTarget.name} · {receiptTarget.detail}</p>}
        <div className="web-excerpt-actions">
          {!receipt.accepted && <button type="button" className="web-button" disabled={busy} onClick={checkReceipt}
            data-testid="web-owned-excerpt-receipt">核对发送结果</button>}
          {!receipt.accepted && <button type="button" className="web-button" disabled={busy}
            onClick={() => { onFinished(receipt.clientId); onClose(); }}>结束核对</button>}
          {receiptTarget && <a href={receiptTarget.href} className="web-button" data-testid="web-owned-excerpt-open-target">查看原会话</a>}
        </div>
      </> : review && source ? <form onSubmit={send} className="web-excerpt">
        <div ref={node => { stageFocus.current = node; }} tabIndex={-1} className="web-excerpt-destination">
          <p>发送给 <strong>{review.target.name}</strong></p>
          <small>{review.target.detail}</small>
        </div>
        <blockquote data-testid="web-owned-excerpt-preview">{source.text.slice(review.start, review.end)}</blockquote>
        {busy && <p role="status">正在核对来源回复及好友授权…</p>}
        <div className="web-excerpt-actions">
          <button type="button" className="web-button" disabled={busy} onClick={() => { setError(""); setReview(undefined); }}>
            返回编辑</button>
          <button type="submit" className="web-button web-primary" disabled={busy} data-testid="web-owned-excerpt-send">确认发送</button>
        </div>
      </form> : source && <form className="web-excerpt" onSubmit={preview}>
        <label>在来源回复中选择要发送的文字
          <textarea ref={node => { sourceInput.current = node; stageFocus.current = node; }} rows={7} readOnly
            value={source.text} data-testid="web-owned-excerpt-source" />
        </label>
        {excerpt.length > maximumExcerptLength && <p role="status">这段选择超过发送上限，请缩短后重试。</p>}
        <label>好友 Agent 会话
          <select value={target?.conversationId ?? ""} onChange={event => setConversationId(event.target.value)}
            data-testid="web-owned-excerpt-target">
            <option value="">选择已获准的会话</option>
            {targets.map(item => <option key={item.conversationId} value={item.conversationId}>{item.name} · {item.detail}</option>)}
          </select>
        </label>
        {!targets.length && <p>当前没有已获准的好友 Agent 会话。</p>}
        <div className="web-excerpt-actions">
          {hasMore && <button type="button" className="web-button" onClick={onMore}>加载更多会话</button>}
          <button type="submit" className="web-button web-primary" disabled={!target || !selectionValid}
            data-testid="web-owned-excerpt-review">预览摘录</button>
        </div>
      </form>}
    </div>
  </Modal>;
}
