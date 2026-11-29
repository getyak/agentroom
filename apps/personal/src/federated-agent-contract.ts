import type { AgentAvatar } from "../server/agent-avatar.mjs";

export type FederatedAgentCapability = "conversation" | "read-only";
export type FederatedAgentAvailability = "ready" | "unavailable" | "unknown";

type FederatedAgentSummary = {
  agentId: string;
  name: string;
  avatar: AgentAvatar | null;
  capability: FederatedAgentCapability;
  availability: FederatedAgentAvailability;
};

export type FederatedAgentCard = FederatedAgentSummary & {
  publicationId: string;
  publicationVersion: number;
  skills: string[];
};
export type FederatedRemoteAgentCard = FederatedAgentCard & { targetKey: string };

export type FederatedAgentCandidate = FederatedAgentSummary & { visibilityVersion: number; skills: { id: string; name: string }[] };
export type FederatedAgentSelection = { agentId: string; skillIds: string[] };
export type FederatedInvitationSelection = FederatedAgentSelection & { visibilityVersion: number };
export type FederatedAgentDirectorySnapshot = { version: 1; revision: number; cards: FederatedAgentCard[] };
export type FederatedAgentConversation = {
  roomId: string; publicationId: string; targetKey: string; name: string; avatar: AgentAvatar | null; updatedAt: number;
};
export type FederatedFriendScope = { ownerMxid: string; peerMxid: string; roomId: string };
export type AgentCallState = "pending" | "allowed" | "running" | "succeeded" | "failed" | "unknown" | "denied" | "expired" | "revoked";
export type AgentCallDuration = "once" | "day" | "week" | "month" | "long-lived";
export type FederatedOwnerRequest = {
  id: string; version: number; state: AgentCallState; requestId: string; requesterMxid: string;
  roomId: string; publicationId: string; agentId: string; purpose: string; grantId: string | null; updatedAt: string; expiresAt: string;
};
export type FederatedOwnerGrant = {
  id: string; version: number; status: "active" | "expired" | "exhausted" | "revoked"; duration: AgentCallDuration;
  expiresAt: string | null; usesRemaining: number; costUnitsRemaining: number; activeCount: number;
};
export type FederatedOutgoingCall = {
  id: string; publicationId: string; targetKey: string; agentName: string; purpose: string; createdAt: number;
  sentAt: number | null; state: AgentCallState | null; result?: string;
};
export type FederatedArtifactDraft = {
  id: string; title: string; requestKey: string; state: "proposed" | "saved" | "dismissed"; version: number;
  files: { path: string; text?: string }[]; artifactId?: string;
};
export type FederatedRoomAgents = {
  ready: boolean; cards: FederatedRemoteAgentCard[]; candidates: FederatedAgentCandidate[];
  shared: FederatedAgentDirectorySnapshot | null; outgoing: FederatedOutgoingCall[];
  requests: FederatedOwnerRequest[]; grants: FederatedOwnerGrant[];
  artifacts: FederatedArtifactDraft[];
  proposedShare?: FederatedAgentSelection[];
};

export function defaultFederatedAgentSelections(candidates: readonly FederatedAgentCandidate[]): FederatedAgentSelection[] {
  return candidates.map(agent => ({ agentId: agent.agentId, skillIds: [] }));
}
