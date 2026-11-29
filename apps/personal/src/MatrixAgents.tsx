import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft } from "lucide-react";
import { Avatar } from "./ContactAvatar";
import { Modal } from "./ConversationPanels";
import { FederatedAgentCards, FederatedAgentSelector } from "./FederatedAgentCards";
import { defaultFederatedAgentSelections, type AgentCallDuration, type AgentCallState, type AgentIdentityOutbox, type FederatedAgentConversation,
  type FederatedAgentSelection, type FederatedRemoteAgentCard, type FederatedRoomAgents, type SharedAgentIdentityFile } from "./federated-agent-contract";
import type { MatrixAgentCommand } from "./matrix-contract";
import type { MatrixAction } from "./MatrixConversations";
import type { PersonalDesktopBridge } from "./desktop-contract";

const durationLabels: Record<AgentCallDuration, string> = { once: "仅这次", day: "24 小时", week: "7 天", month: "30 天", "long-lived": "长期" };
const statusLabels: Record<AgentCallState, string> = { pending: "待审批", allowed: "已允许", running: "运行中", succeeded: "已完成",
  failed: "执行失败", unknown: "待核查", denied: "已拒绝", expired: "已过期", revoked: "已撤销" };
const retryableCallStates: AgentCallState[] = ["pending", "allowed", "running", "unknown"];

type Draft = Extract<MatrixAgentCommand, { action: "agent-call" }>;

type AgentRoom = { roomId: string; act: MatrixAction; bridge?: PersonalDesktopBridge };
export type MatrixAgentTarget = Omit<FederatedAgentConversation, "updatedAt">;

function useRoomAgents({ roomId, act, bridge }: AgentRoom, open: boolean, targetKey?: string) {
  const [view, setView] = useState<FederatedRoomAgents>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    let active = true;
    let loading = false;
    const refresh = async () => {
      if (loading) return;
      loading = true;
      try { const result = await act({ action: "agent-view", roomId, targetKey }); if (active) setView(result.agents); }
      catch { if (active) setView(undefined); }
      finally { loading = false; }
    };
    void refresh();
    const unsubscribe = bridge?.onMatrixChanged?.(() => { void refresh(); });
    const timer = window.setInterval(refresh, 8000);
    return () => { active = false; window.clearInterval(timer); unsubscribe?.(); };
  }, [act, bridge, open, roomId, targetKey]);

  async function perform(command: MatrixAgentCommand) {
    setPending(true); setError("");
    try { setView((await act(command)).agents); return true; }
    catch (failure) { setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "暂时无法完成操作"); return false; }
    finally { setPending(false); }
  }
  return { view, perform, pending, error };
}

export function MatrixAgents({ roomId, act, bridge, onOpenAgent }: AgentRoom & { onOpenAgent(card: FederatedRemoteAgentCard): void }) {
  const [open, setOpen] = useState(false);
  const [editingShare, setEditingShare] = useState<{ revision: number; selections: FederatedAgentSelection[] }>();
  const [durations, setDurations] = useState<Record<string, AgentCallDuration>>({});
  const [identity, setIdentity] = useState<string>();
  const { view, perform, pending, error } = useRoomAgents({ roomId, act, bridge }, open);

  function edit() {
    if (!view) return;
    const shared = view.shared;
    setEditingShare({ revision: shared?.revision ?? 0, selections: view.proposedShare ?? (shared?.revision ? view.sharedSelections ?? [] : defaultFederatedAgentSelections(view.candidates)) });
  }

  return <details className="friends-panel matrix-agent-panel" data-testid="matrix-agent-panel" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary data-testid="matrix-agent-panel-open">Agent 与授权</summary>
    {open && (!view?.ready ? <p className="friends-notice" data-testid="matrix-agents-waiting">等待两位好友的加密身份和设备同步。</p> : <>
      <FederatedAgentCards cards={view.cards} onCall={onOpenAgent} onIdentity={card => setIdentity(card.targetKey)} />
      {identity && <IdentityEditor key={identity} roomId={roomId} card={view.cards.find(card => card.targetKey === identity)}
        outbox={view.identityOutbox.filter(item => item.targetKey === identity)} perform={perform} pending={pending} error={error} onClose={() => setIdentity(undefined)} />}
      <div className="friends-actions"><button type="button" className="friends-button" data-testid="matrix-agent-share-edit" onClick={edit} disabled={pending}>{view.proposedShare ? "确认好友申请时选择的 Agent" : "管理我展示的 Agent"}</button></div>
      {editingShare && <section className="friends-card">
        <FederatedAgentSelector candidates={view.candidates} selections={editingShare.selections} disabled={pending}
          onChange={selections => setEditingShare({ ...editingShare, selections })} />
        <div className="friends-actions">
          <button type="button" className="friends-button primary" data-testid="matrix-agent-share-save" disabled={pending}
            onClick={async () => { if (await perform({ action: "agent-share", roomId, expectedVersion: editingShare.revision, selections: editingShare.selections })) setEditingShare(undefined); }}>保存并分享</button>
          <button type="button" className="friends-text" onClick={() => setEditingShare(undefined)} disabled={pending}>取消</button>
        </div>
      </section>}
      {view.requests.filter(request => request.state === "pending").map(request => <article key={request.id} className="friends-card" data-testid="matrix-agent-approval">
        <strong>{view.candidates.find(candidate => candidate.agentId === request.agentId)?.name || "Agent"}</strong>
        <small>{request.requesterMxid} 请求使用 · 回复仅发给这位好友</small>
        <p className="matrix-agent-text">{request.purpose}</p>
        <label>允许期限 <select data-testid="matrix-agent-duration" disabled={pending} value={durations[request.id] ?? "once"} onChange={event =>
          setDurations(old => ({ ...old, [request.id]: event.target.value as AgentCallDuration }))}>
          {Object.entries(durationLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        {durations[request.id] && durations[request.id] !== "once" && <small>最多 100 次，同一时间一次。长期授权每 30 天更新用量。</small>}
        <div className="friends-actions">
          <button type="button" className="friends-button primary" data-testid="matrix-agent-allow" disabled={pending}
            onClick={() => void perform({ action: "agent-decide", roomId, requestKey: request.id, version: request.version, decision: durations[request.id] ?? "once" })}>允许</button>
          <button type="button" className="friends-text" data-testid="matrix-agent-deny" disabled={pending}
            onClick={() => void perform({ action: "agent-decide", roomId, requestKey: request.id, version: request.version, decision: "deny" })}>拒绝</button>
        </div>
      </article>)}
      {view.identityRequests.filter(proposal => proposal.state === "pending" || proposal.state === "conflict").map(proposal => <details className="friends-card" key={proposal.id}>
        <summary data-testid="matrix-agent-identity-review">{view.candidates.find(agent => agent.agentId === proposal.agentId)?.name ?? "Agent"} · {proposal.path}</summary>
        <small>已分享的第 {proposal.expectedRevision} 版</small><pre className="matrix-agent-text">{proposal.baseText}</pre>
        <small>好友提出的修改</small><pre className="matrix-agent-text">{proposal.text}</pre>
        {proposal.state === "conflict" ? <p role="status">本地版本已更新，请分享新版本后重新申请。</p> :
          <div className="friends-actions">{(["approve", "reject"] as const).map(choice => <button key={choice} type="button" className="friends-button" disabled={pending}
            data-testid={`matrix-agent-identity-${choice}`} onClick={() => void perform({ action: "agent-identity-review", roomId, proposalId: proposal.id, version: proposal.version, choice })}>
            {choice === "approve" ? "接受修改" : "拒绝修改"}</button>)}</div>}
      </details>)}
      {view.grants.map(grant => <article className="friends-card friends-row" key={grant.id} data-testid="matrix-agent-grant">
        <span><strong>{durationLabels[grant.duration]}</strong><small>{grant.expiresAt ? `有效至 ${new Date(grant.expiresAt).toLocaleString()}` : "长期有效"} · 剩余 {grant.usesRemaining} 次</small></span>
        <button type="button" className="friends-text" data-testid="matrix-agent-revoke" disabled={pending}
          onClick={() => void perform({ action: "agent-revoke", roomId, grantId: grant.id, version: grant.version })}>撤销</button>
      </article>)}
      {view.artifacts.filter(draft => draft.state !== "dismissed").map(draft => <article className="friends-card" key={draft.id} data-testid="matrix-agent-artifact-draft">
        <strong>{draft.title}</strong>
        {draft.state === "saved" ? <small>已保存到 Libraries</small> : <>
          <small>审核要保存的文档与代码</small>
          {draft.files.map(file => <details key={file.path} data-testid="matrix-agent-artifact-file">
            <summary>{file.path}</summary><pre className="matrix-agent-text">{file.text}</pre>
          </details>)}
          <div className="friends-actions">
            <button type="button" className="friends-button primary" data-testid="matrix-agent-artifact-save" disabled={pending}
              onClick={() => void perform({ action: "agent-artifact-review", roomId, draftId: draft.id, version: draft.version, decision: "save" })}>保存到 Libraries</button>
            <button type="button" className="friends-text" data-testid="matrix-agent-artifact-dismiss" disabled={pending}
              onClick={() => void perform({ action: "agent-artifact-review", roomId, draftId: draft.id, version: draft.version, decision: "dismiss" })}>忽略</button>
          </div>
        </>}
      </article>)}
      {error && <p className="friends-error" role="alert">{error}</p>}
    </>)}
  </details>;
}

export function MatrixAgentChat({ target, act, bridge, onBack }: Omit<AgentRoom, "roomId"> & { target: MatrixAgentTarget; onBack(): void }) {
  const { roomId, publicationId, targetKey } = target;
  const { view, perform, pending, error } = useRoomAgents({ roomId, act, bridge }, true, targetKey);
  const [purpose, setPurpose] = useState("");
  const [identityOpen, setIdentityOpen] = useState(false);
  const attempt = useRef<Draft | undefined>(undefined);
  const timeline = useRef<HTMLDivElement>(null);
  const card = view?.cards.find(item => item.targetKey === targetKey);
  const avatar = card?.avatar ?? (view?.ready ? null : target.avatar);
  const portrait = <Avatar contact={{ id: targetKey, kind: "agent", name: card?.name ?? target.name, color: avatar?.palette ?? "teal", avatar }} size="small" />;
  const calls = view?.outgoing.filter(call => call.targetKey === targetKey) ?? [];
  const last = calls.at(-1);
  useEffect(() => { if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight; }, [last?.id, last?.result]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const text = purpose.trim();
    if (card?.availability !== "ready" || !text || pending) return;
    const prior = attempt.current;
    const command: Draft = prior?.purpose === text ? prior : { action: "agent-call", roomId, publicationId, targetKey, requestId: crypto.randomUUID(), purpose: text };
    attempt.current = command;
    if (await perform(command)) { setPurpose(""); attempt.current = undefined; }
    void act({ action: "status" }).catch(() => {});
  }

  return <>
    <header className="im-header im-conversation-header">
      <button className="im-icon" type="button" aria-label="返回好友会话" data-testid="matrix-agent-chat-back" onClick={onBack}><ArrowLeft size={20} /></button>
      {card || view?.identityOutbox.length ? <button className="im-icon" type="button" aria-label={`查看 ${card?.name ?? target.name} 的身份`} data-testid="matrix-agent-identity-open"
        onClick={() => setIdentityOpen(true)}>{portrait}</button> : portrait}
      <span className="im-header-copy"><strong>{card?.name ?? target.name}</strong><small>{card ? "好友的 Agent" : "Agent 状态待确认"}</small></span>
    </header>
    {identityOpen && <IdentityEditor roomId={roomId} card={card} outbox={view?.identityOutbox ?? []} perform={perform} pending={pending} error={error} onClose={() => setIdentityOpen(false)} />}
    <div className="im-timeline friends-messages" ref={timeline} data-testid="matrix-agent-chat" aria-live="polite">
      {calls.map(call => <article className="friends-card" key={call.id} data-testid="matrix-agent-call-result">
        <strong>{call.agentName}</strong><small>{call.reason === "scope-changed" ? "授权范围已变化，请重新申请" : call.state ? statusLabels[call.state] : call.sentAt ? "已发送，等待来源设备" : "发送待确认"}</small>
        <p className="matrix-agent-text">{call.purpose}</p>
        {call.result && <p className="matrix-agent-text" data-testid="matrix-agent-result-text">{call.result}</p>}
        {view?.ready && (!call.state || retryableCallStates.includes(call.state)) && Date.now() - call.createdAt <= 86_400_000 &&
          (!call.sentAt || Date.now() - call.sentAt >= 30_000) &&
          <button type="button" className="friends-button" data-testid="matrix-agent-retry" disabled={pending}
            onClick={() => void perform({ action: "agent-call", roomId, requestId: call.id, publicationId, targetKey, purpose: call.purpose })}>{call.state ? "重新获取状态" : "重试发送"}</button>}
      </article>)}
    </div>
    {error && <p className="friends-error" role="alert">{error}</p>}
    {card?.availability === "ready" ? <form className="im-composer" data-testid="matrix-agent-call-form" onSubmit={event => void submit(event)}>
      <textarea aria-label={`给 ${card.name} 的消息`} data-testid="matrix-agent-call-purpose" value={purpose} maxLength={2000} rows={2}
        onChange={event => setPurpose(event.target.value)} />
      <button className="im-primary" data-testid="matrix-agent-call-submit" disabled={pending || !purpose.trim()}>发送</button>
    </form> : <p className="im-composer-hint">{view?.ready ? "这个 Agent 当前不可用。" : "正在核对好友设备与 Agent 权限。"}</p>}
  </>;
}

function IdentityEditor({ roomId, card, outbox, perform, pending, error, onClose }: {
  roomId: string; card?: FederatedRemoteAgentCard; outbox: AgentIdentityOutbox[]; perform(command: MatrixAgentCommand): Promise<boolean>;
  pending: boolean; error: string; onClose(): void;
}) {
  const [draft, setDraft] = useState<{ original: SharedAgentIdentityFile; proposalId: string; text: string }>();
  const original = draft?.original;
  const stale = original && !card?.identityFiles?.some(file => file.path === original.path && file.revision === original.revision && file.shareId === original.shareId);
  const stateLabels = { pending: "待对方审核", approved: "已接受", rejected: "已拒绝", conflict: "版本冲突", expired: "发送已过期" };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!card || !draft || stale || pending || draft.text === draft.original.text || new TextEncoder().encode(draft.text).length > 2048) return;
    const { original, text, proposalId } = draft;
    if (await perform({ action: "agent-identity-propose", roomId, targetKey: card.targetKey,
      proposal: { id: proposalId, publicationId: card.publicationId, path: original.path, shareId: original.shareId, expectedRevision: original.revision, text } })) setDraft(undefined);
  };
  return <Modal title={card ? `${card.name} 的身份` : "Agent 身份"} className="im-dialog im-friends-dialog" onClose={onClose}>
    <div className="friends-panel" data-testid="matrix-agent-identity-editor">
      {card?.identityFiles?.map(file => <details className="friends-card" key={file.path}>
        <summary data-testid="matrix-agent-identity-file">{file.path} · 第 {file.revision} 版</summary><pre className="matrix-agent-text">{file.text}</pre>
        <button type="button" className="friends-button" data-testid="matrix-agent-identity-edit" disabled={pending}
          onClick={() => setDraft({ original: file, proposalId: crypto.randomUUID(), text: file.text })}>提议修改</button>
      </details>)}
      {!card?.identityFiles?.length && <p role="status">这位好友当前没有可查看的身份文件。</p>}
      {draft && <form className="friends-field" onSubmit={event => void submit(event)}>
        <label>{draft.original.path}<textarea data-testid="matrix-agent-identity-text" rows={8} value={draft.text} disabled={pending || !!stale}
          onChange={event => setDraft({ ...draft, text: event.target.value, proposalId: crypto.randomUUID() })} /></label>
        {stale && <small role="status">已分享的版本发生变化，请打开新版本继续编辑。</small>}
        <button type="submit" className="friends-button primary" data-testid="matrix-agent-identity-send" disabled={pending || !!stale || draft.text === draft.original.text ||
          new TextEncoder().encode(draft.text).length > 2048}>提交给所有者</button>
      </form>}
      {outbox.map(({ targetKey, sentAt, state, ...proposal }) => <div key={proposal.id} className="friends-row" data-testid="matrix-agent-identity-status">
        <span>{proposal.path} · {state ? stateLabels[state] : "等待来源设备确认"}</span>
        {!state && (!sentAt || Date.now() - sentAt >= 30_000) && card?.identityFiles?.some(file => file.path === proposal.path && file.revision === proposal.expectedRevision && file.shareId === proposal.shareId) &&
          <button className="friends-text" type="button" data-testid="matrix-agent-identity-retry" disabled={pending}
            onClick={() => void perform({ action: "agent-identity-propose", roomId, targetKey, proposal })}>重试发送</button>}
      </div>)}
      {error && <p className="friends-error" role="alert">{error}</p>}
    </div>
  </Modal>;
}
