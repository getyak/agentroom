import { History } from "lucide-react";
import { contactStatus, formatContactStatus } from "./contact-presence";
import type { Contact } from "./types";

export function ContactStatusDetails({ contact }: { contact: Contact }) {
  const status = contactStatus(contact);
  const hasSourceTag = contact.agentOrigin === "local" || contact.agentOrigin === "remote-device";
  return <div className="im-contact-status" data-testid="im-contact-presence" data-status={status.kind}>
    <span>{hasSourceTag ? status.label : formatContactStatus(status)}</span>
    {status.detail && status.detail !== status.label && <small>{status.detail}</small>}
    {status.lastSeenAt && <small><History size={12} aria-hidden="true" />来源设备上次在线 <time dateTime={status.lastSeenAt}>{new Date(status.lastSeenAt).toLocaleString("zh-CN")}</time></small>}
  </div>;
}
