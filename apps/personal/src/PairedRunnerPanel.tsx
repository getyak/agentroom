import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Laptop, Terminal } from "lucide-react";
import { ShareField } from "./FriendShare";
import { RichText } from "./Markdown";

type Runner = {
  id: string;
  name: string;
  platform: "darwin" | "linux" | "wsl2";
  harness: "codex" | "pi";
  ready: boolean;
  status: "waiting" | "ready" | "offline" | "stopped" | "configuration_changed" | "stop_unconfirmed" | "revoked";
  lastSeenAt: string | null;
  revoked: boolean;
};
type Turn = {
  id: string;
  text: string;
  reply: string | null;
  status: "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
  reason: string | null;
};
type Chat = { runner: Runner; turns: Turn[]; nextBefore: string | null; historyLoaded?: boolean };
type Pair = { code: string; expiresAt: string };
type PendingSend = { clientId: string; text: string };
type Draft = { text: string; pending: PendingSend | null };

class RunnerRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function runnerAction<T>(action: string, fields: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(8_000);
  const response = await fetch("/api/agent-runner", {
    method: "POST", credentials: "same-origin", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...fields }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) throw new RunnerRequestError(response.status, payload?.error?.message || "暂时无法连接本机运行器。");
  return payload as T;
}

const harnessName = { codex: "Codex", pi: "Pi" };
const platformName = { darwin: "Mac", linux: "Linux", wsl2: "Windows (WSL 2)" };
const runnerStatus = { waiting: "等待首次启动", ready: "在线 · 就绪", offline: "离线", stopped: "已停止",
  configuration_changed: "本机配置待检查", stop_unconfirmed: "本机进程停止未确认", revoked: "已撤销" };
const failureReason: Record<string, string> = {
  execution_timeout: "本机 Agent 等待超时。", runner_stopped: "运行器停止，本次回复未完成。",
  queue_timeout: "运行器未在时限内领取消息。", lease_expired: "与运行器失去联系，本次回复未完成。",
  stop_unconfirmed: "无法确认本机进程已经停止。", runner_revoked: "配对已撤销。",
};
const turnStatus = { queued: "正在等待本机领取。", running: "本机 Agent 正在回复。", cancelling: "正在等待本机确认停止。", cancelled: "已取消。" };
const archivePath = "/downloads/agentroom-runner.tar.gz";
const summary = (runner: Runner) => `${platformName[runner.platform]} · ${harnessName[runner.harness]} · ${runnerStatus[runner.status]}`;
const message = (error: unknown) => error instanceof RunnerRequestError ? error.message : "暂时无法连接本机运行器。";
const shellArgument = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
const readChat = (runnerId: string, signal?: AbortSignal, before?: string) =>
  runnerAction<Chat>("chat", { runnerId, limit: 30, ...(before ? { before } : {}) }, signal);
const draftKey = (account: string, runnerId: string) => `agentroom.runner-draft.${account}.${runnerId}`;
const defaultDraft: Draft = { text: "", pending: null };

function storedDraft(account: string | undefined, runnerId: string): Draft {
  if (!account) return defaultDraft;
  try {
    const value = JSON.parse(sessionStorage.getItem(draftKey(account, runnerId)) || "null");
    if (typeof value?.text !== "string" || value.text.length > 4000) return defaultDraft;
    const pending = value.pending;
    return { text: value.text, pending: pending && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(pending.clientId) &&
      pending.text === value.text.trim() && pending.text ? { clientId: pending.clientId, text: pending.text } : null };
  } catch { return defaultDraft; }
}

function latestChat(previous: Chat | undefined, next: Chat | undefined) {
  if (!previous?.historyLoaded || previous.runner.id !== next?.runner.id) return next;
  const turns = new Map(previous.turns.map(turn => [turn.id, turn]));
  for (const turn of next.turns) turns.set(turn.id, turn);
  return { ...next, turns: [...turns.values()], nextBefore: previous.nextBefore, historyLoaded: true };
}

export function PairedRunnerPanel({ initiallyExpanded = false, accountScope }: { initiallyExpanded?: boolean; accountScope?: string }) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [runners, setRunners] = useState<Runner[]>([]);
  const [selected, setSelected] = useState("");
  const [chat, setChat] = useState<Chat>();
  const [pair, setPair] = useState<Pair>();
  const [harness, setHarness] = useState<Runner["harness"]>("codex");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [notice, setNotice] = useState("");
  const awaiting = useRef<PendingSend | null>(null);
  const drafts = useRef(new Map<string, Draft>());
  const applying = useRef(false);
  const latest = useRef(0);
  const messages = useRef<HTMLDivElement>(null);
  const loadingScroll = useRef<{ height: number; top: number } | null>(null);
  const headId = chat?.turns[0]?.id;
  const tailId = chat?.turns.at(-1)?.id;
  const tailStatus = chat?.turns.at(-1)?.status;

  useLayoutEffect(() => {
    if (messages.current && loadingScroll.current) {
      const { height, top } = loadingScroll.current;
      messages.current.scrollTop = top + messages.current.scrollHeight - height;
      loadingScroll.current = null;
      return;
    }
    if (messages.current) messages.current.scrollTop = messages.current.scrollHeight;
  }, [headId, tailId, tailStatus]);

  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    let timeout: number;
    const poll = async () => {
      const request = ++latest.current;
      try {
        if (document.visibilityState === "hidden") return;
        const [state, current] = await Promise.all([
          runnerAction<{ runners: Runner[] }>("state", {}, controller.signal),
          selected ? readChat(selected, controller.signal) : undefined,
        ]);
        if (controller.signal.aborted || request !== latest.current) return;
        setRunners(state.runners);
        setChat(previous => latestChat(previous, current));
        setConnectionError("");
      } catch (error) {
        if (!controller.signal.aborted && request === latest.current) setConnectionError(message(error));
      } finally {
        if (!controller.signal.aborted) timeout = window.setTimeout(() => void poll(), 4000);
      }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timeout); };
  }, [expanded, selected]);

  async function apply(task: () => Promise<void>) {
    if (applying.current) return;
    applying.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try { await task(); }
    catch (error) { setError(message(error)); }
    finally { applying.current = false; setBusy(false); }
  }

  function saveDraft(runnerId: string, text: string, pending: PendingSend | null) {
    const value = { text, pending };
    if (text || pending) drafts.current.set(runnerId, value);
    else drafts.current.delete(runnerId);
    if (!accountScope) return;
    try {
      const key = draftKey(accountScope, runnerId);
      if (text || pending) sessionStorage.setItem(key, JSON.stringify(value));
      else sessionStorage.removeItem(key);
    } catch { /* The current tab can still use the in-memory draft. */ }
  }

  function open(runnerId: string) {
    if (runnerId === selected) return;
    latest.current++;
    const saved = drafts.current.get(runnerId) || storedDraft(accountScope, runnerId);
    awaiting.current = saved.pending;
    loadingScroll.current = null;
    setSelected(runnerId);
    setChat(undefined);
    setDraft(saved.text);
    setConfirm(false);
    setError("");
  }

  async function refresh(runnerId: string) {
    const request = ++latest.current;
    const next = await readChat(runnerId);
    if (request !== latest.current) return;
    setRunners(previous => previous.map(runner => runner.id === next.runner.id ? next.runner : runner));
    setChat(previous => latestChat(previous, next));
  }

  function loadOlder() {
    if (!chat?.nextBefore) return;
    const { runner, nextBefore } = chat;
    void apply(async () => {
      setChat(previous => previous && { ...previous, historyLoaded: true });
      const page = await readChat(runner.id, undefined, nextBefore);
      const box = messages.current;
      if (box && page.turns.length) loadingScroll.current = { height: box.scrollHeight, top: box.scrollTop };
      setChat(previous => previous?.runner.id === runner.id ? {
        ...previous, turns: [...page.turns, ...previous.turns], nextBefore: page.nextBefore,
      } : previous);
    });
  }

  function send() {
    if (!chat || !draft.trim() && !awaiting.current) return;
    const runnerId = chat.runner.id;
    const input = awaiting.current ||= { clientId: crypto.randomUUID(), text: draft.trim() };
    saveDraft(runnerId, draft, input);
    void apply(async () => {
      try {
        await runnerAction("send", { runnerId, ...input });
        awaiting.current = null;
        setDraft("");
        saveDraft(runnerId, "", null);
      } catch (error) {
        if (error instanceof RunnerRequestError && error.status >= 400 && error.status < 500) {
          awaiting.current = null;
          saveDraft(runnerId, draft, null);
        }
        throw error;
      }
      await refresh(runnerId);
    });
  }

  const waiting = chat?.turns.some(turn => ["queued", "running", "cancelling"].includes(turn.status));
  return <details open={expanded} className="friends-card" data-testid="runner-panel" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary><Laptop size={16} aria-hidden="true" /> 本机 Agent</summary>
    {expanded && <div className="friends-chat">
      {(error || connectionError) && <div className="friends-error" role="alert" data-testid="runner-error">{error || connectionError}</div>}
      <div className="friends-row friends-actions">
        <a className="friends-button" href={archivePath} download data-testid="runner-download">下载运行器</a>
        <button className="friends-button" type="button" disabled={busy}
          data-testid="runner-pair-start" onClick={() => void apply(async () => setPair(await runnerAction<Pair>("start-pair")))}>
          <Terminal size={15} aria-hidden="true" /> 连接本机 Agent
        </button>
      </div>
      {runners.length === 0 && <p className="friends-muted">在 Linux、Windows 的 WSL 2 或 Mac 上运行已配置的 Codex 或 Pi。需要 Node.js 22.13+。</p>}
      {pair && <div className="friends-card">
        <label className="friends-field">选择你已经在本机配置的助手
          <select value={harness} data-testid="runner-harness" onChange={event => setHarness(event.target.value as Runner["harness"])}>
            <option value="codex">Codex</option>
            <option value="pi">Pi</option>
          </select>
        </label>
        <ShareField label="在运行设备的终端下载和解压" value={`curl -fSLo agentroom-runner.tar.gz ${shellArgument(location.origin + archivePath)} && tar -xzf agentroom-runner.tar.gz && cd agentroom-runner`}
          testId="runner-install-command" onCopied={setNotice} />
        <p className="friends-muted">先运行 <code>node runner.mjs doctor</code> 检查本机助手。</p>
        <ShareField label="在解压目录运行配对命令" value={`node runner.mjs pair --origin ${shellArgument(location.origin)} --harness ${harness}`}
          testId="runner-pair-command" onCopied={setNotice} />
        <ShareField label="一次性配对码" value={pair.code} testId="runner-pair-code" onCopied={setNotice} />
        <p className="friends-muted">将配对码粘贴到终端提示中。配对后运行 <code>node runner.mjs run</code>，等网页显示就绪。</p>
        <small>配对码有效至 <time dateTime={pair.expiresAt}>{new Date(pair.expiresAt).toLocaleTimeString()}</time>。</small>
        {notice && <small role="status">{notice}</small>}
        <button className="friends-text" type="button" onClick={() => { setPair(undefined); setNotice(""); }}>收起配对说明</button>
      </div>}
      {runners.map(runner => <div className="friends-row" key={runner.id}>
        <button className="friends-person" type="button" disabled={busy} aria-pressed={selected === runner.id}
          data-testid={`runner-open-${runner.id}`} onClick={() => open(runner.id)}>
          <strong>{runner.name}</strong><small>{summary(runner)}</small>
        </button>
      </div>)}
      {selected && !chat && <small role="status">正在读取本机对话…</small>}
      {chat && <section className="friends-chat" data-testid="runner-chat">
        <div className="friends-row">
          <span><strong>{chat.runner.name}</strong><small>{summary(chat.runner)}</small>
            {chat.runner.lastSeenAt && <small>上次连接 <time dateTime={chat.runner.lastSeenAt}>{new Date(chat.runner.lastSeenAt).toLocaleString()}</time></small>}
          </span>
          {!chat.runner.revoked && !confirm && <button type="button" className="friends-text" disabled={busy} onClick={() => setConfirm(true)}>撤销配对</button>}
          {confirm && <div className="friends-actions">
            <button type="button" className="friends-button" disabled={busy} data-testid="runner-revoke"
              onClick={() => void apply(async () => {
                await runnerAction("revoke", { runnerId: chat.runner.id });
                awaiting.current = null;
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
                await runnerAction("cancel", { runnerId: chat.runner.id, jobId: turn.id });
                await refresh(chat.runner.id);
              })}>取消运行</button>}
          </div>)}
        </div>
        {!chat.runner.revoked && <form className="friends-chat" onSubmit={event => { event.preventDefault(); send(); }}>
          <label className="friends-field">发给 {chat.runner.name}
            <textarea rows={2} maxLength={4000} data-testid="runner-message" value={draft} readOnly={busy || Boolean(awaiting.current)}
              onChange={event => { setDraft(event.target.value); saveDraft(chat.runner.id, event.target.value, null); }} />
          </label>
          <div className="friends-actions">
            <button type="submit" className="friends-button primary" data-testid="runner-send"
              disabled={busy || (!awaiting.current && (waiting || !chat.runner.ready || !draft.trim()))}>
              {awaiting.current ? "重试发送" : "发送"}
            </button>
          </div>
        </form>}
      </section>}
    </div>}
  </details>;
}
