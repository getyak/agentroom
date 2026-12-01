import { History } from "lucide-react";
import { contactPresenceBadge } from "./contact-presence";
import type { Contact } from "./types";

export function ContactStatusDetails({ contact }: { contact: Contact }) {
  const badge = contactPresenceBadge(contact.presence?.state);
  if (!badge) return null;
  const lastSeen = badge.state === "offline" && contact.presence?.lastSeenAt;
  return <div className="im-contact-status" data-testid="im-contact-presence" data-status={badge.state}>
    <span>{badge.label}</span>
    {lastSeen && Number.isFinite(Date.parse(lastSeen)) && <small><History size={12} aria-hidden="true" />来源设备上次在线 <time dateTime={lastSeen}>{new Date(lastSeen).toLocaleString("zh-CN")}</time></small>}
  </div>;
}
