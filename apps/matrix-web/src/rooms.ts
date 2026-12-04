import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { parseEncryptedImage, parseEncryptedMedia, type EncryptedEventAnchor, type ImageAnchor, type RoomGeneration } from './encrypted-image.ts';
import { parseEncryptedTextFile, type EncryptedTextFile } from './encrypted-text-file.ts';
import { parseEncryptedAudio, type EncryptedAudio } from './encrypted-audio.ts';
import { matrixReply, replyExcerpt, type ReplyQuote } from './replies.ts';
import { isMXID } from './transport.ts';

const megolm = 'm.megolm.v1.aes-sha2';
export type RoomRow = { id: string; name: string };
export type MessageRow = { id: string; from: string; time?: number; text?: string; image?: true; fileName?: string; audio?: true; unsupportedAttachment?: true;
  original?: boolean; ownTransactionId?: string; replyTo?: string; quote?: ReplyQuote };
type TextFileAnchor = EncryptedEventAnchor & { generation: RoomGeneration; attachment: EncryptedTextFile };
type AudioAnchor = EncryptedEventAnchor & { generation: RoomGeneration; attachment: EncryptedAudio };
export const timelineLimit = 150;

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
      event.getWireContent().algorithm !== megolm || event.isState() || !event.messageVisibility().visible) return null;
  const timestamp = event.getTs();
  const time = Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15 ? timestamp : undefined;
  if (!event.getClearContent() || event.isDecryptionFailure()) return { id, from, time };
  const content = event.getOriginalContent();
  const wire = event.getWireContent();
  if (content.msgtype === 'm.image') {
    if (!imageEvent(event)) return null;
    const { replyTo } = matrixReply('', content, wire, id);
    return { id, from, time, image: true, original: true, ...(replyTo && { replyTo }) };
  }
  if (content.msgtype === 'm.file') {
    const file = textFileEvent(event);
    if (file) {
      const { replyTo } = matrixReply('', content, wire, id);
      return { id, from, time, fileName: file.attachment.name, original: true, ...(replyTo && { replyTo }) };
    }
  }
  if (content.msgtype === 'm.audio' && audioEvent(event)) return { id, from, time, audio: true };
  if (content.msgtype === 'm.video' || content.msgtype === 'm.audio' || content.msgtype === 'm.file') {
    const media = originalEncryptedAttachment(event);
    if (!media || Object.hasOwn(media.original, 'url') || !parseEncryptedMedia({ file: media.original.file }, 0)) return null;
    return { id, from, time, unsupportedAttachment: true };
  }
  if (event.getType() !== 'm.room.message' || content.msgtype !== 'm.text' ||
      typeof content.body !== 'string' || !content.body || (content['m.relates_to']?.rel_type === 'm.replace' || wire['m.relates_to']?.rel_type === 'm.replace')) return null;
  const { body, replyTo } = matrixReply(content.body, content, wire, id);
  const original = event.status === null && !event.replacingEvent();
  return { id, from, time, text: body.slice(0, 16_000).toWellFormed(), ...(original && { original, ...(replyTo && { replyTo }) }) };
}

function originalEncryptedAttachment(event: MatrixEvent) {
  const eventId = event.getId(), from = event.getSender(), wire = event.getWireContent();
  if (!eventId?.startsWith('$') || !isMXID(from) || event.status !== null || event.isState() || event.isRedacted() || event.replacingEvent() ||
      !event.messageVisibility().visible || event.getWireType() !== 'm.room.encrypted' || wire.algorithm !== megolm || typeof wire.ciphertext !== 'string' ||
      !wire.ciphertext || wire.ciphertext.length > 128 * 1024 || event.getType() !== 'm.room.message' ||
      !event.getClearContent() || event.isDecryptionFailure()) return undefined;
  const original = event.getOriginalContent();
  if (original['m.relates_to']?.rel_type === 'm.replace' || wire['m.relates_to']?.rel_type === 'm.replace') return undefined;
  return { eventId, from, ciphertext: wire.ciphertext, original };
}

export function imageEvent(event: MatrixEvent) {
  const media = originalEncryptedAttachment(event);
  if (!media) return undefined;
  const { original, ...scope } = media;
  const attachment = parseEncryptedImage(original);
  return attachment && { ...scope, attachment };
}

function textFileEvent(event: MatrixEvent) {
  const media = originalEncryptedAttachment(event);
  if (!media) return undefined;
  const { original, ...scope } = media;
  const attachment = parseEncryptedTextFile(original);
  return attachment && { ...scope, attachment };
}

function audioEvent(event: MatrixEvent) {
  const media = originalEncryptedAttachment(event);
  if (!media) return undefined;
  const { original, ...scope } = media;
  const attachment = parseEncryptedAudio(original);
  return attachment && { ...scope, attachment };
}

export function joinedStandardRoom(room: Room, mxid: string): RoomGeneration | undefined {
  if (!eligibleRoom(room)) return undefined;
  const own = room.currentState.getStateEvents('m.room.member', mxid);
  const creation = room.currentState.getStateEvents('m.room.create', '')?.getId();
  const encryption = room.currentState.getStateEvents('m.room.encryption', '')?.getId();
  const membership = own?.getId();
  if (!creation?.startsWith('$') || !encryption?.startsWith('$') || !membership?.startsWith('$') || own?.isRedacted() ||
      own?.getSender() !== mxid || own.getOriginalContent().membership !== 'join') return undefined;
  return { creation, encryption, membership };
}

export function selectedImage(room: Room, mxid: string, eventId: string, events = room.getLiveTimeline().getEvents().slice(-timelineLimit)): ImageAnchor | undefined {
  const generation = joinedStandardRoom(room, mxid);
  const event = events.find(candidate => candidate.getId() === eventId);
  if (!generation || !event || event.getRoomId() !== room.roomId) return undefined;
  const image = imageEvent(event);
  return image && { ...image, roomId: room.roomId, generation };
}

export function selectedTextFile(room: Room, mxid: string, eventId: string, events: readonly MatrixEvent[]): TextFileAnchor | undefined {
  const generation = joinedStandardRoom(room, mxid);
  const matches = events.filter(candidate => candidate.getId() === eventId);
  const event = matches.length === 1 ? matches[0] : undefined;
  if (!generation || !event || event.getRoomId() !== room.roomId) return undefined;
  const file = textFileEvent(event);
  return file && { ...file, roomId: room.roomId, generation };
}

export function selectedAudio(room: Room, mxid: string, eventId: string, events: readonly MatrixEvent[]): AudioAnchor | undefined {
  const generation = joinedStandardRoom(room, mxid);
  const matches = events.filter(candidate => candidate.getId() === eventId);
  const event = matches.length === 1 ? matches[0] : undefined;
  if (!generation || !event || event.getRoomId() !== room.roomId) return undefined;
  const audio = audioEvent(event);
  return audio && { ...audio, roomId: room.roomId, generation };
}

export function selectedReply(room: Room, eventId: string, events: readonly MatrixEvent[]): EncryptedEventAnchor | undefined {
  const originals = events.filter(candidate => candidate.getId() === eventId);
  const event = originals.length === 1 ? originals[0] : undefined;
  if (!event || event.getRoomId() !== room.roomId) return;
  const row = messageRow(event), ciphertext = event.getWireContent().ciphertext;
  if (!row || !replyExcerpt(row) || typeof ciphertext !== 'string' || !ciphertext || ciphertext.length > 128 * 1024) return;
  return { roomId: room.roomId, eventId, from: row.from, ciphertext };
}
