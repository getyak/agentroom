export type MatrixCommand =
  | { action: "status" | "logout" }
  | { action: "login"; homeserver: string; username: string; password: string }
  | { action: "friend-request"; mxid: string; note?: string }
  | { action: "group-create"; title: string; members: string[] }
  | { action: "group-invite"; roomId: string; mxid: string }
  | { action: "accept" | "reject" | "leave" | "timeline"; roomId: string }
  | { action: "send"; roomId: string; text: string; transactionId: string };

export type MatrixMembership = "invite" | "join" | "leave";
export type MatrixRoomKind = "contact" | "group" | "direct";

export interface MatrixRoomSummary {
  id: string;
  title: string;
  kind: MatrixRoomKind;
  membership: MatrixMembership;
  encrypted: boolean;
  accepted?: boolean;
  acceptancePending?: boolean;
  peerMxid?: string;
  peerMembership?: MatrixMembership;
  inviterMxid?: string;
  invitationNote?: string;
  updatedAt: number;
}

export interface MatrixMessage {
  id: string;
  sender: string;
  text: string | null;
  sentAt: number;
}

export interface MatrixSnapshot {
  state: "signed-out" | "connecting" | "ready" | "offline";
  account?: { mxid: string; homeserver: string };
  rooms: MatrixRoomSummary[];
  activeRoomId?: string;
  messages?: MatrixMessage[];
  notice?: string;
}

export interface MatrixBridge {
  matrix(command: MatrixCommand): Promise<MatrixSnapshot>;
  onMatrixChanged(callback: () => void): () => void;
}
