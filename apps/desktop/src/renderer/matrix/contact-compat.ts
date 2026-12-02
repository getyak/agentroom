import { EventType, HistoryVisibility, JoinRule, KnownMembership, MsgType, type MatrixEvent } from "matrix-js-sdk";
import { MATRIX_CONTACT_TYPE, type ContactMembership } from "../../shared/federated-matrix";

export const contactCompatibilityField = "com.agentstudio.contact.compat.v1";
export const MATRIX_CONTACT_COMPAT_ACCOUNT_DATA = "com.agentstudio.contact.compat.receipt.v1";
export const matrixContactRecipientField = "com.agentstudio.contact.recipient";
const noticeBody = "AgentRoom contact accepted.";

export type ContactCompatibility = {
  version: 1;
  roomId: string;
  initiator: string;
  recipient: string;
  membership: ContactMembership;
  receiptId: string;
};

export function compatibilityNotice(proof: ContactCompatibility) {
  return { msgtype: MsgType.Notice as const, body: noticeBody, [contactCompatibilityField]: proof };
}

export function sameContactMembership(actual: ContactMembership | undefined, expected: ContactMembership) {
  return actual?.initiatorJoin === expected.initiatorJoin && actual.recipientJoin === expected.recipientJoin &&
    actual.invitation === expected.invitation;
}

export function isExactEncryptedContactEvent(event: MatrixEvent, proof: ContactCompatibility, eventId: string) {
  const wire = event.getWireContent();
  return eventId.startsWith("$") && event.getId() === eventId && event.getRoomId() === proof.roomId &&
    event.getSender() === proof.recipient && !event.isState() && !event.isRedacted() &&
    event.getWireType() === EventType.RoomMessageEncrypted && wire.algorithm === "m.megolm.v1.aes-sha2" &&
    typeof wire.ciphertext === "string" && wire.ciphertext.length > 0;
}

export function matchesCompatibilityNotice(event: MatrixEvent, proof: ContactCompatibility, eventId: string) {
  if (eventId === proof.receiptId || !isExactEncryptedContactEvent(event, proof, eventId) ||
      event.getType() !== EventType.RoomMessage || event.isDecryptionFailure()) return false;
  const body = event.getOriginalContent();
  const content = body[contactCompatibilityField] as Partial<ContactCompatibility> | undefined;
  return body.msgtype === MsgType.Notice && body.body === noticeBody && !event.getRelation() &&
    content?.version === 1 && content.roomId === proof.roomId && content.initiator === proof.initiator &&
    content.recipient === proof.recipient && content.receiptId === proof.receiptId &&
    sameContactMembership(content.membership, proof.membership);
}

type StateEvent = {
  type: string;
  room_id: string;
  event_id: string;
  sender: string;
  state_key: string;
  content: Record<string, unknown>;
};

export function matchesCompatibilityRoomState(events: StateEvent[], proof: ContactCompatibility,
  current: { initiator: string; recipient: string }) {
  if (proof.initiator === proof.recipient || events.some(event => event.room_id !== proof.roomId)) return false;
  const create = events.find(event => event.type === EventType.RoomCreate && event.state_key === "");
  const allows = (type: EventType, key: string, value: string) =>
    events.some(event => event.type === type && event.state_key === "" && event.content[key] === value);
  const members = events.filter(event => event.type === EventType.RoomMember);
  const joined = (mxid: string, id: string) => members.some(event => event.state_key === mxid && event.sender === mxid &&
    event.event_id === id && event.content.membership === KnownMembership.Join);
  return create?.sender === proof.initiator && create.content.type === MATRIX_CONTACT_TYPE &&
    create.content[matrixContactRecipientField] === proof.recipient &&
    allows(EventType.RoomEncryption, "algorithm", "m.megolm.v1.aes-sha2") &&
    allows(EventType.RoomJoinRules, "join_rule", JoinRule.Invite) &&
    allows(EventType.RoomHistoryVisibility, "history_visibility", HistoryVisibility.Joined) &&
    members.length === 2 && joined(proof.initiator, current.initiator) && joined(proof.recipient, current.recipient);
}

export async function publishCompatibilityAttempt(proof: ContactCompatibility, publication: { eventId?: string },
  io: {
    isCurrent(): boolean;
    verifyLegacy(): Promise<boolean>;
    sendNotice(): Promise<string>;
    fetchNotice(eventId: string): Promise<MatrixEvent>;
    setHint(hint: { eventId: string; receiptId: string }): Promise<unknown>;
  }) {
  if (!await io.verifyLegacy() || !io.isCurrent()) return;
  const eventId = publication.eventId ??= await io.sendNotice();
  if (!eventId?.startsWith("$") || !io.isCurrent()) return;
  const notice = await io.fetchNotice(eventId);
  if (matchesCompatibilityNotice(notice, proof, eventId) && await io.verifyLegacy() && io.isCurrent()) {
    await io.setHint({ eventId, receiptId: proof.receiptId });
  }
}
