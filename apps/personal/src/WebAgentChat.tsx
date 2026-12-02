import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, Bot, Search, Square } from "lucide-react";
import { key, RequestError } from "./api";
import { submitComposerOnEnter } from "./ComposerEmojiButton";
import { RichText } from "./Markdown";
import { webAgentAction, webSessionChanged, type WebAgent } from "./web-agent-api";

type TurnStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";
type Turn = {
  id: string; text: string; reply?: string | null; partial?: string | null; status: TurnStatus; createdAt: string;
  error?: string; needsReview?: boolean; canRecheck?: boolean;
};
type History = { turns: Turn[]; hasMore: boolean };
type SendAttempt = { clientId: string; text: string };
type JobAction = "cancel" | "recheck" | "acknowledge";

const statusLabel: Record<Exclude<TurnStatus, "completed">, string> = {
  queued: "等待执行",
  running: "Agent 正在回复",
  failed: "执行失败",
  cancelled: "已停止",
  unknown: "结果未知，请确认 Agent 是否已执行。",
};

const active = ({ status }: Turn) => status === "queued" || status === "running";
const requestError = (error: unknown) => error instanceof RequestError ? error.message : "连接中断，请重试。";

function readStored(name: string) {
  try { return sessionStorage.getItem(name); } catch { return null; }
}

function writeStored(name: string, value: string) {
  try { if (value) sessionStorage.setItem(name, value); else sessionStorage.removeItem(name); } catch { /* Storage is optional. */ }
}

function readAttempt(name: string): SendAttempt | null {
  try {
    const value = JSON.parse(readStored(name) ?? "null") as Partial<SendAttempt> | null;
    return typeof value?.clientId === "string" && typeof value.text === "string" ? { clientId: value.clientId, text: value.text } : null;
  } catch { return null; }
}

function mergeTurns(first: Turn[], second: Turn[]) {
  return [...new Map([...first, ...second].map(turn => [turn.id, turn])).values()];
}

const timeLabel = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

export function WebAgentChat({ agent, actorCode, onClose, onSessionChanged }: {
  agent: WebAgent; actorCode: string; onClose: () => void; onSessionChanged: () => void;
}) {
  const draftKey = `agentroom.web.draft.${JSON.stringify([actorCode, agent.id])}`;
  const attemptKey = `${draftKey}.attempt`;
  const [draft, setDraft] = useState(() => readStored(draftKey) ?? "");
  const [attempt, setAttempt] = useState(() => readAttempt(attemptKey));
  const [turns, setTurns] = useState<Turn[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [readingOlder, setReadingOlder] = useState(false);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [historyError, setHistoryError] = useState("");
  const [actionError, setActionError] = useState("");
  const [sending, setSending] = useState(false);
  const [syncingSend, setSyncingSend] = useState(false);
  const [jobAction, setJobAction] = useState<{ id: string; action: JobAction }>();
  const [atBottom, setAtBottom] = useState(true);
  const list = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const attach = useRef(true);
  const firstPage = useRef(true);
  const olderRequest = useRef<AbortController>(null);
  const olderAnchor = useRef<{ element: HTMLElement; top: number }>(null);
  const requestInFlight = useRef(false);
  const jobActionInFlight = useRef(false);

  const updateDraft = (value: string) => {
    writeStored(draftKey, value);
    setDraft(value);
  };

  const updateAttempt = (value: SendAttempt | null) => {
    writeStored(attemptKey, value ? JSON.stringify(value) : "");
    setAttempt(value);
  };

  const scrollToEnd = () => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
    attach.current = true;
    setAtBottom(true);
  };

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let inFlight = false;
    let interval = 12000;
    const poll = async () => {
      if (inFlight || document.visibilityState === "hidden") return;
      window.clearTimeout(timer);
      inFlight = true;
      try {
        const page = await webAgentAction<History>(actorCode, "chat", { agentId: agent.id }, controller.signal);
        if (controller.signal.aborted) return;
        setTurns(current => mergeTurns(current, page.turns));
        if (firstPage.current) { setHasMore(page.hasMore); firstPage.current = false; }
        setLoaded(true);
        setSyncingSend(false);
        setHistoryError("");
        interval = page.turns.some(active) ? 1800 : 12000;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (webSessionChanged(error) || error instanceof RequestError && [403, 404].includes(error.status)) {
          setTurns([]);
          setHasMore(false);
          setLoaded(false);
          firstPage.current = true;
        }
        if (webSessionChanged(error)) onSessionChanged();
        setHistoryError(requestError(error));
        interval = 5000;
      } finally {
        inFlight = false;
        if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), interval);
      }
    };
    const wake = () => { void poll(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [actorCode, agent.id, onSessionChanged, refresh]);

  useEffect(() => () => olderRequest.current?.abort(), []);

  useLayoutEffect(() => {
    if (!list.current) return;
    if (olderAnchor.current) {
      const { element, top } = olderAnchor.current;
      list.current.scrollTop += element.getBoundingClientRect().top - top;
      olderAnchor.current = null;
    } else if (!query && attach.current) scrollToEnd();
  }, [turns, query, loaded]);

  async function loadOlder() {
    const oldest = turns[0];
    if (!oldest || olderRequest.current) return;
    const controller = new AbortController();
    olderRequest.current = controller;
    setReadingOlder(true);
    setActionError("");
    try {
      const page = await webAgentAction<History>(actorCode, "chat", { agentId: agent.id, before: oldest.id }, controller.signal);
      if (controller.signal.aborted) return;
      const element = content.current?.querySelector<HTMLElement>(".web-turn");
      olderAnchor.current = element ? { element, top: element.getBoundingClientRect().top } : null;
      setTurns(current => mergeTurns(page.turns, current));
      setHasMore(page.hasMore);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (webSessionChanged(error)) onSessionChanged();
      setActionError(requestError(error));
    } finally {
      olderRequest.current = null;
      if (!controller.signal.aborted) setReadingOlder(false);
    }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (requestInFlight.current || (!attempt && (!text || waitForReply))) return;
    const input = attempt ?? { clientId: key(), text };
    updateAttempt(input);
    requestInFlight.current = true;
    setSending(true);
    setActionError("");
    try {
      await webAgentAction<{ jobId: string }>(actorCode, "send", { agentId: agent.id, ...input });
      if (readStored(draftKey)?.trim() === input.text) writeStored(draftKey, "");
      setDraft(current => current.trim() === input.text ? "" : current);
      updateAttempt(null);
      setSyncingSend(true);
      setQuery("");
      attach.current = true;
      setRefresh(current => current + 1);
    } catch (error) {
      if (webSessionChanged(error)) onSessionChanged();
      if (error instanceof RequestError && error.status >= 400 && error.status < 500 &&
          !webSessionChanged(error) && ![408, 429].includes(error.status)) updateAttempt(null);
      if (error instanceof RequestError && error.status === 409) setRefresh(current => current + 1);
      setActionError(requestError(error));
    } finally {
      requestInFlight.current = false;
      setSending(false);
    }
  }

  async function updateJob(action: JobAction, id: string) {
    if (jobActionInFlight.current) return;
    jobActionInFlight.current = true;
    setJobAction({ id, action });
    setActionError("");
    try {
      await webAgentAction(actorCode, action, { agentId: agent.id, jobId: id });
      setRefresh(current => current + 1);
    } catch (error) {
      if (webSessionChanged(error)) onSessionChanged();
      setActionError(requestError(error));
    } finally {
      jobActionInFlight.current = false;
      setJobAction(undefined);
    }
  }

  const term = query.trim().toLocaleLowerCase();
  const visible = term ? turns.filter(turn => `${turn.text}\n${turn.reply || turn.partial || ""}`.toLocaleLowerCase().includes(term)) : turns;
  const needsReview = turns.some(turn => turn.needsReview);
  const waitForReply = !loaded || syncingSend || needsReview || turns.some(active);

  return <section className="web-chat" data-testid="web-agent-chat" aria-label={`与 ${agent.name} 的会话`}>
    <header className="web-chat-header">
      <button type="button" className="web-icon-button web-chat-back" aria-label="返回会话列表" data-testid="web-chat-back" onClick={onClose}><ArrowLeft size={20} aria-hidden="true" /></button>
      <span className="web-identity"><Bot size={21} aria-hidden="true" /></span>
      <div className="web-chat-heading"><h2>{agent.name}</h2><span>远程 Agent</span></div>
      <button type="button" className="web-icon-button web-chat-search-toggle" aria-label="搜索消息" aria-expanded={search} data-testid="web-agent-search-toggle" onClick={() => { setSearch(!search); if (search) setQuery(""); }}><Search size={19} aria-hidden="true" /></button>
    </header>
    {search && <label className="web-search web-message-search">
      <Search size={17} aria-hidden="true" />
      <input type="search" value={query} aria-label="搜索已加载的消息" placeholder="搜索已加载的消息" data-testid="web-agent-search" onChange={event => setQuery(event.target.value)} />
    </label>}
    <div className="web-chat-scroll" ref={list} onScroll={event => {
      const node = event.currentTarget;
      attach.current = node.scrollHeight - node.scrollTop - node.clientHeight < 72;
      setAtBottom(attach.current);
    }}>
      <div className="web-chat-content" ref={content} role="log" aria-label="会话消息">
        {hasMore && <button type="button" className="web-button web-older" disabled={readingOlder} data-testid="web-agent-older" onClick={() => void loadOlder()}>{readingOlder ? "正在加载…" : "加载更早的消息"}</button>}
        {historyError && <div className="web-inline-status" role="alert">{historyError}<button type="button" className="web-button" onClick={() => setRefresh(current => current + 1)}>重试</button></div>}
        {!loaded && !historyError && <p className="web-empty-line" role="status">正在读取会话…</p>}
        {loaded && visible.length === 0 && <p className="web-empty-line">{term ? "已加载的消息中没有匹配结果。" : "发条消息，开始这段会话。"}</p>}
        {visible.map(turn => <div className="web-turn" key={turn.id} data-testid="web-agent-turn">
          <div className="web-message web-user-message" data-testid="web-agent-message" data-author="user">
            <p>{turn.text}</p><time dateTime={turn.createdAt}>{timeLabel.format(new Date(turn.createdAt))}</time>
          </div>
          {(turn.reply || turn.partial) && <div className="web-message web-agent-reply" data-testid="web-agent-message" data-author="agent">
            <span className="web-reply-name">{agent.name}</span><RichText text={turn.reply || turn.partial || ""} />
          </div>}
          {turn.status !== "completed" && <div className="web-turn-status" data-testid="web-agent-status" data-status={turn.status}>
            <span>{turn.status === "unknown" && turn.error ? turn.error : statusLabel[turn.status]}{turn.status === "failed" && turn.error ? `。${turn.error}` : ""}</span>
            {active(turn) && <button type="button" className="web-button" disabled={Boolean(jobAction)} data-testid="web-agent-stop" onClick={() => void updateJob("cancel", turn.id)}>
              <Square size={13} aria-hidden="true" />{jobAction?.id === turn.id && jobAction.action === "cancel" ? "正在停止…" : turn.status === "running" ? "停止" : "取消排队"}
            </button>}
            {turn.needsReview && <>
              {turn.canRecheck && <button type="button" className="web-button" disabled={Boolean(jobAction)} data-testid="web-agent-recheck" onClick={() => void updateJob("recheck", turn.id)}>
                {jobAction?.id === turn.id && jobAction.action === "recheck" ? "正在核查…" : "核查结果"}
              </button>}
              <button type="button" className="web-button" disabled={Boolean(jobAction)} data-testid="web-agent-acknowledge" onClick={() => void updateJob("acknowledge", turn.id)}>
                我已在远程服务核对
              </button>
            </>}
          </div>}
        </div>)}
      </div>
    </div>
    {!atBottom && !term && <button type="button" className="web-button web-jump" onClick={scrollToEnd}><ArrowDown size={15} aria-hidden="true" /> 回到最新消息</button>}
    <form className="web-composer" onSubmit={send}>
      {actionError && <p className="web-action-error" role="alert" data-testid="web-agent-error">{actionError}</p>}
      {syncingSend && <p className="web-attempt-hint" role="status">已发送，正在同步会话…</p>}
      {needsReview && <p className="web-attempt-hint" role="status">核对上一轮结果后即可继续发送消息。</p>}
      {attempt && !sending && <p className="web-attempt-hint" role="status">未收到上次发送的确认。重试会使用原消息。</p>}
      <div className="web-composer-box">
        <textarea aria-label={`发消息给 ${agent.name}`} rows={2} maxLength={4000} placeholder={`发消息给 ${agent.name}`} data-testid="web-agent-input" value={draft}
          onChange={event => updateDraft(event.target.value)} onKeyDown={submitComposerOnEnter} />
        <button type="submit" className="web-send" aria-label={attempt && !sending ? "重试发送" : "发送"} disabled={sending || (!attempt && (!draft.trim() || waitForReply))} data-testid="web-agent-send">
          {attempt && !sending ? "重试发送" : <ArrowUp size={21} aria-hidden="true" />}
        </button>
      </div>
    </form>
  </section>;
}
