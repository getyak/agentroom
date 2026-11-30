import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Avatar, type AvatarContact } from "./ContactAvatar";

export function ConversationIdentity({ name, portrait, status, testId, onOpen, className = "" }: {
  name: string; portrait: ReactNode; status?: string; testId: string; className?: string; onOpen(trigger: HTMLButtonElement): void;
}) {
  return <button type="button" className={`im-chat-identity ${className}`} data-testid={testId} aria-haspopup="dialog" onClick={event => onOpen(event.currentTarget)}>
    {portrait}
    <span><strong><span>{name}</span><ChevronRight size={12} aria-hidden="true" /></strong>
      {status !== undefined && <small className="im-header-presence" title={status || undefined} data-testid="im-header-status">{status}</small>}
    </span>
  </button>;
}

export function ContactSummary({ contact, children }: { contact: AvatarContact; children?: ReactNode }) {
  return <div className="im-contact-summary">
    <Avatar contact={contact} size="hero" />
    <div><h2 dir="auto">{contact.name}</h2>{children}</div>
  </div>;
}
