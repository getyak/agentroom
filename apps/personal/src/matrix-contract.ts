import { avatarChoices, normalizeAgentAvatar, type AgentAvatar } from "../server/agent-avatar.mjs";
import type { AgentCallDuration, AgentIdentityProposalInput, AgentTemplateImport, FederatedAgentConversation, FederatedApproval, FederatedAgentSelection, FederatedGroupAgents, FederatedInvitationSelection, FederatedRoomAgents, FederatedWorkspaceEdit, ImportedAgent, OwnerAgentActivity, OwnerAgentActivityHistory } from "./federated-agent-contract";
import type { WorkspaceReference } from "./conversation-state";
import type { MatrixContactPreferenceChange, MatrixContactPreferences } from "./matrix-contact-preference";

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

const matrixCardBrands = ["agentroom", "codex", "claude", "pi", "gemini", "opencode", "grokbot", "muse", "dots", "cue"] as const;
const matrixCardIcons = ["auto", "spark", "code", "research", "write", "compass", "brain", "person"] as const;
const matrixCardOrigins = ["local", "remote-device", "friend", "service"] as const;
export type MatrixAgentCardDetails = {
  portrait?: { brand?: typeof matrixCardBrands[number]; icon?: typeof matrixCardIcons[number];
    color?: AgentAvatar["palette"]; avatar?: AgentAvatar; image?: string };
  origin?: typeof matrixCardOrigins[number]; model?: string; provider?: string; skills?: string[];
};
export type MatrixAgentCard = { name: string; description?: string; publicationId?: string; details?: MatrixAgentCardDetails };
export type MatrixContactCard = { name: string } & ({ mxid: string; friendCode?: never } | { friendCode: string; mxid?: never });
export const matrixContactCardId = (card: MatrixContactCard) => card.mxid ?? card.friendCode;
export const matrixAgentCardKey = "com.agentstudio.agent_card.v1";
export const matrixAgentCardDetailsKey = "com.agentstudio.agent_card_details.v1";
export const matrixContactCardKey = "com.agentstudio.contact_card.v1";

const cardControls = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
function isCardText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit * 2 && [...value].length <= limit && !cardControls.test(value);
}
function cardChoice<T extends string>(options: readonly T[], value: unknown) {
  return options.find(option => option === value);
}
export function matrixCardImage(value: unknown) {
  const prefix = "data:image/png;base64,";
  if (typeof value !== "string" || value.length < prefix.length + 32 || value.length > 6_000 ||
      !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(value)) return;
  const header = atob(value.slice(prefix.length, prefix.length + 32));
  if (header.slice(12, 16) !== "IHDR" || header.length !== 24) return;
  const dimensions = new DataView(Uint8Array.from(header, char => char.charCodeAt(0)).buffer);
  const width = dimensions.getUint32(16);
  const height = dimensions.getUint32(20);
  return Math.max(width, height) >= 16 && width > 0 && height > 0 && width <= 256 && height <= 256 ? value : undefined;
}

export function readMatrixAgentCardDetails(value: unknown): MatrixAgentCardDetails | undefined {
  const details = record(value);
  if (!details) return;
  const portrait = record(details.portrait);
  const brand = cardChoice(matrixCardBrands, portrait?.brand);
  const icon = cardChoice(matrixCardIcons, portrait?.icon);
  const color = cardChoice(avatarChoices.palette, portrait?.color);
  const image = matrixCardImage(portrait?.image);
  let avatar: AgentAvatar | undefined;
  if (portrait?.avatar) {
    try { avatar = { ...normalizeAgentAvatar(portrait.avatar), motion: false }; }
    catch { /* Invalid art falls back to the local portrait. */ }
  }
  const origin = cardChoice(matrixCardOrigins, details.origin);
  const model = typeof details.model === "string" && /^[a-z0-9][a-z0-9_.:/@+ -]{0,159}$/i.test(details.model) ? details.model : undefined;
  const provider = typeof details.provider === "string" && /^[a-z0-9][a-z0-9_. -]{0,47}$/i.test(details.provider) ? details.provider : undefined;
  const skills = Array.isArray(details.skills) ? [...new Set(details.skills.slice(0, 3).flatMap(value => {
    return isCardText(value, 40) && value.trim() ? [value.trim()] : [];
  }))] : [];
  const result = { ...(brand || icon || color || avatar || image ? { portrait: {
    ...(brand && { brand }), ...(icon && { icon }), ...(color && { color }), ...(avatar && { avatar }), ...(image && { image }),
  } } : {}), ...(origin && { origin }), ...(model && { model }), ...(provider && { provider }), ...(skills.length && { skills }) };
  return Object.keys(result).length ? result : undefined;
}

export function readMatrixAgentCard(value: unknown): MatrixAgentCard | undefined {
  const card = record(value);
  if (!card) return;
  const { name: rawName, description: rawDescription, publicationId, details: rawDetails, ...extra } = card;
  if (Object.keys(extra).length || !isCardText(rawName, 80) || !rawName.trim() ||
      (rawDescription !== undefined && !isCardText(rawDescription, 240))) return;
  const name = rawName.trim();
  const description = rawDescription?.trim();
  if (publicationId !== undefined && (typeof publicationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(publicationId))) return;
  const details = readMatrixAgentCardDetails(rawDetails);
  return { name, ...(description && { description }), ...(publicationId && { publicationId }), ...(details && { details }) };
}

export function readMatrixContactCard(value: unknown): MatrixContactCard | undefined {
  const card = record(value);
  if (!card) return;
  const { name: rawName, mxid, friendCode, ...extra } = card;
  if (Object.keys(extra).length || !isCardText(rawName, 80) || !rawName.trim()) return;
  const name = rawName.trim();
  if (mxid === undefined && typeof friendCode === "string" && /^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/.test(friendCode)) return { name, friendCode };
  if (friendCode === undefined && typeof mxid === "string" && mxid.length <= 255 &&
      !cardControls.test(mxid) && /^@[^:\s/?#]+:[^\s/?#]+$/u.test(mxid)) return { name, mxid };
}

export function matrixAgentCardBody(card: MatrixAgentCard, caption = "") {
  return matrixCardBody("分享了 Agent 名片", card.name, caption);
}
export function matrixContactCardBody(card: MatrixContactCard, caption = "") {
  return matrixCardBody("分享了联系人名片", card.name, caption);
}
function matrixCardBody(label: string, name: string, caption: string) {
  const fallback = `${label} · ${name}`;
  return caption.trim() ? `${fallback}\n\n${caption}` : fallback;
}

export type MatrixCommand = (MatrixAgentCommand
  | { action: "connect-managed" }
  | { action: "status" | "logout" }
  | { action: "welcome-join"; retry?: true }
  | { action: "owner-agent-activity"; conversationId?: string; beforeId?: string }
  | { action: "profile-agent-set"; agentId: string; visible: boolean }
  | { action: "profile-name-set"; name: string }
  | { action: "presence-share-set"; enabled: boolean }
  | { action: "contact-alias-set"; roomId: string; name: string }
  | { action: "contact-preference-set"; roomId: string; peerMxid: string; change: MatrixContactPreferenceChange }
  | { action: "contact-preview-view"; roomId: string }
  | { action: "contact-preview-share"; roomId: string; entries: { agentId: string; name: string; visibilityVersion: number }[] }
  | { action: "login"; homeserver: string; username: string; password: string }
  | { action: "register"; homeserver: string; username: string; password: string }
  | { action: "keys-export"; passphrase: string }
  | { action: "keys-import"; passphrase: string }
  | { action: "friend-preview"; mxid: string }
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
  | { action: "send"; roomId: string; text: string; transactionId: string; replyTo?: string; agentCard?: MatrixAgentCard; contactCard?: MatrixContactCard }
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
  contactPreferences?: MatrixContactPreferences;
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
  contactCard?: MatrixContactCard;
  welcomeContact?: true;
  text: string | null;
  media?: MatrixMedia;
  unsupportedAttachment?: true;
  sentAt: number;
  reactions?: { sender: string; senderName: string; emoji: MatrixReactionEmoji }[];
}

export type MatrixFriendPreview = {
  mxid: string; name?: string;
  relationship?: "accepted" | "incoming" | "outgoing";
  roomId?: string;
};

export interface MatrixSnapshot {
  state: "signed-out" | "connecting" | "ready" | "offline";
  account?: { mxid: string; homeserver: string; deviceId?: string; managed?: boolean; displayName?: string; identityReady?: boolean; sharePresence?: boolean };
  profileAgents?: { id: string; name: string }[];
  friendPreview?: MatrixFriendPreview;
  rooms: MatrixRoomSummary[];
  officialWelcomeRoom?: { roomId: string; joined: boolean; cardSent: boolean; left?: true };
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
