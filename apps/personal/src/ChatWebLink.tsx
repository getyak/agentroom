import { ChevronRight, Globe } from "lucide-react";
import type { ReactNode } from "react";
import { chatWebLink } from "./chat-web-link";
import { groupInvitationUrl } from "./GroupInvitationMessage";
import "./chat-web-link.css";

export function ChatWebLink({ text, children, testId = "im-web-link-card" }: {
  text: string | null | undefined; children: ReactNode; testId?: string;
}) {
  const url = chatWebLink(text);
  if (!url || groupInvitationUrl(url.href)) return children;
  return <a className="chat-web-link" data-testid={testId} href={url.href} target="_blank" rel="noreferrer noopener">
    <Globe size={19} aria-hidden="true" />
    <span className="chat-web-link-address"><strong dir="ltr">{url.host}</strong><small dir="ltr">{url.pathname}</small></span>
    <ChevronRight size={16} aria-hidden="true" />
  </a>;
}
