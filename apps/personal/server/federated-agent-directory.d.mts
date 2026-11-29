import type { FederatedAgentAvailability, FederatedAgentCandidate, FederatedAgentCapability, FederatedAgentDirectorySnapshot, FederatedAgentSelection, FederatedFriendScope } from "../src/federated-agent-contract";

export type VerifiedFederatedFriend = FederatedFriendScope & {
  verified: true;
  peerIdentityKey: string;
  membershipGeneration: string;
  channelGeneration: string;
  sourceDeviceId: string;
};

export type FederatedDirectoryAgent = {
  id: string;
  kind: "agent";
  adopted: boolean;
  shareable: boolean;
  visibility: "private" | "shared";
  visibilityVersion: number;
  bindingId: string;
  bindingVersion: number;
  name: string;
  avatar?: unknown;
  capability: FederatedAgentCapability;
  availability: FederatedAgentAvailability;
  costUnits?: number;
  skillCatalog?: { id: string; name: string }[];
};

export type FederatedDirectoryGrantScope = {
  ownerMxid: string;
  agentId: string;
  publicationVersion: number;
  bindingId: string;
  bindingVersion: number;
  membershipGeneration: string;
  channelGeneration: string;
  capability: FederatedAgentCapability;
  verifiedContact: true;
  costUnits: number;
};

interface DirectoryStore {
  get(kind: string, id: string): unknown;
  put(kind: string, value: object): unknown;
  transaction<T>(operation: () => T): T;
}

export class FederatedAgentDirectory {
  constructor(store: DirectoryStore, options: {
    resolveFriend(scope: FederatedFriendScope): VerifiedFederatedFriend | null | undefined;
    listAgents(): FederatedDirectoryAgent[];
    resolveAgent(agentId: string): FederatedDirectoryAgent | null | undefined;
  });
  candidates(): FederatedAgentCandidate[];
  save(scope: FederatedFriendScope, input: { expectedVersion: number; selections: FederatedAgentSelection[] }): FederatedAgentDirectorySnapshot;
  view(scope: FederatedFriendScope): FederatedAgentDirectorySnapshot | null;
  access(scope: FederatedFriendScope, input: { publicationId: string; identityKey: string }): FederatedDirectoryGrantScope | null;
}

export function readFederatedAgentDirectory(value: unknown): FederatedAgentDirectorySnapshot;
