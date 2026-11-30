import { EventStatus, EventType, MsgType, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import type { MatrixMessage, MatrixOwnAgentPresentation } from "../../../../personal/src/matrix-contract";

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
export function acknowledgedMatrixText(room: Room, ownMxid: string, transactionId: string): string | null | undefined {
  const event = eventForTransaction(room, ownMxid, transactionId);
  if (!event) return;
  if (event.getSender() !== ownMxid || event.isRedacted() || event.getWireType() !== EventType.RoomMessageEncrypted) return null;
  if (!event.getId()?.startsWith("$") || event.status !== null && event.status !== EventStatus.SENT ||
      event.isDecryptionFailure() || event.getType() === EventType.RoomMessageEncrypted) return;
  const content = event.getOriginalContent();
  return event.getType() === EventType.RoomMessage && content.msgtype === MsgType.Text &&
    typeof content.body === "string" && !Object.hasOwn(content, agentReply) ? content.body : null;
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

const scopedSends = new WeakMap<Room, Promise<void>>();

/** Apply the DM fence to the exact recipients requested by SDK room encryption. */
export async function sendScopedMatrixText(client: TextClient, room: Room, text: string, transactionId: string,
  stillAllowed: (recipients: readonly { userId: string }[]) => Promise<boolean>, agent?: MatrixOwnAgentPresentation) {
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
      await sendMatrixText(client, room, text, transactionId, agent);
    } finally {
      room.getEncryptionTargetMembers = readRecipients;
    }
  });
  scopedSends.set(room, send);
  try { await send; }
  finally { if (scopedSends.get(room) === send) scopedSends.delete(room); }
}

export function readEncryptedMatrixMessages(events: readonly MatrixEvent[], profile?: (sender: string) => string | undefined, ownMxid?: string): MatrixMessage[] {
  const messages = new Map<string, MatrixMessage>();
  const redacted = new Set<string>();
  for (const event of events) {
    const id = event.getId(), sender = event.getSender();
    if (!id || !sender || redacted.has(id) || event.getWireType() !== EventType.RoomMessageEncrypted) continue;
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
    const content = event.getContent();
    if (event.getType() !== EventType.RoomMessage || content.msgtype !== MsgType.Text || typeof content.body !== "string") continue;
    const previous = messages.get(id);
    const agent = agentPresentation(event.getOriginalContent()[agentReply]);
    const transactionId = sender === ownMxid ? (event.getUnsigned().transaction_id ?? event.getTxnId()) : undefined;
    if (!previous || previous.text === null) {
      messages.set(id, { id, sender, senderName, sentAt: event.getTs(), text: content.body.slice(0, 32768), ...(agent ? { agent } : {}), ...(typeof transactionId === "string" ? { ownTransactionId: transactionId } : {}) });
    }
  }
  return [...messages.values()].slice(-100);
}
