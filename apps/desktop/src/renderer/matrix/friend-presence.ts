import type { MatrixPresence, MatrixRoomSummary } from "../../../../personal/src/matrix-contract";

export function matrixPresenceRequest(url: URL, share: boolean) {
  // The SDK defaults to set_presence=offline. Opt-in changes only that device's normal sync requests.
  if (!share || !/^\/_matrix\/client\/v3\/sync$/.test(url.pathname) || url.searchParams.get("set_presence") !== "offline") return url;
  const request = new URL(url);
  request.searchParams.set("set_presence", "online");
  return request;
}

function readPresence(value: unknown): MatrixPresence | undefined {
  if (!value || typeof value !== "object" || !("presence" in value)) return;
  const { presence } = value;
  if (presence === "online" || presence === "offline" || presence === "unavailable") return presence;
}

function presencePeer(room: MatrixRoomSummary) {
  if (room.kind === "contact" && room.encrypted && room.accepted && room.membership === "join" && room.peerMembership === "join" &&
      !room.contactRemovalPending) return room.peerMxid;
}

type Peer = { requested: boolean; state?: MatrixPresence };

/** The runtime creates one directory per authenticated Matrix client. */
export class MatrixFriendPresence {
  private peers = new Map<string, Peer>();
  private inFlight = 0;
  private readonly read: (mxid: string) => Promise<unknown>;
  private readonly changed: () => void;

  constructor(read: (mxid: string) => Promise<unknown>, changed: () => void) {
    this.read = read;
    this.changed = changed;
  }

  clear() { this.peers.clear(); }

  observe(mxid: string, value: unknown) {
    const peer = this.peers.get(mxid);
    const state = readPresence(value);
    if (!peer || !state || peer.state === state) return;
    peer.state = state;
    this.changed();
  }

  project(rooms: MatrixRoomSummary[]) {
    const joined = new Set(rooms.map(presencePeer));
    for (const mxid of this.peers.keys()) if (!joined.has(mxid)) this.peers.delete(mxid);
    for (const mxid of joined) if (mxid && !this.peers.has(mxid)) this.peers.set(mxid, { requested: false });
    this.seed();
    return rooms.map(room => {
      const mxid = presencePeer(room);
      const peerPresence = mxid && this.peers.get(mxid)?.state;
      return peerPresence ? { ...room, peerPresence } : room;
    });
  }

  private seed() {
    for (const [mxid, peer] of this.peers) {
      if (this.inFlight >= 4) break;
      if (peer.requested || peer.state) continue;
      peer.requested = true;
      this.inFlight++;
      void this.read(mxid).then(value => {
        if (this.peers.get(mxid) !== peer || peer.state) return;
        // Synapse also returns bare offline for users without a presence record.
        if (readPresence(value) === "offline" &&
            !(value && typeof value === "object" && "last_active_ago" in value &&
              typeof value.last_active_ago === "number" && value.last_active_ago >= 0)) return;
        this.observe(mxid, value);
      }).catch(() => { /* A server that withholds presence leaves the status unknown. */ }).finally(() => {
        this.inFlight--;
        this.seed();
      });
    }
  }
}
