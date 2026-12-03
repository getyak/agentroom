import type { ReactNode } from "react";
import "./chat-composer.css";

export function ChatComposer({ children, tools, send }: {
  children: ReactNode;
  tools?: ReactNode;
  send: ReactNode;
}) {
  return <div className="chat-composer">
    <div className="chat-composer-editor">{children}</div>
    <div className="chat-composer-actions">
      <div className="chat-composer-tools">{tools}</div>
      {send}
    </div>
  </div>;
}
