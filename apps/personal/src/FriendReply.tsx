import { Reply, X } from "lucide-react";

export type FriendReplyTarget = { id: string; text: string };

function preview(text: string) {
  return text.trim().replace(/\s+/g, " ");
}

export function FriendReplyButton({ disabled, onReply }: { disabled: boolean; onReply: () => void }) {
  return <button type="button" className="friends-reply-action" disabled={disabled} aria-label="回复这条消息"
    title="回复这条消息" data-testid="friends-reply-message" onClick={onReply}><Reply size={15} /></button>;
}

export function FriendReplyQuote({ target, onJump }: { target?: FriendReplyTarget; onJump: (id: string) => void }) {
  if (!target) return <small className="friends-reply-context" data-testid="friends-reply-quote">回复了较早的消息</small>;
  return <button type="button" className="friends-reply-context friends-reply-jump" data-testid="friends-reply-quote"
    title="查看被回复的消息" onClick={() => onJump(target.id)}>{preview(target.text)}</button>;
}

export function FriendReplyPreview({ target, disabled, onCancel }: {
  target: FriendReplyTarget; disabled: boolean; onCancel: () => void;
}) {
  return <div className="friends-reply-preview" data-testid="friends-reply-preview">
    <div className="friends-reply-context"><small>正在回复</small><span>{preview(target.text)}</span></div>
    <button type="button" className="friends-reply-action" disabled={disabled} aria-label="取消回复"
      data-testid="friends-cancel-reply" onClick={onCancel}><X size={16} /></button>
  </div>;
}

export function jumpToFriendMessage(list: HTMLDivElement | null, id: string) {
  const target = list?.querySelector<HTMLElement>(`[data-friend-message-id="${CSS.escape(id)}"]`);
  target?.scrollIntoView({ block: "nearest" });
  target?.focus({ preventScroll: true });
}
