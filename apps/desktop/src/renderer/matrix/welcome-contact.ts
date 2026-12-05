import { EventType, type MatrixEvent } from "matrix-js-sdk";
import { matrixContactCardBody, readMatrixContactCard, type MatrixMessage } from "../../../../personal/src/matrix-contract";
import { welcomeContactCaption } from "../../shared/official-welcome";

export function officialWelcomeCard(event: MatrixEvent, roomId: string): MatrixMessage | undefined {
  const id = event.getId(), sender = event.getSender();
  if (!id?.startsWith("$") || !sender || event.getRoomId() !== roomId || event.getType() !== EventType.RoomMember ||
      sender !== event.getStateKey() || event.isRedacted()) return;
  const { membership, reason, displayname } = event.getOriginalContent();
  if (membership !== "join" || reason !== welcomeContactCaption || event.getPrevContent().membership === "join") return;
  const defaultName = [...sender.split(":")[0]!.slice(1)].slice(0, 80).join("");
  const card = readMatrixContactCard({ mxid: sender, name: displayname }) ?? readMatrixContactCard({ mxid: sender, name: defaultName });
  if (!card) return;
  return { id, sender, senderName: card.name, sentAt: event.getTs(),
    text: matrixContactCardBody(card, welcomeContactCaption), contactCard: card, welcomeContact: true };
}

export function mergeWelcomeContacts(events: readonly MatrixEvent[], messages: MatrixMessage[], roomId: string, ownMembership?: MatrixEvent) {
  const byId = new Map(messages.map(message => [message.id, message]));
  const introduced = new Set<string>();
  const timeline: MatrixMessage[] = [];
  for (const event of events) {
    const id = event.getId();
    if (!id) continue;
    const message = byId.get(id);
    if (message) {
      timeline.push(message);
      byId.delete(id);
      continue;
    }
    const card = officialWelcomeCard(event, roomId);
    if (card && !introduced.has(card.sender)) {
      introduced.add(card.sender);
      timeline.push(card);
    }
  }
  // Initial sync sometimes returns our join in room state only. This still represents the same server event.
  const ownCard = ownMembership && officialWelcomeCard(ownMembership, roomId);
  if (ownCard && !introduced.has(ownCard.sender)) {
    const later = timeline.findIndex(message => message.sentAt > ownCard.sentAt);
    timeline.splice(later < 0 ? timeline.length : later, 0, ownCard);
  }
  return timeline.slice(-100);
}
