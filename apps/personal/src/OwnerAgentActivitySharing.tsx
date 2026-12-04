import { ChevronDown, ChevronRight, CircleCheck, Users } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { agentShareDate } from "./AgentShareStatus";
import { Avatar } from "./ContactAvatar";
import type { OwnerAgentActivity as Activity, OwnerAgentActivityGrant as Grant } from "./federated-agent-contract";
import type { MatrixCommand } from "./matrix-contract";

const grantStatus = { active: "有效", exhausted: "额度用完", expired: "已到期", revoked: "已撤销" };
const canRevoke = (grant: Grant) => grant.status === "active" || (grant.status === "exhausted" && grant.activeCount > 0);

export function OwnerAgentActivitySharing({ activity, agent, friendName, busy, onCommand, onOpen, openerId, openerRef }: {
  activity: Activity;
  agent?: Activity["agents"][number];
  friendName: (roomId: string, mxid: string) => string;
  busy: boolean;
  onCommand: (command: MatrixCommand) => Promise<boolean>;
  onOpen: (conversationId: string, openerId: string) => void;
  openerId: string;
  openerRef: RefObject<HTMLButtonElement | null>;
}) {
  const [revocation, setRevocation] = useState<{ roomId: string; restoreFocus: boolean }>();
  const historySummary = useRef<HTMLElement>(null);
  useEffect(() => {
    if (revocation?.restoreFocus) historySummary.current?.focus();
  }, [revocation]);

  async function revoke(button: HTMLButtonElement, roomId: string, grant: Grant) {
    const hadFocus = document.activeElement === button;
    setRevocation(undefined);
    const succeeded = await onCommand({ action: "agent-revoke", roomId, grantId: grant.id, version: grant.version });
    if (succeeded) {
      const restoreFocus = hadFocus && (document.activeElement === document.body || document.activeElement === button);
      setRevocation({ roomId, restoreFocus });
    }
  }

  if (!agent || !activity.friends.length) return <div className="owner-activity-empty" data-testid="owner-agent-activity-empty">
    <Users size={23} aria-hidden="true" />
    <h3>{agent ? "还没有已核验的好友" : "当前没有可管理的 Agent"}</h3>
    <p>{agent ? "完成好友设备核验后，可以在这里向该好友分享 Agent。" : "添加 Agent 后，可以在这里管理好友访问。"}</p>
  </div>;

  const conversationIds = new Set(activity.conversations.map(row => row.id));
  const friends = activity.friends.map(friend => ({
    friend,
    shared: friend.sharedAgentIds.includes(agent.id),
    grants: friend.grants.filter(grant => grant.agentId === agent.id),
  }));
  // Place current authorizations first, then shared contacts, then other verified friends.
  const priority = (item: typeof friends[number]) => item.grants.some(canRevoke) ? 2 : Number(item.shared);
  friends.sort((a, b) => priority(b) - priority(a));

  return <div>
    <p className="owner-activity-mutation-status" role="status" data-testid="owner-agent-activity-mutation-status">
      {revocation && "授权已撤销，记录已移入历史授权。"}
    </p>
    <ul className="owner-activity-friends" aria-label="好友访问权限">
      {friends.map(({ friend, shared, grants }) => {
        const name = friendName(friend.roomId, friend.peerMxid);
        const available = shared && friend.availableAgentIds.includes(agent.id);
        const current = grants.filter(canRevoke);
        const past = grants.filter(grant => !canRevoke(grant));

        const renderGrant = (grant: Grant) => {
          const openId = `grant-${grant.id}`;
          return <li key={grant.id} className="owner-activity-grant" data-testid="owner-agent-activity-grant">
            <div className="owner-activity-grant-info">
              <div className="owner-activity-grant-status">
                <strong>{grantStatus[grant.status]}</strong>
                {grant.status === "active" && <strong>剩余 {grant.usesRemaining} 次</strong>}
                {grant.activeCount > 0 && <span className="owner-activity-state">{grant.activeCount} 次使用中</span>}
              </div>
              <div className="owner-activity-facts">
                {grant.lastUsedAt ? <span>最近使用 <time dateTime={grant.lastUsedAt}>{agentShareDate(Date.parse(grant.lastUsedAt))}</time></span> : <span>尚未使用</span>}
                {grant.expiresAt && <span>到期 <time dateTime={grant.expiresAt}>{agentShareDate(Date.parse(grant.expiresAt))}</time></span>}
              </div>
            </div>
            <div className="owner-activity-actions">
              {conversationIds.has(grant.conversationId) && <button type="button" className="owner-activity-link"
                ref={openerId === openId ? openerRef : undefined} onClick={() => onOpen(grant.conversationId, openId)}>查看对话<ChevronRight size={14} aria-hidden="true" /></button>}
              {canRevoke(grant) && <button type="button" className="owner-activity-link danger" disabled={busy}
                data-testid="owner-agent-activity-revoke" onClick={event => void revoke(event.currentTarget, friend.roomId, grant)}>撤销授权</button>}
            </div>
          </li>;
        };

        return <li key={friend.roomId} className="owner-activity-friend" data-testid="owner-agent-activity-friend">
          <div className="owner-activity-friend-heading">
            <Avatar contact={{ id: friend.peerMxid, name, kind: "human", color: "blue" }} />
            <div className="owner-activity-person">
              <h3>{name}</h3>
              <span className={available ? "owner-activity-state available" : "owner-activity-state"}>
                {available && <CircleCheck size={13} aria-hidden="true" />}
                {!shared ? "未分享" : available ? "已分享，可申请对话" : "已分享，暂不可用"}
              </span>
            </div>
            {(shared || agent.shareable) && <button type="button" className="owner-activity-button" disabled={busy}
              data-testid="owner-agent-activity-share" onClick={() => void onCommand({
                action: "agent-share-one", roomId: friend.roomId, expectedVersion: friend.directoryRevision, agentId: agent.id, enabled: !shared,
              })}>{shared ? "停止分享" : "分享 Agent"}</button>}
          </div>
          {(current.length > 0 || past.length > 0) && <div className="owner-activity-grants">
            {current.length > 0 && <ul aria-label="可管理的授权">{current.map(renderGrant)}</ul>}
            {past.length > 0 && <details open={past.some(grant => `grant-${grant.id}` === openerId) || undefined}>
              <summary ref={revocation?.roomId === friend.roomId ? historySummary : undefined} data-testid="owner-agent-activity-grant-history"><ChevronDown size={15} aria-hidden="true" />历史授权 <span>{past.length} 条</span></summary>
              <ul aria-label="历史授权">{past.map(renderGrant)}</ul>
            </details>}
          </div>}
        </li>;
      })}
    </ul>
  </div>;
}
