import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { AtSign, Bot, Check, Reply, X } from "lucide-react";
import { AgentMentionPicker } from "./AgentMentionPicker";
import { ComposerEmojiButton } from "./ComposerEmojiButton";
import { ChatComposer } from "./ChatComposer";
import { ChatSendButton } from "./ChatMessage";
import { MatrixMediaComposer, type MatrixMediaDrafts } from "./MatrixMedia";
import { MatrixAgentCard } from "./MatrixAgentCard";
import { Modal } from "./ConversationPanels";
import type { MatrixAction } from "./MatrixConversations";
import { matrixAgentCardBody, readMatrixAgentCard, type MatrixMessage, type MatrixSnapshot } from "./matrix-contract";
import { beginMatrixSend, discardMatrixAttempt, finishMatrixSend, matrixAgentMentionAt, rejectMatrixSend, updateMatrixDraft, type MatrixDraft } from "./matrix-draft";
import type { Contact } from "./types";

type MentionMode = "share" | "ask";

export function MatrixChatComposer({ inputRef: input, roomId, mxid, deviceId, agents, shareAgents, act, draftKey, draft, mediaDrafts, original, onSent }: {
  inputRef: RefObject<HTMLTextAreaElement | null>; roomId: string; mxid: string; deviceId: string;
  agents?: readonly Contact[]; shareAgents?: readonly Contact[]; act: MatrixAction;
  draftKey: string; draft: MatrixDraft; mediaDrafts: MatrixMediaDrafts; original?: MatrixMessage; onSent(snapshot: MatrixSnapshot): void;
}) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [recovered, setRecovered] = useState(false);
  const [storageWarning, setStorageWarning] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [caret, setCaret] = useState<number>();
  const [manualMode, setManualMode] = useState<MentionMode>();
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const pending = useRef(false);
  const cardLookup = useRef(0);
  const [preparingCard, setPreparingCard] = useState(false);
  useEffect(() => () => { cardLookup.current++; }, []);
  const { text, agentId, agentCard, cardContactId, replyTo, attempt } = draft;
  const agent = agents?.find(contact => contact.id === agentId);
  const includeHistory = Boolean(agent && draft.includeHistory);
  const mention = matrixAgentMentionAt(text, caret);
  const query = mention?.query.trim().toLowerCase().replace(/\s+/g, " ") ?? "";
  const mode = !agentId && !agentCard ? manualMode ?? (mention && !dismissed ? shareAgents ? "share" : "ask" : undefined) : undefined;
  const source = mode === "share" ? shareAgents : mode === "ask" ? agents : undefined;
  const pickerOpen = source !== undefined;
  const candidates = source?.filter(contact => [contact.name, contact.handle, contact.providerName]
    .some(value => value?.toLowerCase().includes(query))) ?? [];
  const active = Math.min(activeIndex, candidates.length - 1);
  const activeContact = candidates[active];
  const question = text.trim();
  const bytes = new TextEncoder().encode(agentCard ? matrixAgentCardBody(agentCard, text) : agentId ? question : text).length;
  const questionError = text.includes("\0") ? "请移除消息中的无效字符。" :
    agentId && replyTo ? "请先取消引用，再单独提问本机 Agent。" :
    replyTo && typeof original?.text !== "string" ? "当前无法读取原消息，请取消引用后发送。" :
    agentId && !agent ? "所选 Agent 暂时不可用。" :
    agentCard && !shareAgents?.some(contact => contact.id === cardContactId) ? "所选 Agent 暂时不可分享，请移除名片后重试。" :
    agent && bytes > 8000 ? "请缩短问题，Agent 单次最多接收 8 KB 文本。" :
    !agentId && bytes > 32768 ? "消息太长，请分开发送。" : "";
  const retryAllowed = attempt?.deviceId === deviceId;
  const canSend = Boolean(!sending && !preparingCard && !draft.recoveryError && !attempt && (question || agentCard) && !questionError);

  function save(changes: Parameters<typeof updateMatrixDraft>[1]) {
    setStorageWarning(!updateMatrixDraft(draftKey, changes));
  }

  function locateCaret(el: HTMLTextAreaElement) {
    const next = el.selectionStart === el.selectionEnd ? el.selectionStart : undefined;
    if (caret !== next) { setDismissed(false); setActiveIndex(0); }
    setCaret(next);
  }

  function closePicker() {
    setManualMode(undefined);
    setDismissed(true);
  }

  function choose(contact: Contact) {
    const end = mention?.end ?? caret ?? text.length;
    const start = mention?.start ?? end;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const next = mention ? before + after.replace(/^ /, "") : text;
    if (mode === "share") {
      const singleLine = (value: string, limit: number) =>
        [...value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim()].slice(0, limit).join("");
      const card = readMatrixAgentCard({ name: singleLine(contact.name, 80), description: singleLine(contact.description, 240) });
      if (!card) return;
      save({ text: next, agentCard: card, cardContactId: contact.id, cardSelectionId: crypto.randomUUID() });
      if (contact.binding?.type === "local" && ["codex", "pi"].includes(contact.binding.localAgentId)) {
        const lookup = ++cardLookup.current;
        setPreparingCard(true);
        void act({ action: "agent-view", roomId, expectedAccount: mxid, expectedDeviceId: deviceId }).then(result => {
          const publication = result.agents?.shared?.cards.find(shared => shared.agentId === contact.id);
          if (lookup === cardLookup.current && publication) save({ agentCard: { ...card, publicationId: publication.publicationId } });
        }).catch(() => { /* The name card remains shareable while the directory is unavailable. */ }).finally(() => {
          if (lookup === cardLookup.current) setPreparingCard(false);
        });
      }
    } else save({ text: next, agentId: contact.id, includeHistory: undefined });
    closePicker();
    input.current?.focus();
    requestAnimationFrame(() => {
      if (input.current?.value === next) input.current.setSelectionRange(start, start);
    });
  }

  async function send(retry = false) {
    if (pending.current || !(retry ? retryAllowed && !sending && !draft.recoveryError : canSend)) return;
    const request = beginMatrixSend(draftKey, deviceId);
    if (!request) { setStorageWarning(true); return; }
    setStorageWarning(false);
    setConfirmDiscard(false);
    pending.current = true;
    setSending(true);
    setError("");
    setRecovered(false);
    try {
      const { text, transactionId, agentId, agentCard } = request;
      const result = await act(agentId ? { action: "own-agent-ask", roomId, agentId, text, transactionId, expectedAccount: mxid, expectedDeviceId: deviceId, ...(request.includeHistory && { includeHistory: true }) } :
        { action: "send", roomId, text, transactionId, expectedAccount: mxid, expectedDeviceId: deviceId,
          ...(request.replyTo ? { replyTo: request.replyTo } : {}), ...(agentCard ? { agentCard } : {}) });
      if (result.ownAgentSendRejection === "unavailable") {
        setStorageWarning(!rejectMatrixSend(draftKey, request));
        setError("所选 Agent 当前不可用，消息未发送。");
        return;
      }
      setStorageWarning(!finishMatrixSend(draftKey, request));
      onSent(result);
      if (retry) setRecovered(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "发送失败，请重试");
    } finally {
      pending.current = false;
      setSending(false);
    }
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    if (pickerOpen && event.key === "Escape") { event.preventDefault(); closePicker(); return; }
    if (activeContact && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      setActiveIndex((active + (event.key === "ArrowDown" ? 1 : -1) + candidates.length) % candidates.length);
      return;
    }
    if (event.key !== "Enter" && !(activeContact && event.key === "Tab")) return;
    event.preventDefault();
    if (event.repeat) return;
    if (activeContact) choose(activeContact);
    else if (!attempt) void send();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void send();
  }

  return <div className="im-composer-area matrix-chat-composer-area">
    {replyTo && <div className="im-composer-reply" data-testid="matrix-composer-quote" data-reply-to={replyTo}>
      <Reply size={17} aria-hidden="true" />
      <span><strong>回复 {original?.agent?.name || (original?.sender === mxid ? "自己" : original?.senderName) || "原消息"}</strong><small>{original?.text?.slice(0, 120) || "原消息当前不可见"}</small></span>
      <button type="button" className="im-icon" data-testid="matrix-cancel-reply" aria-label="取消回复" onClick={() => {
        save({ replyTo: undefined }); input.current?.focus();
      }}><X size={16} aria-hidden="true" /></button>
    </div>}
    {!sending && (attempt || draft.recoveryError) && <div className="im-composer-reply matrix-send-recovery" data-testid="matrix-send-recovery">
      <span role="status">
        <strong>{attempt && !retryAllowed ? "请在原 Matrix 设备核对发送状态" : "原消息的发送状态待确认"}</strong>
        {attempt && <small>原消息 · {(attempt.agentCard ? matrixAgentCardBody(attempt.agentCard, attempt.text) : attempt.text).slice(0, 120)}{attempt.includeHistory ? " · 含已授权的近期记录" : ""}</small>}
        {retryAllowed && <small className="matrix-recovery-hint">重试会使用原消息，下方的草稿会保留。</small>}
      </span>
      {retryAllowed && <button type="button" className="im-primary matrix-retry-send" data-testid="matrix-retry-send"
        onClick={() => void send(true)}>重试原消息</button>}
      <button type="button" className="im-text-button" data-testid="matrix-discard-retry" onClick={() => setConfirmDiscard(true)}>放弃重试</button>
    </div>}
    {recovered && !attempt && <p className="matrix-recovery-success" role="status" data-testid="matrix-recovery-success">
      <Check size={15} aria-hidden="true" />已确认原消息{draft.text || draft.agentCard ? "，草稿已保留" : ""}
    </p>}
    {confirmDiscard && <Modal title="放弃重试" className="im-dialog matrix-discard-dialog" onClose={() => setConfirmDiscard(false)}>
      <div className="matrix-discard-body">
        <p>请先核对对方是否已收到原消息。当前输入框中的草稿会保留。</p>
        <div className="matrix-discard-actions">
          <button type="button" className="im-secondary" data-testid="matrix-discard-back" onClick={() => setConfirmDiscard(false)}>返回</button>
          <button type="button" className="im-primary" data-testid="matrix-discard-confirm"
            onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
            onClick={() => {
              const saved = discardMatrixAttempt(draftKey);
              setStorageWarning(!saved);
              if (saved) { setError(""); setConfirmDiscard(false); }
            }}>确认放弃重试</button>
        </div>
      </div>
    </Modal>}
    {(draft.recoveryError || error || (!attempt && questionError)) && <p className="im-error" role="alert">{draft.recoveryError || error || questionError}</p>}
    {storageWarning && <p className="im-error" role="alert">本机无法保存草稿，请先复制内容。</p>}
    {pickerOpen && <AgentMentionPicker id="matrix-mention-list" className="matrix-chat-mentions" label={mode === "share" ? "分享 Agent 名片" : "请我的 Agent 回答"}
      candidates={candidates} activeIndex={active} onHighlight={setActiveIndex} onChoose={choose} optionTestId={() => "matrix-mention-option"}
      empty={query ? "没有匹配的 Agent" : mode === "share" ? "没有可分享的 Agent" : "本机没有可用的 Agent"}
      hint={mode === "share" ? "选择一张名片，可附上一句话再发送" : undefined} />}
    {agentCard && <MatrixAgentCard card={agentCard} onRemove={() => {
      cardLookup.current++;
      setPreparingCard(false);
      save({ agentCard: undefined, cardContactId: undefined, cardSelectionId: undefined });
      input.current?.focus();
    }} />}
    <MatrixMediaComposer scope={{ roomId, expectedAccount: mxid, expectedDeviceId: deviceId }} act={act} drafts={mediaDrafts}
      disabled={sending || Boolean(agentId || agentCard)} onSent={onSent}>
      {({ tools, preview }) => <>
        {preview}
        <form onSubmit={submit}>
          <ChatComposer tools={<>
            {tools}
            {!agentId && !agentCard && (["share", "ask"] as const).map(action => {
              if (!(action === "share" ? shareAgents : agents?.length)) return null;
              const label = action === "share" ? "分享 Agent 名片" : "请我的 Agent 回答";
              const open = mode === action && pickerOpen;
              return <button key={action} className="im-icon" type="button" aria-label={label} title={label}
                data-testid={action === "share" ? "matrix-mention-open" : "matrix-ask-agent"} aria-expanded={open} aria-controls={open ? "matrix-mention-list" : undefined}
                onMouseDown={event => event.preventDefault()} onClick={() => {
                  if (open) closePicker();
                  else { input.current?.focus(); setManualMode(action); setActiveIndex(0); }
                }}>{action === "share" ? <AtSign size={20} /> : <Bot size={19} />}</button>;
            })}
            <ComposerEmojiButton input={input} onChange={text => { save({ text }); closePicker(); }} />
          </>} send={<ChatSendButton testId="matrix-send" disabled={!canSend} sending={sending} />}>
            {agentId && <div className="matrix-chat-mention-selected" data-testid="matrix-mention-selected">
              <span>@{agent?.name || "暂不可用的 Agent"}</span>
              <button className="im-icon" type="button" aria-label={`移除 ${agent?.name || "Agent"}`} data-testid="matrix-mention-remove"
                onClick={() => { save({ agentId: undefined, includeHistory: undefined }); input.current?.focus(); }}><X size={13} /></button>
            </div>}
            {agent && <label className="matrix-chat-context-option">
              <input type="checkbox" data-testid="matrix-mention-include-history" checked={includeHistory} disabled={sending || Boolean(attempt)}
                onChange={event => save({ includeHistory: event.target.checked })} />
              将最近的私聊消息提供给 {agent.name}
            </label>}
            <textarea ref={input} aria-label="消息" data-testid="matrix-composer" value={text} rows={1}
              placeholder={agent ? "问 Agent…" : agentCard ? "附上一句话（选填）…" : "发送消息…"}
              aria-autocomplete={(shareAgents || agents) && !agentId && !agentCard ? "list" : undefined} aria-controls={activeContact ? "matrix-mention-list" : undefined}
              aria-activedescendant={activeContact ? `matrix-mention-list-${activeContact.id}` : undefined}
              onFocus={event => locateCaret(event.currentTarget)} onSelect={event => locateCaret(event.currentTarget)}
              onBlur={() => { setCaret(undefined); closePicker(); }}
              onChange={event => {
                const { value, selectionStart, selectionEnd } = event.currentTarget;
                save({ text: value });
                if (!matrixAgentMentionAt(value, selectionStart === selectionEnd ? selectionStart : undefined)) setManualMode(undefined);
                setDismissed(false); setActiveIndex(0);
                locateCaret(event.currentTarget);
              }} onKeyDown={keyDown} />
          </ChatComposer>
        </form>
      </>}
    </MatrixMediaComposer>
  </div>;
}
