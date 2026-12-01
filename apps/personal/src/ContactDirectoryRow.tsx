import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { contactStatus, formatContactStatus } from "./contact-presence";
import { agentDirectoryGroup } from "./contact-directory.mjs";
import { Avatar } from "./ContactAvatar";
import type { Contact } from "./types";

export function ContactDirectoryRow({ contact, selected, distinguish, onOpen, onChat }: {
  contact: Contact; selected: boolean; distinguish?: boolean; onOpen(): void; onChat(): void;
}) {
  const agent = contact.kind === "agent";
  const status = contactStatus(contact);
  const source = distinguish && (contact.presence?.deviceName || contact.providerName || `@${contact.handle}`);
  const statusLabel = agent && agentDirectoryGroup(contact) === "setup" && status.kind !== "attention"
    ? "待配置" : status.kind === "configured" ? "本机可用" : status.label;
  const description = [statusLabel, source].filter(Boolean).join(" · ");
  return <button type="button" className={`im-chat-row ${selected ? "selected" : ""}`} aria-current={selected || undefined}
    title={contact.sourceName || contact.name} data-testid={`im-contact-${contact.id}`} onClick={onOpen} onDoubleClick={onChat}>
    <Avatar contact={contact} />
    <span className="im-row-copy"><strong dir="auto">{contact.name}</strong>
      {agent && <small data-status={status.kind} title={[formatContactStatus(status), status.detail].filter(Boolean).join(" · ")}>{description}</small>}
    </span>
    <ChevronRight size={13} className="im-muted" aria-hidden="true" />
  </button>;
}

export function AgentDirectoryDisclosure({ title, count, open, testId, children }: {
  title: string; count: number; open?: boolean; testId: string; children: ReactNode;
}) {
  if (!count) return null;
  return <details className="im-agent-directory-group" data-testid={testId} open={open || undefined}>
    <summary data-testid={`${testId}-toggle`}><ChevronRight size={13} aria-hidden="true" />{title}<small>{count}</small></summary>
    {children}
  </details>;
}

export function StartChatContacts({ contacts, busy, onStart }: {
  contacts: Contact[]; busy: string; onStart(contact: Contact): void;
}) {
  const people = contacts.filter(contact => contact.kind === "human" && contact.id !== "self");
  const agents = contacts.filter(contact => contact.kind === "agent");
  const ready = agents.filter(contact => agentDirectoryGroup(contact) === "ready");
  const offline = agents.filter(contact => agentDirectoryGroup(contact) === "offline");
  const setup = agents.filter(contact => agentDirectoryGroup(contact) === "setup");
  const row = (contact: Contact) => <button type="button" key={contact.id} className="im-chat-row"
    data-testid={`im-start-${contact.id}`} onClick={() => onStart(contact)} disabled={busy === contact.id}>
    <Avatar contact={contact} />
    <span className="im-row-copy"><strong dir="auto">{contact.name}</strong></span>
  </button>;
  return <div className="im-new-contact-list">
    {ready.map(row)}{people.map(row)}
    <AgentDirectoryDisclosure title="暂不可用" count={offline.length} testId="im-start-group-offline" open={!ready.length}>
      {offline.map(row)}
    </AgentDirectoryDisclosure>
    <AgentDirectoryDisclosure title="待配置" count={setup.length} testId="im-start-group-setup" open={!ready.length}>
      {setup.map(row)}
    </AgentDirectoryDisclosure>
  </div>;
}
