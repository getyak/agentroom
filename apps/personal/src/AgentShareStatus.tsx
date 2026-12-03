export const agentShareAudiences = { friend: "指定好友", email: "指定邮箱", public: "公开链接" } as const;

const labels = {
  awaiting_recipient: "未领取", accepted: "已领取", awaiting_approval: "等待首问审批",
  authorized: "对话已开放", denied: "已拒绝访问", declined: "已拒绝邀请",
  access_expired: "对话授权已到期", link_expired: "分享链接已到期", revoked: "已撤销",
  public_link: "可领取", relationship_ended: "好友关系已结束", recipient_unavailable: "原收件账号已失去访问权限",
} as const;

export type AgentShareManagement = {
  status: keyof typeof labels;
  acceptedAt?: number;
  authorizedUntil?: number;
  pendingRequests?: number;
  recipientName?: string;
  recipientHint?: string;
};

export const agentShareDate = (value: number) =>
  new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export function AgentShareStatusDetails({ management }: { management: AgentShareManagement }) {
  return <>
    <small data-testid="agent-share-management-status" data-status={management.status}>{labels[management.status]}</small>
    {management.acceptedAt !== undefined && <small>领取于 {agentShareDate(management.acceptedAt)}</small>}
    {management.authorizedUntil !== undefined && <small>授权截止 {agentShareDate(management.authorizedUntil)}</small>}
    {management.pendingRequests !== undefined && <small>{management.pendingRequests} 条访客申请待处理</small>}
  </>;
}
