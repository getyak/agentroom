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

export type FederatedAgentCandidate = FederatedAgentSummary & { skills: { id: string; name: string }[] };
export type FederatedAgentSelection = { agentId: string; skillIds: string[] };
export type FederatedAgentDirectorySnapshot = { version: 1; revision: number; cards: FederatedAgentCard[] };
export type FederatedFriendScope = { ownerMxid: string; peerMxid: string; roomId: string };

export function defaultFederatedAgentSelections(candidates: readonly FederatedAgentCandidate[]): FederatedAgentSelection[] {
  return candidates.map(agent => ({ agentId: agent.agentId, skillIds: [] }));
}
