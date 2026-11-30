import { ChevronRight, Globe, Laptop, Monitor } from "lucide-react";
import { presenceText } from "./contact-presence";
import { Avatar, availabilityText } from "./MessengerDialogs";
import type { Contact } from "./types";

export function ContactDirectoryRow({ contact, selected, onOpen, onChat }: {
  contact: Contact; selected: boolean; onOpen(): void; onChat(): void;
}) {
  const agent = contact.kind === "agent";
  const local = contact.binding?.type === "local";
  const Device = local ? Laptop : contact.presence?.deviceName ? Monitor : Globe;
  const location = contact.presence?.deviceName || (local ? "这台 Mac" : contact.binding?.type === "connection" ? contact.providerName || "服务接入" : undefined);
  const status = agent ? contact.configurationError || presenceText(contact, false) || availabilityText[contact.availability] : "本地联系人";
  const model = contact.agentInfo?.model || contact.execution?.model;
  const description = agent && contact.availability === "ready" ? [status, model].filter(Boolean).join(" · ") : status;
  return <button type="button" className={`im-chat-row ${selected ? "selected" : ""}`} aria-current={selected || undefined}
    title={contact.sourceName || contact.name} data-testid={`im-contact-${contact.id}`} onClick={onOpen} onDoubleClick={onChat}>
    <Avatar contact={contact} />
    <span className="im-row-copy"><strong>{contact.name}</strong><small title={description}>{description}</small></span>
    {agent && location && <span className="im-contact-device" title={location} aria-label={location} role="img"><Device size={14} aria-hidden="true" /></span>}
    <ChevronRight size={13} className="im-muted" aria-hidden="true" />
  </button>;
}
