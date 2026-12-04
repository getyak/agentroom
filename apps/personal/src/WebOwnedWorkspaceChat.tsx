import { AccountDraftConflict, useAccountConversationDraft, type AccountDraftDelivery } from "./account-conversation-draft";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Bot, Forward } from "lucide-react";
import { RequestError } from "./api";
import { readChatSend, saveChatSend } from "./chat-outbox";
import { ChatComposer } from "./ChatComposer";
import { ChatSendButton } from "./ChatMessage";
import { ComposerEmojiButton, submitComposerOnEnter } from "./ComposerEmojiButton";
import { RichText } from "./Markdown";
import { openOwnedWorkspaceThread, readOwnedWorkspaceSendReceipt, webSessionChanged, type OwnedWorkspaceThread } from "./web-agent-api";
import { WebConversationOptions } from "./WebConversationOptions";
import { useConversationPreferences } from "./conversation-preferences";
import { useConversationReading } from "./conversation-reading";
import { useVisibleAgentRead } from "./use-visible-agent-read";
import { clearDesktopOwnedSendReceipt, clearOwnedSendReceipt, ownedSendReceiptExpired, readDesktopOwnedSendReceipt,
  readOwnedSendReceipt, storeDesktopOwnedSendReceipt, storeOwnedSendReceipt, type OwnedSendReceipt } from "./owned-workspace-send-history";
import { desktopBridge } from "./native";
import type { useReceivedConversations } from "./use-received-conversations";
import { WebAgentExcerpt, type WebExcerptSource } from "./WebAgentExcerpt";
import { clearOwnedExcerptReceipt, readOwnedExcerptReceipt, writeOwnedExcerptReceipt,
  type OwnedExcerptReceipt } from "./owned-workspace-excerpt-receipts";

type PendingSend = { receipt: OwnedSendReceipt; text?: string; state: "checking" | "unknown"; expiredDuringLookup?: true };

const ownedSendScope = ({ actorCode, sourceId, agentId, threadId, clientId }: OwnedSendReceipt) =>
  JSON.stringify([actorCode, sourceId, agentId, threadId, clientId]);

export function WebOwnedWorkspaceChat({ actorCode, sourceId, sourceName, agentId, initialThreadId, returnToInbox, excerptTargets, onClose, onSessionChanged, onConversationReady }: {
  actorCode: string;
  sourceId: string;
  sourceName?: string;
  agentId: string;
  initialThreadId?: string;
  returnToInbox?: boolean;
  excerptTargets?: ReturnType<typeof useReceivedConversations>;
  onClose: () => void;
  onSessionChanged: () => void;
  onConversationReady?: (key: string) => void;
}) {
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const [thread, setThread] = useState<OwnedWorkspaceThread>();
  const organization = useConversationPreferences(actorCode);
  const reading = useConversationReading(actorCode);
  const draftSync = useAccountConversationDraft(actorCode, thread ? `workspace/${sourceId}/${thread.id}` : undefined);
  const { text: draft, edit: setDraft, clearSent } = draftSync;
  const desktop = Boolean(desktopBridge());
  const submittedDraft = useRef<{ clientId: string; delivery: AccountDraftDelivery } | undefined>(undefined);
  const [pending, setPending] = useState<PendingSend | undefined>(() => {
    const scope = { actorCode, sourceId, agentId, threadId: initialThreadId };
    const saved = (desktop ? undefined : readOwnedSendReceipt(history.state, scope)) ?? readDesktopOwnedSendReceipt(scope);
    return saved ? { receipt: saved, text: readChatSend(ownedSendScope(saved))?.text, state: ownedSendReceiptExpired(saved) ? "unknown" : "checking" } : undefined;
  });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [excerptDialog, setExcerptDialog] = useState<{ source: WebExcerptSource } | { recovery: OwnedExcerptReceipt }>();
  const [excerptAttempt, setExcerptAttempt] = useState(() => readOwnedExcerptReceipt(
    { actorCode, sourceId, agentId, threadId: initialThreadId }));
  const excerptAttemptRef = useRef(excerptAttempt);
  const pendingExcerptButton = useRef<HTMLButtonElement>(null);
  const threadRef = useRef<OwnedWorkspaceThread | undefined>(undefined);
  const lifecycle = useRef<AbortController | undefined>(undefined);
  const pendingRef = useRef(pending);
  const busy = useRef(false);
  const mutation = useRef(0);
  const timeline = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const readKey = thread ? `workspace/${sourceId}/${thread.id}` : undefined;
  const reply = thread?.messages.findLast(message => message.role === "assistant");
  const sequence = thread?.readSequence;
  useVisibleAgentRead(!excerptDialog && !error && reading.available(readKey) && reply && sequence !== undefined &&
    sequence > (reading.read(readKey)?.sequence ?? 0) ? { id: reply.id, key: readKey, sequence } : undefined,
  timeline, reading.observe, 0, reading.revision);

  const replace = useCallback((next?: OwnedWorkspaceThread) => {
    threadRef.current = next;
    setThread(next);
  }, []);

  const updatePending = useCallback((next?: PendingSend) => {
    pendingRef.current = next;
    setPending(next);
  }, []);

  const clearPending = useCallback((confirmed = false) => {
    const previous = pendingRef.current;
    if (previous) {
      saveChatSend(ownedSendScope(previous.receipt), undefined);
      clearDesktopOwnedSendReceipt(previous.receipt);
      if (!desktop) clearOwnedSendReceipt(history, previous.receipt.clientId);
    }
    const submitted = submittedDraft.current;
    if (confirmed && previous) clearSent(submitted?.clientId === previous.receipt.clientId
      ? submitted.delivery : { receipt: previous.receipt.draft });
    submittedDraft.current = undefined;
    updatePending();
  }, [clearSent, desktop, updatePending]);

  const report = useCallback((error: unknown) => {
    if (webSessionChanged(error)) {
      clearPending();
      replace(undefined);
      onSessionChanged();
      return;
    }
    if (error instanceof RequestError && error.status === 404) {
      setExcerptDialog(current => current && "recovery" in current ? current : undefined);
      replace(undefined);
    }
    setError(error instanceof RequestError ? error.message : "工作区连接中断，请重试。");
  }, [clearPending, onSessionChanged, replace]);

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    let timer: number | undefined;
    let loading = false;
    const read = async (first = false) => {
      if (controller.signal.aborted || loading || busy.current || pendingRef.current?.expiredDuringLookup ||
          (!first && document.hidden)) return;
      window.clearTimeout(timer);
      loading = true;
      const version = mutation.current;
      const current = () => !controller.signal.aborted && version === mutation.current;
      try {
        let confirmed: OwnedSendReceipt | undefined;
        const previous = pendingRef.current;
        if (previous?.state === "checking") {
          const receipt = previous.receipt;
          if (ownedSendReceiptExpired(receipt)) {
            updatePending({ ...previous, state: "unknown" });
          } else {
            try {
              const state = await readOwnedWorkspaceSendReceipt(receipt, controller.signal);
              if (!current()) return;
              if (ownedSendReceiptExpired(receipt)) {
                updatePending({ ...previous, state: "unknown", expiredDuringLookup: true });
                setError("");
                return;
              }
              if (state === "waiting") { setError(""); return; }
              confirmed = receipt;
            } catch (failure) {
              if (!current()) return;
              if (!(failure instanceof RequestError) || ![400, 404].includes(failure.status)) throw failure;
              updatePending({ ...previous, state: "unknown" });
              setError("");
            }
          }
        }
        const threadId = confirmed?.threadId ?? threadRef.current?.id ?? initialThreadId ?? excerptAttemptRef.current?.threadId;
        if (pendingRef.current?.state === "unknown" && threadId === undefined) return;
        const next = await openOwnedWorkspaceThread(actorCode, sourceId, agentId, threadId !== undefined
          ? { operation: "read", threadId, clientId: crypto.randomUUID() }
          : { operation: "open", clientId: crypto.randomUUID() }, controller.signal);
        if (!current()) return;
        if (confirmed && next.id !== confirmed.threadId) throw new RequestError("来源 Mac 返回了另一条会话。", "owned_workspace_changed", 409);
        replace(next);
        onConversationReady?.(`workspace/${sourceId}/${next.id}`);
        if (confirmed) clearPending(true);
        setError("");
      } catch (failure) {
        if (current()) report(failure);
      } finally {
        loading = false;
        if (!controller.signal.aborted && !pendingRef.current?.expiredDuringLookup &&
            (pendingRef.current?.state !== "unknown" || threadRef.current || initialThreadId !== undefined)) {
          timer = window.setTimeout(wake, 3500);
        }
      }
    };
    const wake = () => { void read(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    void read(true);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [actorCode, sourceId, agentId, initialThreadId, retry, clearPending, onConversationReady, report, replace, updatePending]);

  useLayoutEffect(() => {
    if (timeline.current && stickToBottom.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [pending?.receipt.clientId, thread?.messages.length, thread?.id]);

  async function send(event: FormEvent) {
    event.preventDefault();
    const signal = lifecycle.current?.signal;
    const text = draft.trim();
    if (!thread || !signal || busy.current || pendingRef.current || !text) return;
    const delivery = draftSync.captureDelivery();
    const attempt = { actorCode, sourceId, agentId, threadId: thread.id, clientId: crypto.randomUUID(), recordedAt: Date.now(), draft: delivery.receipt };
    if (!saveChatSend(ownedSendScope(attempt), { clientId: attempt.clientId, text, createdAt: new Date().toISOString() })) {
      setError("无法在此设备保存待发消息，草稿已保留。");
      return;
    }
    if (!storeDesktopOwnedSendReceipt(attempt)) {
      saveChatSend(ownedSendScope(attempt), undefined);
      setError("无法在此设备保存发送回执，草稿已保留。");
      return;
    }
    stickToBottom.current = true;
    busy.current = true;
    mutation.current++;
    setSending(true);
    submittedDraft.current = { clientId: attempt.clientId, delivery };
    if (!desktop) storeOwnedSendReceipt(history, attempt);
    updatePending({ receipt: attempt, text, state: "checking" });
    clearSent(delivery);
    setError("");
    try {
      const result = await openOwnedWorkspaceThread(actorCode, sourceId, agentId,
        { operation: "send", threadId: attempt.threadId, clientId: attempt.clientId, text }, signal);
      if (signal.aborted) return;
      replace(result);
      clearPending(true);
    } catch (failure) {
      if (!signal.aborted) report(failure);
    } finally {
      busy.current = false;
      if (!signal.aborted) {
        setSending(false);
        setRetry(value => value + 1);
      }
    }
  }

  function startNewDraft() {
    if (pendingRef.current?.state !== "unknown" || busy.current) return;
    mutation.current++;
    if (!pendingRef.current.text) setDraft("");
    clearPending();
    setError("");
    setRetry(value => value + 1);
  }

  function beginExcerpt(threadId: string, conversationId: string, clientId: string) {
    if (excerptAttemptRef.current || threadRef.current?.id !== threadId) return false;
    const attempt = { actorCode, sourceId, agentId, threadId, conversationId, clientId };
    if (!writeOwnedExcerptReceipt(attempt)) return false;
    excerptAttemptRef.current = attempt;
    setExcerptAttempt(attempt);
    return true;
  }

  function finishExcerpt(clientId: string) {
    const attempt = excerptAttemptRef.current;
    if (attempt?.clientId !== clientId) return;
    clearOwnedExcerptReceipt(attempt);
    excerptAttemptRef.current = undefined;
    setExcerptAttempt(undefined);
  }

  return <section className="web-chat" aria-label="Mac 工作区会话" data-testid="web-owned-workspace-chat" data-thread-id={thread?.id}>
    <header className="web-chat-header">
      <button className="web-icon-button web-chat-back" type="button" onClick={onClose}
        aria-label={initialThreadId === undefined ? "返回 Agent 列表" : returnToInbox ? "返回会话列表" : "返回请求"}
        data-testid="web-owned-chat-back" data-exact-thread={initialThreadId !== undefined || undefined}><ArrowLeft size={20} aria-hidden="true" /></button>
      <span className="web-identity"><Bot size={21} aria-hidden="true" /></span>
      <div className="web-chat-heading"><h2>{thread?.title || "工作区 Agent"}</h2><span>{sourceName || "Mac 工作区"}</span></div>
      {thread && <WebConversationOptions organization={organization} title={thread.title} inHeader
        conversation={`workspace/${sourceId}/${thread.id}`} />}
    </header>
    <div className="web-chat-scroll" ref={timeline} onScroll={event => {
      const pane = event.currentTarget;
      stickToBottom.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48;
    }}>
      <div className="web-chat-content web-owned-chat-timeline" role="log" aria-label="会话消息">
        {!thread && !error && !pending && <p role="status">正在连接来源 Mac…</p>}
        {thread?.truncated && <p role="status">这里显示最近的部分消息。</p>}
        {thread?.messages.map(message => <div key={message.id} data-testid="web-owned-chat-message" data-message-id={message.id} data-author={message.role}
          className={`web-message ${message.role === "user" ? "web-user-message" : "web-agent-reply"}`}>
          <RichText text={message.text} />
          {excerptTargets && message.role === "assistant" && !thread.truncated && thread.readRequestId && message.text.trim() &&
            <button type="button" className="web-button web-excerpt-trigger" data-testid="web-owned-excerpt-open"
              hidden={Boolean(excerptAttempt)}
              onClick={() => {
                const reviewedReadId = thread.readRequestId;
                if (reviewedReadId) setExcerptDialog({ source: { threadId: thread.id, messageId: message.id, reviewedReadId, text: message.text } });
              }}>
              <Forward size={15} aria-hidden="true" />发送摘录
            </button>}
        </div>)}
        {pending?.text && <div className="web-message web-user-message" data-testid="web-owned-chat-pending-message">
          <RichText text={pending.text} />
          <small role="status">{sending ? "发送中…" : "发送尚未确认"}</small>
        </div>}
      </div>
    </div>
    <form className="web-composer" onSubmit={send}>
      {excerptTargets && excerptAttempt && <div className="web-inline-status">
        <button ref={pendingExcerptButton} type="button" className="web-button" data-testid="web-owned-excerpt-pending"
          onClick={() => setExcerptDialog({ recovery: excerptAttempt })}>核对上次摘录的发送结果</button>
      </div>}
      {organization.error && <p role="alert">{organization.error}</p>}
      {error && <div className="web-inline-status" role="alert"><p>{error}</p>
        {!pending && <button className="web-button" type="button" disabled={sending} onClick={() => setRetry(value => value + 1)}>重试</button>}</div>}
      {pending && !sending && (pending.state === "checking"
        ? <p role="status" data-testid="web-owned-chat-send-recovery">正在核对上一条消息的发送结果…</p>
        : <div className="web-inline-status" role="status" data-testid="web-owned-chat-send-recovery">
          <p>无法确认上一条消息是否已发送。可在原会话中核对。</p>
          <button className="web-button" type="button" onClick={startNewDraft} data-testid="web-owned-chat-new-draft">开始新草稿</button>
        </div>)}
      <AccountDraftConflict draft={draftSync} />
      <ChatComposer tools={<ComposerEmojiButton input={composerInput} onChange={setDraft} disabled={Boolean(pending && !pending.text)} />}
        send={<ChatSendButton testId="web-owned-chat-send" label="发送" sending={sending} disabled={sending || Boolean(pending) || !thread || !draft.trim()} />}>
        <textarea ref={composerInput} aria-label="给工作区 Agent 发消息" rows={1} maxLength={10000} value={pending && !pending.text ? "" : draft}
          onChange={event => setDraft(event.target.value)} onKeyDown={submitComposerOnEnter} readOnly={Boolean(pending && !pending.text)}
          data-testid="web-owned-chat-input" placeholder="发送消息…" />
      </ChatComposer>
    </form>
    {excerptDialog && excerptTargets && <WebAgentExcerpt actorCode={actorCode} sourceId={sourceId} agentId={agentId}
      {...excerptDialog} conversations={excerptTargets.chats} hasMore={excerptTargets.hasMore} onMore={excerptTargets.loadMore}
      onBegin={beginExcerpt} onFinished={finishExcerpt}
      onClose={() => {
        setExcerptDialog(undefined);
        if (excerptAttemptRef.current) window.requestAnimationFrame(() => pendingExcerptButton.current?.focus());
      }} onSessionChanged={onSessionChanged} />}
  </section>;
}
