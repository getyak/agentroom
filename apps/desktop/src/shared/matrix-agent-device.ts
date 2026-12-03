import type { FederatedSourceOwner } from "./matrix-agent-authority";
import type { AgentCallReason, AgentCallState, AgentIdentityPath, AgentIdentityProposalInput, AgentIdentityState, FederatedAgentDirectorySnapshot, FederatedAgentRosterEntry, SharedAgentIdentityFile } from "../../../personal/src/federated-agent-contract";
import { friendAgentProfileLifetime, friendConversationCard, readFriendAgentRoster } from "../../../personal/server/friend-agent-roster.mjs";

export const AGENT_DEVICE_EVENT = "com.agentstudio.agent.call.v1";

export type AgentCallEvent = {
  version: 1; requestId: string; publicationId: string; requestVersion: number; state: AgentCallState; reason?: AgentCallReason; result?: string;
};
export type AgentIdentityEvent = { kind: "identity"; version: 1; requestId: string; publicationId: string; requestVersion: number; state: AgentIdentityState };
export type AgentDeviceScope = {
  roomId: string; membershipGeneration: string; channelGeneration: string;
};
export type AgentCallGroup = { roomId: string; ownerJoinEventId: string; requesterJoinEventId: string; enableEventId: string };
type AgentCallInput = { requestId: string; publicationId: string; purpose: string };
export type AgentDeviceEnvelope = AgentDeviceScope & {
  version: 1; transactionId: string; addressedTo: string; createdAt: number;
} & (
  ({ kind: "call" } & AgentCallInput)
  | ({ kind: "shared-call" } & AgentCallInput)
  | ({ kind: "group-call"; group: AgentCallGroup } & AgentCallInput)
  | { kind: "receipt"; event: AgentCallEvent }
  | { kind: "directory"; directory: FederatedAgentDirectorySnapshot;
      identityFiles?: (SharedAgentIdentityFile[] | null)[]; templateImports?: boolean[]; ownerReadable?: true }
  | { kind: "friend-directory"; directory: FederatedAgentDirectorySnapshot }
  | { kind: "profile-card"; profileEpoch: string; profileRevision: number; names: string[] }
  | { kind: "profile-roster"; profileEpoch: string; profileRevision: number; agents: FederatedAgentRosterEntry[] }
  | { kind: "identity-proposal"; proposal: AgentIdentityProposalInput }
  | { kind: "identity-receipt"; event: AgentIdentityEvent }
);

export type AgentDeviceIncoming = {
  owner: FederatedSourceOwner; sender: { mxid: string; identityKey: string; deviceId: string; curveKey: string; edKey: string }; envelope: AgentDeviceEnvelope;
  friendshipOnly?: true;
};

export type AgentDeviceReceipt = {
  transactionId: string; owner: FederatedSourceOwner; ownerMxid: string; recipientMxid: string; recipientIdentityKey: string;
  recipientDevice?: { deviceId: string; curveKey: string; edKey: string }; createdAt?: number;
  roomId: string; channelRoomId: string; channelGeneration: string; membershipGeneration: string; publicationVersion: number;
  event: AgentCallEvent | AgentIdentityEvent;
};

export type AgentDeviceAck = { transactionId: string; eventId: string };
export type AgentDeviceSend = {
  owner: FederatedSourceOwner; peerIdentityKey: string; peerDevice?: { deviceId: string; curveKey: string; edKey: string }; envelope: AgentDeviceEnvelope;
};

const states: ReadonlySet<string> = new Set<AgentCallState>(["pending", "allowed", "running", "succeeded", "failed", "unknown", "denied", "expired", "revoked"]);
const token = (value: unknown, size = 255): value is string => typeof value === "string" && value.length > 0 && value.length <= size && !/[\s\u0000-\u001f\u007f]/u.test(value);
const text = (value: unknown, size: number): value is string => typeof value === "string" && value.length <= size && value.trim() === value &&
  value.length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(value);
const matrixEventId = (value: unknown): value is string => token(value) && value.startsWith("$") && value.length > 1;
export const identityPath = (value: unknown): value is AgentIdentityPath => value === "IDENTITY.md" || value === "SOUL.md" || value === "AGENTS.md";

export function wireFriendAgentDirectory(directory: FederatedAgentDirectorySnapshot): Pick<Extract<AgentDeviceEnvelope, { kind: "friend-directory" }>, "kind" | "directory"> {
  return { kind: "friend-directory", directory: { ...directory, cards: directory.cards.map(friendConversationCard) } };
}

export function wireAgentDirectory(directory: FederatedAgentDirectorySnapshot): Pick<Extract<AgentDeviceEnvelope, { kind: "directory" }>,
  "directory" | "identityFiles" | "templateImports"> {
  if (!directory.cards.some(card => card.identityFiles?.length)) return { directory };
  return { directory: { ...directory, cards: directory.cards.map(({ identityFiles: _files, allowTemplateImport: _template, ...card }) => card) },
    identityFiles: directory.cards.map(card => card.identityFiles ?? null),
    ...(directory.cards.some(card => card.allowTemplateImport) ? { templateImports: directory.cards.map(card => card.allowTemplateImport === true) } : {}) };
}

export function isFriendshipAgentEnvelope(envelope: AgentDeviceEnvelope): boolean {
  switch (envelope.kind) {
    case "profile-card": case "profile-roster": case "call": case "shared-call": case "receipt": return true;
    case "directory": case "friend-directory":
      return (envelope.kind === "friend-directory" || (envelope.identityFiles === undefined && envelope.templateImports === undefined)) &&
        Array.isArray(envelope.directory.cards) && envelope.directory.cards.every(card =>
        card && Array.isArray(card.skills) && card.skills.length === 0 && card.identityFiles === undefined && card.allowTemplateImport === undefined);
    default: return false;
  }
}

export function readAgentIdentityProposal(value: unknown): AgentIdentityProposalInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { id: proposalId, publicationId, path, shareId, expectedRevision, text } = value as Record<string, unknown>;
  if (Object.keys(value).length !== 6 || !id(proposalId) || !token(publicationId) || !identityPath(path) || !id(shareId) ||
      typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
      typeof text !== "string" || text.includes("\0") || new TextEncoder().encode(text).length > 2048) return;
  return { id: proposalId, publicationId, path, shareId, expectedRevision, text };
}

export function readAgentDeviceEnvelope(value: unknown, now = Date.now()): AgentDeviceEnvelope | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const frame = value as Record<string, unknown>;
  const { transactionId, addressedTo, createdAt, roomId, membershipGeneration, channelGeneration } = frame;
  if (frame.version !== 1 || !id(transactionId) || !token(addressedTo) || !/^@[^:]+:.+$/.test(addressedTo) || !token(roomId) || !roomId.startsWith("!") ||
      typeof membershipGeneration !== "string" || !/^[a-f0-9]{64}$/.test(membershipGeneration) || !token(channelGeneration) || !channelGeneration.startsWith("$") ||
      typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt > now + 120_000 || now - createdAt > 86_400_000) return;
  const base = { version: 1 as const, transactionId, addressedTo, createdAt, roomId, membershipGeneration, channelGeneration };
  if (frame.kind === "profile-card") {
    const { names, profileEpoch, profileRevision } = frame;
    if (Object.keys(frame).length !== 11 || typeof profileRevision !== "number" || !Number.isSafeInteger(profileRevision) ||
        profileRevision < 1 || !id(profileEpoch) || !Array.isArray(names) || names.length > 128 || !names.every(name => text(name, 80)) ||
        now - createdAt >= friendAgentProfileLifetime || new TextEncoder().encode(JSON.stringify(names)).length > 24_000) return;
    return { ...base, kind: "profile-card", profileEpoch, profileRevision, names };
  }
  if (frame.kind === "profile-roster") {
    const { profileEpoch, profileRevision } = frame;
    if (Object.keys(frame).length !== 11 || typeof profileRevision !== "number" || !Number.isSafeInteger(profileRevision) ||
        profileRevision < 1 || !id(profileEpoch) || now - createdAt >= friendAgentProfileLifetime) return;
    const agents = readFriendAgentRoster(frame.agents);
    if (agents) return { ...base, kind: "profile-roster", profileEpoch, profileRevision, agents };
    return;
  }
  if ((frame.kind === "directory" || frame.kind === "friend-directory") && frame.directory && typeof frame.directory === "object" && !Array.isArray(frame.directory) &&
      new TextEncoder().encode(JSON.stringify(frame.directory)).length <= 25_000) {
    if (frame.kind === "friend-directory") {
      const envelope = { ...base, kind: "friend-directory" as const, directory: frame.directory as FederatedAgentDirectorySnapshot };
      return Object.keys(frame).length === 9 && isFriendshipAgentEnvelope(envelope) ? envelope : undefined;
    }
    const { identityFiles, templateImports, ownerReadable } = frame;
    if (ownerReadable !== undefined && ownerReadable !== true) return;
    if (identityFiles !== undefined && (!Array.isArray(identityFiles) || identityFiles.length > 30 ||
        identityFiles.some(files => files !== null && (!Array.isArray(files) || files.length > 3)))) return;
    if (templateImports !== undefined && (!Array.isArray(templateImports) || templateImports.length > 30 || templateImports.some(flag => typeof flag !== "boolean"))) return;
    if ((identityFiles !== undefined || templateImports !== undefined) && new TextEncoder().encode(JSON.stringify([frame.directory, identityFiles, templateImports])).length > 25_500) return;
    // The originating utility owns the strict directory schema. The recipient
    // validates it again before persisting anything or exposing any card.
    return { ...base, kind: "directory", directory: frame.directory as FederatedAgentDirectorySnapshot,
      ...(identityFiles === undefined ? {} : { identityFiles: identityFiles as (SharedAgentIdentityFile[] | null)[] }),
      ...(templateImports === undefined ? {} : { templateImports: templateImports as boolean[] }),
      ...(ownerReadable ? { ownerReadable: true as const } : {}) };
  }
  if (frame.kind === "call" || frame.kind === "shared-call" || frame.kind === "group-call") {
    const { requestId, publicationId, purpose } = frame;
    if (!id(requestId) || !token(publicationId) || !text(purpose, 2000)) return;
    if (frame.kind !== "group-call") return frame.group === undefined ? { ...base, kind: frame.kind, requestId, publicationId, purpose } : undefined;
    if (!frame.group || typeof frame.group !== "object" || Array.isArray(frame.group) || Object.keys(frame.group).length !== 4) return;
    const { roomId: groupRoomId, ownerJoinEventId, requesterJoinEventId, enableEventId } = frame.group as Record<string, unknown>;
    if (!token(groupRoomId) || !groupRoomId.startsWith("!") || groupRoomId.length <= 1 || groupRoomId === roomId ||
        !matrixEventId(ownerJoinEventId) || !matrixEventId(requesterJoinEventId) || !matrixEventId(enableEventId)) return;
    return { ...base, kind: "group-call", requestId, publicationId, purpose, group: { roomId: groupRoomId, ownerJoinEventId, requesterJoinEventId, enableEventId } };
  }
  if (frame.kind === "identity-proposal") {
    const proposal = readAgentIdentityProposal(frame.proposal);
    if (proposal) return { ...base, kind: "identity-proposal", proposal };
  }
  if (frame.kind === "identity-receipt" && frame.event && typeof frame.event === "object" && !Array.isArray(frame.event)) {
    const { kind, version, requestId, publicationId, requestVersion, state } = frame.event as Record<string, unknown>;
    if (Object.keys(frame.event).length === 6 && kind === "identity" && version === 1 && id(requestId) && token(publicationId) &&
        (state === "pending" || state === "approved" || state === "rejected" || state === "conflict") && typeof requestVersion === "number" &&
        requestVersion === (state === "pending" ? 1 : 2)) {
      return { ...base, kind: "identity-receipt", event: { kind, version, requestId, publicationId, requestVersion, state } };
    }
  }
  if (frame.kind === "receipt" && frame.event && typeof frame.event === "object" && !Array.isArray(frame.event)) {
    const body = frame.event as Record<string, unknown>;
    const { requestId, publicationId, requestVersion, state, result, reason } = body;
    if (body.version === 1 && id(requestId) && token(publicationId) && typeof requestVersion === "number" && Number.isSafeInteger(requestVersion) && requestVersion > 0 &&
        typeof state === "string" && states.has(state) && (reason === undefined || (state === "revoked" && reason === "scope-changed")) &&
        (result === undefined || (state === "succeeded" && text(result, 8192)))) {
      return { ...base, kind: "receipt", event: { version: 1, requestId, publicationId, requestVersion, state: state as AgentCallState,
        ...(reason ? { reason } : {}), ...(typeof result === "string" ? { result } : {}) } };
    }
  }
}
