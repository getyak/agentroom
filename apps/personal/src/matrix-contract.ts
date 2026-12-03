import type { AgentCallDuration, AgentIdentityProposalInput, AgentTemplateImport, FederatedAgentConversation, FederatedApproval, FederatedAgentSelection, FederatedGroupAgents, FederatedInvitationSelection, FederatedRoomAgents, FederatedWorkspaceEdit, ImportedAgent, OwnerAgentActivity, OwnerAgentActivityHistory } from "./federated-agent-contract";
import type { WorkspaceReference } from "./conversation-state";

export const MATRIX_REACTION_EMOJI = ["👍", "❤️", "😂", "🎉", "🤔", "👀", "✅"] as const;
export type MatrixReactionEmoji = typeof MATRIX_REACTION_EMOJI[number];

export function matrixReactionEmoji(value: unknown): MatrixReactionEmoji | undefined {
  return MATRIX_REACTION_EMOJI.find(emoji => emoji === (value === "❤" ? "❤️" : value));
}

export type MatrixAgentCommand =
  | { action: "agent-view"; roomId: string; targetKey?: string; groupRoomId?: string }
  | { action: "agent-share"; roomId: string; expectedVersion: number; selections?: FederatedAgentSelection[]; showAllFriendProfiles?: boolean }
  | { action: "agent-share-one"; roomId: string; expectedVersion: number; agentId: string; enabled: boolean }
  | { action: "agent-template-import"; roomId: string; input: AgentTemplateImport }
  | { action: "agent-call"; roomId: string; requestId: string; publicationId: string; targetKey: string; purpose: string; groupRoomId?: string; ownerReadable?: true }
  | { action: "agent-project-save"; roomId: string; requestId: string; targetKey: string }
  | { action: "agent-identity-propose"; roomId: string; targetKey: string; proposal: AgentIdentityProposalInput }
  | { action: "agent-identity-review"; roomId: string; proposalId: string; version: number; choice: "approve" | "reject" }
  | { action: "agent-decide"; roomId: string; groupRoomId?: string; requestKey: string; version: number; decision: "deny" | AgentCallDuration; workspaceFiles?: WorkspaceReference[] }
  | { action: "agent-revoke"; roomId: string; groupRoomId?: string; grantId: string; version: number }
  | { action: "agent-artifact-review"; roomId: string; groupRoomId?: string; draftId: string; version: number; decision: "save" | "dismiss" }
  | { action: "agent-workspace-edit-preview"; roomId: string; groupRoomId?: string; draftId: string }
  | { action: "agent-workspace-edit-review"; roomId: string; groupRoomId?: string; draftId: string; version: number; decision: "apply" | "dismiss" };

export const matrixMediaLimit = 20 * 1024 * 1024;
export const matrixVoiceMaxMs = 5 * 60 * 1000;

export interface MatrixMedia {
  kind: "image" | "audio" | "file";
  name: string;
  mime: string;
  size?: number;
  duration?: number;
}

export type MatrixMediaInput = Omit<MatrixMedia, "size"> & { bytes: ArrayBuffer };
export type MatrixMediaData = { info: MatrixMedia; bytes: ArrayBuffer };

export type MatrixAgentCard = { name: string; description?: string; publicationId?: string };
export const matrixAgentCardKey = "com.agentstudio.agent_card.v1";

export function readMatrixAgentCard(value: unknown): MatrixAgentCard | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { name, description, publicationId, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length || typeof name !== "string" || !name.trim() || [...name].length > 80 ||
      /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) return;
  if (description !== undefined && (typeof description !== "string" || [...description].length > 240 ||
      /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(description))) return;
  if (publicationId !== undefined && (typeof publicationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(publicationId))) return;
  return { name: name.trim(), ...(description?.trim() && { description: description.trim() }), ...(publicationId && { publicationId }) };
}

export function matrixAgentCardBody(card: MatrixAgentCard, caption = "") {
  const label = `分享了 Agent 名片 · ${card.name}`;
  return caption.trim() ? `${label}\n\n${caption}` : label;
}

export type MatrixCommand = (MatrixAgentCommand
  | { action: "connect-managed" }
  | { action: "status" | "logout" }
  | { action: "owner-agent-activity"; conversationId?: string; beforeId?: string }
  | { action: "profile-agent-set"; agentId: string; visible: boolean }
  | { action: "profile-name-set"; name: string }
  | { action: "presence-share-set"; enabled: boolean }
  | { action: "contact-alias-set"; roomId: string; name: string }
  | { action: "contact-preview-view"; roomId: string }
  | { action: "contact-preview-share"; roomId: string; entries: { agentId: string; name: string; visibilityVersion: number }[] }
  | { action: "login"; homeserver: string; username: string; password: string }
  | { action: "register"; homeserver: string; username: string; password: string }
  | { action: "keys-export"; passphrase: string }
  | { action: "keys-import"; passphrase: string }
  | { action: "friend-request"; mxid: string; note?: string }
  | { action: "group-create"; title: string; members: string[] }
  | { action: "group-invite"; roomId: string; mxid: string }
  | { action: "group-agent-view"; roomId: string }
  | { action: "group-agent-set"; roomId: string; agentId: string; enabled: boolean }
  | { action: "accept"; roomId: string; agentSelections?: FederatedInvitationSelection[]; agentSelectionsEdited?: boolean }
  | { action: "reject" | "leave"; roomId: string; approvalMembership?: "invite" | "join" }
  | { action: "friend-remove" | "timeline"; roomId: string }
  | { action: "verify-start" | "verify-setup"; roomId: string }
  | { action: "verify-accept" | "verify-cancel"; roomId: string; flowId: string }
  | { action: "verify-reply"; roomId: string; flowId: string; comparisonId: string; matches: boolean }
  | { action: "send"; roomId: string; text: string; transactionId: string; replyTo?: string; agentCard?: MatrixAgentCard }
  | { action: "media-send"; roomId: string; media: MatrixMediaInput; transactionId: string }
  | { action: "media-preview" | "media-save"; roomId: string; eventId: string }
  | { action: "react"; roomId: string; eventId: string; emoji: MatrixReactionEmoji | null }
  | { action: "own-agent-ask"; roomId: string; agentId: string; text: string; transactionId: string; includeHistory?: boolean }) & { expectedAccount?: string; expectedDeviceId?: string };

export type MatrixMembership = "invite" | "join" | "leave";
export type MatrixPresence = "online" | "offline" | "unavailable";
export type MatrixRoomKind = "contact" | "group" | "direct";
export type MatrixVerificationView =
  | { phase: "verified" | "cancelled" }
  | { phase: "offer" | "waiting"; flowId: string }
  | { phase: "compare"; flowId: string; comparisonId: string; emoji?: [string, string][]; decimal?: [number, number, number] };

export interface MatrixRoomSummary {
  id: string;
  title: string;
  alias?: string;
  agentPreview?: string[];
  previewSelections?: FederatedAgentSelection[];
  kind: MatrixRoomKind;
  membership: MatrixMembership;
  encrypted: boolean;
  accepted?: boolean;
  acceptancePending?: boolean;
  primaryContactRoomId?: string;
  contactRemovalPending?: boolean;
  contactHistoryAvailable?: boolean;
  peerMxid?: string;
  peerMembership?: MatrixMembership;
  peerPresence?: MatrixPresence;
  inviterMxid?: string;
  invitationNote?: string;
  invitationAgentSelections?: FederatedAgentSelection[];
  verification?: MatrixVerificationView;
  updatedAt: number;
  lastMessage?: string;
}

export interface MatrixOwnAgentPresentation {
  name: string;
  runtime?: "codex" | "claude" | "pi";
}

export const isMatrixInvitation = (room: MatrixRoomSummary) => !room.primaryContactRoomId && !room.contactRemovalPending &&
  (room.membership === "invite" || (room.acceptancePending && !room.accepted && room.peerMembership !== "leave"));
export const isMatrixOutgoingRequest = (room: MatrixRoomSummary) => room.membership === "join" && room.kind === "contact" &&
  !room.primaryContactRoomId && !room.contactRemovalPending && !room.accepted && !room.acceptancePending && room.peerMembership === "invite";

export function mayCancelMatrixApproval(room: MatrixRoomSummary | undefined, action: "reject" | "leave", membership: "invite" | "join") {
  if (!room || room.membership !== membership) return false;
  return action === "reject" ? isMatrixInvitation(room) : isMatrixOutgoingRequest(room);
}

export interface MatrixMessage {
  id: string;
  sender: string;
  senderName?: string;
  ownTransactionId?: string;
  replyTo?: string;
  agent?: MatrixOwnAgentPresentation;
  agentCard?: MatrixAgentCard;
  text: string | null;
  media?: MatrixMedia;
  unsupportedAttachment?: true;
  sentAt: number;
  reactions?: { sender: string; senderName: string; emoji: MatrixReactionEmoji }[];
}

export interface MatrixSnapshot {
  state: "signed-out" | "connecting" | "ready" | "offline";
  account?: { mxid: string; homeserver: string; deviceId?: string; managed?: boolean; displayName?: string; identityReady?: boolean; sharePresence?: boolean };
  profileAgents?: { id: string; name: string }[];
  rooms: MatrixRoomSummary[];
  activeRoomId?: string;
  messages?: MatrixMessage[];
  ownAgentFailures?: { requestId: string; name: string }[];
  ownAgentSendRejection?: "unavailable";
  agents?: FederatedRoomAgents;
  groupAgents?: FederatedGroupAgents;
  workspaceEdit?: FederatedWorkspaceEdit;
  importedAgent?: ImportedAgent;
  agentConversations?: FederatedAgentConversation[];
  agentApprovals?: FederatedApproval[];
  ownerAgentActivity?: OwnerAgentActivity;
  ownerAgentActivityHistory?: OwnerAgentActivityHistory;
  notice?: string;
  mediaData?: MatrixMediaData;
}

export interface MatrixBridge {
  matrix(command: MatrixCommand): Promise<MatrixSnapshot>;
  onMatrixChanged(callback: () => void): () => void;
}
