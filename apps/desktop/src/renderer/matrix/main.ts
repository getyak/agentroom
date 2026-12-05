import {
  ClientEvent, createClient, EventStatus, EventType, GuestAccess, HistoryVisibility, IndexedDBStore, JoinRule, KnownMembership,
  MatrixError, MatrixEvent, MatrixEventEvent, Method, MsgType, Preset, RoomEvent, RoomStateEvent, SyncState,
  type MatrixClient, type Room, type ICreateRoomOpts,
} from "matrix-js-sdk";
import { CrossSigningKey, CryptoEvent, type CryptoApi } from "matrix-js-sdk/lib/crypto-api/index";
import { mayCancelMatrixApproval, type MatrixFriendPreview, type MatrixMessage, type MatrixRoomSummary, type MatrixSnapshot } from "../../../../personal/src/matrix-contract";
import { MATRIX_GROUP_AGENT, readEnabledGroupAgent, type FederatedGroupAuthority, type FederatedRoomAuthority, type MatrixAgentAuthority } from "../../shared/matrix-agent-authority";
import {
  matrixContactPreferenceEventType, matrixContactPreferenceFields, matrixContactPreferenceKey, matrixContactPreferencePrefix,
  readMatrixContactPreferenceData, type MatrixContactPreferenceChange, type MatrixContactPreferences,
} from "../../../../personal/src/matrix-contact-preference";
import { AGENT_DEVICE_EVENT, isFriendshipAgentEnvelope, readAgentDeviceEnvelope, type AgentDeviceEnvelope, type AgentDeviceIncoming, type AgentDeviceReceipt, type AgentDeviceSend } from "../../shared/matrix-agent-device";
import {
  canSendMatrixText, contactAccepted, matchesPriorContactInvite, MATRIX_CONTACT_ACCEPT, MATRIX_CONTACT_ACCOUNT_DATA, MATRIX_CONTACT_AGENT_PREVIEW,
  MATRIX_CONTACT_TYPE, matrixProfileName, organizeMatrixContactRooms, readContactAgentPreview, sameMatrixOwnAgentScope,
  type ContactMembership, type MatrixCryptoSession, type MatrixRuntimeCommand, type MatrixRuntimeResult, type MatrixSessionRecord, type MatrixShareDraft,
} from "../../shared/federated-matrix";
import { MatrixVerification, MatrixVerificationError } from "./verification";
import { MatrixFriendPresence, matrixPresenceRequest } from "./friend-presence";
import { acknowledgedMatrixText, matrixDisplayName, matrixOwnAgentReceipt, readEncryptedMatrixMessages, sendMatrixText, sendScopedMatrixText, setMatrixReaction, withScopedMatrixRecipients } from "./messages";
import { readMatrixMedia } from "./media-crypto";
import { downloadMatrixMedia, matrixMediaEvent, MatrixMediaError, sendMatrixMedia } from "./media";
import { decryptMatrixKeyFile, encryptMatrixKeyFile } from "../../shared/matrix-key-file";
import { enrollOfficialWelcome, MATRIX_WELCOME_ACCOUNT_DATA, welcomeContactCaption, welcomeMembershipQuery, type OfficialWelcomeRoom, type WelcomeMembership } from "../../shared/official-welcome";
import { mergeWelcomeContacts, officialWelcomeCard } from "./welcome-contact";
import {
  compatibilityNotice, isExactEncryptedContactEvent, matchesCompatibilityRoomState,
  matrixContactRecipientField, MATRIX_CONTACT_COMPAT_ACCOUNT_DATA, publishCompatibilityAttempt, sameContactMembership, type ContactCompatibility,
} from "./contact-compat";

interface RuntimePort {
  listen(callback: (id: string, command: MatrixRuntimeCommand) => void): void;
  onCancel(callback: (id: string) => void): void;
  reply(id: string, result: MatrixRuntimeResult | { error: string }): void;
  changed(): void;
  authorityChanged(kind: "rooms" | "owner"): void;
  deviceInboxChanged(): void;
}

declare global { interface Window { agentRoomMatrixRuntime: RuntimePort } }
declare module "matrix-js-sdk/lib/@types/event" {
  interface TimelineEvents {
    [MATRIX_CONTACT_ACCEPT]: { roomId: string; initiator: string; recipient: string; membership: ContactMembership };
    [MATRIX_CONTACT_AGENT_PREVIEW]: { version: 1; names: string[]; receiptId: string; addressedTo: string;
      "m.relates_to": { event_id: string; rel_type: string } };
  }
  interface StateEvents {
    [MATRIX_GROUP_AGENT]: { agentId: string; sourceDeviceId: string; enabled: boolean; version: 1 };
  }
  interface RoomAccountDataEvents {
    [MATRIX_CONTACT_ACCOUNT_DATA]: { eventId: string };
    [MATRIX_CONTACT_COMPAT_ACCOUNT_DATA]: { eventId: string; receiptId: string };
  }
}

const port = window.agentRoomMatrixRuntime;
const suppressLogs = () => {};
const logger = {
  trace: suppressLogs, debug: suppressLogs, info: suppressLogs,
  warn: suppressLogs, error: suppressLogs, getChild: () => logger,
};
const encryptionSettings: NonNullable<ICreateRoomOpts["initial_state"]> = [
  { type: EventType.RoomEncryption, state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } },
  { type: EventType.RoomHistoryVisibility, state_key: "", content: { history_visibility: HistoryVisibility.Joined } },
  { type: EventType.RoomGuestAccess, state_key: "", content: { guest_access: GuestAccess.Forbidden } },
];
let client: MatrixClient | undefined;
let verification: MatrixVerification | undefined;
let account: MatrixSnapshot["account"];
let state: MatrixSnapshot["state"] = "signed-out";
let officialWelcomeRoom: OfficialWelcomeRoom | undefined;
let welcomeRoomLeft = false;
const receiptLookups = new Map<string, { id: string; retryAfter: number }>();
const receipts = new Map<string, MatrixEvent>();
const agentPreviews = new Map<string, { receiptId: string; requestedAt: number; loading: boolean; events: MatrixEvent[] }>();
const membershipLookups = new Map<string, {
  generation: string; result?: ContactMembership; joinedEvents?: { initiator: string[]; recipient: string[] };
  inFlight: Promise<ContactMembership | undefined>; retryAfter: number;
}>();
const acknowledgedLeaves = new WeakMap<Room, MatrixEvent>();
const groupJoins = new WeakMap<MatrixEvent, { joinId?: string; retryAt: number }>();
const confirming = new Map<string, Promise<void>>();
let acceptancePrefix: string | undefined;
let pendingChanges = false;
let liveSyncAt = 0;
const presenceSyncLifetimeMs = 60_000;
let lastPresenceSyncAt = 0;
let friendPresence: MatrixFriendPresence | undefined;
let presencePreferenceKey: string | undefined;
let authorityEpoch = 0;
let syncProofBroken = false;
let agentInboxKey: string | undefined;
const activeCommands = new Map<string, AbortController>();
const directoryCommands = new Set<AbortController>();
const guardedContactSends = new Map<string, { roomId: string; active: () => boolean; signal: AbortSignal }>();
const compatibilityJobs = new Map<string, { receiptId: string; abort: AbortController; isCurrent(): boolean }>();
let compatibilityClient: MatrixClient | undefined;
const contactPreferenceKeys = new Map<string, string | Promise<string>>();
const acknowledgedContactPreferences = new Map<string, MatrixContactPreferenceChange>();
const shortRequestDeadlineMs = 32_000;

type InboxEntry = { inboxId: string; sender: string; deviceId: string; curveKey: string; receivedAt: number; envelope: AgentDeviceEnvelope;
  friendshipOnly?: true };
type ContactRemoval = { generation: string; retired: string[]; reopened: string[] };

function knownInboxContact(entry: Pick<InboxEntry, "envelope" | "sender">) {
  const room = client?.getRoom(entry.envelope.roomId);
  if (!room) return;
  const peer = contactParticipants(room);
  return Boolean(peer && contactPolicyAllows(room, peer) && !contactRoomFenced(entry.sender, room.roomId) &&
    ((peer.initiator === account?.mxid && peer.recipient === entry.sender) || (peer.recipient === account?.mxid && peer.initiator === entry.sender)));
}

function readDeviceInbox(): InboxEntry[] {
  if (!agentInboxKey) return [];
  try {
    const value = JSON.parse(localStorage.getItem(agentInboxKey) ?? "[]") as InboxEntry[];
    const time = Date.now();
    return Array.isArray(value) ? value.filter(entry => {
      if (!readAgentDeviceEnvelope(entry?.envelope)) return false;
      const known = knownInboxContact(entry);
      return known === true || (known === undefined && time - entry.receivedAt < 120_000);
    }) : [];
  } catch { return []; }
}

function saveDeviceInbox(entries: InboxEntry[]) {
  if (agentInboxKey) localStorage.setItem(agentInboxKey, JSON.stringify(entries));
}

function invalidateAuthority(kind: "rooms" | "owner") {
  authorityEpoch++;
  port.authorityChanged(kind);
}

function changed() {
  if (pendingChanges) return;
  pendingChanges = true;
  queueMicrotask(() => { pendingChanges = false; port.changed(); });
}

const mediaSends = new Map<string, { roomId: string; signal: AbortSignal; assertAllowed(): void }>();

function serverFetch(origin: string, sharePresence?: () => boolean): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin || !url.pathname.startsWith("/_matrix/")) throw new Error("Matrix 地址与当前账号不一致");
    // The SDK stops its fetch timeout once headers arrive. Keep the send deadline through the JSON acknowledgement.
    let signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const roomSend = /^\/_matrix\/client\/[^/]+\/rooms\/([^/]+)\/send\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    const guard = roomSend && guardedContactSends.get(roomSend[3]!);
    const attachment = roomSend && mediaSends.get(roomSend[3]!);
    if (attachment) {
      if (roomSend[2] !== EventType.RoomMessageEncrypted ||
          decodeURIComponent(roomSend[1]!) !== attachment.roomId) throw new MatrixMediaError("附件只能发送到原加密会话");
      attachment.assertAllowed();
      signal = signal ? AbortSignal.any([signal, attachment.signal]) : attachment.signal;
    }
    if (guard && (roomSend[2] !== EventType.RoomMessageEncrypted || decodeURIComponent(roomSend[1]!) !== guard.roomId)) {
      throw new Error("好友事件只能发送到原加密会话");
    }
    if (roomSend?.[2] === EventType.RoomMessageEncrypted) {
      const deadline = new AbortController();
      window.setTimeout(() => deadline.abort(), shortRequestDeadlineMs);
      signal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      if (guard) {
        if (!guard.active()) throw new Error("好友或 Agent 状态已变化");
        guard.signal.throwIfAborted();
        signal = AbortSignal.any([signal, guard.signal]);
      }
    }
    const syncRequest = matrixPresenceRequest(url, sharePresence?.() === true);
    const outbound = syncRequest === url ? input : input instanceof Request ? new Request(syncRequest, input) : syncRequest;
    return fetch(outbound, { ...init, signal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
  };
}

async function cryptoDatabasePrefix(session: MatrixCryptoSession) {
  const sessionKey = new TextEncoder().encode(JSON.stringify([session.homeserver, session.userId, session.deviceId]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", sessionKey));
  return `agentroom-matrix-${Array.from(digest, value => value.toString(16).padStart(2, "0")).join("")}`;
}

async function recoverRoomKeys(next: MatrixClient, previous: MatrixCryptoSession, signal: AbortSignal) {
  const archive = createClient({ baseUrl: previous.homeserver, userId: previous.userId, deviceId: previous.deviceId, logger,
    fetchFn: async () => { throw new Error("仅可在本机读取旧设备密钥"); } });
  try {
    await archive.initRustCrypto({ cryptoDatabasePrefix: await cryptoDatabasePrefix(previous), storagePassword: previous.storagePassword });
    signal.throwIfAborted();
    const source = archive.getCrypto(), target = next.getCrypto();
    if (!source || !target) throw new MatrixActionError("无法恢复本机房间密钥");
    const keys = await source.exportRoomKeysAsJson();
    signal.throwIfAborted();
    if (keys !== "[]") await target.importRoomKeysAsJson(keys);
  } finally { archive.stopClient(); }
}

async function restore(session: MatrixSessionRecord, signal: AbortSignal, previous?: MatrixCryptoSession) {
  const prefix = await cryptoDatabasePrefix(session);
  const store = new IndexedDBStore({ indexedDB, localStorage, dbName: `${prefix}-sync` });
  const presenceKey = `${prefix}.share-presence`;
  const next = createClient({
    logger, store, timelineSupport: true, baseUrl: session.homeserver, userId: session.userId,
    deviceId: session.deviceId, accessToken: session.accessToken, verificationMethods: ["m.sas.v1"],
    // Bound a stalled request before the desktop IPC times out. Sync sets its own long-poll deadline.
    localTimeoutMs: shortRequestDeadlineMs,
    fetchFn: serverFetch(session.homeserver, () => client === next && account?.sharePresence === true),
  });
  const presence = new MatrixFriendPresence(mxid => next.getPresence(mxid), () => { if (client === next) changed(); });
  let presenceExpiry: number | undefined;
  let presenceBatchFailed = false;
  function clearPresence() {
    window.clearTimeout(presenceExpiry);
    lastPresenceSyncAt = 0;
    presence.clear();
  }
  try {
    await store.startup();
    await next.initRustCrypto({ cryptoDatabasePrefix: prefix, storagePassword: session.storagePassword });
    if (previous) {
      if (previous.homeserver !== session.homeserver || previous.userId !== session.userId || previous.deviceId === session.deviceId) {
        throw new MatrixActionError("房间密钥与当前 Matrix 账号不匹配");
      }
      await recoverRoomKeys(next, previous, signal);
    }
    signal.throwIfAborted();
    const nextVerification = new MatrixVerification(next, roomId => verifiedContactPeer(next, roomId), changed);
    let initializedAccount = false;
    next.on(ClientEvent.SyncUnexpectedError, () => {
      if (client !== next) return;
      syncProofBroken = true;
      liveSyncAt = 0;
      presenceBatchFailed = true;
      clearPresence();
      changed();
      invalidateAuthority("rooms");
    });
    next.on(ClientEvent.Sync, (nextState, _previous, syncData) => {
      if (client !== next) return;
      const wasLive = liveSyncAt !== 0;
      const caughtUp = nextState === SyncState.Syncing && !syncData?.catchingUp;
      liveSyncAt = caughtUp && !syncProofBroken ? Date.now() : 0;
      if (wasLive && !liveSyncAt) invalidateAuthority("rooms");
      window.clearTimeout(presenceExpiry);
      if (caughtUp && !presenceBatchFailed) {
        lastPresenceSyncAt = Date.now();
        presenceExpiry = window.setTimeout(() => {
          if (client !== next) return;
          clearPresence();
          changed();
        }, presenceSyncLifetimeMs);
      } else if (nextState !== SyncState.Prepared) clearPresence();
      if (nextState === SyncState.Syncing) presenceBatchFailed = false;
      state = nextState === SyncState.Syncing || nextState === SyncState.Prepared ? "ready"
        : nextState === SyncState.Error || nextState === SyncState.Reconnecting ? "offline" : "connecting";
      if (state === "ready") {
        if (!initializedAccount) {
          initializedAccount = true;
          void prepareMatrixIdentity(next, nextVerification).catch(() => {});
          void next.getProfileInfo(session.userId).then(profile => {
            if (client === next && account && account.displayName === undefined && profile.displayname) {
              account = { ...account, displayName: matrixProfileName(profile.displayname) };
              changed();
            }
          }).catch(() => {});
        }
        resumeAcceptances(next);
      }
      changed();
    });
    next.on(ClientEvent.Event, event => {
      const sender = event.getSender();
      if (client === next && event.getType() === "m.presence" && !event.getRoomId() && sender && sender !== session.userId) {
        presence.observe(sender, event.getContent());
      }
    });
    next.on(RoomEvent.Timeline, changed);
    next.on(RoomEvent.LocalEchoUpdated, changed);
    next.on(MatrixEventEvent.Decrypted, changed);
    next.on(RoomEvent.MyMembership, changed);
    next.on(RoomEvent.AccountData, changed);
    next.on(ClientEvent.AccountData, event => {
      if (client !== next || !event.getType().startsWith(`${matrixContactPreferencePrefix}.`)) return;
      acknowledgedContactPreferences.delete(event.getType());
      changed();
    });
    next.on(RoomEvent.Redaction, (event, room) => {
      if (client === next) {
        const job = compatibilityJobs.get(room.roomId);
        if (job && (event.getAssociatedId() ?? event.getOriginalContent().redacts) === job.receiptId) job.abort.abort();
      }
      agentPreviews.delete(room.roomId);
      changed();
    });
    const tracked = (userId: string) => next.getRooms().some(room => {
      const contact = contactParticipants(room);
      return contact?.initiator === userId || contact?.recipient === userId;
    });
    next.on(CryptoEvent.UserTrustStatusChanged, userId => {
      if (client !== next) return;
      if (userId === session.userId) invalidateAuthority("owner");
      else if (tracked(userId)) invalidateAuthority("rooms");
    });
    next.on(CryptoEvent.KeysChanged, () => { if (client === next) invalidateAuthority("owner"); });
    next.on(CryptoEvent.DevicesUpdated, users => {
      if (client !== next) return;
      if (users.includes(session.userId)) invalidateAuthority("owner");
      else if (users.some(tracked)) invalidateAuthority("rooms");
    });
    const cancelStaleCompatibility = (roomId: string) => {
      if (client !== next) return;
      const job = compatibilityJobs.get(roomId);
      if (job && !job.isCurrent()) job.abort.abort();
    };
    const changedRoom = (room: Room | undefined) => {
      if (client !== next || !room) return;
      cancelStaleCompatibility(room.roomId);
      if (contactParticipants(room) || groupPolicyAllows(room) || room.currentState.getStateEvents(MATRIX_GROUP_AGENT).length) invalidateAuthority("rooms");
    };
    next.on(RoomStateEvent.Events, (event, roomState) => {
      if ([EventType.RoomMember, EventType.RoomCreate, EventType.RoomJoinRules, EventType.RoomHistoryVisibility, EventType.RoomEncryption, EventType.RoomPowerLevels, MATRIX_GROUP_AGENT]
        .some(type => type === event.getType())) changedRoom(next.getRoom(roomState.roomId) ?? undefined);
    });
    // The SDK emits Events before updating RoomMember and Members after the update.
    next.on(RoomStateEvent.Members, (_event, roomState) => cancelStaleCompatibility(roomState.roomId));
    next.on(RoomEvent.MyMembership, changedRoom);
    next.on(RoomEvent.TimelineReset, changedRoom);
    next.on(RoomEvent.Redaction, (_event, room) => changedRoom(room));
    next.on(ClientEvent.ReceivedToDeviceMessage, ({ message, encryptionInfo }) => {
      if (client !== next || !agentInboxKey || message.type !== AGENT_DEVICE_EVENT || !encryptionInfo?.senderDevice ||
          encryptionInfo.sender !== message.sender || !encryptionInfo.senderCurve25519KeyBase64) return;
      const envelope = readAgentDeviceEnvelope(message.content);
      if (!envelope || envelope.addressedTo !== session.userId || (!encryptionInfo.senderVerified && !isFriendshipAgentEnvelope(envelope))) return;
      const scope = knownInboxContact({ sender: message.sender, envelope });
      if (scope === false) return;
      const inboxId = JSON.stringify([message.sender, encryptionInfo.senderDevice, envelope.transactionId]);
      const inbox = readDeviceInbox();
      const peerPackets = inbox.filter(entry => entry.sender === message.sender);
      if (inbox.some(entry => entry.inboxId === inboxId) || inbox.length >= 96 || peerPackets.length >= 16 ||
          (scope === undefined && (peerPackets.some(entry => entry.envelope.kind === envelope.kind && knownInboxContact(entry) === undefined) ||
            inbox.filter(entry => knownInboxContact(entry) === undefined).length >= 6))) return;
      try {
        saveDeviceInbox([...inbox, { inboxId, sender: message.sender, deviceId: encryptionInfo.senderDevice,
          curveKey: encryptionInfo.senderCurve25519KeyBase64, receivedAt: Date.now(), envelope,
          ...(!encryptionInfo.senderVerified && { friendshipOnly: true }) }]);
        port.deviceInboxChanged();
      } catch { /* A copy that could not be saved cannot be dispatched. */ }
    });
    stopCompatibilityJobs();
    contactPreferenceKeys.clear();
    acknowledgedContactPreferences.clear();
    client = next;
    compatibilityClient = next;
    agentInboxKey = `${prefix}.agent-device-inbox`;
    syncProofBroken = false;
    acceptancePrefix = `${prefix}.accept.`;
    presencePreferenceKey = presenceKey;
    friendPresence = presence;
    account = { mxid: session.userId, homeserver: session.homeserver, deviceId: session.deviceId,
      sharePresence: localStorage.getItem(presenceKey) === "1" };
    verification = nextVerification;
    state = "connecting";
    void next.startClient({ initialSyncLimit: 50, disablePresence: true, lazyLoadMembers: false }).catch(() => {
      if (client === next) { state = "offline"; changed(); }
    });
  } catch (error) {
    if (client === next) clearPresence();
    next.stopClient();
    throw error;
  }
}

async function prepareMatrixIdentity(active: MatrixClient, identity: MatrixVerification) {
  await identity.bootstrap();
  if (client === active && account && !account.identityReady) {
    account = { ...account, identityReady: true };
    changed();
  }
}

function contactParticipants(room: Room) {
  const create = room.currentState.getStateEvents(EventType.RoomCreate, "");
  const content = create?.getContent();
  return content?.type === MATRIX_CONTACT_TYPE && typeof content[matrixContactRecipientField] === "string" && create?.getSender()
    ? { initiator: create.getSender()!, recipient: content[matrixContactRecipientField] as string }
    : undefined;
}

function contactPolicyAllows(room: Room, participants: { initiator: string; recipient: string }) {
  return room.currentState.getStateEvents(EventType.RoomJoinRules, "")?.getContent().join_rule === JoinRule.Invite &&
    room.currentState.getStateEvents(EventType.RoomHistoryVisibility, "")?.getContent().history_visibility === HistoryVisibility.Joined &&
    room.getMembers().every(member => member.userId === participants.initiator || member.userId === participants.recipient);
}

function sameMembershipEvent(first: MatrixEvent | null, second: MatrixEvent | null) {
  if (first === second) return true;
  const eventId = first?.getId();
  return eventId !== undefined && eventId === second?.getId();
}

function myMembership(room: Room) {
  const left = acknowledgedLeaves.get(room);
  const own = account?.mxid;
  if (left && own && sameMembershipEvent(left, room.currentState.getStateEvents(EventType.RoomMember, own))) {
    return KnownMembership.Leave;
  }
  if (left) acknowledgedLeaves.delete(room);
  return room.getMyMembership();
}

function groupPolicyAllows(room: Room) {
  return !contactParticipants(room) && myMembership(room) === KnownMembership.Join &&
    room.currentState.getStateEvents(EventType.RoomEncryption, "")?.getContent().algorithm === "m.megolm.v1.aes-sha2" &&
    room.currentState.getStateEvents(EventType.RoomJoinRules, "")?.getContent().join_rule === JoinRule.Invite &&
    room.currentState.getStateEvents(EventType.RoomHistoryVisibility, "")?.getContent().history_visibility === HistoryVisibility.Joined;
}

async function priorMember(active: MatrixClient, room: Room, eventId: string, userId: string) {
  const raw = await active.fetchRoomEvent(room.roomId, eventId);
  const event = new MatrixEvent(raw);
  if (event.getType() === EventType.RoomMember && event.getStateKey() === userId && event.getId() === eventId) return event;
  throw new Error("无法验证房间成员事件");
}

async function resolveMembership(active: MatrixClient, room: Room, member: MatrixEvent, mxid: string) {
  let joined = member;
  const joinedEvents: string[] = [];
  for (let step = 0; step < 20; step++) {
    const joinId = joined.getId();
    if (!joinId || joined.getContent().membership !== KnownMembership.Join || joined.getSender() !== mxid) return;
    joinedEvents.push(joinId);
    const unsigned = joined.getUnsigned();
    const previousId = unsigned.replaces_state;
    const previous = joined.getPrevContent().membership;
    if (previous !== KnownMembership.Join) {
      return { joinId, joinedEvents, joinUnsigned: unsigned,
        inviteId: previous === KnownMembership.Invite && typeof previousId === "string" ? previousId : undefined };
    }
    if (typeof previousId !== "string") return;
    joined = await priorMember(active, room, previousId, mxid);
  }
}

function groupAuthority(active: MatrixClient, room: Room, relevantMembers: Set<string>): FederatedGroupAuthority | undefined {
  const events = room.currentState.getStateEvents(MATRIX_GROUP_AGENT);
  if (contactParticipants(room) || (!events.length && !groupPolicyAllows(room))) return;
  const roomId = room.roomId;
  if (myMembership(room) === KnownMembership.Leave || myMembership(room) === KnownMembership.Ban) return { roomId, state: "closed" };
  if (myMembership(room) !== KnownMembership.Join) return { roomId, state: "paused" };
  if (!groupPolicyAllows(room)) return { roomId, state: "closed" };
  // Ordinary room state contains only the enabled Agent reference. Requests and results are device messages.
  const agents = events.flatMap(event => {
    if (event.isRedacted()) return [];
    const enabled = readEnabledGroupAgent({ id: event.getId(), sender: event.getSender(), stateKey: event.getStateKey(), content: event.getContent() });
    return enabled ? [enabled] : [];
  });
  const members = room.getJoinedMembers();
  if (members.length > 500 || agents.length > 100) return { roomId, state: "paused" };
  const ownMxid = active.getUserId();
  return { roomId, state: "verified", agents, canManage: Boolean(ownMxid && room.currentState.maySendStateEvent(MATRIX_GROUP_AGENT, ownMxid)),
    members: Object.fromEntries(members.map(member => {
    const event = member.events.member;
    if (!agents.length || !relevantMembers.has(member.userId) || !event?.getId()) return [member.userId, null];
    let lookup = groupJoins.get(event);
    if (!lookup || Date.now() >= lookup.retryAt) {
      const pending = { joinId: undefined as string | undefined, retryAt: Infinity };
      groupJoins.set(event, pending);
      lookup = pending;
      void resolveMembership(active, room, event, member.userId).then(result => { pending.joinId = result?.joinId; })
        .catch(() => {}).finally(() => {
          if (!pending.joinId) pending.retryAt = Date.now() + 10_000;
          if (client === active && room.getMember(member.userId)?.events.member === event) changed();
        });
    }
    return [member.userId, lookup.joinId ?? null];
  })) };
}

function membershipLookup(room: Room, participants: { initiator: string; recipient: string }) {
  const active = client;
  const initiator = room.getMember(participants.initiator)?.events.member;
  const recipient = room.getMember(participants.recipient)?.events.member;
  if (!active || !contactPolicyAllows(room, participants) || !initiator?.getId() || !recipient?.getId() ||
      initiator.getContent().membership !== KnownMembership.Join || recipient.getContent().membership !== KnownMembership.Join) return;
  const generation = JSON.stringify([initiator.getId(), recipient.getId()]);
  const existing = membershipLookups.get(room.roomId);
  if (existing?.generation === generation && Date.now() < existing.retryAfter) return existing;
  const entry: NonNullable<typeof existing> = { generation, retryAfter: Infinity, inFlight: Promise.resolve(undefined) };
  entry.inFlight = (async () => {
    const initiatorJoin = await resolveMembership(active, room, initiator, participants.initiator);
    const recipientJoin = await resolveMembership(active, room, recipient, participants.recipient);
    if (!initiatorJoin || !recipientJoin?.inviteId) return;
    try {
      const invitation = await priorMember(active, room, recipientJoin.inviteId, participants.recipient);
      if (invitation.getSender() !== participants.initiator || invitation.getContent().membership !== KnownMembership.Invite) return;
    } catch (error) {
      // Joined-only history can hide the invite itself from its recipient.
      // The synced join still binds the exact prior membership and its sender.
      if (!(error instanceof MatrixError) || error.httpStatus !== 404 ||
          !matchesPriorContactInvite(recipientJoin.joinUnsigned, recipientJoin.inviteId, participants.initiator)) return;
    }
    if (client !== active || membershipLookups.get(room.roomId) !== entry) return;
    entry.joinedEvents = { initiator: initiatorJoin.joinedEvents, recipient: recipientJoin.joinedEvents };
    entry.result = { initiatorJoin: initiatorJoin.joinId, recipientJoin: recipientJoin.joinId, invitation: recipientJoin.inviteId };
    return entry.result;
  })().catch(() => undefined).finally(() => {
    if (!entry.result) entry.retryAfter = Date.now() + 10_000;
    changed();
  });
  membershipLookups.set(room.roomId, entry);
  return entry;
}

function matchesReceipt(event: MatrixEvent, room: Room, participants: { initiator: string; recipient: string }, membership: ContactMembership) {
  const body = event.getContent();
  if (!body.membership || typeof body.membership !== "object") return false;
  return event.getType() === MATRIX_CONTACT_ACCEPT && !event.isRedacted() && contactAccepted({
    roomId: room.roomId, ...participants, membership, joined: room.getJoinedMembers().map(member => member.userId),
  }, {
    roomId: typeof body.roomId === "string" ? body.roomId : "",
    sender: event.getSender() ?? "",
    initiator: typeof body.initiator === "string" ? body.initiator : "",
    recipient: typeof body.recipient === "string" ? body.recipient : "",
    encrypted: event.getWireType() === EventType.RoomMessageEncrypted && event.getId()?.startsWith("$") === true,
    membership: body.membership as ContactMembership,
  });
}

function receiptFor(room: Room, participants: { initiator: string; recipient: string }): boolean {
  const membership = membershipLookup(room, participants)?.result;
  if (!membership) return false;
  const live = room.getLiveTimeline().getEvents().findLast(event => matchesReceipt(event, room, participants, membership));
  if (live) {
    receipts.set(room.roomId, live);
    if (room.getAccountData(MATRIX_CONTACT_ACCOUNT_DATA)?.getContent().eventId !== live.getId() &&
        receiptLookups.get(room.roomId)?.id !== live.getId()) {
      const eventId = live.getId()!;
      receiptLookups.set(room.roomId, { id: eventId, retryAfter: Date.now() + 10_000 });
      void client?.setRoomAccountData(room.roomId, MATRIX_CONTACT_ACCOUNT_DATA, { eventId })
        .catch(() => { /* The live receipt is still authoritative. */ });
    }
    return true;
  }
  const cached = receipts.get(room.roomId);
  if (cached && matchesReceipt(cached, room, participants, membership)) return true;
  const eventId = room.getAccountData(MATRIX_CONTACT_ACCOUNT_DATA)?.getContent().eventId;
  const lastLookup = receiptLookups.get(room.roomId);
  if (typeof eventId !== "string" || !eventId.startsWith("$") || !client ||
      (lastLookup?.id === eventId && Date.now() < lastLookup.retryAfter)) return false;
  const current = client;
  receiptLookups.set(room.roomId, { id: eventId, retryAfter: Date.now() + 10_000 });
  void current.getEventTimeline(room.getUnfilteredTimelineSet(), eventId).then(async timeline => {
    if (client !== current) return;
    const event = timeline?.getEvents().find(candidate => candidate.getId() === eventId);
    if (event) {
      await current.decryptEventIfNeeded(event);
      if (client === current && matchesReceipt(event, room, participants, membership)) receipts.set(room.roomId, event);
    }
  }).catch(() => { /* A later live sync or explicit reload can retry after cooldown. */ }).finally(changed);
  return false;
}

function verifiedContactPeer(active: MatrixClient, roomId: string): string | undefined {
  const room = active.getRoom(roomId), own = active.getUserId();
  if (active !== client || !room || !own || myMembership(room) !== KnownMembership.Join ||
      room.currentState.getStateEvents(EventType.RoomEncryption, "")?.getContent().algorithm !== "m.megolm.v1.aes-sha2") return;
  const contact = contactParticipants(room);
  if (!contact || (own !== contact.initiator && own !== contact.recipient)) return;
  const peer = own === contact.initiator ? contact.recipient : contact.initiator;
  if (!contactRoomFenced(peer, roomId) && receiptFor(room, contact)) return peer;
}

function previewEventNames(event: MatrixEvent, roomId: string, peer: string, receiptId: string) {
  if (!account || event.getRoomId() !== roomId || event.getSender() !== peer || event.getType() !== MATRIX_CONTACT_AGENT_PREVIEW ||
      event.getWireType() !== EventType.RoomMessageEncrypted || event.isRedacted() || event.isDecryptionFailure()) return;
  return readContactAgentPreview({ ...event.getContent(), "m.relates_to": event.getWireContent()["m.relates_to"] }, receiptId, account.mxid);
}

function contactAgentPreview(room: Room, peer: string, receiptId: string) {
  const cache = agentPreviews.get(room.roomId);
  const events = [...room.getLiveTimeline().getEvents(), ...(cache?.receiptId === receiptId ? cache.events : [])];
  return events.sort((a, b) => b.getTs() - a.getTs() || (b.getId() ?? "").localeCompare(a.getId() ?? ""))
    .map(event => previewEventNames(event, room.roomId, peer, receiptId)).find(names => names !== undefined);
}

async function refreshContactAgentPreview(active: MatrixClient, roomId: string) {
  const peer = verifiedContactPeer(active, roomId);
  const receiptId = receipts.get(roomId)?.getId();
  if (!peer || !receiptId) return;
  const existing = agentPreviews.get(roomId);
  if (existing?.receiptId === receiptId && (existing.loading || Date.now() - existing.requestedAt < 20_000)) return;
  const cache = { receiptId, requestedAt: Date.now(), loading: true, events: existing?.receiptId === receiptId ? existing.events : [] };
  agentPreviews.set(roomId, cache);
  try {
    const events: MatrixEvent[] = [];
    let from: string | undefined;
    for (let page = 0; page < 3; page++) {
      const result = await active.fetchRelations(roomId, receiptId, MATRIX_CONTACT_AGENT_PREVIEW, EventType.RoomMessageEncrypted, { limit: 25, from });
      for (const raw of result.chunk) {
        if (raw.sender !== peer || (raw.room_id && raw.room_id !== roomId)) continue;
        const event = new MatrixEvent({ ...raw, room_id: roomId });
        await active.decryptEventIfNeeded(event);
        if (previewEventNames(event, roomId, peer, receiptId) !== undefined) events.push(event);
      }
      if (events.length || !result.next_batch) break;
      from = result.next_batch;
    }
    if (client === active && agentPreviews.get(roomId) === cache && verifiedContactPeer(active, roomId) === peer &&
        receipts.get(roomId)?.getId() === receiptId) {
      cache.events = events;
      changed();
    }
  } catch { /* The live encrypted events are still usable. */ }
  finally { cache.loading = false; }
}

async function verifiedIdentity(cryptoApi: CryptoApi, mxid: string): Promise<string | undefined> {
  const status = await cryptoApi.getUserVerificationStatus(mxid);
  if (!status.isCrossSigningVerified() || status.needsUserApproval) return;
  return crossSigningPublicKey((await cryptoApi.getUserCrossSigningKeys(mxid))?.[CrossSigningKey.Master], mxid);
}

type WireSigningKey = { user_id?: string; keys?: Record<string, string> };
function crossSigningPublicKey(key: WireSigningKey | undefined, mxid: string): string | undefined {
  const publicKeys = Object.entries(key?.keys ?? {});
  const [keyId, value] = publicKeys[0] ?? [];
  if (key?.user_id === mxid && publicKeys.length === 1 && value && keyId === `ed25519:${value}` && /^[A-Za-z0-9+/]{43}$/.test(value)) return value;
}

async function friendAgentIdentity(cryptoApi: CryptoApi, peer: string) {
  const status = await cryptoApi.getUserVerificationStatus(peer);
  const crossSigned = status.isCrossSigningVerified();
  if (status.needsUserApproval || (!crossSigned && status.wasCrossSigningVerified())) return { state: "closed" as const };
  const keys = status.known ? await cryptoApi.getUserCrossSigningKeys(peer) : undefined;
  const key = crossSigningPublicKey(keys?.[CrossSigningKey.Master], peer);
  const selfSigning = crossSigningPublicKey(keys?.[CrossSigningKey.SelfSigning], peer);
  return key && selfSigning ? { state: "verified" as const, key, selfSigning, crossSigned } : { state: "paused" as const };
}

function pinFriendAgentIdentity(ownMxid: string, peerMxid: string, identity: { key: string; crossSigned: boolean }) {
  const storageKey = `agentroom.matrix.agent-friend-identity.${JSON.stringify([account?.homeserver, ownMxid, peerMxid])}`;
  try {
    const saved = localStorage.getItem(storageKey);
    const pin = saved && JSON.parse(saved) as { key: string; crossSigned: boolean } | null;
    if (!identity.crossSigned && pin && (pin.crossSigned || pin.key !== identity.key)) return false;
    if (!pin || pin.key !== identity.key || pin.crossSigned !== identity.crossSigned) {
      localStorage.setItem(storageKey, JSON.stringify({ key: identity.key, crossSigned: identity.crossSigned }));
    }
    return true;
  } catch { return false; }
}

async function textDigest(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
const generation = (values: string[]) => textDigest(JSON.stringify(values));

type WireDevices = Record<string, { user_id?: string; device_id?: string; keys?: Record<string, string>; signatures?: Record<string, Record<string, string>> }>;
type LiveKeyQuery = {
  device_keys?: Record<string, WireDevices>;
  master_keys?: Record<string, WireSigningKey>;
  self_signing_keys?: Record<string, WireSigningKey>;
  failures?: Record<string, unknown>;
};
type RuntimeAgentRoom = Exclude<FederatedRoomAuthority, { state: "verified" }> | (
  Extract<FederatedRoomAuthority, { state: "verified" }> & { deviceKeys: Record<string, { curveKey: string; edKey: string }> }
);
type RuntimeAgentAuthority = Omit<MatrixAgentAuthority, "channels"> & { channels: RuntimeAgentRoom[] };

function keyQueryFailed(query: LiveKeyQuery, userId: string) {
  return Object.prototype.hasOwnProperty.call(query.failures ?? {}, userId.slice(userId.indexOf(":") + 1));
}

async function roomAuthority(active: MatrixClient, room: Room, ownMxid: string, cryptoApi: CryptoApi, liveKeys: LiveKeyQuery): Promise<RuntimeAgentRoom | undefined> {
  const contact = contactParticipants(room);
  if (!contact || (ownMxid !== contact.initiator && ownMxid !== contact.recipient)) return;
  const peerMxid = ownMxid === contact.initiator ? contact.recipient : contact.initiator;
  const edge = { roomId: room.roomId, peerMxid };
  if (contactRoomFenced(peerMxid, room.roomId) || myMembership(room) === KnownMembership.Leave || room.getMember(peerMxid)?.membership === KnownMembership.Leave ||
      room.getMember(peerMxid)?.membership === KnownMembership.Ban || !contactPolicyAllows(room, contact)) return { ...edge, state: "closed" };
  const accepted = () => verifiedContactPeer(active, room.roomId) === peerMxid ? receipts.get(room.roomId)?.getId() : undefined;
  const observedReceipt = accepted();
  const observedMembers = membershipLookup(room, contact)?.result;
  if (!observedReceipt || !observedMembers) return { ...edge, state: "paused" };
  const identity = await friendAgentIdentity(cryptoApi, peerMxid);
  if (identity.state !== "verified") return { ...edge, state: identity.state };
  const { key: peerIdentityKey, selfSigning, crossSigned } = identity;
  const wireDevices = liveKeys.device_keys?.[peerMxid];
  if (keyQueryFailed(liveKeys, peerMxid) || !wireDevices ||
      crossSigningPublicKey(liveKeys.master_keys?.[peerMxid], peerMxid) !== peerIdentityKey ||
      crossSigningPublicKey(liveKeys.self_signing_keys?.[peerMxid], peerMxid) !== selfSigning) return { ...edge, state: "paused" };
  const devices = (await cryptoApi.getUserDeviceInfo([peerMxid])).get(peerMxid);
  const verifiedDevices = (await Promise.all(Array.from(devices?.values() ?? []).slice(0, 200).map(async device => {
    const status = await cryptoApi.getDeviceVerificationStatus(peerMxid, device.deviceId);
    const wire = wireDevices[device.deviceId]?.keys;
    const signatureId = `ed25519:${selfSigning}`;
    const signature = device.signatures.get(peerMxid)?.get(signatureId);
    const currentDevice = wireDevices[device.deviceId];
    const ed25519 = device.getFingerprint(), curve25519 = device.getIdentityKey();
    return !device.dehydrated && status?.signedByOwner && (!crossSigned || status.crossSigningVerified) && !status.blocked && wire &&
      currentDevice?.user_id === peerMxid && currentDevice.device_id === device.deviceId &&
      signature && currentDevice.signatures?.[peerMxid]?.[signatureId] === signature &&
      ed25519 && curve25519 && wire[`ed25519:${device.deviceId}`] === ed25519 && wire[`curve25519:${device.deviceId}`] === curve25519
      ? { deviceId: device.deviceId, curveKey: curve25519, edKey: ed25519 } : undefined;
  }))).flatMap(device => device ? [device] : []);
  const peerDeviceIds = verifiedDevices.map(device => device.deviceId).sort();
  const membershipGeneration = await generation([observedMembers.initiatorJoin, observedMembers.recipientJoin, observedMembers.invitation]);
  const currentIdentity = await friendAgentIdentity(cryptoApi, peerMxid);
  if (!peerDeviceIds.length || accepted() !== observedReceipt || membershipLookup(room, contact)?.result !== observedMembers ||
      currentIdentity.state !== "verified" || currentIdentity.key !== peerIdentityKey || currentIdentity.selfSigning !== selfSigning ||
      currentIdentity.crossSigned !== crossSigned) return { ...edge, state: "paused" };
  if (!pinFriendAgentIdentity(ownMxid, peerMxid, identity)) return { ...edge, state: "closed" };
  const deviceKeys = Object.fromEntries(verifiedDevices.map(({ deviceId, curveKey, edKey }) => [deviceId, { curveKey, edKey }]));
  return { ...edge, state: "verified", peerIdentityKey, peerDeviceIds, deviceKeys, membershipGeneration, channelGeneration: observedReceipt,
    ...(!crossSigned && { friendshipOnly: true }) };
}

async function agentAuthority(): Promise<RuntimeAgentAuthority | undefined> {
  const active = client, cryptoApi = active?.getCrypto(), ownMxid = active?.getUserId(), sourceDeviceId = active?.getDeviceId();
  const currentEpoch = authorityEpoch;
  const observedAt = Date.now();
  const recentSync = () => liveSyncAt !== 0 && Date.now() - liveSyncAt < 60_000;
  if (!active || !cryptoApi || !ownMxid || !sourceDeviceId || !recentSync()) return;
  const identity = await verifiedIdentity(cryptoApi, ownMxid);
  const device = await cryptoApi.getDeviceVerificationStatus(ownMxid, sourceDeviceId);
  if (!identity || !device?.crossSigningVerified || !device.signedByOwner || device.blocked) return;
  const { ed25519, curve25519 } = await cryptoApi.getOwnDeviceKeys();
  const contacts = active.getRooms().flatMap(room => contactParticipants(room) ? [room] : []).slice(0, 500);
  const peerIds = new Set([ownMxid]);
  for (const room of contacts) {
    const peer = verifiedContactPeer(active, room.roomId);
    if (peer) peerIds.add(peer);
  }
  const liveKeys = await active.http.authedRequest<LiveKeyQuery>(Method.Post, "/keys/query", undefined, {
    device_keys: Object.fromEntries([...peerIds].map(mxid => [mxid, []])), timeout: 4000,
  }, { abortSignal: AbortSignal.timeout(5000) });
  const wire = liveKeys.device_keys?.[ownMxid]?.[sourceDeviceId]?.keys;
  if (keyQueryFailed(liveKeys, ownMxid) || liveKeys.master_keys?.[ownMxid]?.keys?.[`ed25519:${identity}`] !== identity ||
      wire?.[`ed25519:${sourceDeviceId}`] !== ed25519 || wire?.[`curve25519:${sourceDeviceId}`] !== curve25519) return;
  const sourceGeneration = await generation([identity, ed25519]);
  const channels: RuntimeAgentRoom[] = [];
  for (const room of contacts) {
    const proof = await roomAuthority(active, room, ownMxid, cryptoApi, liveKeys);
    if (proof) channels.push(proof);
  }
  const relevantMembers = new Set([ownMxid, ...channels.filter(edge => edge.state === "verified" && !edge.friendshipOnly).map(edge => edge.peerMxid)]);
  const groups = active.getRooms().flatMap(room => groupAuthority(active, room, relevantMembers) ?? []).slice(0, 200);
  if (active !== client || currentEpoch !== authorityEpoch || !recentSync() || Date.now() - observedAt > 10_000) return;
  return { owner: { ownerMxid: ownMxid, sourceDeviceId, sourceGeneration }, observedAt,
    validUntil: Math.min(observedAt + 30_000, liveSyncAt + 60_000), channels, groups };
}

function incomingAgentPackets(proof: RuntimeAgentAuthority) {
  const owner = proof.owner;
  if (!owner || proof.validUntil <= Date.now()) return [];
  const accepted: Array<{ inboxId: string; packet: AgentDeviceIncoming }> = [];
  const obsolete: string[] = [];
  for (const { inboxId, sender, deviceId, curveKey, envelope, friendshipOnly } of readDeviceInbox()) {
    const channel = proof.channels.find(edge => edge.roomId === envelope.roomId && edge.peerMxid === sender);
    if (channel?.state === "closed") { obsolete.push(inboxId); continue; }
    if (channel?.state !== "verified") continue;
    if ((channel.friendshipOnly || friendshipOnly) && !isFriendshipAgentEnvelope(envelope)) { obsolete.push(inboxId); continue; }
    if (!channel.peerDeviceIds.includes(deviceId) || channel.membershipGeneration !== envelope.membershipGeneration ||
        channel.channelGeneration !== envelope.channelGeneration) { obsolete.push(inboxId); continue; }
    const device = channel.deviceKeys[deviceId];
    if (device?.curveKey !== curveKey) { obsolete.push(inboxId); continue; }
    accepted.push({ inboxId, packet: { owner, sender: { mxid: sender, identityKey: channel.peerIdentityKey, deviceId, ...device }, envelope,
      ...(friendshipOnly && { friendshipOnly }) } });
    if (accepted.length === 12) break;
  }
  if (obsolete.length) saveDeviceInbox(readDeviceInbox().filter(entry => !obsolete.includes(entry.inboxId)));
  return accepted;
}

async function sendAgentReceipt(receipt: AgentDeviceReceipt, signal: AbortSignal) {
  const { owner, recipientMxid, recipientIdentityKey, roomId, channelRoomId, membershipGeneration, channelGeneration, transactionId } = receipt;
  if ((roomId !== channelRoomId && "kind" in receipt.event) || receipt.ownerMxid !== owner.ownerMxid || !receipt.recipientDevice || !receipt.createdAt) {
    throw new MatrixActionError("Agent 回执的原发起设备不可用");
  }
  const base = { version: 1 as const, transactionId, addressedTo: recipientMxid, createdAt: receipt.createdAt, roomId: channelRoomId, membershipGeneration, channelGeneration };
  if ("kind" in receipt.event) return sendAgentDevice({ owner, peerIdentityKey: recipientIdentityKey, peerDevice: receipt.recipientDevice,
    envelope: { ...base, kind: "identity-receipt", event: receipt.event } }, signal);
  return sendAgentDevice({ owner, peerIdentityKey: recipientIdentityKey, peerDevice: receipt.recipientDevice,
    envelope: { ...base, kind: "receipt", event: receipt.event } }, signal, roomId !== channelRoomId);
}

async function sendAgentDevice(delivery: AgentDeviceSend, signal: AbortSignal, needsCrossSigning = false) {
  const { owner, peerIdentityKey, peerDevice } = delivery;
  const envelope = readAgentDeviceEnvelope(delivery.envelope);
  if (!envelope) throw new MatrixActionError("Agent 消息无法编码");
  const { addressedTo, roomId, membershipGeneration, channelGeneration, transactionId } = envelope;
  const active = client, cryptoApi = active?.getCrypto(), epoch = authorityEpoch;
  signal.throwIfAborted();
  const proof = await agentAuthority();
  const edge = proof?.channels.find(entry => entry.roomId === roomId && entry.peerMxid === addressedTo);
  if (!active || !cryptoApi || !proof?.owner || sessionChanged() || owner.ownerMxid !== proof.owner.ownerMxid ||
      owner.sourceDeviceId !== proof.owner.sourceDeviceId || owner.sourceGeneration !== proof.owner.sourceGeneration ||
      edge?.state !== "verified" || edge.peerIdentityKey !== peerIdentityKey || edge.membershipGeneration !== membershipGeneration ||
      edge.channelGeneration !== channelGeneration || (edge.friendshipOnly && (needsCrossSigning || !isFriendshipAgentEnvelope(envelope))) ||
      (peerDevice && (!edge.peerDeviceIds.includes(peerDevice.deviceId) ||
        edge.deviceKeys[peerDevice.deviceId]?.curveKey !== peerDevice.curveKey || edge.deviceKeys[peerDevice.deviceId]?.edKey !== peerDevice.edKey))) {
    throw new MatrixActionError("等待核对 Agent 消息的收件设备");
  }
  if (envelope.kind === "group-call") {
    const { group } = envelope;
    const observed = proof.groups?.find(candidate => candidate.roomId === group.roomId);
    if (observed?.state !== "verified" || observed.members[addressedTo] !== group.ownerJoinEventId ||
        observed.members[owner.ownerMxid] !== group.requesterJoinEventId ||
        !observed.agents.some(agent => agent.ownerMxid === addressedTo && agent.sourceDeviceId === peerDevice?.deviceId && agent.eventId === group.enableEventId)) {
      throw new MatrixActionError("群成员或 Agent 共享状态已变化，请刷新后重新申请");
    }
  }
  const targets = peerDevice ? [peerDevice.deviceId] : edge.peerDeviceIds;
  const batch = await cryptoApi.encryptToDeviceMessages(AGENT_DEVICE_EVENT, targets.map(deviceId => ({ userId: addressedTo, deviceId })), envelope);
  signal.throwIfAborted();
  if (sessionChanged() || proof.validUntil <= Date.now() || verifiedContactPeer(active, roomId) !== addressedTo ||
      batch.eventType !== EventType.RoomMessageEncrypted || batch.batch.length !== targets.length ||
      batch.batch.some(entry => {
        const cipher = entry.payload.ciphertext;
        const curve = edge.deviceKeys[entry.deviceId]?.curveKey;
        return entry.userId !== addressedTo || !targets.includes(entry.deviceId) || !curve || !cipher || typeof cipher !== "object" ||
          Object.keys(cipher).length !== 1 || !Object.prototype.hasOwnProperty.call(cipher, curve);
      }) ||
      new Set(batch.batch.map(entry => entry.deviceId)).size !== batch.batch.length) throw new MatrixActionError("收件设备已发生变化，请重试");
  const messages = { [addressedTo]: Object.fromEntries(batch.batch.map(({ deviceId, payload }) => [deviceId, payload])) };
  await active.http.authedRequest(Method.Put, `/sendToDevice/${EventType.RoomMessageEncrypted}/${encodeURIComponent(transactionId)}`, undefined, { messages }, { abortSignal: signal });
  signal.throwIfAborted();
  if (sessionChanged()) throw new MatrixActionError("Agent 消息确认时发现好友关系变化");
  return { transactionId, eventId: `olm:${transactionId}` };

  function sessionChanged() { return active !== client || epoch !== authorityEpoch; }
}

async function ownAgentContext(active: MatrixClient, roomId: string) {
  const recentlySynced = () => state === "ready" && liveSyncAt > 0 && Date.now() - liveSyncAt < 60_000;
  if (active !== client || !recentlySynced()) return;
  const room = active.getRoom(roomId), ownerMxid = active.getUserId(), deviceId = active.getDeviceId();
  if (!room || !ownerMxid || !deviceId) return;
  const participants = contactParticipants(room);
  const peerMxid = participants && (ownerMxid === participants.initiator ? participants.recipient :
    ownerMxid === participants.recipient ? participants.initiator : undefined);
  if (!participants || !peerMxid || peerMxid === ownerMxid || !contactPolicyAllows(room, participants) ||
      contactRoomFenced(peerMxid, roomId) || myMembership(room) !== KnownMembership.Join ||
      room.getMember(peerMxid)?.membership !== KnownMembership.Join) return null;
  if (!roomSummary(room)?.accepted) return;
  const lookup = membershipLookup(room, participants), membership = lookup?.result;
  if (!membership || !lookup.joinedEvents) return;
  const token = await generation([membership.initiatorJoin, membership.recipientJoin, membership.invitation]);
  if (active !== client || !recentlySynced() || !contactPolicyAllows(room, participants) ||
      verifiedContactPeer(active, roomId) !== peerMxid || membershipLookup(room, participants)?.result !== membership) return;
  const joins = ownerMxid === participants.initiator ?
    { owner: lookup.joinedEvents.initiator, peer: lookup.joinedEvents.recipient } :
    { owner: lookup.joinedEvents.recipient, peer: lookup.joinedEvents.initiator };
  return { scope: { roomId, ownerMxid, peerMxid, deviceId, membership: token }, joins };
}

function roomSummary(room: Room): MatrixRoomSummary | undefined {
  const own = account?.mxid;
  if (!own) return;
  const matrixMembership = myMembership(room);
  const membership = matrixMembership === KnownMembership.Join ? "join" : matrixMembership === KnownMembership.Invite ? "invite" : "leave";
  const markedContact = room.currentState.getStateEvents(EventType.RoomCreate, "")?.getContent().type === MATRIX_CONTACT_TYPE;
  const participants = contactParticipants(room);
  const contact = participants && (own === participants.initiator || own === participants.recipient);
  if (markedContact && !contact) return;
  const inviterMxid = membership === "invite" ? room.getDMInviter() ?? room.getMember(own)?.events.member?.getSender() : undefined;
  const peerMxid = contact ? (own === participants.initiator ? participants.recipient : participants.initiator) : undefined;
  const peerState = peerMxid ? room.getMember(peerMxid)?.membership : undefined;
  const peerMembership = peerState === KnownMembership.Join ? "join" : peerState === KnownMembership.Invite ? "invite" : peerState ? "leave" : undefined;
  const inviteReason = membership === "invite" ? room.getMember(own)?.events.member?.getContent().reason : undefined;
  const encrypted = room.currentState.getStateEvents(EventType.RoomEncryption, "")?.getContent().algorithm === "m.megolm.v1.aes-sha2";
  const removal = peerMxid ? readContactRemoval(peerMxid) : undefined;
  const fenced = removal && !removal.reopened.includes(room.roomId);
  const removalPending = fenced && (membership === "join" || (membership === "invite" && removal.retired.includes(room.roomId)));
  const accepted = Boolean(contact && !fenced && encrypted && membership === "join" && receiptFor(room, participants));
  const contactHistoryAvailable = Boolean(contact && !removalPending && encrypted && membership === "join" && peerMembership === "leave" &&
    room.getLiveTimeline().getEvents().some(event => event.getWireType() === EventType.RoomMessageEncrypted && !event.isRedacted() &&
      (event.isDecryptionFailure() || (event.getType() === EventType.RoomMessage && (event.getContent().msgtype === MsgType.Text || readMatrixMedia(event.getOriginalContent()))))));
  const draft = contact && own === participants.recipient && !accepted ? shareDraft(room.roomId) : undefined;
  const confirmedReceipt = accepted ? receipts.get(room.roomId)?.getId() : undefined;
  const contactVerification = accepted && peerMxid ? verification?.view(room.roomId, peerMxid) : undefined;
  const preview = confirmedReceipt && peerMxid && contactVerification?.phase !== "verified" ? contactAgentPreview(room, peerMxid, confirmedReceipt) : undefined;
  const previewDraft = confirmedReceipt ? shareDraft(room.roomId) : undefined;
  const preferences = accepted && peerMxid && peerMembership === "join" && client
    ? contactPreferences(client, peerMxid) : undefined;
  const alias = preferences?.alias === undefined && peerMxid && account
    ? localStorage.getItem(contactAliasKey(account, peerMxid))
    : preferences?.alias;
  const peer = peerMxid ? room.getMember(peerMxid) : undefined;
  const last = encrypted && membership === "join" && (!contact || accepted) ? room.getLiveTimeline().getEvents().findLast(event =>
    event.getWireType() === EventType.RoomMessageEncrypted && !event.isRedacted() && !event.isDecryptionFailure() &&
    event.getType() === EventType.RoomMessage && (event.getContent().msgtype === MsgType.Text
      ? typeof event.getContent().body === "string" : Boolean(matrixMediaEvent(event)))) : undefined;
  const lastMedia = last && matrixMediaEvent(last)?.media;
  const lastMessage: string | undefined = lastMedia ? (lastMedia.kind === "image" ? "图片" : lastMedia.kind === "audio" ? "语音" : `文件 · ${lastMedia.name}`) :
    last?.getContent().body?.slice(0, 150);
  return {
    id: room.roomId, membership, encrypted,
    title: peerMxid ? matrixDisplayName(peerMxid, peer?.rawDisplayName ?? peer?.name) : room.name || room.roomId,
    ...(alias ? { alias } : {}),
    ...(preferences && { contactPreferences: preferences }),
    ...(preview?.length ? { agentPreview: preview } : {}),
    ...(previewDraft?.preview && previewDraft.peerMxid === peerMxid && previewDraft.receiptId === confirmedReceipt
      ? { previewSelections: previewDraft.selections.map(({ visibilityVersion: _version, ...selection }) => selection) } : {}),
    kind: contact ? "contact" : membership === "invite" && room.getDMInviter() ? "direct" : "group",
    ...(peerMxid ? { peerMxid } : {}),
    ...(lastMessage ? { lastMessage } : {}),
    ...(peerMembership ? { peerMembership } : {}),
    ...(inviterMxid ? { inviterMxid } : {}),
    ...(typeof inviteReason === "string" ? { invitationNote: inviteReason.slice(0, 512) } : {}),
    ...(draft && draft.peerMxid === peerMxid ? { invitationAgentSelections: draft.selections } : {}),
    ...(contact ? { accepted } : {}),
    ...(removalPending ? { contactRemovalPending: true } : {}),
    ...(contactHistoryAvailable ? { contactHistoryAvailable: true } : {}),
    ...(accepted && peerMxid ? { verification: contactVerification } : {}),
    ...(contact && own === participants.recipient && membership === "join" ? { acceptancePending: true } : {}),
    updatedAt: room.getLastActiveTimestamp(),
  };
}

function snapshot(roomId?: string, messages = false): MatrixSnapshot {
  const rooms = (client?.getRooms() ?? []).flatMap(room => {
    const view = roomSummary(room);
    return view ? [view] : [];
  }).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const organized = organizeMatrixContactRooms(rooms);
  const presenceIsLive = lastPresenceSyncAt > 0 && Date.now() - lastPresenceSyncAt < presenceSyncLifetimeMs;
  const entrance = officialWelcomeRoom && client?.getRoom(officialWelcomeRoom.roomId);
  const joined = Boolean(entrance && isOfficialWelcomeGroup(entrance));
  const ownJoin = joined && account && entrance?.getMember(account.mxid)?.events.member;
  const welcome = officialWelcomeRoom && account && {
    roomId: officialWelcomeRoom.roomId,
    joined,
    cardSent: Boolean(ownJoin && officialWelcomeCard(ownJoin, officialWelcomeRoom.roomId) ||
      joined && entrance?.getLiveTimeline().getEvents().some(event => event.getSender() === account?.mxid &&
        officialWelcomeCard(event, officialWelcomeRoom!.roomId))),
    ...(welcomeRoomLeft && { left: true as const }),
  };
  return { state, account, rooms: presenceIsLive && friendPresence ? friendPresence.project(organized) : organized,
    ...(welcome && { officialWelcomeRoom: welcome }),
    ...(roomId ? { activeRoomId: roomId } : {}),
    ...(roomId && messages ? { messages: timeline(roomId) } : {}) };
}

function timeline(roomId: string): MatrixMessage[] {
  const room = client?.getRoom(roomId);
  if (!room || !roomSummary(room)?.encrypted || myMembership(room) !== KnownMembership.Join) return [];
  const creation = room.currentState.getStateEvents(EventType.RoomCreate, "");
  const standardRoom = creation && !creation.isRedacted() && creation.getOriginalContent().type === undefined;
  const events = room.getLiveTimeline().getEvents();
  const messages = readEncryptedMatrixMessages(events, sender => memberName(room, sender), account?.mxid,
    undefined, standardRoom ? roomId : undefined);
  return isOfficialWelcomeGroup(room) ? mergeWelcomeContacts(events, messages, roomId,
    account && room.getMember(account.mxid)?.events.member) : messages;
}

function memberName(room: Room, sender: string) {
  const member = room.getMember(sender);
  return member?.rawDisplayName ?? member?.name;
}

function requireRoom(roomId: string): Room {
  const room = client?.getRoom(roomId);
  if (!room) throw new MatrixActionError("等待同步房间");
  return room;
}

class MatrixActionError extends Error {}

function mediaRequest(active: MatrixClient, signal: AbortSignal) {
  const origin = active.getHomeserverUrl();
  const fetchMedia = serverFetch(origin);
  return (path: string, init: RequestInit) => {
    signal.throwIfAborted();
    const token = active.getAccessToken();
    if (client !== active || !token) throw new MatrixMediaError("Matrix 账号已变化，请重试");
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return fetchMedia(new URL(path, origin).href, { ...init, headers, signal, cache: "no-store" });
  };
}

function acceptanceKey(roomId: string) {
  return `${acceptancePrefix}${roomId}`;
}

function contactRemovalKey(peer: string) { return `${acceptancePrefix}removed.${encodeURIComponent(peer)}`; }

function readContactRemoval(peer: string): ContactRemoval | undefined {
  if (!acceptancePrefix) return;
  const raw = localStorage.getItem(contactRemovalKey(peer));
  if (!raw) return;
  try {
    const record = JSON.parse(raw) as ContactRemoval;
    if (typeof record.generation === "string" && Array.isArray(record.retired) && Array.isArray(record.reopened)) return record;
  } catch { /* An unreadable fence must still block old rooms. */ }
  return { generation: "unreadable", retired: [], reopened: [] };
}

function contactRoomFenced(peer: string, roomId: string) {
  const removal = readContactRemoval(peer);
  return Boolean(removal && !removal.reopened.includes(roomId));
}

function openContactRoom(peer: string, roomId: string, generation: string | undefined, active: MatrixClient) {
  const removal = readContactRemoval(peer);
  if (client !== active || removal?.generation !== generation) throw new MatrixActionError("好友关系已变化，请重试");
  if (removal && !removal.reopened.includes(roomId)) {
    localStorage.setItem(contactRemovalKey(peer), JSON.stringify({ ...removal, reopened: [...removal.reopened, roomId] }));
  }
}

function shareDraftKey(roomId: string) { return `${acceptancePrefix}agent-shares.${roomId}`; }
function contactAliasKey({ homeserver, mxid }: NonNullable<MatrixSnapshot["account"]>, peer: string) {
  return `agentroom.matrix.contact-alias.${JSON.stringify([homeserver, mxid, peer])}`;
}

function contactPreferenceKey(active: MatrixClient, peer: string) {
  const cached = contactPreferenceKeys.get(peer);
  if (cached) return cached;
  const pending = matrixContactPreferenceKey(peer).then(key => {
    if (client === active) {
      contactPreferenceKeys.set(peer, key);
      changed();
    }
    return key;
  });
  contactPreferenceKeys.set(peer, pending);
  void pending.catch(() => {
    if (contactPreferenceKeys.get(peer) === pending) contactPreferenceKeys.delete(peer);
  });
  return pending;
}

function contactPreferences(active: MatrixClient, peer: string): MatrixContactPreferences | undefined {
  const key = contactPreferenceKey(active, peer);
  if (typeof key !== "string") return;
  return Object.fromEntries(matrixContactPreferenceFields.flatMap(field => {
    const type = matrixContactPreferenceEventType(key, field);
    const change = acknowledgedContactPreferences.get(type) ??
      readMatrixContactPreferenceData(field, active.store.getAccountData(type)?.getContent());
    return change ? [[change.field, change.value]] : [];
  }));
}

async function setContactPreference(
  active: MatrixClient, roomId: string, peer: string, change: MatrixContactPreferenceChange, signal: AbortSignal,
) {
  const owner = active.getUserId(), device = active.getDeviceId();
  if (!owner || !device) throw new MatrixActionError("请先登录 Matrix");
  const room = active.getRoom(roomId);
  const receipt = verifiedContactPeer(active, roomId) === peer && receipts.get(roomId)?.getId();
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (client !== active || account?.mxid !== owner || account.deviceId !== device ||
        !room || active.getRoom(roomId) !== room || room.getMember(peer)?.membership !== KnownMembership.Join ||
        !receipt || verifiedContactPeer(active, roomId) !== peer || receipts.get(roomId)?.getId() !== receipt) {
      throw new MatrixActionError("好友或 Matrix 账号已变化，请重新打开联系人");
    }
  };
  assertCurrent();
  const type = matrixContactPreferenceEventType(await contactPreferenceKey(active, peer), change.field);
  assertCurrent();
  if (state !== "ready" || !liveSyncAt || Date.now() - liveSyncAt >= 60_000) {
    throw new MatrixActionError("正在同步 Matrix 联系人，请稍后重试");
  }
  const token = active.getAccessToken();
  if (!token) throw new MatrixActionError("请先登录 Matrix");
  const origin = active.getHomeserverUrl();
  const path = `/_matrix/client/v3/user/${encodeURIComponent(owner)}/account_data/${encodeURIComponent(type)}`;
  const previous = active.store.getAccountData(type);
  const response = await serverFetch(origin)(new URL(path, origin), {
    method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ value: change.value }), signal: AbortSignal.any([signal, AbortSignal.timeout(shortRequestDeadlineMs)]),
    cache: "no-store",
  });
  if (!response.ok) throw new MatrixActionError("联系人设置暂时无法同步，请重试");
  const acknowledgement: unknown = await response.json();
  if (!acknowledgement || typeof acknowledgement !== "object" || Array.isArray(acknowledgement)) {
    throw new MatrixActionError("联系人设置暂时无法同步，请重试");
  }
  assertCurrent();
  // A /sync that arrived during the write can already contain a more recent value.
  if (active.store.getAccountData(type) === previous) acknowledgedContactPreferences.set(type, change);
  changed();
  return { snapshot: snapshot() };
}

function shareDraft(roomId: string): MatrixShareDraft | undefined {
  if (!acceptancePrefix) return;
  try {
    const stored = JSON.parse(localStorage.getItem(shareDraftKey(roomId)) ?? "null") as MatrixShareDraft | null;
    if (stored?.roomId === roomId && Array.isArray(stored.selections)) return stored;
  } catch { /* The owner can choose again from the conversation. */ }
}

function resumeAcceptances(active: MatrixClient) {
  if (!acceptancePrefix) return;
  for (const room of active.getRooms()) {
    if (myMembership(room) !== KnownMembership.Join || confirming.has(room.roomId)) continue;
    const participants = contactParticipants(room);
    if (!participants || participants.recipient !== account?.mxid || contactRoomFenced(participants.initiator, room.roomId) ||
        localStorage.getItem(acceptanceKey(room.roomId)) !== participants.initiator) continue;
    void confirmContact(active, room).catch(() => {});
  }
}

function stopCompatibilityJobs() {
  compatibilityClient = undefined;
  for (const job of compatibilityJobs.values()) job.abort.abort();
  compatibilityJobs.clear();
}

function publishContactCompatibility(active: MatrixClient, room: Room, proof: ContactCompatibility) {
  if (compatibilityClient !== active) return;
  const prior = compatibilityJobs.get(room.roomId);
  if (prior?.receiptId === proof.receiptId) return;
  prior?.abort.abort();
  const abort = new AbortController();
  const lifetimeMs = 120_000;
  const expiresAt = Date.now() + lifetimeMs;
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(lifetimeMs)]);

  const observe = () => {
    const contact = contactParticipants(room);
    if (signal.aborted || Date.now() >= expiresAt || client !== active ||
        compatibilityClient !== active || active.getRoom(room.roomId) !== room ||
        active.getUserId() !== proof.recipient || account?.mxid !== proof.recipient ||
        contact?.initiator !== proof.initiator || contact.recipient !== proof.recipient ||
        contactRoomFenced(proof.initiator, room.roomId) || myMembership(room) !== KnownMembership.Join ||
        room.currentState.getStateEvents(EventType.RoomEncryption, "")?.getContent().algorithm !== "m.megolm.v1.aes-sha2") return;
    const membership = membershipLookup(room, contact);
    const initiator = room.getMember(proof.initiator)?.events.member?.getId();
    const recipient = room.getMember(proof.recipient)?.events.member?.getId();
    const legacy = room.findEventById(proof.receiptId);
    if (!membership || !initiator || !recipient || !sameContactMembership(membership.result, proof.membership) ||
        (legacy && (legacy.isRedacted() || legacy.localRedactionEvent()?.status === EventStatus.SENT))) return;
    return { membership, initiator, recipient };
  };
  const isCurrent = () => Boolean(observe());
  const job = { receiptId: proof.receiptId, abort, isCurrent };
  compatibilityJobs.set(room.roomId, job);

  async function verifyLegacy() {
    const scope = observe();
    if (!scope) return false;
    const wire = new MatrixEvent(await active.fetchRoomEvent(room.roomId, proof.receiptId));
    if (!isExactEncryptedContactEvent(wire, proof, proof.receiptId)) return false;
    await active.decryptEventIfNeeded(wire);
    if (wire.isDecryptionFailure()) throw new Error("Matrix contact receipt decryption pending");
    if (observe()?.membership !== scope.membership || !matchesReceipt(wire, room, proof, proof.membership)) return false;
    const current = await active.roomState(room.roomId);
    return observe()?.membership === scope.membership && matchesCompatibilityRoomState(current, proof, scope);
  }

  const run = async () => {
    const { roomId, receiptId, initiator, recipient, membership } = proof;
    const transaction = `agentroom-contact-compat-${await generation([
      roomId, receiptId, initiator, recipient, membership.initiatorJoin, membership.recipientJoin, membership.invitation,
    ])}`;
    const publication: { eventId?: string } = {};
    const io = {
      isCurrent,
      verifyLegacy,
      async sendNotice() {
        guardedContactSends.set(transaction, { roomId, active: isCurrent, signal });
        try {
          const sent = await withScopedMatrixRecipients(room, members =>
            isCurrent() && members.length === 2 && members.some(member => member.userId === initiator) &&
            members.some(member => member.userId === recipient),
          () => active.sendMessage(roomId, compatibilityNotice(proof), transaction));
          return sent.event_id;
        } catch (error) {
          // A failed background notice must not block ordinary messages in the SDK pending queue.
          const pending = room.getEventForTxnId(transaction);
          if (pending?.status === EventStatus.NOT_SENT) active.cancelPendingEvent(pending);
          throw error;
        } finally {
          guardedContactSends.delete(transaction);
        }
      },
      async fetchNotice(eventId: string) {
        const event = new MatrixEvent(await active.fetchRoomEvent(roomId, eventId));
        if (isExactEncryptedContactEvent(event, proof, eventId)) await active.decryptEventIfNeeded(event);
        if (event.isDecryptionFailure()) throw new Error("Matrix contact notice decryption pending");
        return event;
      },
      setHint: (hint: { eventId: string; receiptId: string }) => active.setRoomAccountData(roomId, MATRIX_CONTACT_COMPAT_ACCOUNT_DATA, hint),
    };
    for (const delay of [0, 4_000, 12_000]) {
      if (delay) await new Promise(resolve => window.setTimeout(resolve, delay));
      if (!isCurrent()) return;
      try {
        await publishCompatibilityAttempt(proof, publication, io);
        return;
      } catch (error) {
        if (signal.aborted || (error instanceof MatrixError && [401, 403].includes(error.httpStatus ?? 0))) return;
        // Delivery may be unknown. The original device retries the same transaction within this job.
      }
    }
  };
  void run().catch(() => {}).finally(() => {
    if (compatibilityJobs.get(room.roomId) === job) compatibilityJobs.delete(room.roomId);
  });
}

function confirmContact(active: MatrixClient, room: Room): Promise<void> {
  const existing = confirming.get(room.roomId);
  if (existing) return existing;
  const key = acceptanceKey(room.roomId);
  const operation = (async () => {
    const participants = contactParticipants(room);
    if (!participants || participants.recipient !== account?.mxid || contactRoomFenced(participants.initiator, room.roomId) || !roomSummary(room)?.encrypted ||
        !contactPolicyAllows(room, participants)) throw new MatrixActionError("好友邀请的来源或成员发生变化");
    const lookup = membershipLookup(room, participants);
    const membership = await lookup?.inFlight;
    if (!membership || client !== active || membershipLookup(room, participants) !== lookup ||
        localStorage.getItem(key) !== participants.initiator || contactRoomFenced(participants.initiator, room.roomId) || !contactPolicyAllows(room, participants)) {
      throw new MatrixActionError("等待核对好友邀请，可在同步后继续确认");
    }
    const transactionId = `agentroom-contact-${membership.recipientJoin.slice(1)}`;
    const receipt = await active.sendEvent(room.roomId, MATRIX_CONTACT_ACCEPT, { roomId: room.roomId, ...participants, membership }, transactionId);
    const wire = await active.fetchRoomEvent(room.roomId, receipt.event_id);
    if (client !== active || contactRoomFenced(participants.initiator, room.roomId) || membershipLookup(room, participants) !== lookup)
      throw new MatrixActionError("好友邀请的成员发生变化");
    const persisted = new MatrixEvent(wire);
    await active.decryptEventIfNeeded(persisted);
    if (client !== active || contactRoomFenced(participants.initiator, room.roomId)) throw new MatrixActionError("好友关系已变化");
    if (persisted.getId() !== receipt.event_id || !matchesReceipt(persisted, room, participants, membership)) {
      throw new MatrixActionError("好友确认正在同步，请稍后继续");
    }
    receipts.set(room.roomId, persisted);
    const draft = shareDraft(room.roomId);
    if (draft?.peerMxid === participants.initiator && draft.invitationId === membership.invitation && !draft.receiptId) {
      localStorage.setItem(shareDraftKey(room.roomId), JSON.stringify({ ...draft, receiptId: receipt.event_id }));
    }
    const stillPending = localStorage.getItem(key) === participants.initiator;
    localStorage.removeItem(key);
    void active.setRoomAccountData(room.roomId, MATRIX_CONTACT_ACCOUNT_DATA, { eventId: receipt.event_id })
      .catch(() => { /* The server event remains authoritative. */ });
    changed();
    const proof: ContactCompatibility = { version: 1, roomId: room.roomId, ...participants, membership, receiptId: receipt.event_id };
    if (stillPending && isExactEncryptedContactEvent(persisted, proof, proof.receiptId)) publishContactCompatibility(active, room, proof);
  })().finally(() => confirming.delete(room.roomId));
  confirming.set(room.roomId, operation);
  return operation;
}

function waitForJoined(active: MatrixClient, roomId: string): Promise<Room> {
  return new Promise((resolve, reject) => {
    const close = () => { clearTimeout(timer); active.off(ClientEvent.Sync, check); };
    const check = () => {
      const room = active.getRoom(roomId);
      if (room && myMembership(room) === KnownMembership.Join && room.currentState.getStateEvents(EventType.RoomCreate, "")) {
        close(); resolve(room);
      }
    };
    const timer = setTimeout(() => { close(); reject(new MatrixActionError("已请求加入，等待同步后可继续确认")); }, 15_000);
    active.on(ClientEvent.Sync, check);
    check();
  });
}

function isOfficialWelcomeGroup(room: Room) {
  if (room.roomId !== officialWelcomeRoom?.roomId) return false;
  const roomState = room.currentState;
  const creation = roomState.getStateEvents(EventType.RoomCreate, "");
  return Boolean(myMembership(room) === KnownMembership.Join &&
    creation && !creation.isRedacted() && creation.getOriginalContent().type === undefined &&
    roomState.getStateEvents(EventType.RoomEncryption, "")?.getContent().algorithm === "m.megolm.v1.aes-sha2" &&
    roomState.getStateEvents(EventType.RoomHistoryVisibility, "")?.getContent().history_visibility === HistoryVisibility.Joined &&
    roomState.getStateEvents(EventType.RoomGuestAccess, "")?.getContent().guest_access === GuestAccess.Forbidden);
}

async function joinOfficialWelcome(active: MatrixClient, signal: AbortSignal, retry?: true) {
  const config = officialWelcomeRoom, owner = account, deviceId = active.getDeviceId();
  if (!config || !owner || !deviceId || state !== "ready") throw new MatrixActionError("迎新群还在连接，请稍后再试");
  const { roomId, via } = config;
  const { mxid } = owner;
  const attemptKey = encodeURIComponent(`${MATRIX_WELCOME_ACCOUNT_DATA}.${roomId}`);
  const path = `/user/${encodeURIComponent(mxid)}/account_data/${attemptKey}`;
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (active !== client || account?.mxid !== mxid || active.getUserId() !== mxid || active.getDeviceId() !== deviceId) {
      throw new MatrixActionError("Matrix 账号已变化，请重试");
    }
  };
  const result = await enrollOfficialWelcome({
    assertCurrent,
    readMembership: async (): Promise<WelcomeMembership> => {
      const status = await active.http.authedRequest<{ next_batch?: string; rooms?: Partial<Record<"join" | "leave" | "invite", object>> }>(
        Method.Get, "/sync", welcomeMembershipQuery(roomId), undefined, { abortSignal: signal },
      );
      if (!status.next_batch) throw new MatrixActionError("暂时无法确认迎新群的成员状态");
      if (status.rooms?.leave && Object.hasOwn(status.rooms.leave, roomId)) return "left";
      if (status.rooms?.join && Object.hasOwn(status.rooms.join, roomId)) return "join";
      if (status.rooms?.invite && Object.hasOwn(status.rooms.invite, roomId)) return "invite";
      return "none";
    },
    hasAttempted: async () => {
      try {
        await active.http.authedRequest(Method.Get, path, undefined, undefined, { abortSignal: signal });
        return true;
      } catch (error) {
        if (error instanceof MatrixError && error.errcode === "M_NOT_FOUND") return false;
        throw error;
      }
    },
    markAttempted: async () => {
      assertCurrent();
      await active.http.authedRequest(Method.Put, path, undefined, { version: 1 }, { abortSignal: signal });
    },
    join: async () => {
      assertCurrent();
      const accepted = await active.http.authedRequest<{ room_id?: string }>(
        Method.Post, `/join/${encodeURIComponent(roomId)}`, { via, server_name: via },
        { reason: welcomeContactCaption }, { abortSignal: signal },
      );
      if (accepted.room_id !== roomId) throw new MatrixActionError("迎新群与官方房间不一致");
    },
    waitForMember: async () => {
      const room = await waitForJoined(active, roomId);
      assertCurrent();
      if (!isOfficialWelcomeGroup(room)) throw new MatrixActionError("迎新群的成员或加密设置不符合要求");
    },
  }, retry);
  assertCurrent();
  if (result === "retry") throw new MatrixActionError("上一次连接尚未确认，请重试");
  welcomeRoomLeft = result === "left";
  return { snapshot: snapshot() };
}

async function registerMatrixAccount(auth: MatrixClient, username: string, password: string) {
  const input = { username, password, initial_device_display_name: "Pile In" };
  try { return await auth.registerRequest(input); }
  catch (error) {
    if (!(error instanceof MatrixError)) throw error;
    if (error.errcode === "M_USER_IN_USE") throw new MatrixActionError("用户名已被使用，请登录或换一个用户名");
    const flows: unknown = error.data.flows;
    const session = error.data.session;
    if (error.httpStatus !== 401 || typeof session !== "string" || !Array.isArray(flows) ||
        !flows.some(flow => Array.isArray(flow?.stages) && flow.stages.length === 1 && flow.stages[0] === "m.login.dummy")) {
      throw new MatrixActionError("请在该 homeserver 完成注册，再用现有账号登录");
    }
    try { return await auth.registerRequest({ ...input, auth: { type: "m.login.dummy", session } }); }
    catch (retryError) {
      if (retryError instanceof MatrixError && retryError.errcode === "M_USER_IN_USE") {
        throw new MatrixActionError("用户名已被使用，请登录或换一个用户名");
      }
      throw retryError;
    }
  }
}

function primaryFriendRoom(mxid: string) {
  return snapshot().rooms.find(room => room.kind === "contact" && room.peerMxid === mxid && !room.primaryContactRoomId &&
    !room.contactRemovalPending && room.membership !== "leave" && room.peerMembership !== "leave");
}

async function execute(command: MatrixRuntimeCommand, signal: AbortSignal): Promise<MatrixRuntimeResult> {
  if (command.action === "agent-authority") {
    const epoch = authorityEpoch;
    const proof = await agentAuthority();
    const agentPackets = proof ? incomingAgentPackets(proof) : [];
    const shareDrafts = proof?.channels.flatMap(edge => {
      if (edge.state !== "verified") return [];
      const draft = shareDraft(edge.roomId);
      return draft?.peerMxid === edge.peerMxid && draft.receiptId === edge.channelGeneration ? [draft] : [];
    }) ?? [];
    return { snapshot: { state, account, rooms: [] }, ...(epoch === authorityEpoch ? { agentAuthority: proof, agentPackets, shareDrafts } : {}) };
  }
  if (command.action === "agent-share-draft-ack") {
    const draft = shareDraft(command.roomId);
    if (client && draft && draft.draftId === command.draftId && verifiedContactPeer(client, command.roomId) === draft.peerMxid &&
        receipts.get(command.roomId)?.getId() === command.receiptId) {
      localStorage.removeItem(shareDraftKey(command.roomId));
    }
    return { snapshot: { state, account, rooms: [] } };
  }
  if (command.action === "agent-device-receipt") return { snapshot: { state, account, rooms: [] }, deviceAck: await sendAgentReceipt(command.receipt, signal) };
  if (command.action === "agent-device-send") return { snapshot: { state, account, rooms: [] }, deviceAck: await sendAgentDevice(command.delivery, signal) };
  if (command.action === "agent-directory-fence") {
    for (const controller of directoryCommands) controller.abort();
    return { snapshot: { state, account, rooms: [] } };
  }
  if (command.action === "agent-device-ack") {
    const delivered = new Set(command.inboxIds);
    saveDeviceInbox(readDeviceInbox().filter(entry => !delivered.has(entry.inboxId)));
    return { snapshot: { state, account, rooms: [] } };
  }
  if (command.action === "restore") {
    officialWelcomeRoom = command.welcomeRoom;
    if (!client) await restore(command.session, signal, command.previousCrypto);
    return { snapshot: snapshot() };
  }
  if (command.action === "status") return { snapshot: snapshot() };
  if (command.action === "login" || command.action === "register") {
    if (client) throw new MatrixActionError("请先退出当前 Matrix 账号");
    const auth = createClient({ baseUrl: command.homeserver, fetchFn: serverFetch(command.homeserver), logger });
    const login = command.action === "register" ? await registerMatrixAccount(auth, command.username, command.password) : await auth.loginRequest({
      type: "m.login.password",
      identifier: { type: "m.id.user", user: command.username },
      password: command.password,
      initial_device_display_name: "Pile In",
    });
    if (!login.user_id || !login.device_id || !login.access_token) {
      throw new MatrixActionError(command.action === "register" ? "请用新账号重新登录" : "服务端没有提供可用的 Matrix 登录");
    }
    const session = { homeserver: command.homeserver, userId: login.user_id, deviceId: login.device_id,
      accessToken: login.access_token, storagePassword: command.storagePassword };
    if (command.username.startsWith("@") && session.userId !== command.username) throw new MatrixActionError("服务端返回了不同的 Matrix 账号");
    officialWelcomeRoom = command.welcomeRoom;
    await restore(session, signal);
    return { snapshot: snapshot(), session };
  }
  if (command.action === "logout") {
    stopCompatibilityJobs();
    let notice: string | undefined;
    if (client) try { await client.logout(); }
    catch { notice = "已退出本机，服务器注销尚未确认"; }
    client?.stopClient();
    client = undefined; account = undefined; verification = undefined; state = "signed-out";
    officialWelcomeRoom = undefined; welcomeRoomLeft = false;
    friendPresence?.clear();
    friendPresence = undefined;
    presencePreferenceKey = undefined;
    lastPresenceSyncAt = 0;
    if (agentInboxKey) localStorage.removeItem(agentInboxKey);
    agentInboxKey = undefined;
    liveSyncAt = 0;
    receipts.clear(); receiptLookups.clear(); membershipLookups.clear(); confirming.clear();
    agentPreviews.clear();
    contactPreferenceKeys.clear();
    acknowledgedContactPreferences.clear();
    acceptancePrefix = undefined;
    return { snapshot: { ...snapshot(), notice } };
  }
  if (!client || !account) throw new MatrixActionError("请先登录 Matrix");
  switch (command.action) {
    case "welcome-join":
      return joinOfficialWelcome(client, signal, command.retry);
    case "profile-name-set": {
      const active = client;
      await active.setDisplayName(command.name);
      if (client !== active || !account) throw new MatrixActionError("Matrix 账号已变化，请重试");
      account = { ...account, displayName: command.name };
      changed();
      return { snapshot: snapshot() };
    }
    case "presence-share-set": {
      if (!presencePreferenceKey) throw new MatrixActionError("请先登录 Matrix");
      if (command.enabled) localStorage.setItem(presencePreferenceKey, "1");
      else localStorage.removeItem(presencePreferenceKey);
      account = { ...account, sharePresence: command.enabled };
      changed();
      return { snapshot: snapshot() };
    }
    case "contact-alias-set": {
      const peer = verifiedContactPeer(client, command.roomId);
      if (!peer) throw new MatrixActionError("请先确认这位好友");
      return setContactPreference(client, command.roomId, peer, { field: "alias", value: command.name || null }, signal);
    }
    case "contact-preference-set":
      return setContactPreference(client, command.roomId, command.peerMxid, command.change, signal);
    case "contact-preview-view":
      void refreshContactAgentPreview(client, command.roomId);
      return { snapshot: snapshot() };
    case "contact-preview-share": {
      const active = client;
      const owner = account.mxid;
      const room = requireRoom(command.roomId);
      const peerMxid = verifiedContactPeer(active, command.roomId);
      const receiptId = receipts.get(command.roomId)?.getId();
      if (!peerMxid || !receiptId) throw new MatrixActionError("请先确认这位好友");
      const cryptoApi = active.getCrypto();
      if (!cryptoApi) throw new MatrixActionError("正在准备加密会话");
      const useDirectory = async () => {
        const trust = await cryptoApi.getUserVerificationStatus(peerMxid);
        return trust.isCrossSigningVerified() || trust.wasCrossSigningVerified() || trust.needsUserApproval;
      };
      if (await useDirectory()) throw new MatrixActionError("好友核验状态已变化，请从 Agent 名片与授权管理分享");
      const key = shareDraftKey(command.roomId);
      const names = [...new Set(command.entries.map(entry => entry.name))];
      const transaction = `agentroom-preview-${crypto.randomUUID()}`;
      const isCurrent = () => !signal.aborted && client === active && verifiedContactPeer(active, command.roomId) === peerMxid &&
        receipts.get(command.roomId)?.getId() === receiptId;
      const canPreview = () => isCurrent() && verification?.view(room.roomId, peerMxid)?.phase !== "verified";
      guardedContactSends.set(transaction, { roomId: command.roomId, active: canPreview, signal });
      try {
        await withScopedMatrixRecipients(room, async members => {
          const ids = new Set(members.map(member => member.userId));
          return ids.size === 2 && ids.has(owner) && ids.has(peerMxid) && !await useDirectory() && canPreview();
        }, () => active.sendEvent(command.roomId, MATRIX_CONTACT_AGENT_PREVIEW, { version: 1, names, receiptId, addressedTo: peerMxid,
          "m.relates_to": { event_id: receiptId, rel_type: MATRIX_CONTACT_AGENT_PREVIEW } }, transaction));
      } finally {
        guardedContactSends.delete(transaction);
      }
      if (!isCurrent()) throw new MatrixActionError("好友或 Agent 状态已变化，请重试");
      localStorage.setItem(key, JSON.stringify({ roomId: command.roomId, peerMxid, receiptId, draftId: transaction, preview: true,
        selections: command.entries.map(({ agentId, visibilityVersion }) => ({ agentId, visibilityVersion, skillIds: [] })) } satisfies MatrixShareDraft));
      invalidateAuthority("rooms");
      changed();
      return { snapshot: snapshot() };
    }
    case "keys-export": {
      const active = client;
      const cryptoApi = active.getCrypto();
      if (!cryptoApi) throw new MatrixActionError("Matrix 加密尚未就绪");
      const keys = await cryptoApi.exportRoomKeysAsJson();
      if (keys === "[]") throw new MatrixActionError("本机还没有可导出的房间密钥");
      const encryptedKeys = await encryptMatrixKeyFile(keys, command.passphrase);
      signal.throwIfAborted();
      if (client !== active) throw new MatrixActionError("Matrix 账号已切换");
      return { snapshot: snapshot(), encryptedKeys };
    }
    case "keys-import": {
      const active = client;
      const cryptoApi = active.getCrypto();
      if (!cryptoApi) throw new MatrixActionError("Matrix 加密尚未就绪");
      try {
        const keys = await decryptMatrixKeyFile(command.encryptedKeys, command.passphrase);
        signal.throwIfAborted();
        if (client !== active) throw new Error();
        await cryptoApi.importRoomKeysAsJson(keys);
      } catch {
        throw new MatrixActionError("无法导入房间密钥，请检查文件和密码");
      }
      receiptLookups.clear();
      changed();
      return { snapshot: { ...snapshot(), notice: "已导入房间密钥，正在解密历史消息" } };
    }
    case "friend-preview": {
      if (command.mxid === account.mxid) throw new MatrixActionError("请选择其他账号");
      const active = client;
      const existing = primaryFriendRoom(command.mxid);
      const preview: MatrixFriendPreview = { mxid: command.mxid };
      if (existing) {
        preview.name = existing.alias || matrixProfileName(existing.title);
        preview.roomId = existing.id;
        preview.relationship = existing.accepted ? "accepted" : existing.membership === "invite" ? "incoming" : "outgoing";
      } else {
        try {
          const profile = await active.http.authedRequest<{ displayname?: string }>(
            Method.Get, `/profile/${encodeURIComponent(command.mxid)}/displayname`, undefined, undefined,
            { abortSignal: signal, localTimeoutMs: 5_000 },
          );
          preview.name = matrixProfileName(profile.displayname);
        } catch { /* The exact address remains available if the remote profile is private or unreachable. */ }
      }
      signal.throwIfAborted();
      if (client !== active) throw new MatrixActionError("Matrix 账号已变化，请重试");
      return { snapshot: { ...snapshot(), friendPreview: preview } };
    }
    case "friend-request": {
      if (command.mxid === account.mxid) throw new MatrixActionError("请选择其他账号");
      const existing = primaryFriendRoom(command.mxid);
      if (existing) return { snapshot: snapshot(existing.id) };
      const active = client;
      const generation = readContactRemoval(command.mxid)?.generation;
      const { room_id } = await active.createRoom({
        preset: Preset.PrivateChat, is_direct: true,
        creation_content: { type: MATRIX_CONTACT_TYPE, [matrixContactRecipientField]: command.mxid },
        initial_state: encryptionSettings,
        ...(command.note ? {} : { invite: [command.mxid] }),
      });
      if (command.note) await active.invite(room_id, command.mxid, { reason: command.note });
      openContactRoom(command.mxid, room_id, generation, active);
      return { snapshot: snapshot(room_id) };
    }
    case "group-create": {
      if (command.members.includes(account.mxid)) throw new MatrixActionError("群创建者已经是群成员");
      const { room_id } = await client.createRoom({
        name: command.title, invite: command.members, preset: Preset.PrivateChat, initial_state: encryptionSettings,
      });
      return { snapshot: snapshot(room_id) };
    }
    case "group-invite": {
      const room = requireRoom(command.roomId);
      const view = roomSummary(room);
      if (view?.kind !== "group" || !view?.encrypted || view.membership !== "join") throw new MatrixActionError("请先加入加密群聊");
      await client.invite(room.roomId, command.mxid);
      break;
    }
    case "group-agent-set": {
      const active = client, room = requireRoom(command.roomId), ownMxid = account.mxid;
      const sourceDeviceId = active.getDeviceId();
      if (!sourceDeviceId || !groupPolicyAllows(room) || !room.currentState.maySendStateEvent(MATRIX_GROUP_AGENT, ownMxid)) {
        throw new MatrixActionError("需要加密群聊的设置权限才能调整 Agent 展示");
      }
      const key = JSON.stringify([ownMxid, command.agentId]);
      const previous = room.currentState.getStateEvents(MATRIX_GROUP_AGENT, key);
      if (previous?.getSender() === ownMxid && !previous.isRedacted() && previous.getContent().enabled === command.enabled &&
          previous.getContent().sourceDeviceId === sourceDeviceId) break;
      signal.throwIfAborted();
      await active.sendStateEvent(room.roomId, MATRIX_GROUP_AGENT, { version: 1, agentId: command.agentId, sourceDeviceId, enabled: command.enabled }, key);
      break;
    }
    case "accept": {
      const active = client;
      const original = requireRoom(command.roomId);
      const before = roomSummary(original);
      if (!before?.encrypted || before.membership === "leave" || before.contactRemovalPending) throw new MatrixActionError("此邀请目前无法验证为加密会话");
      if (before.membership === "join" && (before.kind !== "contact" || before.accepted)) break;
      const invited = contactParticipants(original);
      if (invited) {
        if (invited.recipient !== account.mxid) throw new MatrixActionError("此邀请属于另一位账号");
        const generation = readContactRemoval(invited.initiator)?.generation;
        const previous = shareDraft(command.roomId);
        if (command.agentSelections && (!previous || command.agentSelectionsEdited)) {
          const member = original.getMember(account.mxid)?.events.member;
          const inviteEvent = before.membership === "invite" && member?.getSender() === invited.initiator && member.getContent().membership === KnownMembership.Invite
            ? member.getId() : before.membership === "join" ? (await membershipLookup(original, invited)?.inFlight)?.invitation : undefined;
          if (client !== active || readContactRemoval(invited.initiator)?.generation !== generation ||
              contactParticipants(original)?.initiator !== invited.initiator) throw new MatrixActionError("好友邀请已变化");
          const draft: MatrixShareDraft = { roomId: command.roomId, peerMxid: invited.initiator, selections: command.agentSelections,
            showAllFriendProfiles: true,
            ...(inviteEvent?.startsWith("$") ? { invitationId: inviteEvent } : {}) };
          localStorage.setItem(shareDraftKey(command.roomId), JSON.stringify(draft));
        }
        openContactRoom(invited.initiator, command.roomId, generation, active);
        localStorage.setItem(acceptanceKey(command.roomId), invited.initiator);
      }
      if (before.membership === "invite") await active.joinRoom(command.roomId);
      const room = await waitForJoined(active, command.roomId);
      if (contactParticipants(room)) await confirmContact(active, room);
      break;
    }
    case "reject":
    case "leave": {
      const active = client, room = requireRoom(command.roomId), ownMxid = account.mxid;
      if (command.approvalMembership && !mayCancelMatrixApproval(snapshot().rooms.find(room => room.id === command.roomId), command.action, command.approvalMembership)) {
        throw new MatrixActionError("邀请状态已变化，请刷新审批");
      }
      const membership = room.currentState.getStateEvents(EventType.RoomMember, ownMxid);
      compatibilityJobs.get(room.roomId)?.abort.abort();
      localStorage.removeItem(acceptanceKey(command.roomId));
      localStorage.removeItem(shareDraftKey(command.roomId));
      await active.leave(command.roomId);
      // Incremental sync can still recalculate from the superseded invite.
      // Keep the acknowledgement scoped to the original membership event.
      if (membership && client === active && active.getRoom(room.roomId) === room &&
          sameMembershipEvent(membership, room.currentState.getStateEvents(EventType.RoomMember, ownMxid))) {
        acknowledgedLeaves.set(room, membership);
        invalidateAuthority("rooms");
        changed();
      }
      break;
    }
    case "friend-remove": {
      const active = client;
      const visibleRooms = snapshot().rooms;
      const contact = visibleRooms.find(room => room.id === command.roomId);
      if (contact?.kind !== "contact" || !contact.peerMxid ||
          !(contact.contactRemovalPending || (contact.accepted && !contact.primaryContactRoomId))) throw new MatrixActionError("请从好友列表移除联系人");
      const related = visibleRooms.filter(room => room.kind === "contact" && room.peerMxid === contact.peerMxid);
      for (const room of related) compatibilityJobs.get(room.id)?.abort.abort();
      const rooms = related.filter(room => room.membership !== "leave" && (!contact.contactRemovalPending || room.contactRemovalPending));
      const previous = readContactRemoval(contact.peerMxid);
      if (!contact.contactRemovalPending) {
        const retired = [...new Set([...(previous?.retired ?? []), ...related.map(room => room.id)])];
        const removal: ContactRemoval = { generation: crypto.randomUUID(), retired, reopened: [] };
        localStorage.setItem(contactRemovalKey(contact.peerMxid), JSON.stringify(removal));
        invalidateAuthority("rooms");
        changed();
      } else if (previous) {
        const retired = [...new Set([...previous.retired, ...rooms.map(room => room.id)])];
        localStorage.setItem(contactRemovalKey(contact.peerMxid), JSON.stringify({ ...previous, retired }));
      }
      const results = await Promise.allSettled(rooms.map(async room => {
        await active.leave(room.id);
        if (client === active) {
          localStorage.removeItem(acceptanceKey(room.id));
          localStorage.removeItem(shareDraftKey(room.id));
        }
      }));
      changed();
      if (results.some(result => result.status === "rejected")) throw new MatrixActionError("部分会话尚未退出，请重试");
      break;
    }
    case "own-agent-context": {
      const current = await ownAgentContext(client, command.roomId);
      return { snapshot: snapshot(), ownAgentScope: current === null ? null : current?.scope };
    }
    case "own-agent-confirm": {
      const active = client, { scope: requested } = command;
      const room = active.getRoom(requested.roomId);
      const original = room ? acknowledgedMatrixText(room, requested.ownerMxid, command.transactionId) : undefined;
      const matches = original !== undefined && await textDigest(original) === command.humanTextHash;
      const current = await ownAgentContext(active, requested.roomId);
      signal.throwIfAborted();
      if (client !== active) throw new MatrixActionError("Matrix 账号已切换");
      const receipt = room && original !== undefined && matches && current && sameMatrixOwnAgentScope(requested, current.scope) ?
        matrixOwnAgentReceipt(room, current.scope.ownerMxid, current.scope.peerMxid, command.transactionId, original, current.joins,
          sender => memberName(room, sender)) : undefined;
      return { snapshot: snapshot(), ownAgentScope: current === null ? null : current?.scope, ...(receipt ? { ownAgentReceipt: receipt } : {}) };
    }
    case "own-agent-message": {
      const active = client, { scope: requested } = command;
      const scope = (await ownAgentContext(active, requested.roomId))?.scope;
      signal.throwIfAborted();
      if (active !== client || !scope || !sameMatrixOwnAgentScope(scope, requested)) throw new MatrixActionError("私聊参与者已变化，请重新打开会话");
      const room = requireRoom(requested.roomId);
      await sendScopedMatrixText(active, room, command.text, command.transactionId, async members => {
        const users = new Set(members.map(member => member.userId));
        if (signal.aborted || users.size !== 2 || !users.has(scope.ownerMxid) || !users.has(scope.peerMxid)) return false;
        const current = await ownAgentContext(active, requested.roomId);
        return !signal.aborted && Boolean(current && sameMatrixOwnAgentScope(current.scope, scope));
      }, command.agent);
      signal.throwIfAborted();
      const after = await ownAgentContext(active, requested.roomId);
      return { snapshot: snapshot(room.roomId, true), ownAgentScope: after === null ? null : after?.scope };
    }
    case "send": {
      const room = requireRoom(command.roomId);
      const summary = roomSummary(room);
      if (!summary || !canSendMatrixText(summary)) throw new MatrixActionError("等待加入加密会话并确认好友关系");
      const active = client;
      const send = () => sendMatrixText(active, room, command.text, command.transactionId, undefined, command.replyTo, command.agentCard, command.contactCard);
      if ((command.agentCard || command.contactCard) && summary.kind === "group") {
        if (command.agentCard?.publicationId) throw new MatrixActionError("群聊名片不能携带私聊共享标识");
        // Profile-only cards use the same encrypted recipient and history rules as group text.
        await send();
      } else if (command.agentCard || command.contactCard) {
        const peer = verifiedContactPeer(active, room.roomId);
        if (!peer || summary.peerMembership !== KnownMembership.Join) throw new MatrixActionError("请在已加入的好友私聊中分享名片");
        const owner = account.mxid;
        await withScopedMatrixRecipients(room, members => {
          const users = new Set(members.map(member => member.userId));
          return !signal.aborted && verifiedContactPeer(active, room.roomId) === peer &&
            users.size === 2 && users.has(owner) && users.has(peer);
        }, send);
      } else await send();
      return { snapshot: snapshot(room.roomId, true) };
    }
    case "media-send": {
      const active = client;
      const room = requireRoom(command.roomId);
      const assertAllowed = () => {
        signal.throwIfAborted();
        const summary = roomSummary(room);
        if (active !== client || active.getRoom(room.roomId) !== room || !summary || !canSendMatrixText(summary)) {
          throw new MatrixMediaError("等待加入加密会话并确认好友关系");
        }
      };
      const owner = account.mxid;
      const participants = contactParticipants(room);
      const peer = participants ? verifiedContactPeer(active, room.roomId) : undefined;
      if (participants && !peer) throw new MatrixMediaError("请先确认这位好友");
      const guard = { roomId: room.roomId, signal, assertAllowed };
      if (mediaSends.has(command.transactionId)) throw new MatrixMediaError("附件正在发送，请稍后重试");
      mediaSends.set(command.transactionId, guard);
      try {
        await sendMatrixMedia(active, room, command.media, command.transactionId, mediaRequest(active, signal), assertAllowed,
          peer ? send => withScopedMatrixRecipients(room, members => {
            const users = new Set(members.map(member => member.userId));
            return !signal.aborted && verifiedContactPeer(active, room.roomId) === peer &&
              users.size === 2 && users.has(owner) && users.has(peer);
          }, send) : undefined);
        assertAllowed();
        return { snapshot: snapshot(room.roomId, true) };
      } finally { mediaSends.delete(command.transactionId); }
    }
    case "media-preview":
    case "media-save": {
      const active = client;
      const room = requireRoom(command.roomId);
      const resolve = () => {
        signal.throwIfAborted();
        const summary = roomSummary(room);
        if (active !== client || active.getRoom(room.roomId) !== room || !summary?.encrypted || summary.membership !== "join" ||
            (summary.kind === "contact" && !summary.accepted && !summary.contactHistoryAvailable)) {
          throw new MatrixMediaError("此加密会话中的附件已不可用");
        }
        const attachment = matrixMediaEvent(room.findEventById(command.eventId));
        if (!attachment) throw new MatrixMediaError("附件已不可用");
        return attachment;
      };
      const attachment = resolve();
      if (command.action === "media-preview" && attachment.media.mime === "application/octet-stream") {
        throw new MatrixMediaError("此格式可保存到本机");
      }
      const mediaData = await downloadMatrixMedia(attachment, mediaRequest(active, signal));
      if (resolve().file.url !== attachment.file.url) throw new MatrixMediaError("附件已变化，请重试");
      return { snapshot: snapshot(room.roomId), mediaData };
    }
    case "react": {
      const active = client;
      const room = requireRoom(command.roomId);
      await setMatrixReaction(active, room, command.eventId, command.emoji, () => {
        signal.throwIfAborted();
        if (active !== client || active.getRoom(room.roomId) !== room) throw new MatrixActionError("Matrix 会话已变化，请刷新后重试");
        const summary = roomSummary(room);
        if (!summary || !canSendMatrixText(summary)) {
          throw new MatrixActionError("等待加入加密会话并确认好友关系");
        }
      });
      signal.throwIfAborted();
      return { snapshot: snapshot(room.roomId, true) };
    }
    case "timeline":
      void refreshContactAgentPreview(client, command.roomId);
      return { snapshot: snapshot(command.roomId, true), shareDraft: shareDraft(command.roomId) };
    case "verify-setup":
      if (verification) {
        if (!verifiedContactPeer(client, command.roomId)) throw new MatrixActionError("请先确认这位好友");
        await prepareMatrixIdentity(client, verification);
      }
      break;
    case "verify-start":
      await verification?.start(command.roomId);
      break;
    case "verify-accept":
      await verification?.accept(command.roomId, command.flowId);
      break;
    case "verify-cancel":
      await verification?.cancel(command.roomId, command.flowId);
      break;
    case "verify-reply":
      await verification?.reply(command.roomId, command.flowId, command.comparisonId, command.matches);
      break;
  }
  return { snapshot: snapshot("roomId" in command ? command.roomId : undefined) };
}

port.onCancel(id => activeCommands.get(id)?.abort());
port.listen((id, command) => {
  const controller = new AbortController();
  activeCommands.set(id, controller);
  if (command.action === "contact-preview-share" ||
      (command.action === "agent-device-send" && ["directory", "friend-directory", "profile-card", "profile-roster"].includes(command.delivery.envelope.kind))) directoryCommands.add(controller);
  void execute(command, controller.signal).then(result => port.reply(id, result), error => {
    port.reply(id, { error: error instanceof MatrixActionError || error instanceof MatrixVerificationError || error instanceof MatrixMediaError ? error.message
      : command.action === "login" ? "无法登录 Matrix，请检查服务器与账号"
      : command.action === "register" ? "无法完成注册，请检查服务器设置，或试着用该账号登录"
      : "暂时无法完成 Matrix 操作，请重试" });
  }).finally(() => {
    activeCommands.delete(id);
    directoryCommands.delete(controller);
  });
});
