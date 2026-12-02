import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { isMXID } from './transport.ts';

const megolm = 'm.megolm.v1.aes-sha2';
export type RoomRow = { id: string; name: string };
export type MessageRow = { id: string; from: string; time?: number; text?: string };

export function eligibleRoom(room: Room) {
  if (room.getMyMembership() !== 'join') return false;
  const creation = room.currentState.getStateEvents('m.room.create', '');
  const encryption = room.currentState.getStateEvents('m.room.encryption', '');
  if (!creation?.getId() || creation.isRedacted() || !encryption?.getId() || encryption.isRedacted()) return false;
  const content = creation.getOriginalContent();
  // AgentRoom and other custom room types have separate membership protocols.
  return content.type === undefined && typeof content.room_version === 'string' && Boolean(content.room_version) &&
    encryption.getOriginalContent().algorithm === megolm;
}

export function roomRow(room: Room): RoomRow {
  const label = typeof room.name === 'string' ? room.name.trim().slice(0, 160) : '';
  return { id: room.roomId, name: label || '加密会话' };
}

export function messageRow(event: MatrixEvent): MessageRow | null {
  const id = event.getId(), from = event.getSender();
  if (!id?.startsWith('$') || !isMXID(from) || event.isRedacted() || event.getWireType() !== 'm.room.encrypted' ||
      event.getWireContent().algorithm !== megolm) return null;
  const timestamp = event.getTs();
  const time = Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15 ? timestamp : undefined;
  if (!event.getClearContent() || event.isDecryptionFailure()) return { id, from, time };
  const content = event.getOriginalContent();
  if (event.getType() !== 'm.room.message' || content.msgtype !== 'm.text' ||
      typeof content.body !== 'string' || !content.body || content['m.relates_to']?.rel_type === 'm.replace') return null;
  return { id, from, time, text: content.body.slice(0, 16_000).toWellFormed() };
}
