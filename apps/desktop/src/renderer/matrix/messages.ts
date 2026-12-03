import { EventStatus, EventTimeline, EventType, KnownMembership, MsgType, RelationType, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { matrixAgentCardBody, matrixAgentCardDetailsKey, matrixAgentCardKey, matrixContactCardBody, matrixContactCardKey, matrixReactionEmoji, readMatrixAgentCard, readMatrixAgentCardDetails, readMatrixContactCard, type MatrixAgentCard, type MatrixContactCard, type MatrixMessage, type MatrixOwnAgentPresentation, type MatrixReactionEmoji } from "../../../../personal/src/matrix-contract";
import { MATRIX_CONTACT_AGENT_PREVIEW, isMatrixMessageId, type MatrixOwnAgentReceipt } from "../../shared/federated-matrix";

import { readEncryptedMatrixFile, readMatrixMedia } from "./media-crypto";

const agentReply = "com.agentstudio.own_agent.v1";
const replyWithoutFallback = "com.agentstudio.reply_without_fallback.v1";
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

export function eventForTransaction(room: Room, ownMxid: string | null, transactionId: string) {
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
    typeof content.body === "string" && !Object.hasOwn(content, agentReply) &&
    !Object.hasOwn(content, matrixAgentCardKey) && !Object.hasOwn(content, matrixContactCardKey) && !matrixReplyTarget(event)) return { id, text: content.body };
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
  for (const { id, sender, text, agent, media } of candidates.reverse()) {
    if (media || !text?.trim() || (sender !== ownMxid && sender !== peerMxid)) continue;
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

function matrixReplyTarget(event: MatrixEvent): string | undefined {
  const target = event.replyEventId;
  return isMatrixMessageId(target) && target !== event.getId() ? target : undefined;
}

function removeRichReplyFallback(body: string) {
  // Legacy plain-text fallbacks begin with a quoted author and end with a blank line.
  const lines = body.split("\n");
  if (!/^> (?:\* )?<@[^<>\s:]+:[^<>\s]+>(?: |\r?$)/.test(lines[0] ?? "")) return body;
  const separator = lines.findIndex(line => !line.startsWith("> "));
  return lines[separator]?.trim() === "" ? lines.slice(separator + 1).join("\n") : body;
}

export async function sendMatrixText(client: TextClient, room: Room, text: string, transactionId: string, agent?: MatrixOwnAgentPresentation, replyTo?: string, agentCard?: MatrixAgentCard, contactCard?: MatrixContactCard): Promise<void> {
  const key = JSON.stringify([room.roomId, transactionId]);
  const stamp = agentPresentation(agent);
  if (agent && !stamp) throw new Error("Agent 身份无效");
  const card = readMatrixAgentCard(agentCard);
  const contact = readMatrixContactCard(contactCard);
  if (agentCard && (!card || stamp || contactCard)) throw new Error("无效的 Agent 名片");
  if (contactCard && (!contact || stamp)) throw new Error("无效的联系人名片");
  const body = card ? matrixAgentCardBody(card, text) : contact ? matrixContactCardBody(contact, text) : text;
  const fingerprint = JSON.stringify([body, stamp, replyTo, card, contact]);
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
        JSON.stringify([content.body, agentPresentation(content[agentReply]), matrixReplyTarget(existing),
          readAgentCardContent(content), readMatrixContactCard(content[matrixContactCardKey])]) !== fingerprint) throw conflict();
  }
  if (existing && (existing.status === null || existing.status === EventStatus.SENT)) return;
  if (existing && existing.status !== EventStatus.NOT_SENT) throw new Error("消息正在发送，请稍后重试");

  if (replyTo && !readEncryptedMatrixMessages(room.getLiveTimeline().getEvents()).some(message => message.id === replyTo && message.text !== null)) {
    throw new Error("无法引用当前加密会话中的这条消息");
  }

  const { details, ...legacyCard } = card ?? {};
  const result = existing ? client.resendEvent(existing, room) : client.sendMessage(room.roomId, {
    msgtype: MsgType.Text, body, ...(stamp ? { [agentReply]: stamp } : {}), ...(card ? { [matrixAgentCardKey]: legacyCard } : {}),
    ...(details ? { [matrixAgentCardDetailsKey]: details } : {}), ...(contact ? { [matrixContactCardKey]: contact } : {}),
    ...(replyTo ? { [replyWithoutFallback]: true, "m.relates_to": { "m.in_reply_to": { event_id: replyTo } } } : {}),
  }, transactionId);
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

function acknowledgedEvent(event: MatrixEvent) {
  return event.getId()?.startsWith("$") && (event.status === null || event.status === EventStatus.SENT);
}

function matrixRedactedIds(events: readonly MatrixEvent[]) {
  const redacted = new Set<string>();
  for (const event of events) {
    const id = event.getId();
    if (id && (event.isRedacted() || event.localRedactionEvent()?.status === EventStatus.SENT)) redacted.add(id);
    if (event.isRedaction() && acknowledgedEvent(event)) {
      const target = event.getAssociatedId() ?? event.getOriginalContent().redacts;
      if (typeof target === "string") redacted.add(target);
    }
  }
  return redacted;
}

function matrixAnnotations(events: readonly MatrixEvent[], redacted = matrixRedactedIds(events)) {
  const annotations = new Map<string, { id: string; target: string; sender: string; emoji: MatrixReactionEmoji }>();
  for (const event of events) {
    const id = event.getId(), sender = event.getSender();
    if (!id || !sender || redacted.has(id) || event.getType() !== EventType.Reaction || !acknowledgedEvent(event)) continue;
    const relation = event.getRelation();
    const emoji = matrixReactionEmoji(relation?.key);
    if (relation?.rel_type === RelationType.Annotation && typeof relation.event_id === "string" && relation.event_id.startsWith("$") && emoji) {
      annotations.set(id, { id, target: relation.event_id, sender, emoji });
    }
  }
  return annotations.values();
}

const reactionWrites = new WeakMap<Room, Map<string, Promise<void>>>();

export async function setMatrixReaction(client: MatrixClient, room: Room, eventId: string, emoji: MatrixReactionEmoji | null, assertAllowed: () => void) {
  let writes = reactionWrites.get(room);
  if (!writes) reactionWrites.set(room, writes = new Map());
  const previous = writes.get(eventId);
  const write = (previous?.catch(() => {}) ?? Promise.resolve()).then(async () => {
    assertAllowed();
    const events = room.getLiveTimeline().getEvents();
    const sentMessage = events.some(event => event.getId() === eventId && acknowledgedEvent(event));
    if (!sentMessage || !readEncryptedMatrixMessages(events).some(message => message.id === eventId && message.text !== null)) {
      throw new Error("当前没有可回应的原消息");
    }
    const own = [...matrixAnnotations(events)].filter(event => event.target === eventId && event.sender === client.getUserId());
    const retained = own.find(event => event.emoji === emoji);
    const publish = async (send: (transactionId: string) => Promise<unknown>) => {
      assertAllowed();
      const transactionId = client.makeTxnId();
      try {
        await send(transactionId);
      } catch (error) {
        const pending = room.getEventForTxnId(transactionId);
        if (pending?.status === EventStatus.NOT_SENT) client.cancelPendingEvent(pending);
        throw error;
      }
    };
    if (emoji && !retained) {
      await publish(transactionId => client.sendEvent(room.roomId, EventType.Reaction,
        { "m.relates_to": { rel_type: RelationType.Annotation, event_id: eventId, key: emoji } }, transactionId));
    }
    for (const old of own) {
      if (old !== retained) await publish(transactionId => client.redactEvent(room.roomId, old.id, transactionId));
    }
  });
  writes.set(eventId, write);
  try { await write; }
  finally { if (writes.get(eventId) === write) writes.delete(eventId); }
}

function readAgentCardContent(content: Record<string, unknown>) {
  const card = readMatrixAgentCard(content[matrixAgentCardKey]);
  const details = readMatrixAgentCardDetails(content[matrixAgentCardDetailsKey]);
  return card && details ? { ...card, details } : card;
}

export function readEncryptedMatrixMessages(events: readonly MatrixEvent[], profile?: (sender: string) => string | undefined, ownMxid?: string,
  replacements?: ReadonlyMap<string, MatrixEvent>, placeholderRoomId?: string): MatrixMessage[] {
  const messages = new Map<string, MatrixMessage>();
  const redacted = matrixRedactedIds(events);
  for (const event of events) {
    const id = event.getId(), sender = event.getSender();
    const relationType = event.getRelation()?.rel_type;
    if (!id || !sender || redacted.has(id) || event.getWireType() !== EventType.RoomMessageEncrypted ||
        relationType === RelationType.Annotation || relationType === RelationType.Replace || relationType === MATRIX_CONTACT_AGENT_PREVIEW) continue;
    const senderName = matrixDisplayName(sender, profile?.(sender) ?? event.sender?.rawDisplayName);
    if (event.isDecryptionFailure()) {
      if (!messages.has(id)) messages.set(id, { id, sender, senderName, sentAt: event.getTs(), text: null });
      continue;
    }
    const original = event.getOriginalContent();
    const previous = messages.get(id);
    if (placeholderRoomId && original.msgtype === MsgType.Video) {
      const wire = event.getWireContent();
      if (event.getRoomId() === placeholderRoomId && isMatrixMessageId(id) && /^@[^:\s]+:[^\s]+$/.test(sender) &&
          event.status === null && !event.isState() && !event.isRedacted() && !event.replacingEvent() &&
          event.messageVisibility().visible && event.getType() === EventType.RoomMessage && event.getClearContent() &&
          wire.algorithm === "m.megolm.v1.aes-sha2" && typeof wire.ciphertext === "string" &&
          wire.ciphertext.length > 0 && wire.ciphertext.length <= 128 * 1024 &&
          original["m.relates_to"]?.rel_type !== RelationType.Replace && wire["m.relates_to"]?.rel_type !== RelationType.Replace &&
          !Object.hasOwn(original, "url") && readEncryptedMatrixFile(original.file) &&
          (!previous || previous.text === null && !previous.unsupportedAttachment)) {
        messages.set(id, { id, sender, senderName, sentAt: event.getTs(), text: null, unsupportedAttachment: true });
      }
      continue;
    }
    const replacement = replacements?.get(JSON.stringify([id, sender]));
    const content = replacements ? replacement?.getOriginalContent()["m.new_content"] ?? original : event.getContent();
    if (event.getType() !== EventType.RoomMessage || typeof content.body !== "string") continue;
    const media = readMatrixMedia(original)?.media;
    if (media ? !acknowledgedEvent(event) : content.msgtype !== MsgType.Text) continue;
    const agent = media ? undefined : agentPresentation(original[agentReply]);
    const canReadCard = !media && !Object.hasOwn(original, agentReply);
    const agentCard = canReadCard && !Object.hasOwn(original, matrixContactCardKey) ? readAgentCardContent(original) : undefined;
    const contactCard = canReadCard && !Object.hasOwn(original, matrixAgentCardKey) ? readMatrixContactCard(original[matrixContactCardKey]) : undefined;
    const replyTo = matrixReplyTarget(event);
    const transactionId = sender === ownMxid ? (event.getUnsigned().transaction_id ?? event.getTxnId()) : undefined;
    if (!previous || previous.text === null && !previous.unsupportedAttachment) {
      messages.set(id, { id, sender, senderName, sentAt: event.getTs(), text: media?.name ?? (replyTo && content[replyWithoutFallback] !== true ? removeRichReplyFallback(content.body) : content.body).slice(0, 32768), ...(media ? { media } : {}), ...(agent ? { agent } : {}), ...(agentCard ? { agentCard } : {}), ...(contactCard ? { contactCard } : {}), ...(replyTo ? { replyTo } : {}), ...(typeof transactionId === "string" ? { ownTransactionId: transactionId } : {}) });
    }
  }
  const visible = [...messages.values()].slice(-100);
  if (!ownMxid) return visible;
  const targets = new Map(visible.filter(message => message.text !== null).map(message => [message.id, message]));
  const counted = new Set<string>();
  for (const { target, sender, emoji } of matrixAnnotations(events, redacted)) {
    const message = targets.get(target);
    const key = JSON.stringify([target, sender, emoji]);
    if (message && !counted.has(key)) {
      counted.add(key);
      (message.reactions ??= []).push({ sender, senderName: matrixDisplayName(sender, profile?.(sender)), emoji });
    }
  }
  return visible;
}
