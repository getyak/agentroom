import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { AppWindow, Laptop, Terminal } from "lucide-react";
import { ShareField } from "./FriendShare";
import { RichText } from "./Markdown";

import { RequestError } from "./api";
import { webSessionChanged } from "./web-agent-api";
import { pairedRunnerAction, pairedRunnerSummary, readPairedRunnerCatalog, type PairedRunner } from "./paired-runner-api";

type Turn = {
  id: string;
  outgoingClientId?: string;
  text: string;
  reply: string | null;
  status: "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
  reason: string | null;
};
type Chat = { runner: PairedRunner; turns: Turn[]; nextBefore: string | null; historyLoaded?: boolean };
type Pair = { code: string; expiresAt: string };
type PendingSend = { clientId: string; text: string; jobId?: string; detached?: true };
type Draft = { text: string; pending: PendingSend | null };

const failureReason: Record<string, string> = {
  execution_timeout: "本机 Agent 等待超时。", runner_stopped: "运行器停止，本次回复未完成。",
  queue_timeout: "运行器未在时限内领取消息。", lease_expired: "与运行器失去联系，本次回复未完成。",
  stop_unconfirmed: "无法确认本机进程已经停止。", runner_revoked: "配对已撤销。",
};
const turnStatus = { queued: "正在等待本机领取。", running: "本机 Agent 正在回复。", cancelling: "正在等待本机确认停止。", cancelled: "已取消。" };
const archivePath = "/downloads/agentroom-runner.tar.gz";
const platforms = [
  { id: "darwin", label: "macOS", detail: "", Icon: Laptop },
  { id: "wsl2", label: "Windows", detail: "需要 WSL 2", Icon: AppWindow },
  { id: "linux", label: "Linux", detail: "", Icon: Terminal },
] as const;
const message = (error: unknown) => error instanceof RequestError ? error.message : "暂时无法连接本机运行器。";
const shellArgument = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
const readChat = (actorCode: string | undefined, runnerId: string, signal?: AbortSignal, before?: string) =>
  pairedRunnerAction<Chat>(actorCode, "chat", { runnerId, limit: 30, ...(before ? { before } : {}) }, signal);
const draftKey = (account: string, runnerId: string) => `agentroom.runner-draft.${account}.${runnerId}`;
const defaultDraft: Draft = { text: "", pending: null };

function storedDraft(account: string | undefined, runnerId: string): Draft {
  if (!account) return defaultDraft;
  try {
    const value = JSON.parse(sessionStorage.getItem(draftKey(account, runnerId)) || "null");
    if (typeof value?.text !== "string" || value.text.length > 4000) return defaultDraft;
    const pending = value.pending;
    if (!pending || typeof pending.clientId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(pending.clientId) ||
        typeof pending.text !== "string" || !pending.text.trim() || pending.text.length > 4000) {
      return { text: value.text, pending: null };
    }
    return { text: pending.detached !== true && value.text.trim() === pending.text ? "" : value.text,
      pending: { clientId: pending.clientId, text: pending.text, jobId: typeof pending.jobId === "string" ? pending.jobId : undefined, detached: true } };

  } catch { return defaultDraft; }
}

function latestChat(previous: Chat | undefined, next: Chat | undefined) {
  if (!previous?.historyLoaded || previous.runner.id !== next?.runner.id) return next;
  const turns = new Map(previous.turns.map(turn => [turn.id, turn]));
  for (const turn of next.turns) turns.set(turn.id, turn);
  return { ...next, turns: [...turns.values()], nextBefore: previous.nextBefore, historyLoaded: true };
}

type PairedRunnerPanelProps = {
  initiallyExpanded?: boolean;
  initiallySetupOpen?: boolean;
  accountScope?: string;
  conversationId?: string;
  onOpenConversation?: (runnerId: string) => void;
  onSessionChanged?: () => void;
};

export function PairedRunnerPanel(props: PairedRunnerPanelProps) {
  return <RunnerPanel key={JSON.stringify([props.accountScope, props.conversationId])} {...props} />;
}

function RunnerPanel({ initiallyExpanded = false, initiallySetupOpen = false, accountScope, conversationId, onOpenConversation, onSessionChanged }: PairedRunnerPanelProps) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const unfolded = Boolean(conversationId) || expanded;
  const [runners, setRunners] = useState<PairedRunner[]>([]);
  const [selected, setSelected] = useState(conversationId || "");
  const [chat, setChat] = useState<Chat>();
  const [setupOpen, setSetupOpen] = useState(initiallySetupOpen);
  const setupId = useId();
  const [platform, setPlatform] = useState<PairedRunner["platform"] | "">("");
  const [pair, setPair] = useState<Pair>();
  const [harness, setHarness] = useState<PairedRunner["harness"]>("codex");
  const [initialDraft] = useState(() => conversationId ? storedDraft(accountScope, conversationId) : defaultDraft);
  const [draft, setDraft] = useState(initialDraft.text);
  const [pendingSend, setPendingSend] = useState(initialDraft.pending);
  const [sessionInvalid, setSessionInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [notice, setNotice] = useState("");
  const awaiting = useRef<PendingSend | null>(initialDraft.pending);
  const drafts = useRef(new Map<string, Draft>());
  const applying = useRef(false);
  const latest = useRef(0);
  const messages = useRef<HTMLDivElement>(null);
  const loadingScroll = useRef<{ height: number; top: number } | null>(null);
  const headId = chat?.turns[0]?.id;
  const tailId = chat?.turns.at(-1)?.id;
  const tailStatus = chat?.turns.at(-1)?.status;
  const committed = pendingSend && chat?.turns.some(turn =>
    turn.id === pendingSend.jobId || turn.outgoingClientId === pendingSend.clientId);
  const outgoing = committed ? null : pendingSend;

  useLayoutEffect(() => {
    if (messages.current && loadingScroll.current) {
      const { height, top } = loadingScroll.current;
      messages.current.scrollTop = top + messages.current.scrollHeight - height;
      loadingScroll.current = null;
      return;
    }
    if (messages.current) messages.current.scrollTop = messages.current.scrollHeight;
  }, [headId, tailId, tailStatus, outgoing?.clientId]);

  const sessionFailed = useCallback((error: unknown) => {
    if (!webSessionChanged(error)) return;
    latest.current++;
    setSessionInvalid(true);
    setChat(undefined);
    setRunners([]);
    setPair(undefined);
    onSessionChanged?.();
  }, [onSessionChanged]);

  useEffect(() => {
    if (!unfolded || sessionInvalid) return;
    const controller = new AbortController();
    let timeout: number;
    const poll = async () => {
      const request = ++latest.current;
      try {
        if (document.visibilityState === "hidden") return;
        const [state, current] = await Promise.all([
          conversationId ? undefined : readPairedRunnerCatalog(accountScope, controller.signal),
          selected ? readChat(accountScope, selected, controller.signal) : undefined,
        ]);
        if (controller.signal.aborted || request !== latest.current) return;
        if (state) setRunners(state);
        setChat(previous => latestChat(previous, current));
        setConnectionError("");
      } catch (error) {
        if (!controller.signal.aborted && request === latest.current) {
          setConnectionError(message(error));
          sessionFailed(error);
        }
      } finally {
        if (!controller.signal.aborted) timeout = window.setTimeout(() => void poll(), 4000);
      }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timeout); };
  }, [accountScope, conversationId, selected, sessionFailed, sessionInvalid, unfolded]);

  async function apply(task: () => Promise<void>) {
    if (applying.current || sessionInvalid) return;
    applying.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try { await task(); }
    catch (error) { setError(message(error)); sessionFailed(error); }
    finally { applying.current = false; setBusy(false); }
  }

  function saveDraft(runnerId: string, text: string, pending: PendingSend | null, requireSaved = false) {
    const value = { text, pending };
    if (accountScope) {
      try {
        const key = draftKey(accountScope, runnerId);
        if (text || pending) sessionStorage.setItem(key, JSON.stringify(value));
        else sessionStorage.removeItem(key);
      } catch {
        if (requireSaved) return false;
      }
    }
    if (text || pending) drafts.current.set(runnerId, value);
    else drafts.current.delete(runnerId);
    return true;
  }

  function selectPending(pending: PendingSend | null) {
    awaiting.current = pending;
    setPendingSend(pending);
  }

  useEffect(() => {
    if (!busy && committed && chat && awaiting.current?.clientId === pendingSend?.clientId) {
      saveDraft(chat.runner.id, draft, null);
      selectPending(null);
    }
  });

  function open(runnerId: string) {
    if (onOpenConversation) {
      onOpenConversation(runnerId);
      return;
    }
    if (runnerId === selected) return;
    latest.current++;
    const saved = drafts.current.get(runnerId) || storedDraft(accountScope, runnerId);
    selectPending(saved.pending);
    loadingScroll.current = null;
    setSelected(runnerId);
    setChat(undefined);
    setDraft(saved.text);
    setConfirm(false);
    setError("");
  }

  async function refresh(runnerId: string) {
    const request = ++latest.current;
    const next = await readChat(accountScope, runnerId);
    if (request !== latest.current) return;
    setRunners(previous => previous.map(runner => runner.id === next.runner.id ? next.runner : runner));
    setChat(previous => latestChat(previous, next));
  }

  function loadOlder() {
    if (!chat?.nextBefore) return;
    const { runner, nextBefore } = chat;
    void apply(async () => {
      setChat(previous => previous && { ...previous, historyLoaded: true });
      const page = await readChat(accountScope, runner.id, undefined, nextBefore);
      const box = messages.current;
      if (box && page.turns.length) loadingScroll.current = { height: box.scrollHeight, top: box.scrollTop };
      setChat(previous => previous?.runner.id === runner.id ? {
        ...previous, turns: [...page.turns, ...previous.turns], nextBefore: page.nextBefore,
      } : previous);
    });
  }

  function send() {
    if (!chat || applying.current || sessionInvalid || committed || awaiting.current?.jobId) return;
    const runnerId = chat.runner.id;
    const input: PendingSend | null = awaiting.current ?? (draft.trim() ? {
      clientId: crypto.randomUUID(), text: draft.trim(), detached: true,
    } : null);
    if (!input) return;
    if (!awaiting.current) {
      if (!saveDraft(runnerId, "", input, true)) {
        setError("无法在此设备保存待发消息，草稿已保留。");
        return;
      }
      selectPending(input);
      setDraft("");
    }
    void apply(async () => {
      const { jobId } = await pairedRunnerAction<{ jobId: string }>(accountScope, "send",
        { runnerId, clientId: input.clientId, text: input.text });
      const saved = accountScope ? storedDraft(accountScope, runnerId) : drafts.current.get(runnerId);
      if (awaiting.current?.clientId === input.clientId && saved?.pending?.clientId === input.clientId) {
        const confirmed = { ...input, jobId };
        saveDraft(runnerId, saved.text, confirmed);
        selectPending(confirmed);
      }
      await refresh(runnerId);
    });
  }

  const waiting = chat?.turns.some(turn => ["queued", "running", "cancelling"].includes(turn.status));
  const downloads = <>
    <a className="friends-text" href={archivePath} download data-testid="runner-download">下载运行器</a>
    <a className="friends-text" href="/downloads/agentroom-runner.sha256" download>SHA-256</a>
  </>;
  const management = !sessionInvalid && !conversationId && <>
      <div className="friends-actions">
        <button className={`friends-button${setupOpen ? "" : " primary"}`} type="button" disabled={busy}
          data-testid="runner-setup-open" aria-expanded={setupOpen} aria-controls={setupOpen ? setupId : undefined} onClick={() => {
            setSetupOpen(!setupOpen);
            setPair(undefined);
            setNotice("");
            setError("");
          }}>
          <Laptop size={15} aria-hidden="true" /> {setupOpen ? "收起接入步骤" : "接入主机"}
        </button>
        {!setupOpen && downloads}
      </div>
      {setupOpen && <div className="runner-setup" id={setupId} data-testid="runner-setup">
        <fieldset className="runner-platforms" disabled={busy} data-testid="runner-platform">
          <legend>选择运行 Agent 的主机系统</legend>
          <div className="runner-platform-options">
            {platforms.map(({ id, label, detail, Icon }) => <label className="runner-platform-option" key={id}>
              <Icon size={19} aria-hidden="true" />
              <span><strong>{label}</strong>{detail && <small>{detail}</small>}</span>
              <input type="radio" name={setupId} value={id} checked={platform === id} data-testid={`runner-platform-${id}`}
                onChange={() => {
                  setPlatform(id);
                  setPair(undefined);
                  setNotice("");
                  setError("");
                }} />
            </label>)}
          </div>
        </fieldset>
        {platform && <>
          <section className="runner-setup-step">
            <h3>准备运行环境</h3>
            {platform === "wsl2" && <div className="runner-wsl-help" data-testid="runner-wsl-help">
              <p>在 PowerShell 运行 <code>wsl --list --verbose</code>，确认发行版为版本 2。用 <code>wsl --distribution &lt;发行版名称&gt;</code> 进入该发行版，再运行 <code>cd ~</code>。</p>
              <p>请在同一个 WSL 2 发行版内安装 Node.js、配置助手并执行下面的命令。</p>
              <a className="friends-text" href="https://learn.microsoft.com/windows/wsl/install" target="_blank" rel="noreferrer">安装 WSL 2</a>
            </div>}
            <label className="friends-field">主机上已配置的助手
              <select value={harness} disabled={busy} data-testid="runner-harness" onChange={event => {
                setHarness(event.target.value as PairedRunner["harness"]);
                setPair(undefined);
                setNotice("");
                setError("");
              }}>
                <option value="codex">Codex</option>
                <option value="pi">Pi</option>
              </select>
            </label>
            <ShareField label={platform === "wsl2" ? "在 WSL 终端下载并解压" : "在主机终端下载并解压"}
              value={`curl -fSLo agentroom-runner.tar.gz ${shellArgument(location.origin + archivePath)} && tar -xzf agentroom-runner.tar.gz && cd agentroom-runner`}
              testId="runner-install-command" onCopied={setNotice} />
            <div className="friends-actions">{downloads}</div>
            <p className="friends-muted">需要 Node.js 22.13+。在解压目录运行 <code>node runner.mjs doctor --harness {harness}</code> 检查配置。</p>
          </section>
          <section className="runner-setup-step">
            <h3>配对并启动</h3>
            {!pair && <p className="friends-muted">配置检查通过后，生成五分钟内有效的配对码。</p>}
            <button className={`friends-button${pair ? "" : " primary"}`} type="button" disabled={busy} data-testid="runner-pair-start"
              onClick={() => void apply(async () => setPair(await pairedRunnerAction<Pair>(accountScope, "start-pair", { platform, harness })))}>
              {pair ? "重新生成配对码" : "生成配对码"}
            </button>
            {pair && <>
              <ShareField label="在解压目录运行配对命令" value={`node runner.mjs pair --origin ${shellArgument(location.origin)} --harness ${harness}`}
                testId="runner-pair-command" onCopied={setNotice} />
              <ShareField label="一次性配对码" value={pair.code} testId="runner-pair-code" onCopied={setNotice} />
              <p className="friends-muted">将配对码粘贴到终端提示中。配对后运行 <code>node runner.mjs run</code>，等主机显示「在线 · 就绪」。</p>
              <small>配对码有效至 <time dateTime={pair.expiresAt}>{new Date(pair.expiresAt).toLocaleTimeString()}</time>。</small>
            </>}
          </section>
          {notice && <small role="status">{notice}</small>}
        </>}
      </div>}
      {runners.map(runner => <div className="friends-row" key={runner.id}>
        <button className="friends-person" type="button" disabled={busy} aria-pressed={selected === runner.id}
          data-testid={`runner-open-${runner.id}`} onClick={() => open(runner.id)}>
          <strong>{runner.name}</strong><small>{pairedRunnerSummary(runner)}</small>
        </button>
      </div>)}
  </>;
  const content = unfolded && <div className="friends-chat">
    {(error || connectionError) && <div className="friends-error" role="alert" data-testid="runner-error">{error || connectionError}</div>}
    {management}
    {!sessionInvalid && <>
      {selected && !chat && !connectionError && <small role="status">正在读取本机对话…</small>}
      {chat && <section className="friends-chat" data-testid="runner-chat">
        <div className="friends-row">
          <span><strong>{chat.runner.name}</strong><small>{pairedRunnerSummary(chat.runner)}</small>
            {chat.runner.lastSeenAt && <small>上次连接 <time dateTime={chat.runner.lastSeenAt}>{new Date(chat.runner.lastSeenAt).toLocaleString()}</time></small>}
          </span>
          {!chat.runner.revoked && !confirm && <button type="button" className="friends-text" disabled={busy} data-testid="runner-ask-revoke" onClick={() => setConfirm(true)}>撤销配对</button>}
          {confirm && <div className="friends-actions">
            <button type="button" className="friends-button" disabled={busy} data-testid="runner-revoke"
              onClick={() => void apply(async () => {
                await pairedRunnerAction(accountScope, "revoke", { runnerId: chat.runner.id });
                selectPending(null);
                setDraft("");
                saveDraft(chat.runner.id, "", null);
                setConfirm(false);
                await refresh(chat.runner.id);
              })}>确认撤销</button>
            <button type="button" className="friends-text" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
          </div>}
        </div>
        {chat.nextBefore && <button type="button" className="friends-text" disabled={busy} data-testid="runner-load-older" onClick={loadOlder}>加载更早的消息</button>}
        <div className="friends-messages" aria-live="polite" data-testid="runner-messages" ref={messages}>
          {chat.turns.map(turn => <div key={turn.id} className="friends-chat">
            <div className="friends-message mine"><span>{turn.text}</span></div>
            {turn.reply && <div className="friends-message" data-testid={`runner-reply-${turn.id}`}><RichText text={turn.reply} /></div>}
            {turn.status === "failed" && <small>{failureReason[turn.reason || ""] || "本次运行未完成。"}</small>}
            {turn.status !== "failed" && turn.status !== "completed" && <small>{turnStatus[turn.status]}</small>}
            {!chat.runner.revoked && (turn.status === "queued" || turn.status === "running") && <button type="button" className="friends-text"
              disabled={busy} data-testid={`runner-cancel-${turn.id}`} onClick={() => void apply(async () => {
                await pairedRunnerAction(accountScope, "cancel", { runnerId: chat.runner.id, jobId: turn.id });
                await refresh(chat.runner.id);
              })}>取消运行</button>}
          </div>)}
          {outgoing && !chat.runner.revoked && <div className="friends-message mine" data-testid="runner-pending-message">
            <span>{outgoing.text}</span>
            <small role="status">{busy ? "发送中…" : outgoing.jobId ? "已发送，正在同步…" : "发送尚未确认"}</small>
            {!busy && !outgoing.jobId && <button className="friends-text" type="button" onClick={() => {
              saveDraft(chat.runner.id, draft, null);
              selectPending(null);
            }}>移除待发送消息</button>}
          </div>}
        </div>
        {!chat.runner.revoked && <form className="friends-chat" onSubmit={event => { event.preventDefault(); send(); }}>
          <label className="friends-field">发给 {chat.runner.name}
            <textarea rows={2} maxLength={4000} data-testid="runner-message" value={draft}
              onChange={event => { setDraft(event.target.value); saveDraft(chat.runner.id, event.target.value, awaiting.current); }} />
          </label>
          <div className="friends-actions">
            <button type="submit" className="friends-button primary" data-testid="runner-send"
              disabled={busy || Boolean(pendingSend?.jobId) || Boolean(committed) || (!pendingSend && (waiting || !chat.runner.ready || !draft.trim()))}>
              {pendingSend && !pendingSend.jobId ? "重试发送" : "发送"}
            </button>
          </div>
        </form>}
      </section>}
    </>}
  </div>;
  if (conversationId) return <div data-testid="runner-panel">{content}</div>;
  return <details open={expanded} className="friends-card" data-testid="runner-panel" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary><Laptop size={16} aria-hidden="true" /> 本机 Agent</summary>
    {content}
  </details>;
}
