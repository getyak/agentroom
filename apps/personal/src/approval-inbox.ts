import { approvalContact, approvalSender } from "./approval-identity";
import type { VisitorRequest } from "./AgentShareControls";
import type { RelationshipApproval } from "./RelationshipApprovals";
import type { Approval, Contact } from "./types";

export type ApprovalMode = "pending" | "outgoing" | "history";

export const approvalCategories = [
  ["all", "全部类型"],
  ["people", "好友申请"],
  ["groups", "群聊与作品"],
  ["agents", "Agent 授权"],
  ["operations", "操作授权"],
] as const;

type Category = Exclude<(typeof approvalCategories)[number][0], "all">;
type Origin =
  | { kind: "operation"; item: Approval; contact?: Contact }
  | { kind: "relationship"; item: RelationshipApproval }
  | { kind: "visitor"; item: VisitorRequest };

export type ApprovalInboxItem = {
  key: string; testId: string; category: Category; mode: ApprovalMode; needsDecision: boolean;
  actor: string; title: string; context: string; status: string; agentId?: string; query: string; identity?: string;
  occurredAt?: string; timeLabel?: string;
} & Origin;

export const approvalOperationKey = (id: string) => `operation:${id}`;

export function isWorkspaceApproval(decision: Pick<Approval, "kind" | "authority" | "requestType" | "decision">) {
  return decision.kind !== "provider_approval" && decision.kind !== "acp_permission" &&
    (!decision.authority || decision.authority === "agentroom") &&
    (!decision.requestType || decision.requestType === "authorization") &&
    decision.decision?.basis !== "grant";
}

export const unresolvedApproval = (item: { state: string }) => ["pending", "sending", "unknown"].includes(item.state);

function timestamp(value?: string | number) {
  if (value === undefined || value === "") return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function operationStatus(item: Approval) {
  if (item.state === "pending") return "待你决定";
  if (item.state === "sending") return "正在回传";
  if (item.state === "unknown") return "回传待核查";
  if (item.state === "cancelled") return "请求已失效";
  if (item.decision?.choice === "approve") return "已同意";
  if (item.decision?.choice === "reject") return "已拒绝";
  return item.choiceLabel || item.choices.find(choice => choice.key === item.decision?.choice)?.label || "已记录";
}

function visitorApprovalStatus(item: VisitorRequest) {
  return { pending: "待你决定", allowed: item.decision ? "已同意" : "已允许访问", expired: "授权已到期", denied: "当前不允许" }[item.status] ?? "状态待核查";
}

export function approvalInboxItems(approvals: readonly Approval[], relationships: readonly RelationshipApproval[],
  visitors: readonly VisitorRequest[], contacts: Contact[]): ApprovalInboxItem[] {
  const operations = approvals.filter(isWorkspaceApproval).map((item): ApprovalInboxItem => {
    const contact = approvalContact(item, contacts);
    const { name } = approvalSender(item, contact);
    const source = item.source?.label;
    const threadKind = item.source?.threadKind === "group" ? "群聊" : item.source?.threadKind === "direct" ? "私聊" : "任务对话";
    const context = `${threadKind} · ${item.threadTitle}`;
    const identity = [source !== name && source, contact?.handle && `@${contact.handle}`, item.source?.botId].filter(Boolean).join(" · ");
    return {
      kind: "operation", key: approvalOperationKey(item.id), testId: `im-approval-${item.id}`, item, contact,
      category: "operations", mode: unresolvedApproval(item) ? "pending" : "history", needsDecision: item.state === "pending",
      actor: name, title: item.title, context, status: operationStatus(item), agentId: item.contact?.id, identity,
      query: [identity, item.contact?.name, item.source?.name, item.source?.requestText, item.source?.matrix?.requesterMxid].filter(Boolean).join(" "),
      occurredAt: timestamp(item.decision?.decidedAt ?? item.createdAt), timeLabel: item.decision?.decidedAt ? "处理时间" : "申请时间",
    };
  });
  const relationshipItems = relationships.map((item): ApprovalInboxItem => ({
    kind: "relationship", key: `relationship:${item.id}`, testId: `im-approval-relationship-${item.category}`, item,
    category: item.category, mode: item.state === "incoming" ? "pending" : item.state, needsDecision: item.state === "incoming",
    actor: item.actor ?? item.label ?? approvalCategories.find(([id]) => id === item.category)?.[1] ?? "",
    title: item.title, context: item.description, status: item.status, agentId: item.agentId,
    query: [item.label, item.requestText, item.matrixId].filter(Boolean).join(" "),
    occurredAt: timestamp(item.occurredAt), timeLabel: item.timeLabel,
  }));
  const visitorItems = visitors.map((item): ApprovalInboxItem => ({
    kind: "visitor", key: `visitor:${item.id}:${item.requestId}`, testId: `im-agent-visitor-request-${item.id}`, item,
    category: "agents", mode: item.status === "pending" ? "pending" : "history", needsDecision: item.status === "pending",
    actor: item.nickname, title: `申请与 ${item.agentName} 对话`, context: "Agent 名片访客", status: visitorApprovalStatus(item),
    agentId: item.localAgentId, occurredAt: timestamp(item.requestedAt), timeLabel: "申请时间", query: item.text,
  }));
  return [...operations, ...relationshipItems, ...visitorItems].sort((a, b) =>
    (b.occurredAt ?? "").localeCompare(a.occurredAt ?? "") || a.key.localeCompare(b.key));
}

export function filterApprovalInbox(items: readonly ApprovalInboxItem[], mode: ApprovalMode, category: string, search: string) {
  const query = search.trim().toLocaleLowerCase();
  return items.filter(item => item.mode === mode && (category === "all" || item.category === category) &&
    `${item.actor} ${item.title} ${item.context} ${item.status} ${item.query}`.toLocaleLowerCase().includes(query));
}
