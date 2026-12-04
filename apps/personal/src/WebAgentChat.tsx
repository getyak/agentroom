import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { ArrowDown, ArrowLeft, Bot, Download, Paperclip, Search, Square, Trash2, X } from "lucide-react";
import { key, RequestError } from "./api";
import { ChatComposer } from "./ChatComposer";
import { ChatSendButton } from "./ChatMessage";
import { ComposerEmojiButton, submitComposerOnEnter } from "./ComposerEmojiButton";
import { RichText } from "./Markdown";
import { webAgentAction, webSessionChanged, type WebAgent } from "./web-agent-api";

type Attachment = { name: string; text: string };
type AttachedFile = { name: string; bytes: number };
type TurnStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";
type Turn = {
  id: string; text: string; outgoingClientId?: string; reply?: string | null; partial?: string | null; status: TurnStatus; createdAt: string;
  error?: string; needsReview?: boolean; canRecheck?: boolean; files?: AttachedFile[]; readVersion?: number;
};
type History = { turns: Turn[]; hasMore: boolean; epoch?: number };
type SearchPage = { turns: Turn[]; nextBefore: string | null; epoch: number };
type ReadReceipt = { id: string; version: number };
type ExportHistory = { turns: (Omit<Turn, "files"> & {files?: Attachment[]})[]; hasMore: boolean; epoch?: number };
type SendAttempt = { clientId: string; text: string; files?: Attachment[] };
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
  try {
    if (value) sessionStorage.setItem(name, value);
    else sessionStorage.removeItem(name);
    return true;
  } catch { return false; }
}

function readAttempt(name: string): SendAttempt | null {
  try {
    const value = JSON.parse(readStored(name) ?? "null") as Partial<SendAttempt> | null;
    const files = Array.isArray(value?.files) && value.files.every(file => typeof file?.name === "string" && typeof file.text === "string")
      ? value.files : undefined;
    return typeof value?.clientId === "string" && typeof value.text === "string" ? { clientId: value.clientId, text: value.text, files } : null;
  } catch { return null; }
}

function mergeTurns(first: Turn[], second: Turn[]) {
  return [...new Map([...first, ...second].map(turn => [turn.id, turn])).values()];
}

const textFile = /\.(?:txt|md|csv|tsv|json|log|yaml|yml)$/i;
const attachmentLimit = 8192;

function downloadText(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const timeLabel = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

export function WebAgentChat({ agent, actorCode, onClose, onSessionChanged, onRead, onConversationReady }: {
  agent: WebAgent; actorCode: string; onClose: () => void; onSessionChanged: () => void; onRead: () => void;
  onConversationReady?: (key: string) => void;
}) {
  const draftKey = `agentroom.web.draft.${JSON.stringify([actorCode, agent.id])}`;
  const attemptKey = `${draftKey}.attempt`;
  const [draft, setDraft] = useState(() => readStored(draftKey) ?? "");
  const [attempt, setAttempt] = useState(() => readAttempt(attemptKey));
  const [files, setFiles] = useState<Attachment[]>([]);
  const [readingFiles, setReadingFiles] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [historyAction, setHistoryAction] = useState<"export" | "clear">();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [readingOlder, setReadingOlder] = useState(false);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState(false);
  const [searchPage, setSearchPage] = useState<(SearchPage & { query: string })>();
  const [searchError, setSearchError] = useState<{ query: string; message: string }>();
  const [searchVersion, setSearchVersion] = useState(0);
  const [searchingOlder, setSearchingOlder] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [historyError, setHistoryError] = useState("");
  const [actionError, setActionError] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmedJob, setConfirmedJob] = useState<string>();
  const [jobAction, setJobAction] = useState<{ id: string; action: JobAction }>();
  const [atBottom, setAtBottom] = useState(true);
  const list = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const attach = useRef(true);
  const firstPage = useRef(true);
  const historyEpoch = useRef(0);
  const historyActionInFlight = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const olderRequest = useRef<AbortController>(null);
  const olderAnchor = useRef<{ element: HTMLElement; top: number }>(null);
  const requestInFlight = useRef(false);
  const jobActionInFlight = useRef(false);
  const searchOlder = useRef<AbortController>(null);
  const reading = useRef(new Set<string>());
  const readReceipts = useRef(new Set<string>());
  const term = query.trim();
  const matched = attempt && turns.some(turn => turn.outgoingClientId === attempt.clientId || turn.id === confirmedJob);
  const preview = matched ? null : attempt;

  useEffect(() => {
    if (matched && !sending) {
      writeStored(attemptKey, "");
      setAttempt(null);
      setConfirmedJob(undefined);
    }
  }, [attemptKey, matched, sending]);

  const resetSearch = () => {
    searchOlder.current?.abort();
    setSearchPage(undefined);
    setSearchVersion(current => current + 1);
  };

  const updateDraft = (value: string) => {
    writeStored(draftKey, value);
    setDraft(value);
  };

  const updateAttempt = (value: SendAttempt | null) => {
    if (!writeStored(attemptKey, value ? JSON.stringify(value) : "") && value) return false;
    setAttempt(value);
    return true;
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
    const poll = async (initial = false) => {
      if (inFlight || (!initial && document.visibilityState === "hidden")) return;
      window.clearTimeout(timer);
      inFlight = true;
      try {
        const page = await webAgentAction<History>(actorCode, "chat", { agentId: agent.id }, controller.signal);
        if (controller.signal.aborted) return;
        const epoch = page.epoch ?? 0;
        if (epoch < historyEpoch.current) return;
        const cleared = epoch !== historyEpoch.current;
        historyEpoch.current = epoch;
        if (cleared) {
          olderRequest.current?.abort();
          setReadingOlder(false);
          readReceipts.current.clear();
          resetSearch();
        }
        setTurns(current => cleared ? page.turns : mergeTurns(current, page.turns));
        if (firstPage.current || cleared) { setHasMore(page.hasMore); firstPage.current = false; }
        setLoaded(true);
        onConversationReady?.(`agent/${agent.id}`);
        setHistoryError("");
        interval = page.turns.some(active) ? 1800 : 12000;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (webSessionChanged(error) || error instanceof RequestError && [403, 404].includes(error.status)) {
          setTurns([]);
          setSearchPage(undefined);
          searchOlder.current?.abort();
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
    void poll(true);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [actorCode, agent.id, onConversationReady, onSessionChanged, refresh]);

  useEffect(() => () => olderRequest.current?.abort(), []);

  useEffect(() => {
    if (!term) return;
    const controller = new AbortController();
    setSearchPage(undefined);
    setSearchError(undefined);
    setSearchingOlder(false);
    const timer = window.setTimeout(() => {
      void webAgentAction<SearchPage>(actorCode, "search", { agentId: agent.id, query: term }, controller.signal).then(page => {
        if (!controller.signal.aborted && page.epoch >= historyEpoch.current) setSearchPage({ ...page, query: term });
      }).catch(error => {
        if (controller.signal.aborted) return;
        if (webSessionChanged(error)) onSessionChanged();
        setSearchError({ query: term, message: requestError(error) });
      });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      searchOlder.current?.abort();
    };
  }, [actorCode, agent.id, onSessionChanged, term, searchVersion]);

  useEffect(() => {
    const node = list.current;
    if (term || clearConfirm || !node || !turns.some(turn => turn.readVersion !== undefined)) return;
    let frame = 0;
    let disposed = false;
    const check = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (disposed || document.hidden || !document.hasFocus() || document.querySelector("dialog[open]") || !node.clientHeight || !node.getClientRects().length) return;
        const viewport = node.getBoundingClientRect();
        const epoch = historyEpoch.current;
        const receipts: ReadReceipt[] = [];
        const marked: string[] = [];
        for (const element of node.querySelectorAll<HTMLElement>("[data-read-id][data-read-version]")) {
          const { readId: id, readVersion } = element.dataset;
          const bounds = element.getBoundingClientRect();
          const version = Number(readVersion);
          const receipt = `${epoch}:${id}:${version}`;
          if (!id || reading.current.has(receipt) || readReceipts.current.has(receipt) ||
              bounds.bottom <= Math.max(viewport.top, 0) || bounds.top >= Math.min(viewport.bottom, window.innerHeight)) continue;
          receipts.push({ id, version });
          marked.push(receipt);
          if (receipts.length === 35) break;
        }
        if (!receipts.length) return;
        for (const receipt of marked) reading.current.add(receipt);
        void webAgentAction<{ epoch: number; unreadCount: number }>(actorCode, "read", { agentId: agent.id, epoch, receipts }).then(result => {
          if (result.epoch === epoch && result.epoch === historyEpoch.current) {
            for (const receipt of marked) readReceipts.current.add(receipt);
            onRead();
            if (!disposed) check();
          } else if (!disposed) setRefresh(current => current + 1);
        }).catch(error => {
          if (!disposed && webSessionChanged(error)) onSessionChanged();
        }).finally(() => { for (const receipt of marked) reading.current.delete(receipt); });
      });
    };
    check();
    node.addEventListener("scroll", check, { passive: true });
    window.addEventListener("focus", check);
    window.addEventListener("resize", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      node.removeEventListener("scroll", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("resize", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [actorCode, agent.id, clearConfirm, onRead, onSessionChanged, term, turns]);

  useLayoutEffect(() => {
    if (!list.current || term) return;
    if (olderAnchor.current) {
      const { element, top } = olderAnchor.current;
      list.current.scrollTop += element.getBoundingClientRect().top - top;
      olderAnchor.current = null;
    } else if (attach.current) scrollToEnd();
  }, [turns, term, loaded, preview?.clientId]);

  async function loadOlder() {
    const oldest = turns[0];
    if (!oldest || olderRequest.current) return;
    const controller = new AbortController();
    olderRequest.current = controller;
    setReadingOlder(true);
    setActionError("");
    try {
      const page = await webAgentAction<History>(actorCode, "chat", { agentId: agent.id, before: oldest.id }, controller.signal);
      if (controller.signal.aborted || (page.epoch ?? 0) !== historyEpoch.current) return;
      const element = list.current?.hidden ? null : content.current?.querySelector<HTMLElement>(".web-turn");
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

  async function loadOlderResults() {
    if (!searchPage?.nextBefore || searchPage.query !== term || searchOlder.current) return;
    const controller = new AbortController();
    searchOlder.current = controller;
    setSearchingOlder(true);
    setSearchError(undefined);
    try {
      const older = await webAgentAction<SearchPage>(actorCode, "search", {
        agentId: agent.id, query: term, before: searchPage.nextBefore, epoch: searchPage.epoch,
      }, controller.signal);
      if (controller.signal.aborted || older.epoch < historyEpoch.current) return;
      setSearchPage(current => current === searchPage ? { ...older, turns: mergeTurns(older.turns, current.turns), query: term } : current);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (webSessionChanged(error)) onSessionChanged();
      if (error instanceof RequestError && error.status === 409) { resetSearch(); setRefresh(current => current + 1); }
      else setSearchError({ query: term, message: requestError(error) });
    } finally {
      if (searchOlder.current === controller) searchOlder.current = null;
      if (!controller.signal.aborted) setSearchingOlder(false);
    }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (requestInFlight.current || confirmedJob || matched || readingFiles || historyAction || (!attempt && (!text || waitForReply))) return;
    const input = attempt ?? { clientId: key(), text, ...(files.length && { files }) };
    if (!attempt && !updateAttempt(input)) {
      setActionError("无法在此设备保存待发消息，草稿已保留。");
      return;
    }
    if (!attempt) {
      updateDraft("");
      setFiles([]);
    }
    requestInFlight.current = true;
    setSending(true);
    setActionError("");
    setQuery("");
    attach.current = true;
    try {
      const result = await webAgentAction<{ jobId: string; cleared?: boolean }>(actorCode, "send", { agentId: agent.id, ...input });
      if (result.cleared) updateAttempt(null);
      else setConfirmedJob(result.jobId);
      setRefresh(current => current + 1);
    } catch (error) {
      if (webSessionChanged(error)) {
        updateAttempt(null);
        onSessionChanged();
      }
      if (error instanceof RequestError && error.status === 409) setRefresh(current => current + 1);
      setActionError(requestError(error));
    } finally {
      requestInFlight.current = false;
      setSending(false);
    }
  }

  async function attachFiles(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (!selected.length) return;
    setActionError("");
    const existing = files.reduce((sum, file) => sum + new TextEncoder().encode(file.text).byteLength, 0);
    if (files.length + selected.length > 3 || selected.some(file => !textFile.test(file.name) || file.name.length > 100 ||
        file.size === 0 || file.size > attachmentLimit) || existing + selected.reduce((sum, file) => sum + file.size, 0) > 16384) {
      setActionError("可添加最多 3 个文本文件，每个不超过 8 KB，合计不超过 16 KB。");
      return;
    }
    setReadingFiles(true);
    try {
      const loaded = await Promise.all(selected.map(async file => ({ name: file.name, text: await file.text() })));
      setFiles(current => [...current, ...loaded]);
    } catch {
      setActionError("无法读取选中的文件。");
    } finally { setReadingFiles(false); }
  }

  async function manageHistory(action: "export" | "clear") {
    if (historyActionInFlight.current) return;
    historyActionInFlight.current = true;
    setHistoryAction(action);
    setActionError("");
    try {
      if (action === "clear") {
        const { epoch } = await webAgentAction<{epoch: number}>(actorCode, "clear-history", { agentId: agent.id });
        historyEpoch.current = epoch;
        olderRequest.current?.abort();
        readReceipts.current.clear();
        resetSearch();
        onRead();
        setTurns([]);
        setHasMore(false);
        setReadingOlder(false);
        setClearConfirm(false);
        setRefresh(current => current + 1);
        return;
      }
      const pages: ExportHistory["turns"][] = [];
      let before: string | undefined;
      let epoch: number | undefined;
      for (;;) {
        const page: ExportHistory = await webAgentAction<ExportHistory>(actorCode, "export", { agentId: agent.id, ...(before && { before }) });
        epoch ??= page.epoch ?? 0;
        if (epoch !== (page.epoch ?? 0)) throw new Error("history changed");
        pages.push(page.turns);
        const first = page.turns[0];
        if (!page.hasMore || !first) break;
        before = first.id;
      }
      downloadText(`agentroom-${agent.id}.json`, JSON.stringify({ agent: agent.name, turns: pages.reverse().flat() }, null, 2), "application/json");
    } catch (error) {
      if (webSessionChanged(error)) onSessionChanged();
      setActionError(error instanceof RequestError ? error.message : "暂时无法操作会话记录，请刷新后重试。");
    } finally {
      historyActionInFlight.current = false;
      setHistoryAction(undefined);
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

  const searchResults = searchPage?.query === term && searchPage.epoch >= historyEpoch.current ? searchPage : undefined;
  const searchFailure = searchError?.query === term ? searchError.message : "";
  const needsReview = turns.some(turn => turn.needsReview);
  const waitForReply = !loaded || Boolean(confirmedJob) || needsReview || turns.some(active);

  const renderTurn = (turn: Turn, interactive: boolean) => <div className="web-turn" key={turn.id} data-testid={interactive ? "web-agent-turn" : "web-agent-search-turn"}>
    <div className="web-message web-user-message" data-testid={interactive ? "web-agent-message" : undefined} data-author="user">
      <p>{turn.text}</p>{Boolean(turn.files?.length) && <ul className="web-file-list">{turn.files?.map((file, index) => <li key={`${file.name}-${index}`}><Paperclip size={14} aria-hidden="true" />{file.name}</li>)}</ul>}<time dateTime={turn.createdAt}>{timeLabel.format(new Date(turn.createdAt))}</time>
    </div>
    {(turn.reply || turn.partial) && <div className="web-message web-agent-reply" data-testid={interactive ? "web-agent-message" : undefined} data-author="agent">
      <div className="web-reply-meta"><span className="web-reply-name">{agent.name}</span>
        {interactive && turn.status === "completed" && turn.reply && <button type="button" className="web-icon-button" aria-label="下载回复为 Markdown"
          title="下载回复为 Markdown" data-testid="web-agent-download-reply"
          onClick={() => downloadText(`agentroom-${turn.id}.md`, turn.reply!, "text/markdown;charset=utf-8")}><Download size={15} aria-hidden="true" /></button>}
      </div>
      <div data-read-id={interactive && turn.status === "completed" && turn.readVersion !== undefined ? turn.id : undefined}
        data-read-version={interactive && turn.status === "completed" ? turn.readVersion : undefined}><RichText text={turn.reply || turn.partial || ""} /></div>
    </div>}
    {turn.status !== "completed" && <div className="web-turn-status" data-testid={interactive ? "web-agent-status" : undefined} data-status={turn.status}
      data-read-id={interactive && turn.readVersion !== undefined ? turn.id : undefined}
      data-read-version={interactive ? turn.readVersion : undefined}>
      <span>{turn.status === "unknown" && turn.error ? turn.error : statusLabel[turn.status]}{turn.status === "failed" && turn.error ? `。${turn.error}` : ""}</span>
      {interactive && active(turn) && <button type="button" className="web-button" disabled={Boolean(jobAction)} data-testid="web-agent-stop" onClick={() => void updateJob("cancel", turn.id)}>
        <Square size={13} aria-hidden="true" />{jobAction?.id === turn.id && jobAction.action === "cancel" ? "正在停止…" : turn.status === "running" ? "停止" : "取消排队"}
      </button>}
      {interactive && turn.needsReview && <>
        {turn.canRecheck && <button type="button" className="web-button" disabled={Boolean(jobAction)} data-testid="web-agent-recheck" onClick={() => void updateJob("recheck", turn.id)}>
          {jobAction?.id === turn.id && jobAction.action === "recheck" ? "正在核查…" : "核查结果"}
        </button>}
        <button type="button" className="web-button" disabled={Boolean(jobAction)} data-testid="web-agent-acknowledge" onClick={() => void updateJob("acknowledge", turn.id)}>
          我已在远程服务核对
        </button>
      </>}
    </div>}
  </div>;

  return <section className="web-chat" data-testid="web-agent-chat" aria-label={`与 ${agent.name} 的会话`}>
    <header className="web-chat-header">
      <button type="button" className="web-icon-button web-chat-back" aria-label="返回会话列表" data-testid="web-chat-back" onClick={onClose}><ArrowLeft size={20} aria-hidden="true" /></button>
      <span className="web-identity"><Bot size={21} aria-hidden="true" /></span>
      <div className="web-chat-heading"><h2>{agent.name}</h2><span>远程 Agent</span></div>
      <button type="button" className="web-icon-button" aria-label="导出聊天记录" data-testid="web-agent-export" disabled={Boolean(historyAction) || !turns.length} onClick={() => void manageHistory("export")}><Download size={19} aria-hidden="true" /></button>
      <button type="button" className="web-icon-button" aria-label="清空聊天记录" data-testid="web-agent-clear" disabled={Boolean(historyAction) || !turns.length || waitForReply || Boolean(attempt)} onClick={() => setClearConfirm(true)}><Trash2 size={18} aria-hidden="true" /></button>
      <button type="button" className="web-icon-button web-chat-search-toggle" aria-label="搜索消息" aria-expanded={search} data-testid="web-agent-search-toggle" onClick={() => { setSearch(!search); if (search) setQuery(""); }}><Search size={19} aria-hidden="true" /></button>
    </header>
    {clearConfirm && <div className="web-inline-status" role="group" aria-label="确认清空会话">
      <span>清空本服务保存的消息与文件。此操作无法撤销。</span>
      <button type="button" className="web-button" data-testid="web-agent-clear-confirm" disabled={Boolean(historyAction)} onClick={() => void manageHistory("clear")}>确认清空</button>
      <button type="button" className="web-button" disabled={Boolean(historyAction)} onClick={() => setClearConfirm(false)}>返回</button>
    </div>}
    {search && <label className="web-search web-message-search">
      <Search size={17} aria-hidden="true" />
      <input type="search" value={query} aria-label="搜索聊天记录" placeholder="搜索聊天记录" data-testid="web-agent-search" maxLength={100}
        onChange={event => setQuery(event.target.value)} />
    </label>}
    {term && <section className="web-chat-scroll" aria-label="搜索结果" data-testid="web-agent-search-results">
      <div className="web-chat-content">
        {searchFailure && <div className="web-inline-status" role="alert">{searchFailure}
          <button type="button" className="web-button" onClick={resetSearch}>重试</button></div>}
        {!searchResults && !searchFailure && <p className="web-empty-line" role="status">正在搜索聊天记录…</p>}
        {searchResults && !searchResults.turns.length && <p className="web-empty-line">聊天记录中没有匹配结果。</p>}
        {searchResults && [...searchResults.turns].reverse().map(turn => renderTurn(turn, false))}
        {searchResults?.nextBefore && <button type="button" className="web-button web-older" data-testid="web-agent-search-more"
          disabled={searchingOlder} onClick={() => void loadOlderResults()}>{searchingOlder ? "正在加载…" : "加载更早的匹配结果"}</button>}
      </div>
    </section>}
    <div className="web-chat-scroll" ref={list} hidden={Boolean(term)} onScroll={event => {
      if (term) return;
      const node = event.currentTarget;
      attach.current = node.scrollHeight - node.scrollTop - node.clientHeight < 72;
      setAtBottom(attach.current);
    }}>
      <div className="web-chat-content" ref={content} role="log" aria-label="会话消息">
        {hasMore && <button type="button" className="web-button web-older" disabled={readingOlder} data-testid="web-agent-older" onClick={() => void loadOlder()}>{readingOlder ? "正在加载…" : "加载更早的消息"}</button>}
        {historyError && <div className="web-inline-status" role="alert">{historyError}<button type="button" className="web-button" onClick={() => setRefresh(current => current + 1)}>重试</button></div>}
        {!loaded && !historyError && <p className="web-empty-line" role="status">正在读取会话…</p>}
        {loaded && turns.length === 0 && !preview && <p className="web-empty-line">发条消息，开始这段会话。</p>}
        {turns.map(turn => renderTurn(turn, true))}
        {preview && <div className="web-message web-user-message" data-testid="web-agent-pending-message">
          <RichText text={preview.text} />
          {preview.files?.map(file => <div key={file.name}><Paperclip size={14} aria-hidden="true" />{file.name}</div>)}
          <small role="status">{sending ? "发送中…" : confirmedJob ? "已发送，正在同步…" : "发送尚未确认"}</small>
          {!sending && !confirmedJob && <button className="web-button" type="button" onClick={() => {
            updateAttempt(null); setActionError("");
          }}>移除待发送消息</button>}
        </div>}
      </div>
    </div>
    {!atBottom && !term && <button type="button" className="web-button web-jump" onClick={scrollToEnd}><ArrowDown size={15} aria-hidden="true" /> 回到最新消息</button>}
    <form className="web-composer" onSubmit={send}>
      {actionError && <p className="web-action-error" role="alert" data-testid="web-agent-error">{actionError}</p>}
      {needsReview && <p className="web-attempt-hint" role="status">核对上一轮结果后即可继续发送消息。</p>}
      {preview && !sending && !confirmedJob && <p className="web-attempt-hint" role="status">未收到上次发送的确认。重试会使用原消息。</p>}
      {Boolean(files.length) && <ul className="web-file-list">
        {files.map((file, index) => <li key={`${file.name}-${index}`}>
          <Paperclip size={14} aria-hidden="true" />{file.name}
          {!attempt && <button type="button" className="web-icon-button" aria-label={`移除 ${file.name}`} onClick={() => setFiles(current => current.filter((_, i) => i !== index))}><X size={14} aria-hidden="true" /></button>}
        </li>)}
      </ul>}
      <ChatComposer tools={<>
        <input ref={fileInput} type="file" accept=".txt,.md,.csv,.tsv,.json,.log,.yaml,.yml" multiple hidden
          data-testid="web-agent-file-input" onChange={event => void attachFiles(event)} />
        <button type="button" className="im-icon" aria-label="添加文本文件" title="选择要发给远程 Agent 的文本文件"
          data-testid="web-agent-attach" disabled={sending || readingFiles || Boolean(attempt)} onClick={() => fileInput.current?.click()}>
          <Paperclip size={18} aria-hidden="true" />
        </button>
        <ComposerEmojiButton input={composerInput} onChange={updateDraft} />
      </>} send={preview && !sending && !confirmedJob
        ? <button type="submit" className="im-send" disabled={readingFiles || Boolean(historyAction)} data-testid="web-agent-send">重试发送</button>
        : <ChatSendButton testId="web-agent-send" label="发送" disabled={sending || Boolean(attempt) || readingFiles || Boolean(historyAction) || !draft.trim() || waitForReply}
            sending={sending} />}>
        <textarea ref={composerInput} aria-label={`发消息给 ${agent.name}`} rows={1} maxLength={4000} placeholder={`发消息给 ${agent.name}`}
          data-testid="web-agent-input" value={draft} onChange={event => updateDraft(event.target.value)} onKeyDown={submitComposerOnEnter} />
      </ChatComposer>
    </form>
  </section>;
}
