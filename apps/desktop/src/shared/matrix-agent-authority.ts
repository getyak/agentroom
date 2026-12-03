export type FederatedSourceOwner = { ownerMxid: string; sourceDeviceId: string; sourceGeneration: string };

type FederatedRoomPeer = { roomId: string; peerMxid: string };
export type FederatedRoomAuthority = FederatedRoomPeer & (
  { state: "verified"; peerIdentityKey: string; peerDeviceIds: string[]; membershipGeneration: string; channelGeneration: string;
    friendshipOnly?: true;
    deviceKeys?: Record<string, { curveKey: string; edKey: string }> }
  | { state: "closed" | "paused" }
);

export type FederatedGroupAgent = { ownerMxid: string; agentId: string; sourceDeviceId: string; eventId: string };
export const MATRIX_GROUP_AGENT = "com.agentstudio.group.agent.v1";

export function readEnabledGroupAgent(event: { id?: string; sender?: string; stateKey?: string; content: Record<string, unknown> }): FederatedGroupAgent | undefined {
  const { id, sender, stateKey, content } = event;
  const { agentId, sourceDeviceId, enabled, version } = content;
  if (version !== 1 || enabled !== true || Object.keys(content).length !== 4 || !id?.startsWith("$") ||
      !sender || !/^@[^:\s]+:.+$/u.test(sender) || typeof agentId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(agentId) ||
      typeof sourceDeviceId !== "string" || !/^[^\s\u0000-\u001f\u007f]{1,255}$/u.test(sourceDeviceId) ||
      stateKey !== JSON.stringify([sender, agentId])) return;
  return { ownerMxid: sender, agentId, sourceDeviceId, eventId: id };
}

export type FederatedGroupAuthority = { roomId: string } & (
  { state: "verified"; members: Record<string, string | null>; agents: FederatedGroupAgent[]; canManage?: boolean }
  | { state: "closed" | "paused" }
);

export type MatrixAgentAuthority = {
  owner: FederatedSourceOwner | null;
  observedAt: number;
  validUntil: number;
  channels: FederatedRoomAuthority[];
  groups?: FederatedGroupAuthority[];
};

export type FederatedAuthoritySnapshot = MatrixAgentAuthority & { sequence: number };
