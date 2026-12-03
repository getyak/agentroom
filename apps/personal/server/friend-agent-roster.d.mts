import type { FederatedAgentCard, FederatedAgentRosterEntry } from "../src/federated-agent-contract";

export const friendAgentProfileLifetime: number;
export function readFriendAgentRoster(agents: unknown): FederatedAgentRosterEntry[] | undefined;
export function friendConversationCard(card: FederatedAgentCard): FederatedAgentCard;
