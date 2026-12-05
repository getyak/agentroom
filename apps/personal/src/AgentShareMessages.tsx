import { ChatWebLink } from "./ChatWebLink";
import { ChatBubble, CopyMessageButton } from "./ChatMessage";
import { Avatar } from "./ContactAvatar";
import { RichText } from "./Markdown";
import { sharedAgentPortrait, type SharedAgentCard } from "./SharedAgentProfile";
import type { AgentCardConversation } from "./received-agent-resume";

const date = (value: number) => new Date(value).toLocaleDateString("zh-CN", { month: "long", day: "numeric" });

export function AgentShareMessages({ card, messages, onProfile, onError, onCopied }: {
  card: SharedAgentCard;
  messages: AgentCardConversation["messages"];
  onProfile: () => void;
  onError: (message: string) => void;
  onCopied: () => void;
}) {
  const portrait = sharedAgentPortrait(card);
  const addressOnly = navigator.userAgent.includes("AgentRoomCardWindow/");
  return messages.map((message, index) => {
    const incoming = message.role === "agent";
    const day = message.createdAt ? date(message.createdAt) : null;
    const previousAt = messages[index - 1]?.createdAt;
    return <div key={message.id} className="agent-share-message-group">
      {day && (!previousAt || day !== date(previousAt)) && <div className="im-date"><span>{day}</span></div>}
      <ChatBubble incoming={incoming} label={incoming ? `${card.name} 的回复` : "你的消息"}
        messageId={message.id} testId={`agent-share-message-${message.role}`}
        avatar={incoming && <button type="button" className="im-message-avatar" aria-label="查看 Agent 名片" onClick={onProfile}><Avatar contact={portrait} size="small" /></button>}
        actions={<div className="im-message-actions"><CopyMessageButton text={message.text} onError={onError} onCopied={onCopied} /></div>}>
        <ChatWebLink text={message.text} addressOnly={addressOnly}>{incoming ? <RichText text={message.text} /> : <span className="agent-share-plain-message">{message.text}</span>}</ChatWebLink>
        {message.status === "withdrawn" && <small className="agent-share-message-receipt" data-testid="agent-share-message-withdrawn">申请已撤回</small>}
      </ChatBubble>
    </div>;
  });
}
