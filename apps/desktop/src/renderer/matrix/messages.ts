import { EventStatus, EventTimeline, EventType, KnownMembership, MsgType, RelationType, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import type { MatrixMessage, MatrixOwnAgentPresentation } from "../../../../personal/src/matrix-contract";
import { MATRIX_CONTACT_AGENT_PREVIEW, type MatrixOwnAgentReceipt } from "../../shared/federated-matrix";

const agentReply = "com.agentstudio.own_agent.v1";
const cleanName = (value: string) => value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, "").trim().slice(0, 80);

export function matrixDisplayName(mxid: string, profile?: string): string {
  const name = cleanName((profile ?? "").replace(/\s*\(@[^\s()]+:[^\s()]+\)$/u, ""));
  if (name && !/^@[^:\s]+:/u.test(name)) return name;
  return cleanName(mxid.match(/^@([^:]+):/u)?.[1] ?? "") || "联系人";
}

function agentPresentation(value: unknown): MatrixOwnAgentPresentation | undefined {
  if (!value || typeof value !== "object") return;
  const { name: input, runtime } = value as { name?: unknown; runtime?: unknown };
  if (typeof input !== "string" || input.length > 80 ||
      (runtime !== undefined && runtime !== "codex" && runtime !== "claude" && runtime !== "pi")) return;
  const name = cleanName(input);
  if (name && !/^@[^:\s]+:/u.test(name)) return { name, ...(runtime ? { runtime } : {}) };
}

type TextClient = Pick<MatrixClient, "getUserId" | "sendMessage" | "resendEvent">;
const sends = new WeakMap<TextClient, Map<string, { fingerprint: string; result: Promise<unknown> }>>();

function eventForTransaction(room: Room, ownMxid: string | null, transactionId: string) {
  return room.getEventForTxnId(transactionId) ?? room.getLiveTimeline().getEvents().find(event =>
    event.getSender() === ownMxid && event.getUnsigned().transaction_id === transactionId &&
    event.getWireType() === EventType.RoomMessageEncrypted);
}

/** After restart only a confirmed, original encrypted human event can recover an unqueued mention. */
function acknowledgedMatrixEvent(room: Room, ownMxid: string, transactionId: string) {
  const event = eventForTransaction(room, ownMxid, transactionId);
  if (!event) return;
  const id = event.getId();
  if (event.getSender() !== ownMxid || event.isRedacted() || event.getWireType() !== EventType.RoomMessageEncrypted) return;
  if (!id?.startsWith("$") || event.status !== null && event.status !== EventStatus.SENT ||
      event.isDecryptionFailure() || event.getType() === EventType.RoomMessageEncrypted) return;
  const content = event.getOriginalContent();
  if (event.getType() === EventType.RoomMessage && content.msgtype === MsgType.Text &&
    typeof content.body === "string" && !Object.hasOwn(content, agentReply)) return { id, text: content.body };
}

export function acknowledgedMatrixText(room: Room, ownMxid: string, transactionId: string): string | undefined {
  return acknowledgedMatrixEvent(room, ownMxid, transactionId)?.text;
}

function jointlyVisibleStart(timeline: EventTimeline, joins: readonly { userId: string; eventIds: readonly string[] }[]) {
  const events = timeline.getEvents();
  const initialState = timeline.getState(EventTimeline.BACKWARDS);
  let start = 0;
  for (const { userId, eventIds } of joins) {
    const initialId = initialState?.getStateEvents(EventType.RoomMember, userId)?.getId();
    const isJoinedBy = (ids: readonly string[]) => events.findIndex(event => ids.includes(event.getId() ?? "") && event.getType() === EventType.RoomMember &&
      event.getStateKey() === userId && event.getContent().membership === KnownMembership.Join);
    const originalJoin = isJoinedBy(eventIds.slice(-1));
    if (originalJoin < 0 && initialId && eventIds.includes(initialId)) continue;
    const index = originalJoin >= 0 ? originalJoin : isJoinedBy(eventIds);
    if (index < 0) return events.length;
    start = Math.max(start, index + 1);
  }
  return start;
}

function timelineReplacements(events: readonly MatrixEvent[]) {
  const byTarget = new Map<string, MatrixEvent>();
  for (const event of events) {
    const relation = event.getRelation();
    if (relation?.rel_type !== RelationType.Replace || !relation.event_id || event.getType() !== EventType.RoomMessage ||
        event.getWireType() !== EventType.RoomMessageEncrypted || event.isRedacted() || event.isDecryptionFailure()) continue;
    const key = JSON.stringify([relation.event_id, event.getSender()]);
    const previous = byTarget.get(key);
    if (!previous || event.getTs() >= previous.getTs()) byTarget.set(key, event);
  }
  return byTarget;
}

/** Freeze only the decrypted, acknowledged part of this room's timeline preceding the mention. */
export function matrixOwnAgentReceipt(room: Room, ownMxid: string, peerMxid: string, transactionId: string,
  expectedText: string, joins: { owner: readonly string[]; peer: readonly string[] }, profile: (sender: string) => string | undefined): MatrixOwnAgentReceipt | undefined {
  const anchor = acknowledgedMatrixEvent(room, ownMxid, transactionId);
  if (!anchor || anchor.text !== expectedText) return;
  const timeline = room.getLiveTimeline();
  const events = timeline.getEvents();
  const index = events.findIndex(event => event.getId() === anchor.id);
  if (index < 0) return;
  const start = jointlyVisibleStart(timeline, [{ userId: ownMxid, eventIds: joins.owner }, { userId: peerMxid, eventIds: joins.peer }]);
  const preceding = events.slice(start, index).filter(event =>
    event.getId()?.startsWith("$") && (event.status === null || event.status === EventStatus.SENT));
  const candidates = readEncryptedMatrixMessages(preceding, profile, undefined, timelineReplacements(preceding));
  const history: MatrixOwnAgentReceipt["history"] = [];
  const encoder = new TextEncoder();
  let remaining = 24_000;
  for (const { id, sender, text, agent } of candidates.reverse()) {
    if (!text?.trim() || (sender !== ownMxid && sender !== peerMxid)) continue;
    const speaker = sender === ownMxid ? "owner" : "peer";
    const message = { id, speaker, text, ...(agent ? { agentName: agent.name } : {}) } as const;
    const bytes = encoder.encode(JSON.stringify(message)).length;
    if (bytes > remaining) continue;
    history.push(message);
    remaining -= bytes;
    if (history.length === 40) break;
  }
  return { eventId: anchor.id, ownerName: matrixDisplayName(ownMxid, profile(ownMxid)),
    peerName: matrixDisplayName(peerMxid, profile(peerMxid)), history: history.reverse() };
}

export async function sendMatrixText(client: TextClient, room: Room, text: string, transactionId: string, agent?: MatrixOwnAgentPresentation): Promise<void> {
  const key = JSON.stringify([room.roomId, transactionId]);
  const stamp = agentPresentation(agent);
  if (agent && !stamp) throw new Error("Agent 身份无效");
  const fingerprint = JSON.stringify([text, stamp]);
  let active = sends.get(client);
  if (!active) sends.set(client, active = new Map());
  const pending = active.get(key);
  const conflict = () => new Error("相同的发送标识对应不同消息");
  if (pending) {
    if (pending.fingerprint !== fingerprint) throw conflict();
    await pending.result;
    return;
  }

  // The SDK removes a transaction from its pending index when the sync echo arrives.
  const existing = eventForTransaction(room, client.getUserId(), transactionId);
  if (existing) {
    if (existing.isRedacted()) throw new Error("原消息已撤回");
    if (existing.isDecryptionFailure() || existing.getType() === EventType.RoomMessageEncrypted) {
      throw new Error("已有发送记录，等待原消息解密后可以确认");
    }
    const content = existing.getOriginalContent();
    if (existing.getType() !== EventType.RoomMessage || content.msgtype !== MsgType.Text ||
        JSON.stringify([content.body, agentPresentation(content[agentReply])]) !== fingerprint) throw conflict();
  }
  if (existing && (existing.status === null || existing.status === EventStatus.SENT)) return;
  if (existing && existing.status !== EventStatus.NOT_SENT) throw new Error("消息正在发送，请稍后重试");

  const result = existing
    ? client.resendEvent(existing, room)
    : client.sendMessage(room.roomId, { msgtype: MsgType.Text, body: text, ...(stamp ? { [agentReply]: stamp } : {}) }, transactionId);
  active.set(key, { fingerprint, result });
  try { await result; }
  finally { active.delete(key); }
}

const scopedSends = new WeakMap<Room, Promise<unknown>>();

/** Apply the DM fence to the exact recipients requested by SDK room encryption. */
export async function withScopedMatrixRecipients<T>(room: Room,
  stillAllowed: (recipients: readonly { userId: string }[]) => boolean | Promise<boolean>, publish: () => Promise<T>) {
  const previous = scopedSends.get(room);
  const send = (previous?.catch(() => {}) ?? Promise.resolve()).then(async () => {
    const readRecipients = room.getEncryptionTargetMembers;
    const guardedRecipients = async () => {
      const members = await readRecipients.call(room);
      if (!await stillAllowed(members)) throw new Error("私聊加密收件人已变化");
      return members;
    };
    room.getEncryptionTargetMembers = guardedRecipients;
    try {
      await guardedRecipients();
      return await publish();
    } finally {
      room.getEncryptionTargetMembers = readRecipients;
    }
  });
  scopedSends.set(room, send);
  try { return await send; }
  finally { if (scopedSends.get(room) === send) scopedSends.delete(room); }
}

export function sendScopedMatrixText(client: TextClient, room: Room, text: string, transactionId: string,
  stillAllowed: (recipients: readonly { userId: string }[]) => Promise<boolean>, agent?: MatrixOwnAgentPresentation) {
  return withScopedMatrixRecipients(room, stillAllowed, () => sendMatrixText(client, room, text, transactionId, agent));
}

export function readEncryptedMatrixMessages(events: readonly MatrixEvent[], profile?: (sender: string) => string | undefined, ownMxid?: string,
  replacements?: ReadonlyMap<string, MatrixEvent>): MatrixMessage[] {
  const messages = new Map<string, MatrixMessage>();
  const redacted = new Set<string>();
  for (const event of events) {
    const id = event.getId(), sender = event.getSender();
    const relationType = event.getRelation()?.rel_type;
    if (!id || !sender || redacted.has(id) || event.getWireType() !== EventType.RoomMessageEncrypted ||
        relationType === RelationType.Replace || relationType === MATRIX_CONTACT_AGENT_PREVIEW) continue;
    if (event.isRedacted()) {
      redacted.add(id);
      messages.delete(id);
      continue;
    }
    const senderName = matrixDisplayName(sender, profile?.(sender) ?? event.sender?.rawDisplayName);
    if (event.isDecryptionFailure()) {
      if (!messages.has(id)) messages.set(id, { id, sender, senderName, sentAt: event.getTs(), text: null });
      continue;
    }
    const original = event.getOriginalContent();
    const replacement = replacements?.get(JSON.stringify([id, sender]));
    const content = replacements ? replacement?.getOriginalContent()["m.new_content"] ?? original : event.getContent();
    if (event.getType() !== EventType.RoomMessage || content.msgtype !== MsgType.Text || typeof content.body !== "string") continue;
    const previous = messages.get(id);
    const agent = agentPresentation(original[agentReply]);
    const transactionId = sender === ownMxid ? (event.getUnsigned().transaction_id ?? event.getTxnId()) : undefined;
    if (!previous || previous.text === null) {
      messages.set(id, { id, sender, senderName, sentAt: event.getTs(), text: content.body.slice(0, 32768), ...(agent ? { agent } : {}), ...(typeof transactionId === "string" ? { ownTransactionId: transactionId } : {}) });
    }
  }
  return [...messages.values()].slice(-100);
}
