import type { AgentIdentityPath, FederatedAgentAvailability, FederatedAgentCandidate, FederatedAgentCapability, FederatedAgentDirectorySnapshot, FederatedAgentSelection, FederatedFriendScope, SharedAgentIdentityFile } from "../src/federated-agent-contract";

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
  identityFiles?: Omit<SharedAgentIdentityFile, "shareId">[];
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
    profileVisibility?(ownerMxid: string | undefined, agentId: string): { visible: boolean; version?: number; legacy?: true } | undefined;
    resolveAgent(agentId: string): FederatedDirectoryAgent | null | undefined;
  });
  candidates(ownerMxid?: string, options?: { automatic?: boolean }): FederatedAgentCandidate[];
  save(scope: FederatedFriendScope, input: { expectedVersion: number; selections: FederatedAgentSelection[]; showAllFriendProfiles?: boolean }): FederatedAgentDirectorySnapshot;
  profileSelection(scope: FederatedFriendScope): Set<string> | null;
  setProfileSelection(scope: FederatedFriendScope, expectedVersion: number, showAllFriendProfiles: boolean): FederatedAgentDirectorySnapshot;
  view(scope: FederatedFriendScope, options?: { includeDefaults?: boolean }): FederatedAgentDirectorySnapshot | null;
  selections(scope: FederatedFriendScope): FederatedAgentSelection[];
  access(scope: FederatedFriendScope, input: { publicationId: string; identityKey: string }): FederatedDirectoryGrantScope | null;
  identityAccess(scope: FederatedFriendScope, input: { publicationId: string; path: AgentIdentityPath; identityKey: string }): { agentId: string; file: SharedAgentIdentityFile } | null;
  advanceIdentity(scope: FederatedFriendScope, publicationId: string, shareId: string, expectedRevision: number, file: Omit<SharedAgentIdentityFile, "shareId">): FederatedAgentDirectorySnapshot;
}

export function readFederatedAgentDirectory(value: unknown): FederatedAgentDirectorySnapshot;
export const shareableIdentityPaths: readonly AgentIdentityPath[];
export function validIdentityText(value: unknown): value is string;
