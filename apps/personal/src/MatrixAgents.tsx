import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Bot, LockKeyhole } from "lucide-react";
import { ComposerEmojiButton, submitComposerOnEnter } from "./ComposerEmojiButton";
import { Avatar } from "./ContactAvatar";
import { ChatComposer } from "./ChatComposer";
import { ChatBubble, ChatSendButton, CopyMessageButton } from "./ChatMessage";
import { RichText } from "./Markdown";
import { Modal } from "./ConversationPanels";
import { ContactSummary, ConversationIdentity } from "./MessengerIdentity";
import { ContactLabels } from "./ContactLabels";
import { FederatedAgentCards, FederatedAgentSelector } from "./FederatedAgentCards";
import { defaultFederatedAgentSelections, type AgentCallDecision, type AgentCallDuration, type AgentCallState, type AgentIdentityOutbox, type AgentTemplateImport, type AgentTemplateRuntime, type FederatedAgentConversation,
  type FederatedAgentSelection, type FederatedArtifactDraft, type FederatedGroupAgents, type FederatedOutgoingCall, type FederatedOwnerGrant, type FederatedOwnerRequest,
  type FederatedRemoteAgentCard, type FederatedRoomAgents, type FederatedWorkspaceEdit, type SharedAgentIdentityFile } from "./federated-agent-contract";
import type { MatrixAgentCommand, MatrixCommand } from "./matrix-contract";
import { matrixAgentRequestLimit, matrixAgentRequestText, readMatrixAgentChecklist, type MatrixAgentChecklist } from "./matrix-agent-checklist";
import type { MatrixAction } from "./MatrixConversations";
import type { PersonalDesktopBridge } from "./desktop-contract";
import type { WorkspaceReference } from "./conversation-state";

const durationLabels: Record<AgentCallDuration, string> = { once: "仅这次", day: "24 小时", week: "7 天", month: "30 天", "long-lived": "长期" };
const statusLabels: Record<AgentCallState, string> = { pending: "待审批", allowed: "已允许", running: "运行中", succeeded: "已完成",
  failed: "执行失败", unknown: "待核查", denied: "已拒绝", expired: "已过期", revoked: "已撤销" };
const retryableCallStates: AgentCallState[] = ["pending", "allowed", "running", "unknown"];

type Draft = Extract<MatrixAgentCommand, { action: "agent-call" }>;

type AgentRoom = { roomId: string; act: MatrixAction; bridge?: PersonalDesktopBridge };
export type MatrixAgentTarget = Omit<FederatedAgentConversation, "updatedAt">;

function callDeliveryText(call: FederatedOutgoingCall) {
  if (call.state === "revoked" || call.state === "expired") {
    const status = call.state === "expired" ? "这次调用已过期。" :
      call.reason === "scope-changed" ? "授权范围已变化，请重新申请。" : "授权已撤销。";
    return status + (call.result ? "已收到的回复仍可查看。" : "这次没有收到回复。");
  }
  if (call.state === "pending") return "等待对方审批";
  if (call.state === "denied") return "对方已拒绝，Agent 未执行";
  if (call.state) return statusLabels[call.state];
  return call.sentAt ? "已发出，等待对方设备接收" : "发送待确认";
}

function useRoomAgents({ roomId, act, bridge }: AgentRoom, open: boolean, targetKey?: string, groupRoomId?: string) {
  const [view, setView] = useState<FederatedRoomAgents>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const commandInFlight = useRef(false);
  const commandVersion = useRef(0);

  useEffect(() => {
    if (!open) return;
    let active = true;
    let loading = false;
    const refresh = async () => {
      if (loading || commandInFlight.current) return;
      loading = true;
      const version = commandVersion.current;
      const current = () => active && version === commandVersion.current;
      try { const result = await act({ action: "agent-view", roomId, targetKey, groupRoomId }); if (current()) setView(result.agents); }
      catch { if (current()) setView(undefined); }
      finally { loading = false; }
    };
    void refresh();
    const unsubscribe = bridge?.onMatrixChanged?.(() => { void refresh(); });
    const timer = window.setInterval(refresh, 8000);
    return () => { active = false; window.clearInterval(timer); unsubscribe?.(); };
  }, [act, bridge, open, roomId, targetKey, groupRoomId]);

  async function perform(command: MatrixAgentCommand & Pick<MatrixCommand, "expectedAccount" | "expectedDeviceId">) {
    if (commandInFlight.current) return false;
    commandInFlight.current = true;
    commandVersion.current++;
    setPending(true); setError("");
    try { setView((await act(command)).agents); return true; }
    catch (failure) { setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "暂时无法完成操作"); return false; }
    finally { commandInFlight.current = false; setPending(false); }
  }
  return { view, perform, pending, error };
}

export function MatrixAgents({ roomId, act, bridge, onOpenAgent, onImported, directoryOnly = false, legacyPreviewNames = [] }: AgentRoom & {
  onOpenAgent(card: FederatedRemoteAgentCard): void; onImported(contactId: string): void;
  directoryOnly?: boolean; legacyPreviewNames?: readonly string[];
}) {
  const [editingShare, setEditingShare] = useState<{ revision: number; selections: FederatedAgentSelection[]; changeCalls: boolean; showAllFriendProfiles: boolean }>();
  const [identity, setIdentity] = useState<string>();
  const { view, perform, pending, error } = useRoomAgents({ roomId, act, bridge }, true);
  const readyView = view?.ready ? view : undefined;
  const names = readyView?.profileNames ?? (!directoryOnly && readyView?.friendAgentProfiles === undefined ? legacyPreviewNames : []);
  const sharedNames = readyView?.sharedProfileNames ?? readyView?.shared?.cards.map(card => card.name) ?? [];

  function edit() {
    if (!view) return;
    const shared = view.shared;
    setEditingShare({
      revision: shared?.revision ?? 0,
      selections: view.proposedShare ?? (shared?.revision ? view.sharedSelections ?? [] : defaultFederatedAgentSelections(view.candidates)),
      changeCalls: !view.friendshipOnly && Boolean(view.proposedShare),
      showAllFriendProfiles: view.showAllFriendProfiles ?? true,
    });
  }

  return <div className="matrix-agent-panel" data-testid="matrix-agent-panel">
    <FederatedAgentCards cards={readyView?.cards} profiles={readyView?.friendAgentProfiles} names={names} compact={directoryOnly}
      profilesSynced={readyView?.profileNames !== undefined || readyView?.friendAgentProfiles !== undefined}
      outgoing={readyView?.outgoing} waiting={directoryOnly ? (view && !readyView ? "资料暂时无法读取。" : "正在同步…") :
        (readyView ? undefined : "正在同步好友的 Agent…")}
      onCall={onOpenAgent} onIdentity={readyView?.friendshipOnly ? undefined : card => setIdentity(card.targetKey)} />
    {directoryOnly && <section className="contact-agent-directory contact-agent-outgoing" aria-label="我共享给对方" data-testid="matrix-contact-agents-shared">
      <h3>我共享给对方</h3>
      {sharedNames.length ? <ul className="contact-agent-list" role="list">
        {sharedNames.map((name, index) => <li key={`${name}-${index}`} className="contact-agent-entry" data-testid="matrix-contact-shared-agent">
          <strong dir="auto">{name}</strong>
        </li>)}
      </ul> : <p className="contact-agent-empty" role="status">{readyView ? "你暂未向对方共享 Agent。" : view ? "资料暂时无法读取。" : "正在同步…"}</p>}
    </section>}
    {view?.ready && <>
      {identity && !view.friendshipOnly && <IdentityEditor key={identity} roomId={roomId} card={view.cards.find(card => card.targetKey === identity)}
        outbox={view.identityOutbox.filter(item => item.targetKey === identity)} perform={perform} pending={pending} error={error}
        templateRuntimes={view.templateRuntimes} act={act} onImported={onImported} onClose={() => setIdentity(undefined)} />}
      {!directoryOnly && <>
      {view.requests.filter(request => request.state === "pending").map(request => <MatrixApprovalCard key={request.id} request={request}
        agentName={view.candidates.find(candidate => candidate.agentId === request.agentId)?.name ?? "Agent"} pending={pending}
        decide={(decision, workspaceFiles) => void perform({ action: "agent-decide", roomId, requestKey: request.id, version: request.version, decision,
          ...(workspaceFiles?.length ? { workspaceFiles } : {}) })} />)}
      <details className="contact-agent-settings">
        <summary data-testid={view.friendshipOnly ? "matrix-agent-friend-sharing-open" : "matrix-agent-panel-open"}>
          {view.friendshipOnly ? "共享与对话授权" : "进阶共享与授权"}
        </summary>
      <div className="friends-actions"><button type="button" className="friends-button" data-testid="matrix-agent-share-edit" onClick={edit} disabled={pending}>{!view.friendshipOnly && view.proposedShare ? "确认好友申请时选择的 Agent" : "为这位好友调整分享"}</button></div>
      {editingShare && <section className="friends-card">
        <label className="contact-agent-visibility-option">
          <input type="checkbox" checked={editingShare.showAllFriendProfiles} disabled={pending} data-testid="matrix-agent-show-all-profiles"
            onChange={event => setEditingShare({ ...editingShare, showAllFriendProfiles: event.target.checked })} />
          <span>向这位好友展示所有可见 Agent<small>{view.friendshipOnly ? "取消勾选后，只展示这位好友可以申请对话的 Agent。" : "取消勾选后，只展示下方选中的 Agent。"}</small></span>
        </label>
        {!view.friendshipOnly && <FederatedAgentSelector candidates={view.candidates} selections={editingShare.selections} disabled={pending}
          legend="好友可以申请对话的 Agent"
          onChange={selections => setEditingShare({ ...editingShare, selections, changeCalls: true })} />}
        <div className="friends-actions">
          <button type="button" className="friends-button primary" data-testid="matrix-agent-share-save" disabled={pending}
            onClick={async () => {
              if (await perform({ action: "agent-share", roomId, expectedVersion: editingShare.revision,
                ...(!view.friendshipOnly && editingShare.changeCalls && { selections: editingShare.selections }),
                showAllFriendProfiles: editingShare.showAllFriendProfiles })) setEditingShare(undefined);
            }}>保存并分享</button>
          <button type="button" className="friends-text" onClick={() => setEditingShare(undefined)} disabled={pending}>取消</button>
        </div>
      </section>}
      {view.identityRequests.filter(proposal => proposal.state === "pending" || proposal.state === "conflict").map(proposal => <details className="friends-card" key={proposal.id}>
        <summary data-testid="matrix-agent-identity-review">{view.candidates.find(agent => agent.agentId === proposal.agentId)?.name ?? "Agent"} · {proposal.path}</summary>
        <small>已分享的第 {proposal.expectedRevision} 版</small><pre className="matrix-agent-text">{proposal.baseText}</pre>
        <small>好友提出的修改</small><pre className="matrix-agent-text">{proposal.text}</pre>
        {proposal.state === "conflict" ? <p role="status">本地版本已更新，请分享新版本后重新申请。</p> :
          <div className="friends-actions">{(["approve", "reject"] as const).map(choice => <button key={choice} type="button" className="friends-button" disabled={pending}
            data-testid={`matrix-agent-identity-${choice}`} onClick={() => void perform({ action: "agent-identity-review", roomId, proposalId: proposal.id, version: proposal.version, choice })}>
            {choice === "approve" ? "接受修改" : "拒绝修改"}</button>)}</div>}
      </details>)}
      {view.grants.map(grant => <MatrixGrantCard key={grant.id} grant={grant} pending={pending}
        revoke={() => void perform({ action: "agent-revoke", roomId, grantId: grant.id, version: grant.version })} />)}
      {view.artifacts.filter(draft => draft.state !== "dismissed").map(draft => <MatrixArtifactCard key={draft.id} draft={draft} pending={pending}
        review={decision => void perform({ action: "agent-artifact-review", roomId, draftId: draft.id, version: draft.version, decision })} />)}
      {view.workspaceEdits?.map(draft => <MatrixWorkspaceEditCard key={`${draft.id}:${draft.version}`} draft={draft} pending={pending}
        preview={async () => (await act({ action: "agent-workspace-edit-preview", roomId, draftId: draft.id })).workspaceEdit}
        review={decision => void perform({ action: "agent-workspace-edit-review", roomId, draftId: draft.id, version: draft.version, decision })} />)}
      </details>
      </>}
      {error && <p className="friends-error" role="alert">{error}</p>}
    </>}
  </div>;
}

export function MatrixFriendAgentProfile({ roomId, act, bridge, legacyPreviewNames }: AgentRoom & { legacyPreviewNames?: string[] }) {
  const [open, setOpen] = useState(false);
  const { view } = useRoomAgents({ roomId, act, bridge }, open);
  const ready = view?.ready ? view : undefined;
  const names = ready?.profileNames ?? (ready?.friendAgentProfiles === undefined ? legacyPreviewNames : []);
  return <details className="friends-card" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary data-testid="matrix-friend-profile-open">名片</summary>
    {open && <FederatedAgentCards cards={ready?.cards} profiles={ready?.friendAgentProfiles} names={names}
      profilesSynced={ready?.profileNames !== undefined || ready?.friendAgentProfiles !== undefined} />}
  </details>;
}

export function MatrixApprovalHistory({ request, decision }: { request: FederatedOwnerRequest; decision: AgentCallDecision }) {
  return <article className="friends-card contact-agent-approval" data-testid="matrix-agent-approval-history">
    <strong>申请消息</strong>
    <div className="contact-approval-message"><RichText text={request.purpose} /></div>
    {decision.duration && <small>允许期限 · {durationLabels[decision.duration]}</small>}
    <small>处理时间 · <time dateTime={decision.decidedAt}>{new Date(decision.decidedAt).toLocaleString()}</time></small>
    {decision.action === "allow" && <small data-testid="matrix-agent-approval-execution">调用状态 · {request.state === "allowed" ? "等待执行" : statusLabels[request.state]}</small>}
    {decision.workspaceFiles?.length ? <details><summary>已授权的文件版本</summary>
      <ul>{decision.workspaceFiles.map(file => <li key={file.path}>{file.path} · 第 {file.revision} 版</li>)}</ul>
    </details> : null}
  </article>;
}

export function MatrixApprovalCard({ request, agentName, pending, decide, showIdentity = true }: {
  request: FederatedOwnerRequest; agentName: string; pending: boolean; showIdentity?: boolean; decide(decision: AgentCallDuration | "deny", workspaceFiles?: WorkspaceReference[]): void;
}) {
  const [duration, setDuration] = useState<AgentCallDuration>("once");
  const [selectedFiles, setSelectedFiles] = useState<WorkspaceReference[]>([]);
  const choices = request.workspaceChoices ?? [];
  const olderSelectedFiles = selectedFiles.filter(selected => !choices.some(file => file.path === selected.path && file.revision === selected.revision));
  return <article className="friends-card contact-agent-approval" data-testid="matrix-agent-approval">
    {showIdentity ? <><strong>与 {agentName} 对话</strong><small>{request.requesterMxid} 发来聊天申请</small></> : <strong>待审批的消息</strong>}
    <div className="contact-approval-message"><RichText text={request.purpose} /></div>
    {!showIdentity && <small>回复仅发给申请设备。</small>}
    <label className="friends-field contact-approval-duration">允许期限 <select data-testid="matrix-agent-duration" disabled={pending} value={duration} onChange={event => setDuration(event.target.value as AgentCallDuration)}>
      {Object.entries(durationLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select></label>
    {duration !== "once" && <small>最多 100 次，同一时间一次。长期授权每 30 天更新用量。</small>}
    {(choices.length > 0 || olderSelectedFiles.length > 0) && <details>
      <summary data-testid="matrix-agent-workspace-open">工作区文件{selectedFiles.length ? ` · 已选 ${selectedFiles.length} 份` : ""}</summary>
      <small>只授权所选版本。文件内容可能出现在发给申请人的回复中。</small>
      <fieldset className="friends-options" disabled={pending} aria-label="授权的文件版本">
        {[...olderSelectedFiles, ...choices].map(({ path, revision }) => {
          const checked = selectedFiles.some(file => file.path === path && file.revision === revision);
          return <label key={`${path}:${revision}`}><input type="checkbox" data-testid="matrix-agent-workspace-file" checked={checked}
            disabled={selectedFiles.length >= 20 && !selectedFiles.some(file => file.path === path)}
            onChange={event => setSelectedFiles([...selectedFiles.filter(file => file.path !== path), ...(event.target.checked ? [{ path, revision }] : [])])} />
            <span className="matrix-agent-text">{path} · 第 {revision} 版</span></label>;
        })}
      </fieldset>
    </details>}
    <div className="friends-actions">
      <button type="button" className="friends-button primary" data-testid="matrix-agent-allow" disabled={pending} onClick={() => decide(duration, selectedFiles)}>允许对话</button>
      <button type="button" className="friends-button" data-testid="matrix-agent-deny" disabled={pending} onClick={() => decide("deny")}>拒绝</button>
    </div>
  </article>;
}

function MatrixGrantCard({ grant, pending, subject, revoke }: { grant: FederatedOwnerGrant; pending: boolean; subject?: string; revoke(): void }) {
  return <article className="friends-card friends-row" data-testid="matrix-agent-grant">
    <span><strong>{subject ?? durationLabels[grant.duration]}</strong><small>{grant.expiresAt ? `有效至 ${new Date(grant.expiresAt).toLocaleString()}` : "长期有效"} · 剩余 {grant.usesRemaining} 次</small>
      {grant.workspaceFiles?.map(file => <small className="matrix-agent-text" key={file.path}>{file.path} · 第 {file.revision} 版</small>)}
      <small>撤销会停止后续读取和发送。对方可能已保存收到的回复。</small></span>
    <button type="button" className="friends-text" data-testid="matrix-agent-revoke" disabled={pending} onClick={revoke}>撤销</button>
  </article>;
}

export function MatrixArtifactCard({ draft, pending, review }: { draft: FederatedArtifactDraft; pending: boolean; review(decision: "save" | "dismiss"): void }) {
  return <article className="friends-card" data-testid="matrix-agent-artifact-draft">
    <strong>{draft.title}</strong>
    {draft.state === "saved" ? <small>已保存到 Libraries</small> : <>
      <small>审核要保存的文档与代码</small>
      {draft.files.map(file => <details key={file.path} data-testid="matrix-agent-artifact-file">
        <summary>{file.path}</summary><pre className="matrix-agent-text">{file.text}</pre>
      </details>)}
      <div className="friends-actions">
        <button type="button" className="friends-button primary" data-testid="matrix-agent-artifact-save" disabled={pending} onClick={() => review("save")}>保存到 Libraries</button>
        <button type="button" className="friends-text" data-testid="matrix-agent-artifact-dismiss" disabled={pending} onClick={() => review("dismiss")}>忽略</button>
      </div>
    </>}
  </article>;
}

function changedLines(beforeText: string, text: string) {
  const before = beforeText.split("\n"), after = text.split("\n");
  let start = 0, end = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  while (start + end < Math.min(before.length, after.length) && before.at(-end - 1) === after.at(-end - 1)) end++;
  return { line: start + 1, removed: before.slice(start, before.length - end), added: after.slice(start, after.length - end) };
}

export function MatrixWorkspaceEditCard({ draft, pending, preview, review }: {
  draft: FederatedWorkspaceEdit; pending: boolean; preview(): Promise<FederatedWorkspaceEdit | undefined>; review(decision: "apply" | "dismiss"): void;
}) {
  const [patch, setPatch] = useState<ReturnType<typeof changedLines>>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  async function load() {
    setLoading(true); setError(false);
    try {
      const latest = await preview();
      if (latest?.version !== draft.version || latest.beforeText === undefined || latest.text === undefined) throw new Error("草稿已更新");
      setPatch(changedLines(latest.beforeText, latest.text));
    } catch { setError(true); }
    finally { setLoading(false); }
  }

  return <article className="friends-card" data-testid="matrix-agent-workspace-edit">
    <strong className="matrix-agent-text">{draft.path}</strong>
    <small>{draft.agentName} · {draft.requesterMxid} 的调用 · 基于第 {draft.baseRevision} 版</small>
    {draft.state === "applied" ? <small>已保存为第 {draft.appliedRevision} 版</small> : <>
      {draft.state === "conflict" && <p role="status" data-testid="matrix-agent-workspace-edit-conflict">
        {draft.currentRevision ? `文件已经更新到第 ${draft.currentRevision} 版。` : "文件版本已经变化。"}当前版本已保留，可查看草稿并手动合并。
      </p>}
      <details onToggle={event => { if (event.currentTarget.open && !patch && !loading) void load(); }}>
        <summary data-testid="matrix-agent-workspace-edit-preview">查看修改</summary>
        {loading && <small role="status">正在读取草稿</small>}
        {error && <button type="button" className="friends-text" onClick={() => void load()}>重新读取草稿</button>}
        {patch && <div className="matrix-workspace-patch" data-testid="matrix-agent-workspace-edit-patch">
          <small>从第 {patch.line} 行开始</small>
          {patch.removed.length > 0 && <div><small>原文片段</small><pre>{patch.removed.join("\n")}</pre></div>}
          {patch.added.length > 0 && <div><small>替换片段</small><pre>{patch.added.join("\n")}</pre></div>}
        </div>}
      </details>
      <div className="friends-actions">
        {draft.state === "proposed" && <button type="button" className="friends-button primary" data-testid="matrix-agent-workspace-edit-apply"
          disabled={pending || !patch} onClick={() => review("apply")}>应用修改</button>}
        <button type="button" className="friends-text" data-testid="matrix-agent-workspace-edit-dismiss" disabled={pending} onClick={() => review("dismiss")}>忽略</button>
      </div>
    </>}
  </article>;
}

export function MatrixGroupAgentPanel({ roomId, act, bridge, onClose, onOpenAgent, onOpenRoom }: AgentRoom & {
  onClose(): void; onOpenAgent(target: MatrixAgentTarget): void; onOpenRoom(roomId: string): void;
}) {
  const [view, setView] = useState<FederatedGroupAgents>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++version.current;
    const result = await act({ action: "group-agent-view", roomId }).catch(() => undefined);
    if (current === version.current) setView(result?.groupAgents);
  }, [act, roomId]);
  useEffect(() => {
    const load = () => void refresh();
    load();
    const unsubscribe = bridge?.onMatrixChanged?.(load);
    const timer = window.setInterval(load, 8000);
    return () => { version.current++; unsubscribe?.(); window.clearInterval(timer); };
  }, [bridge, refresh]);

  async function perform(command: MatrixCommand) {
    setPending(true); setError("");
    try {
      const result = await act(command);
      if (command.action === "friend-request" && result.activeRoomId) { onOpenRoom(result.activeRoomId); return; }
      await refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "暂时无法完成操作");
    } finally { setPending(false); }
  }

  return <Modal title="群 Agent" className="im-dialog im-friends-center matrix-group-agent-dialog" onClose={onClose}>
    <div className="friends-panel matrix-group-agents" data-testid="matrix-group-agent-panel">
      {!view?.ready ? <p className="matrix-group-agent-hint" role="status">正在核对群成员和设备…</p> : <>
        {view.offers.length > 0 && <ul className="matrix-group-agent-offers">
          {view.offers.map(({ ownerMxid, agentId, channelRoomId, card }) => <li className="matrix-group-agent-offer" key={JSON.stringify([ownerMxid, agentId])} data-testid="matrix-group-agent-offer">
            {card
              ? <Avatar contact={{ id: card.targetKey, name: card.name, kind: "agent", color: card.avatar?.palette ?? "teal", avatar: card.avatar }} size="small" />
              : <span className="matrix-group-agent-placeholder" aria-hidden="true"><Bot size={17} /></span>}
            <div className="matrix-group-agent-identity">
              <strong>{card?.name ?? (channelRoomId ? "等待分享并核验名片" : "尚未建立好友通道")}</strong>
              <small title={ownerMxid}>{ownerMxid}</small>
              {card && channelRoomId && card.availability !== "ready" && <small>暂不可用</small>}
            </div>
            {card && channelRoomId && card.availability === "ready" ? <button type="button" className="friends-button" data-testid="matrix-group-agent-call"
              onClick={() => onOpenAgent({ roomId: channelRoomId, groupRoomId: roomId, publicationId: card.publicationId, targetKey: card.targetKey, name: card.name, avatar: card.avatar })}>私密调用</button>
              : !channelRoomId && <button type="button" className="friends-button" disabled={pending} data-testid="matrix-group-agent-friend"
                onClick={() => void perform({ action: "friend-request", mxid: ownerMxid })}>建立好友通道</button>}
          </li>)}
        </ul>}
        {view.reviews.length > 0 && <section className="matrix-group-agent-section" aria-label="待审批">
          <h3>待审批</h3>
          {view.reviews.map(({ channelRoomId, agentName, request }) => <MatrixApprovalCard key={request.id} request={request} agentName={agentName} pending={pending}
            decide={(decision, workspaceFiles) => void perform({ action: "agent-decide", roomId: channelRoomId, groupRoomId: roomId, requestKey: request.id, version: request.version, decision,
              ...(workspaceFiles?.length ? { workspaceFiles } : {}) })} />)}
        </section>}
        {view.grants.length > 0 && <details className="matrix-group-agent-section"><summary>现有授权</summary>
          {view.grants.map(({ channelRoomId, agentName, requesterMxid, grant }) => <MatrixGrantCard key={grant.id} grant={grant} pending={pending} subject={`${agentName} · ${requesterMxid}`}
            revoke={() => void perform({ action: "agent-revoke", roomId: channelRoomId, groupRoomId: roomId, grantId: grant.id, version: grant.version })} />)}
        </details>}
        {view.artifacts.map(({ channelRoomId, draft }) => <MatrixArtifactCard key={draft.id} draft={draft} pending={pending}
          review={decision => void perform({ action: "agent-artifact-review", roomId: channelRoomId, groupRoomId: roomId, draftId: draft.id, version: draft.version, decision })} />)}
        {view.workspaceEdits?.map(({ channelRoomId, draft }) => <MatrixWorkspaceEditCard key={`${draft.id}:${draft.version}`} draft={draft} pending={pending}
          preview={async () => (await act({ action: "agent-workspace-edit-preview", roomId: channelRoomId, groupRoomId: roomId, draftId: draft.id })).workspaceEdit}
          review={decision => void perform({ action: "agent-workspace-edit-review", roomId: channelRoomId, groupRoomId: roomId, draftId: draft.id, version: draft.version, decision })} />)}
        {view.canManage && view.own.length > 0 && <section className="matrix-group-agent-section" aria-label="我的 Agent">
          <h3>我的 Agent</h3>
          {view.own.map(agent => <div className="friends-row" key={agent.agentId} data-testid="matrix-group-agent-own">
            <span><strong>{agent.name}</strong><small>{agent.enabled ? "已在群里启用" : "可启用"}</small></span>
            <button type="button" className="friends-button" data-testid="matrix-group-agent-set" disabled={pending}
              onClick={() => void perform({ action: "group-agent-set", roomId, agentId: agent.agentId, enabled: !agent.enabled })}>{agent.enabled ? "停用" : "启用"}</button>
          </div>)}
        </section>}
        {!view.canManage && view.own.some(agent => agent.enabled) && <p>群管理员可以调整展示。</p>}
        {!view.offers.length && !view.reviews.length && !view.grants.length && !view.artifacts.length && !view.workspaceEdits?.length && !(view.canManage && view.own.length) && <p className="matrix-group-agent-hint">群里还没有可用的 Agent。</p>}
      </>}
      {error && <p className="friends-error" role="alert">{error}</p>}
    </div>
  </Modal>;
}

export function MatrixAgentChat({ target, groupTitle, owner, callerAccount, callerDeviceId, labelTarget, act, bridge, onBack, onImported }: Omit<AgentRoom, "roomId"> & {
  target: MatrixAgentTarget; groupTitle?: string; owner?: { name: string; mxid: string }; callerAccount?: string; callerDeviceId?: string; labelTarget?: string; onBack(): void; onImported(contactId: string): void;
}) {
  const { roomId, publicationId, targetKey, groupRoomId } = target;
  const { view, perform, pending, error } = useRoomAgents({ roomId, act, bridge }, true, targetKey, groupRoomId);
  const [purpose, setPurpose] = useState("");
  const [checklist, setChecklist] = useState<MatrixAgentChecklist>();
  const [readingChecklist, setReadingChecklist] = useState(false);
  const [checklistError, setChecklistError] = useState("");
  const checklistPicker = useRef<HTMLInputElement>(null);
  const [shareAcknowledged, setShareAcknowledged] = useState(false);
  const [profileAnchor, setProfileAnchor] = useState<HTMLButtonElement | null>(null);
  const [identityOpen, setIdentityOpen] = useState(false);
  const [copyError, setCopyError] = useState("");
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const nearBottom = useRef(true);
  const [attempt, setAttempt] = useState<Draft>();
  const inFlight = useRef(false);
  const timeline = useRef<HTMLDivElement>(null);
  const card = view?.cards.find(item => item.targetKey === targetKey);
  const avatar = card?.avatar ?? (view?.ready ? null : target.avatar);
  const contact = { id: targetKey, kind: "agent" as const, name: card?.name ?? target.name, color: avatar?.palette ?? "teal", avatar };
  const portrait = <Avatar contact={contact} size="small" />;
  const ownerLabel = owner ? `${owner.name} 的 Agent` : "好友的 Agent";
  const identityShared = !groupRoomId && Boolean(card?.identityFiles?.length || view?.identityOutbox.length);
  const calls = view?.outgoing.filter(call => call.targetKey === targetKey) ?? [];
  const last = calls.at(-1);
  useEffect(() => {
    if (attempt && !pending && calls.some(call => call.id === attempt.requestId)) setAttempt(undefined);
  }, [attempt, calls, pending]);
  const waiting = !groupRoomId && last && (last.state === "pending" || (last.state === null && !!last.sentAt));
  const application = !groupRoomId && (!last || last.state === "denied" || last.state === "revoked" || last.state === "expired");
  const binding = callerAccount ? { expectedAccount: callerAccount, expectedDeviceId: callerDeviceId } : {};
  const canPickChecklist = Boolean(bridge && callerAccount && callerDeviceId && !groupRoomId);
  const requestText = matrixAgentRequestText(purpose, canPickChecklist ? checklist : undefined);
  const requestTooLong = requestText.length > matrixAgentRequestLimit;
  const sharedDirect = !groupRoomId && card?.ownerReadable === true;
  const hasSharedCalls = calls.some(call => call.ownerReadable);
  const needsShareAcknowledgement = sharedDirect && !hasSharedCalls;
  const canShareOwnerActivity = !sharedDirect || !needsShareAcknowledgement || shareAcknowledged;
  const canSend = card?.availability === "ready" && canShareOwnerActivity && !waiting && !pending &&
    !attempt && !readingChecklist && !requestTooLong && Boolean(requestText);
  useEffect(() => {
    if (timeline.current && nearBottom.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [attempt?.requestId, last?.id, last?.state, last?.result]);

  async function selectChecklist(file?: File) {
    if (!file || !canPickChecklist || waiting || pending || readingChecklist) return;
    setReadingChecklist(true);
    setChecklist(undefined);
    setChecklistError("");
    try { setChecklist(await readMatrixAgentChecklist(file)); }
    catch (failure) { setChecklistError(failure instanceof Error ? failure.message : "暂时无法读取清单"); }
    finally { setReadingChecklist(false); }
  }

  async function transmit(command: Draft) {
    if (inFlight.current || !canShareOwnerActivity || card?.availability !== "ready") return;
    inFlight.current = true;
    try {
      if (await perform({ ...command, ...binding })) setAttempt(undefined);
      void act({ action: "status" }).catch(() => {});
    } finally {
      inFlight.current = false;
    }
  }

  function send() {
    if (!canSend || inFlight.current) return;
    const command: Draft = {
      action: "agent-call", roomId, groupRoomId, publicationId, targetKey, requestId: crypto.randomUUID(),
      purpose: requestText, ownerReadable: sharedDirect ? true : undefined,
    };
    nearBottom.current = true;
    setAttempt(command);
    setPurpose("");
    setChecklist(undefined);
    void transmit(command);
  }

  return <>
    <header className="im-header im-conversation-header">
      <button className="im-icon" type="button" aria-label={groupRoomId ? "返回群聊" : "返回好友会话"} data-testid="matrix-agent-chat-back" onClick={onBack}><ArrowLeft size={20} /></button>
      <ConversationIdentity name={contact.name} portrait={portrait} testId="matrix-agent-profile-open"
        status={groupRoomId ? `${groupTitle ?? "群 Agent"} · 私密调用` : ownerLabel}
        className="im-chat-contact-trigger" onOpen={setProfileAnchor} />
    </header>
    {profileAnchor && <Modal title="Agent 资料" className="im-dialog matrix-contact-popover" anchor={profileAnchor} onClose={() => setProfileAnchor(null)}>
      <article className="matrix-contact-card profile-card-surface" data-testid="matrix-agent-profile">
        <header className="matrix-profile-hero profile-card-header">
          <ContactSummary contact={contact}>
            <p dir="auto" data-testid="matrix-agent-profile-owner">{ownerLabel}</p>
            {owner && <p className="matrix-agent-owner-id" dir="ltr" data-testid="matrix-agent-profile-owner-id">{owner.mxid}</p>}
            <ContactLabels target={labelTarget} />
          </ContactSummary>
          <button className="im-primary" type="button" data-testid="matrix-agent-profile-back" onClick={() => {
            setProfileAnchor(null);
            requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
          }}>返回对话</button>
        </header>
        <div className="matrix-agent-profile-access">
          <strong>{card?.availability === "ready" ? card.capability === "read-only" ? "只读协作" : groupRoomId ? "可在群中调用" : "可申请对话" :
            view?.ready ? "当前不可用" : "正在核对可用状态"}</strong>
          {card?.availability === "ready" && !groupRoomId && <p>是否授权由主人决定，发出的问题可能需要再次审批。</p>}
          {card && card.skills.length > 0 && <ul className="friends-directory-skills" aria-label="已公开技能">
            {card.skills.map(skill => <li key={skill}>{skill}</li>)}
          </ul>}
          {identityShared && <button className="im-text-button" type="button" data-testid="matrix-agent-identity-open"
            onClick={() => { setProfileAnchor(null); setIdentityOpen(true); }}>查看已分享的身份文件</button>}
        </div>
      </article>
    </Modal>}
    {identityOpen && <IdentityEditor roomId={roomId} card={card} outbox={view?.identityOutbox ?? []} perform={perform} pending={pending} error={error}
      templateRuntimes={view?.templateRuntimes} act={act} onImported={onImported} onClose={() => setIdentityOpen(false)} />}
    <div className="im-timeline matrix-agent-timeline" ref={timeline} data-testid="matrix-agent-chat" aria-live="polite"
      onScroll={event => { const node = event.currentTarget; nearBottom.current = node.scrollHeight - node.clientHeight - node.scrollTop < 100; }}>
      {!calls.length && !groupRoomId && card?.availability === "ready" && <div className="matrix-agent-welcome">
        <span className="matrix-agent-lock"><LockKeyhole size={20} aria-hidden="true" /></span>
        <h2>与 {card.name} 对话</h2>
        <p>写下你的第一个问题。对方同意后，Agent 才会收到并回复。</p>
      </div>}
      {calls.map(call => <div className="matrix-agent-turn" key={call.id} data-testid="matrix-agent-call-result">
        <ChatBubble incoming={false} label="你的消息" testId="im-message" messageId={call.id}>
          <RichText text={call.purpose} />
        </ChatBubble>
        {call.state !== "succeeded" && <p className="matrix-agent-delivery" data-approval-state={call.state ?? undefined} role="status">
          {callDeliveryText(call)}
        </p>}
        {call.result && <ChatBubble incoming label={`${call.agentName} 的回复`} testId="im-message" messageId={`${call.id}-reply`} contactId={targetKey}
          avatar={<button type="button" className="im-peer-message-contact" data-testid="matrix-agent-message-profile"
            aria-label={`查看 ${call.agentName} 的资料`} aria-haspopup="dialog" onClick={event => setProfileAnchor(event.currentTarget)}>{portrait}</button>}
          actions={<div className="im-message-actions"><CopyMessageButton text={call.result} onError={setCopyError} onCopied={() => setCopyError("")} /></div>}>
          <strong className="matrix-agent-result-author" data-testid="matrix-agent-result-author">{call.agentName}</strong>
          <div data-testid="matrix-agent-result-text"><RichText text={call.result} /></div>
          {call.projectSave ? <small className="im-field-hint" data-testid="matrix-agent-project-receipt">
            已保存到 {call.projectSave.projectName} · {call.projectSave.filename}
          </small> : bridge && callerAccount && !groupRoomId && view?.ready && call.state === "succeeded" &&
            <button type="button" className="im-text-button" data-testid="matrix-agent-project-save" disabled={pending}
              onClick={() => void perform({ action: "agent-project-save", roomId, requestId: call.id, targetKey, ...binding })}>
              保存到我的项目
            </button>}
        </ChatBubble>}
        {view?.ready && call.canRetry !== false && (!call.state || retryableCallStates.includes(call.state)) && Date.now() - call.createdAt <= 86_400_000 &&
          (!call.sentAt || Date.now() - call.sentAt >= 30_000) &&
          <button type="button" className="im-text-button matrix-agent-retry" data-testid="matrix-agent-retry" disabled={pending}
            onClick={() => void perform({ action: "agent-call", roomId, groupRoomId, requestId: call.id, publicationId, targetKey, purpose: call.purpose, ownerReadable: call.ownerReadable, ...binding })}>{call.state ? "重新获取状态" : "重试发送"}</button>}
      </div>)}
      {attempt && !calls.some(call => call.id === attempt.requestId) && <ChatBubble incoming={false} label="待发消息" testId="matrix-agent-pending-message">
        <p className="im-pending-chat-text">{attempt.purpose}</p>
        <p className="im-message-notice" role="status">{pending ? "发送中…" : "发送尚未确认"}</p>
        {!pending && <>
          <button className="im-text-button" type="button" onClick={() => void transmit(attempt)}>重试发送</button>
          <button className="im-text-button" type="button" onClick={() => setAttempt(undefined)}>移除待发送消息</button>
        </>}
      </ChatBubble>}
    </div>
    <div className="im-composer-area">
      {(error || copyError || checklistError || requestTooLong) && <p className="im-error" role="alert">
        {error || copyError || checklistError || "清单正文和消息合计最多 2000 字符"}
      </p>}
      {!groupRoomId && (sharedDirect || hasSharedCalls) && <div className="im-composer-hint" data-testid="matrix-agent-owner-disclosure">
        {owner?.name ?? "这位好友"}可以查看你在本次确认后发送的消息和 Agent 的回复。
        {needsShareAcknowledgement && <label className="matrix-agent-consent">
          <input type="checkbox" data-testid="matrix-agent-owner-consent" checked={shareAcknowledged}
            onChange={event => setShareAcknowledged(event.target.checked)} />
          我同意向 Agent 的主人共享接下来的对话
        </label>}
      </div>}
      {!groupRoomId && card?.availability === "ready" && !sharedDirect && <p className="im-composer-hint">
        这台设备暂不支持共享 Agent 活动。需要授权时，好友可以在审批中查看发出的请求。
      </p>}
      {card?.availability === "ready" ? <>
        {canPickChecklist && checklist && <section className="matrix-agent-checklist" data-testid="matrix-agent-checklist-preview">
          <div><strong>{checklist.name}</strong><button type="button" className="im-text-button" data-testid="matrix-agent-checklist-remove"
            disabled={pending || readingChecklist} onClick={() => { setChecklist(undefined); setChecklistError(""); }}>移除</button></div>
          <pre>{checklist.text}</pre>
          <small>正文会随消息发给对方。需要审批时，对方可以在审批中看到正文。</small>
        </section>}
        <form data-testid="matrix-agent-call-form" onSubmit={event => { event.preventDefault(); void send(); }}>
          <ChatComposer tools={<>
            {canPickChecklist && <>
              <input hidden type="file" accept=".txt,.md" ref={checklistPicker} data-testid="matrix-agent-checklist-file"
                onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; void selectChecklist(file); }} />
              <button type="button" className="im-text-button" data-testid="matrix-agent-checklist-open"
                disabled={Boolean(waiting) || pending || readingChecklist} onClick={() => checklistPicker.current?.click()}>加入清单</button>
            </>}
            <ComposerEmojiButton input={composerInput} onChange={setPurpose} disabled={Boolean(waiting)} />
          </>} send={<ChatSendButton testId="matrix-agent-call-submit" label={application ? "发送对话申请" : "发送消息"} disabled={!canSend} sending={pending} />}>
            <textarea ref={composerInput} aria-label={`给 ${card.name} 的消息`} placeholder={waiting ? "对方同意后可以继续对话" : application ? calls.length ? "写下要再次申请的问题…" : "写下第一个问题…" : "发送消息…"}
              data-testid="matrix-agent-call-purpose" value={purpose} maxLength={matrixAgentRequestLimit} rows={1} disabled={Boolean(waiting)}
              onChange={event => setPurpose(event.target.value)} onKeyDown={submitComposerOnEnter} />
          </ChatComposer>
        </form>
      </> : <p className="im-composer-hint">{view?.ready ? "这个 Agent 当前不可用。" : "正在同步好友设备与 Agent 权限…"}</p>}
    </div>
  </>;
}

function IdentityEditor({ roomId, card, outbox, perform, pending, error, templateRuntimes, act, onImported, onClose }: {
  roomId: string; card?: FederatedRemoteAgentCard; outbox: AgentIdentityOutbox[]; perform(command: MatrixAgentCommand): Promise<boolean>;
  pending: boolean; error: string; templateRuntimes?: AgentTemplateRuntime[]; act: MatrixAction; onImported(contactId: string): void; onClose(): void;
}) {
  const [importOpen, setImportOpen] = useState(false);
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
      {card?.allowTemplateImport && !importOpen && <button type="button" className="friends-button" data-testid="matrix-agent-template-open"
        disabled={pending} onClick={() => setImportOpen(true)}>用作模板</button>}
      {importOpen && (card?.allowTemplateImport ? <AgentTemplateForm roomId={roomId} card={card} runtimes={templateRuntimes ?? []} act={act}
        onImported={contactId => { onClose(); onImported(contactId); }} onCancel={() => setImportOpen(false)} />
        : <p role="status">模板已撤回，请重新打开名片查看。</p>)}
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

function AgentTemplateForm({ roomId, card, runtimes, act, onImported, onCancel }: {
  roomId: string; card: FederatedRemoteAgentCard; runtimes: AgentTemplateRuntime[]; act: MatrixAction;
  onImported(contactId: string): void; onCancel(): void;
}) {
  const [name, setName] = useState(card.name);
  const [templateKey] = useState(card.templateKey ?? "");
  const [runtime, setRuntime] = useState<AgentTemplateRuntime["id"] | "">(runtimes.length === 1 ? runtimes[0]!.id : "");
  const [files, setFiles] = useState(() => (card.identityFiles ?? []).map(({ path, revision, shareId }) => ({ path, revision, shareId })));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<{ signature: string; requestId: string } | undefined>(undefined);
  const stale = !templateKey || card.templateKey !== templateKey;
  const runtimeAvailable = runtime && runtimes.some(item => item.id === runtime);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !runtimeAvailable || !runtime || !name.trim() || !files.length || stale) return;
    const draft = { publicationId: card.publicationId, targetKey: card.targetKey, templateKey, name: name.trim(), localAgentId: runtime, files };
    const signature = JSON.stringify(draft);
    const requestId = attempt.current?.signature === signature ? attempt.current.requestId : crypto.randomUUID();
    attempt.current = { signature, requestId };
    const input: AgentTemplateImport = { ...draft, requestId };
    setPending(true); setError("");
    try {
      const receipt = await act({ action: "agent-template-import", roomId, input });
      if (!receipt.importedAgent) throw new Error("创建结果待确认，请重试");
      onImported(receipt.importedAgent.contactId);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "暂时无法创建 Agent");
    } finally { setPending(false); }
  }

  return <form className="friends-card" data-testid="matrix-agent-template-form" onSubmit={event => void submit(event)}>
    <label>新 Agent 名称 <input data-testid="matrix-agent-template-name" value={name} maxLength={80} disabled={pending} onChange={event => setName(event.target.value)} /></label>
    <label>本机运行器 <select data-testid="matrix-agent-template-runtime" value={runtime} disabled={pending} onChange={event => setRuntime(event.target.value as AgentTemplateRuntime["id"] | "")}>
      <option value="">选择运行器</option>{runtimes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    {!runtimes.length && <small>请先在本机连接并登录一个支持的运行器。</small>}
    <fieldset className="friends-options" disabled={pending}>
      <legend>导入的身份文件</legend>
      {card.identityFiles?.map(({ path, revision, shareId }) => <label key={path}>
        <input type="checkbox" data-testid="matrix-agent-template-file" checked={files.some(file => file.path === path && file.revision === revision && file.shareId === shareId)}
          onChange={event => setFiles([...files.filter(file => file.path !== path), ...(event.target.checked ? [{ path, revision, shareId }] : [])])} />{path} · 第 {revision} 版
      </label>)}
    </fieldset>
    {stale && <small role="status">模板版本已变化，请重新打开并核对要导入的文件。</small>}
    {error && <p className="friends-error" role="alert">{error}</p>}
    <div className="friends-actions">
      <button type="submit" className="friends-button primary" data-testid="matrix-agent-template-create" disabled={pending || !name.trim() || !runtimeAvailable || !files.length || stale}>创建本机 Agent</button>
      <button type="button" className="friends-text" disabled={pending} onClick={onCancel}>取消</button>
    </div>
  </form>;
}
