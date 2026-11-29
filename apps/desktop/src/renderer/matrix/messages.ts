import { EventStatus, EventType, MsgType, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import type { MatrixMessage } from "../../../../personal/src/matrix-contract";

type TextClient = Pick<MatrixClient, "getUserId" | "sendMessage" | "resendEvent">;
const sends = new WeakMap<TextClient, Map<string, { text: string; result: Promise<unknown> }>>();

export async function sendMatrixText(client: TextClient, room: Room, text: string, transactionId: string): Promise<void> {
  const key = JSON.stringify([room.roomId, transactionId]);
  let active = sends.get(client);
  if (!active) sends.set(client, active = new Map());
  const pending = active.get(key);
  const conflict = () => new Error("相同的发送标识对应不同消息");
  if (pending) {
    if (pending.text !== text) throw conflict();
    await pending.result;
    return;
  }

  // The SDK removes a transaction from its pending index when the sync echo arrives.
  const existing = room.getEventForTxnId(transactionId) ?? room.getLiveTimeline().getEvents().find(event =>
    event.getSender() === client.getUserId() && event.getUnsigned().transaction_id === transactionId &&
    event.getWireType() === EventType.RoomMessageEncrypted);
  if (existing) {
    if (existing.isRedacted()) throw new Error("原消息已撤回");
    if (existing.isDecryptionFailure() || existing.getType() === EventType.RoomMessageEncrypted) {
      throw new Error("已有发送记录，等待原消息解密后可以确认");
    }
    const content = existing.getOriginalContent();
    if (existing.getType() !== EventType.RoomMessage || content.msgtype !== MsgType.Text || content.body !== text) throw conflict();
  }
  if (existing && (existing.status === null || existing.status === EventStatus.SENT)) return;
  if (existing && existing.status !== EventStatus.NOT_SENT) throw new Error("消息正在发送，请稍后重试");

  const result = existing
    ? client.resendEvent(existing, room)
    : client.sendMessage(room.roomId, { msgtype: MsgType.Text, body: text }, transactionId);
  active.set(key, { text, result });
  try { await result; }
  finally { active.delete(key); }
}

export function readEncryptedMatrixMessages(events: readonly MatrixEvent[]): MatrixMessage[] {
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
    if (event.isDecryptionFailure()) {
      if (!messages.has(id)) messages.set(id, { id, sender, sentAt: event.getTs(), text: null });
      continue;
    }
    const content = event.getContent();
    if (event.getType() !== EventType.RoomMessage || content.msgtype !== MsgType.Text || typeof content.body !== "string") continue;
    const previous = messages.get(id);
    if (!previous || previous.text === null) messages.set(id, { id, sender, sentAt: event.getTs(), text: content.body.slice(0, 32768) });
  }
  return [...messages.values()].slice(-100);
}
