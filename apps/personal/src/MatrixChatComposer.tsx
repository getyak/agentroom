import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowUp, AtSign, Loader2, X } from "lucide-react";
import { Avatar } from "./ContactAvatar";
import type { MatrixAction } from "./MatrixConversations";
import type { MatrixSnapshot } from "./matrix-contract";
import type { Contact } from "./types";

type Draft = { text: string; agent?: Contact };
type Attempt = { text: string; agentId?: string; transactionId: string };
const emptyDraft: Draft = { text: "" };

export function MatrixChatComposer({ roomId, isGroup, agents, act, onSent }: {
  roomId: string; isGroup: boolean; agents?: readonly Contact[]; act: MatrixAction; onSent(snapshot: MatrixSnapshot): void;
}) {
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [caret, setCaret] = useState<number>();
  const [manualPicker, setManualPicker] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const pending = useRef(false);
  const attempt = useRef<Attempt>(undefined);
  const { text, agent } = draft;
  const prefix = text.slice(0, caret ?? 0);
  const mention = caret !== undefined && (caret === text.length || /\s/u.test(text[caret] ?? "")) ? /(?:^|\s)@([^\s@]*)$/u.exec(prefix) : null;
  const query = mention?.[1]?.toLowerCase() ?? "";
  const pickerOpen = agents !== undefined && !agent && (manualPicker || Boolean(mention && !dismissed));
  const candidates = pickerOpen ? agents.filter(contact => [contact.name, contact.handle, contact.providerName]
    .some(value => value?.toLowerCase().includes(query))) : [];
  const active = Math.min(activeIndex, candidates.length - 1);
  const activeContact = candidates[active];
  const question = text.trim();
  const questionError = agent && !agents?.some(contact => contact.id === agent.id) ? "所选 Agent 暂时不可用。" :
    agent && new TextEncoder().encode(question).length > 8000 ? "请缩短问题，Agent 单次最多接收 8 KB 文本。" : "";
  const canSend = Boolean(question && !sending && !questionError);

  useEffect(() => {
    const box = list.current;
    const option = box?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!box || !option) return;
    if (option.offsetTop < box.scrollTop) box.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = option.offsetTop + option.offsetHeight - box.clientHeight;
    }
  }, [active, candidates.length]);

  function locateCaret(el: HTMLTextAreaElement) {
    const next = el.selectionStart === el.selectionEnd ? el.selectionStart : undefined;
    if (caret !== next) { setDismissed(false); setActiveIndex(0); }
    setCaret(next);
  }

  function closePicker() {
    setManualPicker(false);
    setDismissed(true);
  }

  function choose(contact: Contact) {
    const end = caret ?? text.length;
    const start = mention ? end - (mention[1]?.length ?? 0) - 1 : end;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const next = mention ? before + after.replace(/^ /, "") : text;
    setDraft({ text: next, agent: contact });
    closePicker();
    input.current?.focus();
    requestAnimationFrame(() => {
      if (input.current?.value === next) input.current.setSelectionRange(start, start);
    });
  }

  async function send() {
    if (!canSend || pending.current) return;
    const agentId = agent?.id;
    const content = agentId ? question : text;
    const request = attempt.current?.text === content && attempt.current.agentId === agentId ? attempt.current :
      { text: content, agentId, transactionId: crypto.randomUUID() };
    attempt.current = request;
    pending.current = true;
    setSending(true);
    setError("");
    try {
      const { text, transactionId } = request;
      const result = await act(agentId ? { action: "own-agent-ask", roomId, agentId, text, transactionId } :
        { action: "send", roomId, text, transactionId });
      onSent(result);
      setDraft(current => current === draft ? emptyDraft : current);
      attempt.current = undefined;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "发送失败，请重试");
    } finally {
      pending.current = false;
      setSending(false);
    }
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isGroup || event.nativeEvent.isComposing || event.keyCode === 229 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    if (pickerOpen && event.key === "Escape") { event.preventDefault(); closePicker(); return; }
    if (activeContact && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      setActiveIndex((active + (event.key === "ArrowDown" ? 1 : -1) + candidates.length) % candidates.length);
      return;
    }
    if (event.key !== "Enter" && !(activeContact && event.key === "Tab")) return;
    event.preventDefault();
    if (activeContact) choose(activeContact);
    else void send();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void send();
  }

  return <div className="im-composer-area matrix-chat-composer-area">
    {(error || questionError) && <p className="im-error" role="alert">{questionError || error}</p>}
    {pickerOpen && <div id="matrix-mention-list" className="im-mentions matrix-chat-mentions" ref={list} data-testid="matrix-mention-list"
      role={candidates.length ? "listbox" : "status"} aria-label="选择我的 Agent">
      {candidates.map((contact, index) => <button type="button" role="option" tabIndex={-1} aria-selected={index === active}
        id={`matrix-mention-${contact.id}`} key={contact.id} data-testid="matrix-mention-option"
        onMouseDown={event => event.preventDefault()} onMouseEnter={() => setActiveIndex(index)} onClick={() => choose(contact)}>
        <Avatar contact={contact} size="small" /><span>{contact.name}<small>@{contact.handle}</small></span>
      </button>)}
      {!candidates.length && <p className="matrix-chat-mention-empty">{query ? "没有匹配的 Agent" : "本机没有可用的 Agent"}</p>}
    </div>}
    <form className="im-composer matrix-chat-composer" onSubmit={submit}>
      {agents && !agent && <button className="im-icon matrix-chat-mention-trigger" type="button" aria-label="选择我的 Agent" title="选择我的 Agent"
        data-testid="matrix-mention-open" aria-expanded={pickerOpen} aria-controls={pickerOpen ? "matrix-mention-list" : undefined}
        onMouseDown={event => event.preventDefault()} onClick={() => {
          if (pickerOpen) closePicker();
          else { input.current?.focus(); setManualPicker(true); setActiveIndex(0); }
        }}><AtSign size={20} /></button>}
      <div className="matrix-chat-composer-input">
        {agent && <div className="matrix-chat-mention-selected" data-testid="matrix-mention-selected">
          <span>@{agent.name}</span>
          <button className="im-icon" type="button" aria-label={`移除 ${agent.name}`} data-testid="matrix-mention-remove"
            onClick={() => { setDraft(current => ({ text: current.text })); input.current?.focus(); }}><X size={13} /></button>
        </div>}
        <textarea ref={input} aria-label="消息" data-testid="matrix-composer" value={text} rows={isGroup ? 2 : 1}
          placeholder={agent ? "问 Agent…" : !isGroup ? "发消息…" : undefined}
          aria-autocomplete={agents && !agent ? "list" : undefined} aria-controls={activeContact ? "matrix-mention-list" : undefined}
          aria-activedescendant={activeContact ? `matrix-mention-${activeContact.id}` : undefined}
          onFocus={event => locateCaret(event.currentTarget)} onSelect={event => locateCaret(event.currentTarget)}
          onBlur={() => { setCaret(undefined); closePicker(); }}
          onChange={event => {
            setDraft({ ...draft, text: event.target.value });
            setManualPicker(false); setDismissed(false); setActiveIndex(0);
            locateCaret(event.currentTarget);
          }} onKeyDown={keyDown} />
      </div>
      {isGroup ? <button type="submit" className="im-primary" data-testid="matrix-send" disabled={!canSend}>发送</button> :
        <button type="submit" className="im-send" aria-label="发送消息" data-testid="matrix-send" disabled={!canSend}>
          {sending ? <Loader2 size={20} className="working" /> : <ArrowUp size={22} />}
        </button>}
    </form>
  </div>;
}
