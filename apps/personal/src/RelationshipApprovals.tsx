import { useState } from "react";
import { api } from "./api";
import { OwnerPermissionReview } from "./ArtifactOwnerReview";
import { ProposalCard, proposalLabel } from "./CreationCard";
import { MatrixApprovalCard, MatrixApprovalHistory, MatrixArtifactCard, MatrixWorkspaceEditCard } from "./MatrixAgents";
import { MatrixInvitationCard, matrixRoomName, type MatrixAction } from "./MatrixConversations";
import type { FriendsState } from "./Friends";
import { useFriendsAccount } from "./FriendsAccount";
import { readFriendDecision, type FriendDecision, type FriendDecisionReply } from "./friend-api";
import { applyFriendDecision } from "./friends-account-state";
import type { FederatedApproval } from "./federated-agent-contract";
import { isMatrixInvitation, isMatrixOutgoingRequest, type MatrixCommand, type MatrixRoomSummary, type MatrixSnapshot } from "./matrix-contract";
import type { CapabilityRequest, Contact, CreationProposal } from "./types";

type Category = "people" | "groups" | "agents";
type State = "incoming" | "outgoing" | "history";
export type CollaborationApprovals = {
  threadId: string; title: string;
  proposals: (CreationProposal & { createdAt?: string; decidedAt?: string; contentRestricted?: boolean })[];
  permissionRequests: (Pick<CapabilityRequest, "id" | "requestedBy"> & { state?: string; createdAt?: string; decidedAt?: string; revokedAt?: string })[];
};
type Origin =
  | { source: "friends"; action?:
      { action: "respond"; code: string; version: number } | { action: "group-answer"; groupId: string } }
  | { source: "invitation"; room: MatrixRoomSummary }
  | { source: "federated"; request: FederatedApproval }
  | { source: "proposal"; threadId: string; proposal: CollaborationApprovals["proposals"][number] }
  | { source: "permission"; threadId: string; requestId: string };
export type RelationshipApproval = {
  id: string; account: string; category: Category; label?: string; state: State; title: string;
  description: string; status: string; agentId?: string; actor?: string; requestText?: string; matrixId?: string;
  occurredAt?: string | number; timeLabel?: string;
} & Origin;

const categories = { people: "好友申请", groups: "群聊邀请", agents: "Agent 授权" };

export function relationshipApprovals(friends?: FriendsState, matrix?: MatrixSnapshot, agentApprovals: readonly FederatedApproval[] = [],
  collaboration: readonly CollaborationApprovals[] = [], contacts: readonly Contact[] = []): RelationshipApproval[] {
  const result: RelationshipApproval[] = [];
  for (const group of collaboration) {
    for (const proposal of group.proposals) {
      const history = proposal.state === "approved" || proposal.state === "rejected";
      result.push({ id: `proposal:${proposal.id}`, account: "local", source: "proposal", category: "groups", label: proposalLabel(proposal),
        state: history ? "history" : "incoming", status: proposal.state === "approved" ? "已同意" : proposal.state === "rejected" ? "已拒绝" : "待你决定",
        title: proposal.title, requestText: proposal.goal, description: group.title, threadId: group.threadId, proposal,
        occurredAt: proposal.decidedAt ?? proposal.createdAt, timeLabel: proposal.decidedAt ? "处理时间" : "申请时间" });
    }
    for (const request of group.permissionRequests) {
      const sender = contacts.find(contact => contact.id === request.requestedBy)?.name ?? "Agent";
      const status = request.state === "approved" ? "已同意" : request.state === "rejected" ? "已拒绝" : request.state === "revoked" ? "已撤销" : "待你决定";
      result.push({ id: `permission:${request.id}`, account: "local", source: "permission", category: "groups", label: "额外权限",
        state: status === "待你决定" ? "incoming" : "history", status, title: "申请额外权限", actor: sender,
        description: group.title, threadId: group.threadId, requestId: request.id, agentId: request.requestedBy,
        occurredAt: request.revokedAt ?? request.decidedAt ?? request.createdAt,
        timeLabel: request.revokedAt ? "撤销时间" : request.decidedAt ? "处理时间" : "申请时间" });
    }
  }
  const profile = friends?.profile;
  if (profile && (!friends.auth?.required || friends.auth.signedIn)) {
    for (const relationship of friends.relationships) {
      if (relationship.state === "removed") continue;
      const { person, direction, version } = relationship;
      const state = relationship.state === "pending" ? direction : "history";
      const status = { pending: direction === "incoming" ? "待你决定" : "等待对方接受",
        accepted: "已成为好友", declined: "已拒绝", withdrawn: "已撤回" }[relationship.state];
      result.push({ id: `friend:${profile.code}:${person.code}`, account: profile.code, source: "friends", category: "people", state, status,
        title: direction === "incoming" ? "申请加你为好友" : "你发出的好友申请",
        actor: person.name, description: `${person.code}${relationship.source === "invite" ? " · 通过邀请链接" : ""}`,
        occurredAt: relationship.updatedAt, timeLabel: state === "history" ? "最近更新" : "申请时间",
        ...(state !== "history" && { action: { action: "respond", code: person.code, version } }) });
    }
    for (const room of friends.rooms ?? []) {
      if (room.membership !== "invited") continue;
      const inviter = friends.relationships.find(item => item.person.code === room.owner)?.person.name ?? room.owner;
      result.push({ id: `friend-group:${profile.code}:${room.id}`, account: profile.code, source: "friends", category: "groups",
        state: "incoming", status: "待你决定", title: `加入「${room.title}」`,
        actor: inviter, description: "好友群聊", action: { action: "group-answer", groupId: room.id } });
    }
  }
  const account = matrix?.account?.mxid;
  if (!matrix || !account) return result;
  for (const room of matrix.rooms) {
    const incoming = isMatrixInvitation(room);
    if (!incoming && !isMatrixOutgoingRequest(room)) continue;
    const category = room.kind === "contact" ? "people" : "groups";
    result.push({ id: `matrix-invitation:${account}:${room.id}`, account, source: "invitation", room, category,
      state: incoming ? "incoming" : "outgoing", status: incoming ? "待你决定" : "等待对方接受",
      title: category === "people" ? incoming ? `${room.title} 申请加你为好友` : `你向 ${room.title} 发送的好友申请` : `加入「${room.title}」`,
      actor: category === "people" ? matrixRoomName(room) : room.inviterMxid,
      description: category === "people" ? "Matrix 私聊" : "Matrix 群聊", requestText: room.invitationNote,
      matrixId: room.inviterMxid || room.peerMxid });
  }
  const rooms = new Map(matrix.rooms.map(room => [room.id, room]));
  for (const request of agentApprovals) {
    const id = request.kind === "call" ? request.request.id : request.kind === "outgoing-call" ? request.call.id : request.kind === "identity" ? request.proposal.id : request.draft.id;
    const conversation = request.groupRoomId ? rooms.get(request.groupRoomId)?.title ?? "Matrix 群聊" : "Matrix 私聊";
    const channel = rooms.get(request.channelRoomId);
    const actor = channel?.peerMxid === request.requesterMxid ? matrixRoomName(channel) : request.requesterMxid;
    const title = request.kind === "outgoing-call" ? `申请使用 ${request.call.agentName}` : request.kind === "call" ? `申请使用 ${request.agentName}` : request.kind === "identity" ? `修改 ${request.agentName} 的角色文件`
      : request.kind === "workspace" ? `修改 ${request.draft.agentName} 的工作区文件` : `保存「${request.draft.title}」`;
    const agentId = request.kind === "call" ? request.request.agentId : request.kind === "identity" ? request.proposal.agentId
      : request.kind === "workspace" ? request.draft.agentId : request.kind === "artifact" ? request.agentId : undefined;
    const outgoing = request.kind === "outgoing-call";
    const decision = request.kind === "call" ? request.decision : undefined;
    const state = decision ? "history" : outgoing ? "outgoing" : "incoming";
    const status = decision ? (decision.action === "allow" ? "已同意" : "已拒绝") : outgoing ? "等待对方处理" : "待你决定";
    const occurredAt = request.kind === "call" ? decision?.decidedAt ?? request.request.receivedAt : outgoing ? request.call.sentAt ?? undefined : undefined;
    const requestText = request.kind === "call" ? request.request.purpose : outgoing ? request.call.purpose : undefined;
    result.push({ id: `matrix-agent:${account}:${request.kind}:${id}`, account, source: "federated", request,
      category: "agents", state, status, title, actor, description: conversation, requestText, occurredAt, matrixId: request.requesterMxid,
      timeLabel: decision ? "处理时间" : outgoing ? "发送时间" : "申请时间", agentId });
  }
  return result;
}

export function RelationshipApprovalDetail({ entry, contacts, matrix, refresh, openMatrixRoom, onResolved }: {
  entry: RelationshipApproval; contacts: Contact[]; matrix: MatrixAction; refresh(): Promise<unknown>; openMatrixRoom(id: string): void; onResolved(message: string): void;
}) {
  const [pending, setPending] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [error, setError] = useState("");
  const act = (command: MatrixCommand) => matrix({ ...command, expectedAccount: entry.account });
  const { getSnapshot, setState, refresh: refreshFriends } = useFriendsAccount();
  async function perform(work: () => Promise<string | undefined>, reconcile: () => unknown = refresh) {
    setPending(true);
    setError("");
    try {
      const message = await work();
      if (message) onResolved(message);
    }
    catch (failure) {
      setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "暂时无法处理，请重试");
    } finally {
      try { await reconcile(); }
      finally { setPending(false); }
    }
  }
  const post = (decision: Exclude<FriendDecision, "remove"> | "join") => {
    if (entry.source !== "friends" || !entry.action) return;
    const action = entry.action;
    if (action.action === "respond" && decision !== "join") {
      const before = getSnapshot();
      void perform(async () => {
        const reply = await api<FriendDecisionReply>("/friends", { ...action, decision, expectedProfileCode: entry.account });
        const { state: current, browserAuthEpoch } = getSnapshot();
        if (!current || current.profile?.code !== entry.account || current.origin !== before.state?.origin ||
            browserAuthEpoch !== before.browserAuthEpoch || (current.auth?.required && !current.auth.signedIn)) return;
        const receipt = readFriendDecision(reply, action.code, action.version, decision);
        setState(state => applyFriendDecision(state, entry.account, receipt));
        return decision === "accept" ? "已添加好友" : decision === "withdraw" ? "已撤回申请" : "已拒绝请求";
      }, () => { void refreshFriends({ fresh: true }); });
    } else {
      void perform(async () => {
        await api("/friends", { ...action, decision, expectedProfileCode: entry.account });
        return decision === "join" ? "已加入群聊" : "已拒绝请求";
      });
    }
  };
  const respond = (command: MatrixCommand) => void perform(async () => {
    const snapshot = await act(command);
    if (command.action === "accept") {
      const room = snapshot.rooms.find(room => room.id === command.roomId);
      if (room?.membership === "join" && (room.kind !== "contact" || room.accepted)) {
        openMatrixRoom(room.primaryContactRoomId ?? room.id);
        return room.kind === "contact" ? "已添加好友" : "已加入会话";
      }
      return "正在确认邀请";
    }
    if (command.action === "agent-workspace-edit-review" && snapshot.agents?.workspaceEdits?.some(draft => draft.id === command.draftId && draft.state === "conflict")) {
      return "文件已变化，请核对冲突";
    }
    if (command.action === "agent-identity-review" && snapshot.agents?.identityRequests.some(proposal => proposal.id === command.proposalId && proposal.state === "conflict")) {
      return "角色文件已变化，修改需要重新提交";
    }
    if (command.action === "agent-decide") return command.decision === "deny" ? "已拒绝申请" : "已同意申请";
    return command.action === "leave" ? "已撤回申请" : command.action === "reject" ? "已拒绝邀请" : "已记录决定";
  });
  return <div className="im-approval-content im-relationship-approval" data-testid="im-approval-relationship-detail">
    <div className="im-approval-source">
      <div className="im-approval-sender"><div><span className="im-muted">{entry.label ?? categories[entry.category]} · {entry.status}</span><h2>{entry.title}</h2>
        <p>{[entry.actor, entry.description].filter(Boolean).join(" · ")}</p>
        {entry.matrixId && entry.actor !== entry.matrixId &&
          <details className="im-approval-technical" data-testid="im-approval-matrix-id">
            <summary data-testid="im-approval-matrix-id-toggle">Matrix 账号</summary><code>{entry.matrixId}</code>
          </details>}
      </div></div>
    </div>
    <div className="friends-panel im-relationship-controls">
      {entry.source === "friends" && entry.action && <div className="friends-actions">
        {entry.state === "outgoing" ? <button type="button" className="friends-button" disabled={pending} data-testid="im-approval-withdraw"
          onClick={() => post("withdraw")}>撤回申请</button> : <>
          <button type="button" className="friends-button primary" disabled={pending} data-testid="im-approval-accept"
            onClick={() => post(entry.category === "groups" ? "join" : "accept")}>{entry.category === "groups" ? "加入群聊" : "接受"}</button>
          <button type="button" className="friends-text" disabled={pending} data-testid="im-approval-decline" onClick={() => post("decline")}>拒绝</button>
        </>}
      </div>}
      {entry.source === "invitation" && (entry.state === "incoming"
        ? <MatrixInvitationCard showIdentity={false} room={entry.room} contacts={contacts} pending={pending} respond={respond} />
        : <button type="button" className="friends-button" disabled={pending} data-testid="im-approval-withdraw"
          onClick={() => respond({ action: "leave", roomId: entry.room.id, approvalMembership: "join" })}>撤回申请</button>)}
      {entry.source === "proposal" && (entry.proposal.contentRestricted
        ? <p className="friends-muted">{entry.proposal.goal}</p>
        : <ProposalCard key={entry.proposal.version} proposal={entry.proposal} contacts={contacts} refresh={refresh} onError={setError} onResolved={onResolved} />)}
      {entry.source === "permission" && <>
        <button type="button" className="friends-button primary" data-testid="artifact-permission-review" onClick={() => setPermissionOpen(true)}>{entry.state === "history" ? "查看权限记录" : "查看并审核权限"}</button>
        {permissionOpen && <OwnerPermissionReview requestId={entry.requestId} contacts={contacts} onClose={() => setPermissionOpen(false)} onChanged={refresh} onResolved={onResolved} />}
      </>}
      {entry.source === "federated" && <FederatedReview entry={entry.request} pending={pending} act={act} respond={respond} />}
      {pending && entry.source === "friends" && entry.category === "people" &&
        <p className="friends-notice" role="status">正在处理好友请求…</p>}
      {error && <p className="friends-error" role="alert" data-testid="im-approval-error">{error}</p>}
    </div>
  </div>;
}

function FederatedReview({ entry, pending, act, respond }: {
  entry: FederatedApproval; pending: boolean; act: MatrixAction; respond(command: MatrixCommand): void;
}) {
  const where = { roomId: entry.channelRoomId, ...(entry.groupRoomId ? { groupRoomId: entry.groupRoomId } : {}) };
  if (entry.kind === "outgoing-call") return <article className="friends-card" data-testid="im-approval-agent-outgoing">
    <strong>{entry.call.agentName}</strong><p className="matrix-agent-text">{entry.call.purpose}</p>
  </article>;
  if (entry.kind === "call") {
    if (entry.decision) return <MatrixApprovalHistory request={entry.request} decision={entry.decision} />;
    return <MatrixApprovalCard showIdentity={false} request={entry.request} agentName={entry.agentName} pending={pending}
      decide={(decision, workspaceFiles) => respond({ action: "agent-decide", ...where, requestKey: entry.request.id, version: entry.request.version, decision,
        ...(decision !== "deny" ? { workspaceFiles } : {}) })} />;
  }
  if (entry.kind === "artifact") return <MatrixArtifactCard draft={entry.draft} pending={pending}
    review={decision => respond({ action: "agent-artifact-review", ...where, draftId: entry.draft.id, version: entry.draft.version, decision })} />;
  if (entry.kind === "workspace") return <MatrixWorkspaceEditCard key={entry.draft.version} draft={entry.draft} pending={pending}
    preview={async () => (await act({ action: "agent-workspace-edit-preview", ...where, draftId: entry.draft.id })).workspaceEdit}
    review={decision => respond({ action: "agent-workspace-edit-review", ...where, draftId: entry.draft.id, version: entry.draft.version, decision })} />;
  const { proposal } = entry;
  return <article className="friends-card" data-testid="im-approval-agent-identity">
    <strong>{proposal.path} · 第 {proposal.expectedRevision} 版</strong>
    <details><summary>查看原文与提议</summary><small>原文</small><pre className="matrix-agent-text">{proposal.baseText}</pre>
      <small>提议</small><pre className="matrix-agent-text">{proposal.text}</pre></details>
    <div className="friends-actions">
      <button type="button" className="friends-button primary" disabled={pending} data-testid="matrix-agent-identity-approve"
        onClick={() => respond({ action: "agent-identity-review", ...where, proposalId: proposal.id, version: proposal.version, choice: "approve" })}>接受修改</button>
      <button type="button" className="friends-text" disabled={pending} data-testid="matrix-agent-identity-reject"
        onClick={() => respond({ action: "agent-identity-review", ...where, proposalId: proposal.id, version: proposal.version, choice: "reject" })}>拒绝修改</button>
    </div>
  </article>;
}
