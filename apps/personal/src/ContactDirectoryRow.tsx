import { ChevronRight, Globe, Laptop, Monitor } from "lucide-react";
import { contactStatus, formatContactStatus } from "./contact-presence";
import { Avatar } from "./ContactAvatar";
import type { Contact } from "./types";

export function ContactDirectoryRow({ contact, selected, onOpen, onChat }: {
  contact: Contact; selected: boolean; onOpen(): void; onChat(): void;
}) {
  const agent = contact.kind === "agent";
  const status = contactStatus(contact);
  const local = contact.agentOrigin === "local" || contact.binding?.type === "local";
  const Device = local ? Laptop : contact.presence?.deviceName ? Monitor : Globe;
  const model = contact.agentInfo?.model || contact.execution?.model;
  const description = [formatContactStatus(status), agent && contact.availability === "ready" ? model : null].filter(Boolean).join(" · ");
  return <button type="button" className={`im-chat-row ${selected ? "selected" : ""}`} aria-current={selected || undefined}
    title={contact.sourceName || contact.name} data-testid={`im-contact-${contact.id}`} onClick={onOpen} onDoubleClick={onChat}>
    <Avatar contact={contact} />
    <span className="im-row-copy"><strong>{contact.name}</strong><small data-status={status.kind} title={status.detail ? `${description} · ${status.detail}` : description}>{description}</small></span>
    {agent && status.deviceName && <Device className="im-contact-device" size={14} aria-hidden="true" />}
    <ChevronRight size={13} className="im-muted" aria-hidden="true" />
  </button>;
}
