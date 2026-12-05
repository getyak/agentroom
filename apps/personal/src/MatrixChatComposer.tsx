import { useEffect, useEffectEvent, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { AtSign, Bot, Check, Reply, X } from "lucide-react";
import { AgentMentionPicker } from "./AgentMentionPicker";
import { ComposerEmojiButton } from "./ComposerEmojiButton";
import { ChatComposer } from "./ChatComposer";
import { ChatSendButton } from "./ChatMessage";
import { MatrixMediaComposer, type MatrixMediaDrafts } from "./MatrixMedia";
import { MatrixAgentCard, MatrixSharedContactCard } from "./MatrixAgentCard";
import type { AvatarContact } from "./ContactAvatar";
import { compactMatrixCardImage, matrixCardForAgent } from "./matrix-card-profile";
import { Modal } from "./ConversationPanels";
import type { MatrixAction } from "./MatrixConversations";
import { matrixAgentCardBody, matrixContactCardBody, matrixContactCardId, type MatrixContactCard, type MatrixMessage, type MatrixSnapshot } from "./matrix-contract";
import { beginMatrixSend, discardMatrixAttempt, finishMatrixSend, matrixAgentMentionAt, rejectMatrixSend, updateMatrixDraft, type MatrixDraft } from "./matrix-draft";
import type { Contact } from "./types";

type MentionMode = "share" | "ask";
type QueuedCard = Pick<MatrixDraft, "cardSelectionId" | "text" | "replyTo">;
export type MatrixMentionPerson = MatrixContactCard & { alias?: string };
type MentionOption = AvatarContact & { id: string; handle: string; agent?: Contact; person?: MatrixMentionPerson };

export function MatrixChatComposer({ inputRef: input, roomId, mxid, deviceId, agents, shareAgents, shareContacts, contactRoom, act, draftKey, draft, mediaDrafts, original, onSent }: {
  inputRef: RefObject<HTMLTextAreaElement | null>; roomId: string; mxid: string; deviceId: string;
  agents?: readonly Contact[]; shareAgents?: readonly Contact[]; shareContacts?: readonly MatrixMentionPerson[];
  contactRoom: boolean; act: MatrixAction;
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
  const [queuedCard, setQueuedCard] = useState<QueuedCard>();
  useEffect(() => () => { cardLookup.current++; }, []);
  const { text, agentId, agentCard, contactCard, cardSelectionId, replyTo, attempt } = draft;
  const agent = agents?.find(contact => contact.id === agentId);
  const includeHistory = Boolean(agent && draft.includeHistory);
  const mention = matrixAgentMentionAt(text, caret);
  const query = mention?.query.trim().toLowerCase().replace(/\s+/g, " ") ?? "";
  const sharing = Boolean(shareAgents || shareContacts);
  const hasCard = Boolean(agentCard || contactCard);
  const mode = !agentId && !hasCard ? manualMode ?? (mention && !dismissed ? sharing ? "share" : "ask" : undefined) : undefined;
  const pickerOpen = mode === "share" ? sharing : mode === "ask" && agents !== undefined;
  const candidates: MentionOption[] = pickerOpen ? [
    ...(mode === "share" ? shareAgents ?? [] : agents ?? [])
      .filter(contact => [contact.name, contact.handle, contact.providerName].some(value => value?.toLowerCase().includes(query)))
      .map(contact => ({ ...contact, agent: contact })),
    ...(mode === "share" ? shareContacts ?? [] : [])
      .filter(person => [person.name, person.alias, matrixContactCardId(person)].some(value => value?.toLowerCase().includes(query)))
      .map(person => ({ id: matrixContactCardId(person), handle: matrixContactCardId(person).replace(/^@/, ""), name: person.alias || person.name, kind: "human" as const, color: "teal", person })),
  ] : [];
  const active = Math.min(activeIndex, candidates.length - 1);
  const activeContact = candidates[active];
  const question = text.trim();
  const bytes = new TextEncoder().encode(agentCard ? matrixAgentCardBody(agentCard, text) : contactCard ? matrixContactCardBody(contactCard, text) : agentId ? question : text).length;
  function unavailableCard(fields: Pick<MatrixDraft, "agentCard" | "contactCard" | "cardContactId">) {
    if (fields.agentCard && !shareAgents?.some(contact => contact.id === fields.cardContactId)) return "所选 Agent 暂时不可分享。";
    if (fields.contactCard) {
      const selectedId = matrixContactCardId(fields.contactCard);
      if (!shareContacts?.some(person => matrixContactCardId(person) === selectedId)) return "所选联系人暂时不可分享。";
    }
    return "";
  }
  const cardError = unavailableCard(draft);
  const questionError = text.includes("\0") ? "请移除消息中的无效字符。" :
    agentId && replyTo ? "请先取消引用，再单独提问本机 Agent。" :
    replyTo && typeof original?.text !== "string" ? "当前无法读取原消息，请取消引用后发送。" :
    agentId && !agent ? "所选 Agent 暂时不可用。" :
    cardError ? `${cardError}请移除名片后重试。` :
    agent && bytes > 8000 ? "请缩短问题，Agent 单次最多接收 8 KB 文本。" :
    !agentId && bytes > 32768 ? "消息太长，请分开发送。" : "";
  const retryOnThisDevice = attempt?.deviceId === deviceId;
  const retryCardError = attempt && retryOnThisDevice ? unavailableCard(attempt) : "";
  const retryAllowed = retryOnThisDevice && !retryCardError;
  const canSend = Boolean(!sending && !draft.recoveryError && !attempt && (question || hasCard) && !questionError);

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

  function choose({ agent: contact, person }: MentionOption, sendStandalone = false) {
    const end = mention?.end ?? caret ?? text.length;
    const start = mention?.start ?? end;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const next = mention ? before + after.replace(/^ /, "") : text;
    if (mode === "share" && person) {
      const { alias: _alias, ...card } = person;
      save({ text: next, contactCard: card, cardContactId: matrixContactCardId(card), cardSelectionId: crypto.randomUUID() });
    } else if (mode === "share" && contact) {
      const card = matrixCardForAgent(contact);
      if (!card) return;
      const selectionId = crypto.randomUUID();
      save({ text: next, agentCard: card, cardContactId: contact.id, cardSelectionId: selectionId });
      if (sendStandalone && !next.trim() && !attempt && !draft.recoveryError && !sending) setQueuedCard({ cardSelectionId: selectionId, text: next, replyTo });
      const lookup = ++cardLookup.current;
      const canAttachPublication = contactRoom && contact.binding?.type === "local" && ["codex", "pi"].includes(contact.binding.localAgentId);
      if (canAttachPublication || contact.avatarDataUrl) {
        setPreparingCard(true);
        const publication = canAttachPublication ?
          act({ action: "agent-view", roomId, expectedAccount: mxid, expectedDeviceId: deviceId }).then(result =>
            result.agents?.shared?.cards.find(shared => shared.agentId === contact.id)?.publicationId).catch(() => undefined) : undefined;
        void Promise.all([publication, compactMatrixCardImage(contact.avatarDataUrl)]).then(([publicationId, image]) => {
          if (lookup !== cardLookup.current) return;
          const enriched = image ? matrixCardForAgent(contact, image) ?? card : card;
          save({ agentCard: { ...enriched, ...(publicationId && { publicationId }) } });
          setPreparingCard(false);
        });
      }
    } else if (contact) save({ text: next, agentId: contact.id, includeHistory: undefined });
    closePicker();
    input.current?.focus();
    requestAnimationFrame(() => {
      if (input.current?.value === next) input.current.setSelectionRange(start, start);
    });
  }

  function removeCard() {
    setQueuedCard(undefined);
    cardLookup.current++;
    setPreparingCard(false);
    save({ agentCard: undefined, contactCard: undefined, cardContactId: undefined, cardSelectionId: undefined });
    input.current?.focus();
  }

  async function send(retry = false) {
    if (pending.current || !(retry ? retryAllowed && !sending && !draft.recoveryError : canSend)) return;
    if (!retry && preparingCard) {
      setQueuedCard({ cardSelectionId, text, replyTo });
      return;
    }
    const request = beginMatrixSend(draftKey, deviceId);
    if (!request) { setStorageWarning(true); return; }
    setStorageWarning(false);
    setConfirmDiscard(false);
    pending.current = true;
    setSending(true);
    setError("");
    setRecovered(false);
    try {
      const { text, transactionId, agentId, agentCard, contactCard } = request;
      const result = await act(agentId ? { action: "own-agent-ask", roomId, agentId, text, transactionId, expectedAccount: mxid, expectedDeviceId: deviceId, ...(request.includeHistory && { includeHistory: true }) } :
        { action: "send", roomId, text, transactionId, expectedAccount: mxid, expectedDeviceId: deviceId,
          ...(request.replyTo ? { replyTo: request.replyTo } : {}), ...(agentCard ? { agentCard } : {}), ...(contactCard ? { contactCard } : {}) });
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

  const sendQueuedCard = useEffectEvent(() => void send());
  useEffect(() => {
    if (!queuedCard || preparingCard) return;
    setQueuedCard(undefined);
    if (canSend && queuedCard.cardSelectionId === cardSelectionId && queuedCard.text === text && queuedCard.replyTo === replyTo)
      sendQueuedCard();
  }, [queuedCard, preparingCard, cardSelectionId, text, replyTo, canSend]);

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
    if (activeContact) choose(activeContact, event.key === "Enter" && Boolean(query));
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
        setQueuedCard(undefined); save({ replyTo: undefined }); input.current?.focus();
      }}><X size={16} aria-hidden="true" /></button>
    </div>}
    {!sending && (attempt || draft.recoveryError) && <div className="im-composer-reply matrix-send-recovery" data-testid="matrix-send-recovery">
      <span role="status">
        <strong>{attempt && !retryOnThisDevice ? "请在原 Matrix 设备核对发送状态" : "原消息的发送状态待确认"}</strong>
        {attempt && <small>原消息 · {(attempt.agentCard ? matrixAgentCardBody(attempt.agentCard, attempt.text) : attempt.contactCard ? matrixContactCardBody(attempt.contactCard, attempt.text) : attempt.text).slice(0, 120)}{attempt.includeHistory ? " · 含已授权的近期记录" : ""}</small>}
        {retryCardError && <small className="matrix-recovery-hint">{retryCardError}</small>}
        {retryAllowed && <small className="matrix-recovery-hint">重试会使用原消息，下方的草稿会保留。</small>}
      </span>
      {retryAllowed && <button type="button" className="im-primary matrix-retry-send" data-testid="matrix-retry-send"
        onClick={() => void send(true)}>重试原消息</button>}
      <button type="button" className="im-text-button" data-testid="matrix-discard-retry" onClick={() => setConfirmDiscard(true)}>放弃重试</button>
    </div>}
    {recovered && !attempt && <p className="matrix-recovery-success" role="status" data-testid="matrix-recovery-success">
      <Check size={15} aria-hidden="true" />已确认原消息{draft.text || hasCard ? "，草稿已保留" : ""}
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
    {pickerOpen && <AgentMentionPicker id="matrix-mention-list" className="matrix-chat-mentions" label={mode === "share" ? "分享 Agent 或联系人" : "请我的 Agent 回答"}
      candidates={candidates} activeIndex={active} onHighlight={setActiveIndex} onChoose={choose} optionTestId={() => "matrix-mention-option"}
      optionDetail={mode === "share" ? option => option.person ? `联系人 · ${matrixContactCardId(option.person)}` : `Agent · @${option.handle}` : undefined}
      empty={mode === "share" ? query ? "没有匹配的 Agent 或联系人" : "没有可分享的名片" : query ? "没有匹配的 Agent" : "本机没有可用的 Agent"}
      hint={mode === "share" ? "回车发送单独的 Agent 名片 · Tab 预览" : undefined} />}
    {agentCard && <MatrixAgentCard card={agentCard} onRemove={removeCard} />}
    {contactCard && <MatrixSharedContactCard card={contactCard} onRemove={removeCard} />}
    <MatrixMediaComposer scope={{ roomId, expectedAccount: mxid, expectedDeviceId: deviceId }} act={act} drafts={mediaDrafts}
      disabled={sending || Boolean(agentId || hasCard)} onSent={onSent}>
      {({ tools, preview }) => <>
        {preview}
        <form onSubmit={submit}>
          <ChatComposer tools={<>
            {tools}
            {!agentId && !hasCard && (["share", "ask"] as const).map(action => {
              if (!(action === "share" ? sharing : agents?.length)) return null;
              const label = action === "share" ? "提及 Agent 或联系人" : "请我的 Agent 回答";
              const open = mode === action && pickerOpen;
              return <button key={action} className="im-icon" type="button" aria-label={label} title={label}
                data-testid={action === "share" ? "matrix-mention-open" : "matrix-ask-agent"} aria-expanded={open} aria-controls={open ? "matrix-mention-list" : undefined}
                onMouseDown={event => event.preventDefault()} onClick={() => {
                  if (open) closePicker();
                  else { input.current?.focus(); setManualMode(action); setActiveIndex(0); }
                }}>{action === "share" ? <AtSign size={20} /> : <Bot size={19} />}</button>;
            })}
            <ComposerEmojiButton input={input} onChange={text => { setQueuedCard(undefined); save({ text }); closePicker(); }} />
          </>} send={<ChatSendButton testId="matrix-send" disabled={!canSend || Boolean(queuedCard)} sending={sending || Boolean(queuedCard)} />}>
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
              placeholder={agent ? "问 Agent…" : hasCard ? "按回车发送名片…" : "发送消息…"}
              aria-autocomplete={(sharing || agents) && !agentId && !hasCard ? "list" : undefined} aria-controls={activeContact ? "matrix-mention-list" : undefined}
              aria-activedescendant={activeContact ? `matrix-mention-list-${activeContact.id}` : undefined}
              onFocus={event => locateCaret(event.currentTarget)} onSelect={event => locateCaret(event.currentTarget)}
              onBlur={() => { setCaret(undefined); closePicker(); }}
              onChange={event => {
                const { value, selectionStart, selectionEnd } = event.currentTarget;
                setQueuedCard(undefined);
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
