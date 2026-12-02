import { Archive, ArchiveRestore, Ellipsis, Pin, PinOff } from "lucide-react";
import type { ConversationOrganization } from "./conversation-preferences";

export function WebConversationOptions({ organization, conversation, title, inHeader = false }: {
  organization: ConversationOrganization; conversation: string; title: string; inHeader?: boolean;
}) {
  if (!organization.available(conversation)) return null;
  const preference = organization.preferences?.get(conversation);
  const pending = organization.pending.has(conversation);
  return <details className={`web-conversation-options${inHeader ? " web-conversation-options-header" : ""}`}>
    <summary className="web-icon-button" aria-label={`${title}的会话选项`} data-testid="web-chat-organization-menu">
      <Ellipsis size={18} aria-hidden="true" />
    </summary>
    <div className="web-conversation-option-actions">
      {([
        ["pinned", preference?.pinned ? "取消置顶" : "置顶", preference?.pinned ? PinOff : Pin],
        ["archived", preference?.archived ? "恢复会话" : "归档会话", preference?.archived ? ArchiveRestore : Archive],
      ] as const).map(([field, label, Icon]) =>
        <button type="button" className="web-button" key={field} disabled={pending}
          data-testid={`web-chat-organization-${field}`}
          onClick={event => {
            const details = event.currentTarget.closest("details");
            if (details) details.open = false;
            void organization.update(conversation, field, !preference?.[field]);
          }}><Icon size={16} aria-hidden="true" />{label}</button>)}
    </div>
  </details>;
}
