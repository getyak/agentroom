export type FederatedSourceOwner = { ownerMxid: string; sourceDeviceId: string; sourceGeneration: string };

type FederatedRoomPeer = { roomId: string; peerMxid: string };
export type FederatedRoomAuthority = FederatedRoomPeer & (
  { state: "verified"; peerIdentityKey: string; peerDeviceIds: string[]; membershipGeneration: string; channelGeneration: string }
  | { state: "closed" | "paused" }
);

export type MatrixAgentAuthority = {
  owner: FederatedSourceOwner | null;
  observedAt: number;
  validUntil: number;
  channels: FederatedRoomAuthority[];
};

export type FederatedAuthoritySnapshot = MatrixAgentAuthority & { sequence: number };
