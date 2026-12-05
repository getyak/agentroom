import type { AgentAvatar } from "../server/agent-avatar.mjs";
import type { WorkspaceReference } from "./conversation-state";

export type FederatedAgentCapability = "conversation" | "read-only";
export type FederatedAgentAvailability = "ready" | "unavailable" | "unknown";
export type FederatedAgentPresence = "available" | "busy" | "waiting" | "offline" | "setup" | "unknown";
export type FederatedAgentRosterEntry = { id: string; name: string; avatar: AgentAvatar | null; status: FederatedAgentPresence };
export type FederatedFriendAgentProfile = Omit<FederatedAgentRosterEntry, "id"> & { key: string; targetKey?: string };
export type AgentIdentityPath = "IDENTITY.md" | "SOUL.md" | "AGENTS.md";
export type SharedAgentIdentityVersion = { path: AgentIdentityPath; revision: number };
export type SharedAgentIdentityFile = SharedAgentIdentityVersion & { text: string; shareId: string };
export type AgentIdentityProposalInput = { id: string; publicationId: string; path: AgentIdentityPath; shareId: string; expectedRevision: number; text: string };
export type AgentIdentityState = "pending" | "approved" | "rejected" | "conflict";
export type AgentIdentityRequest = Omit<AgentIdentityProposalInput, "publicationId" | "shareId"> & { agentId: string; baseText: string; version: number; state: AgentIdentityState };
export type AgentIdentityOutbox = AgentIdentityProposalInput & { targetKey: string; sentAt: number | null; state: AgentIdentityState | "expired" | null };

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
  identityFiles?: SharedAgentIdentityFile[];
  allowTemplateImport?: true;
};
export type FederatedRemoteAgentCard = FederatedAgentCard & { targetKey: string; templateKey?: string; ownerReadable?: true };

export type FederatedAgentCandidate = FederatedAgentSummary & { visibilityVersion: number; skills: { id: string; name: string }[]; identityFiles?: SharedAgentIdentityVersion[] };
export type FederatedAgentSelection = { agentId: string; skillIds: string[]; identityFiles?: SharedAgentIdentityVersion[]; allowTemplateImport?: boolean };
export type FederatedInvitationSelection = FederatedAgentSelection & { visibilityVersion: number };
export type FederatedAgentDirectorySnapshot = { version: 1; revision: number; cards: FederatedAgentCard[] };
export type FederatedAgentConversation = {
  roomId: string; groupRoomId?: string; publicationId: string; targetKey: string; name: string; avatar: AgentAvatar | null; updatedAt: number;
};
export type FederatedFriendScope = { ownerMxid: string; peerMxid: string; roomId: string };
export type AgentTemplateRuntime = { id: "codex" | "claude" | "pi"; name: string };
export type AgentTemplateImport = {
  requestId: string; publicationId: string; targetKey: string; templateKey: string; name: string; localAgentId: AgentTemplateRuntime["id"];
  files: Omit<SharedAgentIdentityFile, "text">[];
};
export type ImportedAgent = { contactId: string; name: string };
export type AgentCallState = "pending" | "allowed" | "running" | "succeeded" | "failed" | "unknown" | "denied" | "expired" | "revoked";
export type AgentCallReason = "scope-changed";
export type AgentCallDuration = "once" | "day" | "week" | "month" | "long-lived";
export type AgentCallDecision = { action: "allow" | "deny"; decidedAt: string; duration?: AgentCallDuration; workspaceFiles?: WorkspaceReference[] };
export type FederatedOwnerRequest = {
  id: string; version: number; state: AgentCallState; reason?: AgentCallReason; requestId: string; requesterMxid: string;
  roomId: string; publicationId: string; agentId: string; purpose: string; grantId: string | null; receivedAt?: string; updatedAt: string; expiresAt: string;
  activityConversationId?: string; workspaceChoices?: (WorkspaceReference & { size: number })[];
};
export type FederatedOwnerGrant = {
  id: string; version: number; status: "active" | "expired" | "exhausted" | "revoked"; duration: AgentCallDuration;
  expiresAt: string | null; usesRemaining: number; costUnitsRemaining: number; activeCount: number;
  workspaceFiles?: WorkspaceReference[];
};
export type CallerProjectSave = {
  projectId: string; projectName: string; filename: string; sha256: string; savedAt: string;
};
export type OwnerAgentActivityGrant = FederatedOwnerGrant & { agentId: string; publicationId: string; conversationId: string; lastUsedAt: string | null };
export type OwnerAgentActivityConversation = {
  id: string; roomId: string; agentId: string; peerMxid: string; publicationId: string; updatedAt: string; lastUsedAt: string | null; turnCount: number;
};
export type OwnerAgentActivity = {
  agents: { id: string; name: string; shareable: boolean }[];
  friends: { roomId: string; peerMxid: string; directoryRevision: number; sharedAgentIds: string[]; availableAgentIds: string[]; grants: OwnerAgentActivityGrant[] }[];
  conversations: OwnerAgentActivityConversation[];
};
export type OwnerAgentActivityHistory = {
  conversationId: string; beforeId?: string;
  turns: { id: string; prompt: string; reply?: string; createdAt: string; state: AgentCallState }[];
};

export type FederatedOutgoingCall = {
  id: string; publicationId: string; targetKey: string; agentName: string; purpose: string; createdAt: number;
  sentAt: number | null; state: AgentCallState | null; reason?: AgentCallReason; result?: string; groupRoomId?: string; canRetry?: boolean; ownerReadable?: true; projectSave?: CallerProjectSave;
};
export type FederatedArtifactDraft = {
  id: string; title: string; requestKey: string; state: "proposed" | "saved" | "dismissed"; version: number;
  files: { path: string; text?: string }[]; artifactId?: string;
};
export type FederatedWorkspaceEdit = {
  id: string; agentId: string; agentName: string; requesterMxid: string; path: string; baseRevision: number; version: number;
  state: "proposed" | "applied" | "conflict" | "dismissed";
  beforeText?: string; text?: string; appliedRevision?: number; currentRevision?: number;
};
export type FederatedApproval = { channelRoomId: string; groupRoomId?: string; requesterMxid: string } & (
  | { kind: "outgoing-call"; call: FederatedOutgoingCall }
  | { kind: "call"; agentName: string; request: FederatedOwnerRequest; decision?: AgentCallDecision }
  | { kind: "identity"; agentName: string; proposal: AgentIdentityRequest }
  | { kind: "artifact"; draft: FederatedArtifactDraft; agentId?: string }
  | { kind: "workspace"; draft: FederatedWorkspaceEdit }
);
export type FederatedRoomAgents = {
  friendshipOnly?: true;
  profileNames?: string[];
  friendAgentProfiles?: FederatedFriendAgentProfile[];
  sharedProfileNames?: string[];
  showAllFriendProfiles?: boolean;
  ready: boolean; cards: FederatedRemoteAgentCard[]; candidates: FederatedAgentCandidate[];
  shared: FederatedAgentDirectorySnapshot | null; outgoing: FederatedOutgoingCall[];
  requests: FederatedOwnerRequest[]; grants: FederatedOwnerGrant[];
  artifacts: FederatedArtifactDraft[];
  workspaceEdits?: FederatedWorkspaceEdit[];
  identityRequests: AgentIdentityRequest[]; identityOutbox: AgentIdentityOutbox[];
  sharedSelections?: FederatedAgentSelection[];
  proposedShare?: FederatedAgentSelection[];
  templateRuntimes?: AgentTemplateRuntime[];
};

export type FederatedGroupAgents = {
  ready: boolean;
  canManage: boolean;
  own: { agentId: string; name: string; enabled: boolean }[];
  offers: { ownerMxid: string; agentId: string; channelRoomId?: string; card?: FederatedRemoteAgentCard }[];
  reviews: { channelRoomId: string; agentName: string; request: FederatedOwnerRequest }[];
  grants: { channelRoomId: string; agentName: string; requesterMxid: string; grant: FederatedOwnerGrant }[];
  artifacts: { channelRoomId: string; draft: FederatedArtifactDraft }[];
  workspaceEdits?: { channelRoomId: string; draft: FederatedWorkspaceEdit }[];
};

export function defaultFederatedAgentSelections(candidates: readonly FederatedAgentCandidate[]): FederatedAgentSelection[] {
  return candidates.map(agent => ({ agentId: agent.agentId, skillIds: [] }));
}
