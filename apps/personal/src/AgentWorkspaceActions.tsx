import { useEffect, useState } from "react";
import { api, key } from "./api";
import type { WorkspaceFile } from "./AgentWorkspaceEditor";

type Receipt = { runId: string; threadId: string; status: string };
type Lifecycle = {
  supported: boolean;
  bootstrap: Receipt | null;
  heartbeat: { version: number; enabled: boolean; intervalMinutes: number; nextRunAt: string | null; lastRun: Receipt | null; lastError?: string | null };
};
type Proposal = { id: string; senderMxid: string; state: string; version: number; path: string; expectedRevision: number; text: string; baseText?: string };
const status: Record<string, string> = { queued: "已排队", running: "运行中", verifying: "核验中", completed: "已完成", blocked: "受阻", cancelled: "已停止", unknown: "等待核查", unavailable: "记录暂不可用" };

export function AgentWorkspaceActions({ endpoint, files, editing, receiveFile }: {
  endpoint: string; files: WorkspaceFile[]; editing: boolean; receiveFile: (file: WorkspaceFile) => void;
}) {
  const [lifecycle, setLifecycle] = useState<Lifecycle | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [minutes, setMinutes] = useState(60);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const heartbeat = lifecycle?.heartbeat;

  useEffect(() => {
    let cancelled = false;
    void Promise.all([api<Lifecycle>(`${endpoint}/lifecycle`), api<{ proposals: Proposal[] }>(`${endpoint}/proposals`)]).then(([next, reviews]) => {
      if (cancelled) return;
      setLifecycle(next);
      setMinutes(next.heartbeat.intervalMinutes);
      setProposals(reviews.proposals.filter(review => review.state === "pending"));
    }).catch(error => { if (!cancelled) setError(error instanceof Error ? error.message : "暂时无法读取工作区操作。"); });
    return () => { cancelled = true; };
  }, [endpoint]);

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (error) { setError(error instanceof Error ? error.message : "暂时无法完成工作区操作。"); }
    finally { setBusy(false); }
  }

  return <div className="im-agent-workspace-controls">
    {lifecycle && (lifecycle.supported || heartbeat?.enabled || lifecycle.bootstrap) && <details>
      <summary data-testid="im-agent-workspace-lifecycle">初始化与心跳</summary>
      <div className="im-agent-actions">
        <button className="im-secondary" type="button" data-testid="im-agent-workspace-bootstrap" disabled={!lifecycle.supported || busy || editing || !!lifecycle.bootstrap || !files.some(file => file.path === "BOOTSTRAP.md" && file.text.trim())}
          onClick={() => void act(async () => { await api(`${endpoint}/bootstrap`, { clientId: key() }); setLifecycle(await api<Lifecycle>(`${endpoint}/lifecycle`)); })}>执行首次初始化</button>
        {lifecycle.bootstrap && <span className="im-field-hint">{status[lifecycle.bootstrap.status] || lifecycle.bootstrap.status}</span>}
      </div>
      {heartbeat && <form className="im-agent-workspace-add" onSubmit={event => {
        event.preventDefault();
        void act(async () => {
          const next = await api<Lifecycle>(`${endpoint}/heartbeat`, { clientId: key(), version: heartbeat.version, intervalMinutes: minutes, enabled: !heartbeat.enabled });
          setLifecycle(next);
        });
      }}>
        <label className="im-agent-field">心跳间隔（分钟）<input type="number" value={minutes} min={15} max={1440} step={1} required
          data-testid="im-agent-workspace-heartbeat-minutes" disabled={busy || heartbeat.enabled} onChange={event => setMinutes(Number(event.target.value))} /></label>
        <button className="im-secondary" type="submit" data-testid="im-agent-workspace-heartbeat" disabled={busy || (!heartbeat.enabled && (!lifecycle.supported || editing || !files.some(file => file.path === "HEARTBEAT.md" && file.text.trim())))}>{heartbeat.enabled ? "停用心跳" : "启用心跳"}</button>
      </form>}
      {heartbeat?.nextRunAt && <p className="im-field-hint">下次心跳 {new Date(heartbeat.nextRunAt).toLocaleString("zh-CN")}</p>}
    </details>}
    {proposals.map(proposal => <details key={proposal.id}>
      <summary data-testid="im-agent-workspace-proposal">{proposal.senderMxid} 提议修改 {proposal.path}</summary>
      <p className="im-field-hint">基于第 {proposal.expectedRevision} 版</p>
      {proposal.baseText !== undefined && <pre>{proposal.baseText}</pre>}
      <pre>{proposal.text}</pre>
      <div className="im-agent-actions">{(["approve", "reject"] as const).map(choice => <button key={choice} type="button" className={choice === "approve" ? "im-primary" : "im-secondary"}
        data-testid={`im-agent-workspace-proposal-${choice}`} disabled={busy || (choice === "approve" && editing)} onClick={() => void act(async () => {
          const result = await api<{ file?: WorkspaceFile; state: string }>(`${endpoint}/proposals/${proposal.id}`, { clientId: key(), choice, version: proposal.version });
          if (result.file) receiveFile(result.file);
          if (result.state === "conflict") setError("本地版本已更新。分享新版本后可请对方重新提交。");
          setProposals(previous => previous.filter(item => item.id !== proposal.id));
        })}>{choice === "approve" ? "接受修改" : "拒绝修改"}</button>)}</div>
    </details>)}
    {error && <p className="im-agent-error" role="alert">{error}</p>}
  </div>;
}
