import { api } from "./api";
import type { SharedAgentCard } from "./SharedAgentProfile";

export type ReceivedAgentStatus = "pending" | "accepted" | "declined" | "awaiting_approval" | "denied" | "expired";
export type ReceivedAgentInvitation = {
  id: string;
  owner: { code: string; name: string };
  agent: Pick<SharedAgentCard, "name" | "description" | "profile" | "onboarding"> & { id: string };
  audience: "email" | "friend";
  status: ReceivedAgentStatus;
  createdAt: number;
  conversationId?: string;
  conversationUpdatedAt?: number;
  readSequence?: number;
  readBaseline?: number;
  shareExpiresAt?: number | null;
  shareExpired?: boolean;
  expiresAt?: number | null;
  requiresApproval?: boolean;
  url?: string;
};
export type ReceivedAgentCursor = { createdAt: number; id: string };
export type ReceivedAgentPage = { revision: number; invitations: ReceivedAgentInvitation[]; nextCursor?: ReceivedAgentCursor };

export function receivedAgents(actorCode: string, before?: ReceivedAgentCursor, signal?: AbortSignal, scope?: "pending" | "conversations", ownerCode?: string) {
  return api<ReceivedAgentPage>("/friends", { action: "card-received", actorCode, ...(before && { before }), ...(scope && { scope }),
    ...(ownerCode && { ownerCode }) }, "POST", signal);
}

export function answerReceivedAgent(actorCode: string, cardId: string, decision: "accept" | "decline") {
  return api<{ invitation: ReceivedAgentInvitation }>("/friends", { action: "card-received-answer", actorCode, cardId, decision });
}

type ExcerptTarget = { actorCode: string; conversationId: string };
type ExcerptSubmission = ExcerptTarget & { sourceId: string; agentId: string; threadId: string; messageId: string;
  reviewedReadId: string; freshReadId: string; start: number; end: number; targetBinding: string; clientId: string };

export function receivedAgentExcerptTarget(target: ExcerptTarget, signal: AbortSignal) {
  return api<{ cardId: string; ownerCode: string; targetBinding: string }>("/friends",
    { action: "card-received-excerpt-target", ...target }, "POST", signal);
}

export function sendReceivedAgentExcerpt(submission: ExcerptSubmission, signal: AbortSignal) {
  return api<{ accepted: true }>("/friends", { action: "card-received-send-excerpt", ...submission }, "POST", signal);
}

export function receivedAgentExcerptReceipt(target: ExcerptTarget, clientId: string, signal: AbortSignal) {
  return api<{ accepted: boolean }>("/friends", { action: "card-received-excerpt-receipt", ...target, clientId }, "POST", signal);
}
