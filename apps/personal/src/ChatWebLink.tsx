import { ChevronRight, Globe } from "lucide-react";
import type { ReactNode } from "react";
import { chatWebLink } from "./chat-web-link";
import { groupInvitationUrl } from "./GroupInvitationMessage";
import "./chat-web-link.css";

export function ChatWebLink({ text, children, addressOnly, testId = "im-web-link-card" }: {
  text: string | null | undefined; children: ReactNode; addressOnly?: boolean; testId?: string;
}) {
  const url = chatWebLink(text);
  if (!url || groupInvitationUrl(url.href)) return children;
  const content = <>
    <Globe size={19} aria-hidden="true" />
    <span className="chat-web-link-address"><strong dir="ltr">{url.host}</strong><small dir="ltr">{url.pathname}</small></span>
    <ChevronRight size={16} aria-hidden="true" />
  </>;
  if (addressOnly) return <details className="chat-web-link-details">
    <summary className="chat-web-link" data-testid={testId} aria-label={`查看 ${url.host} 的网址`}>{content}</summary>
    <code className="chat-web-link-full-address" data-testid="im-web-link-address" dir="ltr">{url.href}</code>
  </details>;
  return <a className="chat-web-link" data-testid={testId} href={url.href} target="_blank" rel="noreferrer noopener">{content}</a>;
}
