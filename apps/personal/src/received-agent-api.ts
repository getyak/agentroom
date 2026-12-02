import { api } from "./api";

export type ReceivedAgentStatus = "pending" | "accepted" | "declined" | "awaiting_approval" | "denied" | "expired";
export type ReceivedAgentInvitation = {
  id: string;
  owner: { code: string; name: string };
  agent: { id: string; name: string; description: string };
  audience: "email" | "friend";
  status: ReceivedAgentStatus;
  createdAt: number;
  conversationId?: string;
  conversationUpdatedAt?: number;
  shareExpiresAt?: number | null;
  shareExpired?: boolean;
  expiresAt?: number | null;
  requiresApproval?: boolean;
  url?: string;
};
export type ReceivedAgentCursor = { createdAt: number; id: string };
export type ReceivedAgentPage = { revision: number; invitations: ReceivedAgentInvitation[]; nextCursor?: ReceivedAgentCursor };

export function receivedAgents(actorCode: string, before?: ReceivedAgentCursor, signal?: AbortSignal, scope?: "pending" | "conversations") {
  return api<ReceivedAgentPage>("/friends", { action: "card-received", actorCode, ...(before && { before }), ...(scope && { scope }) }, "POST", signal);
}

export function answerReceivedAgent(actorCode: string, cardId: string, decision: "accept" | "decline") {
  return api<{ invitation: ReceivedAgentInvitation }>("/friends", { action: "card-received-answer", actorCode, cardId, decision });
}
