import type { ReactNode } from "react";
import { ArrowUp, Copy, Loader2 } from "lucide-react";

export function ChatBubble({ incoming, label, testId, contactId, messageId, group, streaming, avatar, children, actions, reactions }: {
  incoming: boolean; label: string; testId: string; contactId?: string; messageId?: string; group?: boolean; streaming?: boolean;
  avatar?: ReactNode; children: ReactNode; actions?: ReactNode; reactions?: ReactNode;
}) {
  const bubble = <div className="im-bubble" data-testid="im-message-content">{children}</div>;
  return <article className={`im-message ${incoming ? "incoming" : "outgoing"} ${group ? "im-group-message" : ""} ${streaming ? "im-streaming" : ""}`}
    aria-label={label} data-testid={testId} data-contact-id={contactId} data-message-id={messageId} tabIndex={-1}>
    {avatar}
    {reactions ? <div className="im-bubble-stack">{bubble}{reactions}</div> : bubble}
    {actions}
  </article>;
}

export function CopyMessageButton({ text, onError, onCopied }: { text: string; onError(message: string): void; onCopied?(): void }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      onCopied?.();
    } catch { onError("暂时无法复制，请选中文字复制"); }
  };
  return <button className="im-icon" type="button" data-testid="im-message-copy" aria-label="复制消息" title="复制消息" onClick={() => void copy()}><Copy size={14} aria-hidden="true" /></button>;
}

export function ChatSendButton({ disabled, sending, label = "发送消息", testId = "im-send" }: {
  disabled?: boolean; sending?: boolean; label?: string; testId?: string;
}) {
  return <button className="im-send" type="submit" aria-label={label} data-testid={testId} disabled={disabled}>
    {sending ? <Loader2 size={21} className="working" aria-hidden="true" /> : <ArrowUp size={23} aria-hidden="true" />}
  </button>;
}
