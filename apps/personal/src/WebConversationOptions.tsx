import { Archive, ArchiveRestore, Bell, BellOff, Ellipsis, Mail, MailOpen, Pin, PinOff } from "lucide-react";
import type { ConversationOrganization, ConversationPreferenceField } from "./conversation-preferences";

export function WebConversationOptions({ organization, conversation, title, inHeader = false, reading }: {
  organization: ConversationOrganization; conversation?: string; title: string; inHeader?: boolean;
  reading?: { unread: boolean; pending: boolean; toggle(): void };
}) {
  const key = organization.available(conversation) ? conversation : undefined;
  if (!key && !reading) return null;
  const preference = key ? organization.preferences?.get(key) : undefined;
  const pending = key ? organization.pending.has(key) : false;
  const actions: [ConversationPreferenceField, string, typeof Pin][] = key ? [
    ["pinned", preference?.pinned ? "取消置顶" : "置顶", preference?.pinned ? PinOff : Pin],
    ["archived", preference?.archived ? "恢复会话" : "归档会话", preference?.archived ? ArchiveRestore : Archive],
  ] : [];
  if (key && organization.canMute(key)) actions.push(["muted", preference?.muted ? "取消静音" : "静音", preference?.muted ? Bell : BellOff]);
  return <details className={`web-conversation-options${inHeader ? " web-conversation-options-header" : ""}`}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
    onKeyDown={event => {
      if (event.key !== "Escape" || !event.currentTarget.open) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
    }}>
    <summary className="web-icon-button" aria-label={`${title}的会话选项`} data-testid="web-chat-organization-menu">
      <Ellipsis size={18} aria-hidden="true" />
    </summary>
    <div className="web-conversation-option-actions">
      {reading && <button type="button" className="web-button" disabled={reading.pending}
        data-testid={reading.unread ? "web-chat-mark-read" : "web-chat-mark-unread"}
        onClick={event => {
          const details = event.currentTarget.closest("details");
          if (details) { details.open = false; details.querySelector("summary")?.focus(); }
          reading.toggle();
        }}>{reading.unread ? <><MailOpen size={16} aria-hidden="true" />标为已读</> : <><Mail size={16} aria-hidden="true" />标为未读</>}</button>}
      {key && actions.map(([field, label, Icon]) =>
        <button type="button" className="web-button" key={field} disabled={pending}
          data-testid={`web-chat-organization-${field}`}
          onClick={event => {
            const details = event.currentTarget.closest("details");
            if (details) details.open = false;
            void organization.update(key, field, !preference?.[field]);
          }}><Icon size={16} aria-hidden="true" />{label}</button>)}
    </div>
  </details>;
}
