import { useEffect, useRef, useState } from "react";
import { Laptop, Terminal } from "lucide-react";
import { ShareField } from "./FriendShare";

type Runner = {
  id: string;
  name: string;
  platform: "darwin" | "linux";
  harness: "codex" | "pi";
  online: boolean;
  revoked: boolean;
};
type Turn = { id: string; text: string; reply: string | null; status: "queued" | "running" | "completed" | "failed" };
type Chat = { runner: Runner; turns: Turn[] };
type Pair = { code: string; expiresAt: string };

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
const platformName = { darwin: "Mac", linux: "Linux" };
const summary = (runner: Runner) => `${platformName[runner.platform]} · ${harnessName[runner.harness]} · ${runner.revoked ? "已撤销" : runner.online ? "在线" : "离线"}`;
const message = (error: unknown) => error instanceof RunnerRequestError ? error.message : "暂时无法连接本机运行器。";

export function PairedRunnerPanel() {
  const [expanded, setExpanded] = useState(false);
  const [runners, setRunners] = useState<Runner[]>([]);
  const [selected, setSelected] = useState("");
  const [chat, setChat] = useState<Chat>();
  const [pair, setPair] = useState<Pair>();
  const [harness, setHarness] = useState<Runner["harness"]>("codex");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const awaiting = useRef<{ clientId: string; text: string } | null>(null);
  const applying = useRef(false);
  const latest = useRef(0);
  const messages = useRef<HTMLDivElement>(null);
  const tailId = chat?.turns.at(-1)?.id;
  const tailStatus = chat?.turns.at(-1)?.status;

  useEffect(() => {
    if (messages.current) messages.current.scrollTop = messages.current.scrollHeight;
  }, [tailId, tailStatus]);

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
          selected ? runnerAction<Chat>("chat", { runnerId: selected }, controller.signal) : undefined,
        ]);
        if (controller.signal.aborted || request !== latest.current) return;
        setRunners(state.runners);
        setChat(current);
      } catch (error) {
        if (!controller.signal.aborted && request === latest.current) setError(message(error));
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

  function open(runnerId: string) {
    if (runnerId === selected) return;
    latest.current++;
    awaiting.current = null;
    setSelected(runnerId);
    setChat(undefined);
    setDraft("");
    setConfirm(false);
    setError("");
  }

  function send() {
    if (!chat || !draft.trim() && !awaiting.current) return;
    const input = awaiting.current ||= { clientId: crypto.randomUUID(), text: draft.trim() };
    void apply(async () => {
      try {
        await runnerAction("send", { runnerId: chat.runner.id, ...input });
        awaiting.current = null;
        setDraft("");
      } catch (error) {
        if (error instanceof RunnerRequestError && error.status >= 400 && error.status < 500) awaiting.current = null;
        throw error;
      }
      const request = ++latest.current;
      const next = await runnerAction<Chat>("chat", { runnerId: chat.runner.id });
      if (request === latest.current) setChat(next);
    });
  }

  const waiting = chat?.turns.some(turn => turn.status === "queued" || turn.status === "running");
  return <details className="friends-card" data-testid="runner-panel" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary><Laptop size={16} aria-hidden="true" /> 本机 Agent</summary>
    {expanded && <div className="friends-chat">
      {error && <div className="friends-error" role="alert" data-testid="runner-error">{error}</div>}
      <div className="friends-row">
        <h3>Mac 或 Linux 上的助手</h3>
        <button className="friends-button" type="button" disabled={busy}
          data-testid="runner-pair-start" onClick={() => void apply(async () => setPair(await runnerAction<Pair>("start-pair")))}>
          <Terminal size={15} aria-hidden="true" /> 连接本机 Agent
        </button>
      </div>
      {pair && <div className="friends-card">
        <label className="friends-field">选择你已经在本机配置的助手
          <select value={harness} data-testid="runner-harness" onChange={event => setHarness(event.target.value as Runner["harness"])}>
            <option value="codex">Codex</option>
            <option value="pi">Pi</option>
          </select>
        </label>
        <ShareField label="在 AgentRoom 仓库根目录运行" value={`node apps/personal/server/paired-runner-cli.mjs pair --origin ${location.origin} --harness ${harness}`}
          testId="runner-pair-command" onCopied={setNotice} />
        <ShareField label="一次性配对码" value={pair.code} testId="runner-pair-code" onCopied={setNotice} />
        <p className="friends-muted">将配对码粘贴到终端提示中。配对后运行 <code>node apps/personal/server/paired-runner-cli.mjs run</code>。</p>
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
          <span><strong>{chat.runner.name}</strong><small>{summary(chat.runner)}</small></span>
          {!chat.runner.revoked && !confirm && <button type="button" className="friends-text" disabled={busy} onClick={() => setConfirm(true)}>撤销配对</button>}
          {confirm && <div className="friends-actions">
            <button type="button" className="friends-button" disabled={busy} data-testid="runner-revoke"
              onClick={() => void apply(async () => {
                await runnerAction("revoke", { runnerId: chat.runner.id });
                setConfirm(false);
                const request = ++latest.current;
                const next = await runnerAction<Chat>("chat", { runnerId: chat.runner.id });
                if (request === latest.current) setChat(next);
              })}>确认撤销</button>
            <button type="button" className="friends-text" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
          </div>}
        </div>
        <div className="friends-messages" aria-live="polite" data-testid="runner-messages" ref={messages}>
          {chat.turns.map(turn => <div key={turn.id} className="friends-chat">
            <div className="friends-message mine"><span>{turn.text}</span></div>
            {turn.reply && <div className="friends-message"><span>{turn.reply}</span></div>}
            {turn.status === "failed" && <small>本次运行未完成。</small>}
            {turn.status === "queued" && <small>正在等待本机领取。</small>}
            {turn.status === "running" && <small>本机 Agent 正在回复。</small>}
          </div>)}
        </div>
        {!chat.runner.revoked && <form className="friends-chat" onSubmit={event => { event.preventDefault(); send(); }}>
          <label className="friends-field">发给 {chat.runner.name}
            <textarea rows={2} maxLength={4000} data-testid="runner-message" value={draft} readOnly={busy || Boolean(awaiting.current)}
              onChange={event => setDraft(event.target.value)} />
          </label>
          <div className="friends-actions">
            <button type="submit" className="friends-button primary" data-testid="runner-send"
              disabled={busy || (!awaiting.current && (waiting || !chat.runner.online || !draft.trim()))}>
              {awaiting.current ? "重试发送" : "发送"}
            </button>
          </div>
        </form>}
      </section>}
    </div>}
  </details>;
}
