import type { ChatSend } from "./chat-outbox";
import { FriendReplyQuote, type FriendReplyTarget } from "./FriendReply";
import { friendImagePreviewSource } from "./FriendImage";

export function FriendPendingMessage({ send, sending, reply, jump, retry, recoverMedia, discard }: {
  send: ChatSend; sending: boolean; reply?: FriendReplyTarget; jump: (id: string) => void;
  retry?: () => void; recoverMedia?: () => void; discard: () => void;
}) {
  return <div className="friends-message mine" data-testid="friends-pending-message">
    {send.replyTo && <FriendReplyQuote target={reply} onJump={jump} />}
    {send.text && <span>{send.text}</span>}
    {send.media?.map(file => <small key={file.id}>{file.name}</small>)}
    {send.image && <img data-testid="friends-pending-image" className="friends-image-preview" src={friendImagePreviewSource(send.image)} alt="待发送图片" />}
    <small role="status">{sending ? "发送中…" : send.mediaExpired ? "请重新选择附件" : send.attempted ? "发送尚未确认" : "等待发送"}</small>
    {!sending && <div className="friends-actions">
      {recoverMedia && <button className="friends-text" type="button" data-testid="friends-pending-recover-media" onClick={recoverMedia}>恢复草稿</button>}
      {retry && <button className="friends-text" type="button" data-testid="friends-pending-retry" onClick={retry}>重试发送</button>}
      <button className="friends-text" type="button" onClick={discard}>移除待发送消息</button>
    </div>}
  </div>;
}
