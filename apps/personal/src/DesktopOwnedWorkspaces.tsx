import { useState } from "react";
import { Modal } from "./ConversationPanels";
import { WebOwnedAgentSources } from "./WebOwnedAgentSources";
import { WebOwnedWorkspaceChat } from "./WebOwnedWorkspaceChat";
import "./web-workspace.css";
import "./desktop-owned-workspaces.css";

export type OwnedWorkspaceTarget = { sourceId: string; sourceName: string; agentId: string; threadId?: string };

export function DesktopOwnedWorkspaces({ actorCode, localSourceId, initialChat, onClose, onSessionChanged, onConversationReady }: {
  actorCode: string;
  localSourceId?: string;
  initialChat?: OwnedWorkspaceTarget;
  onClose: () => void;
  onSessionChanged: () => void;
  onConversationReady?: (key: string) => void;
}) {
  const [chat, setChat] = useState(initialChat);

  return <Modal title={chat ? "工作区对话" : "跨设备 Agent"} className="im-dialog im-owned-workspaces" onClose={onClose}>
    {chat ? <div className="im-owned-workspace-chat" data-testid="im-owned-workspace-chat">
      <WebOwnedWorkspaceChat actorCode={actorCode} sourceId={chat.sourceId} sourceName={chat.sourceName} agentId={chat.agentId}
        initialThreadId={chat.threadId} returnToInbox={Boolean(initialChat)} onSessionChanged={onSessionChanged}
        onConversationReady={onConversationReady}
        onClose={initialChat ? onClose : () => setChat(undefined)} />
    </div> : <div className="im-owned-workspace-catalog" data-testid="im-owned-workspace-catalog">
      <WebOwnedAgentSources actorCode={actorCode} desktop localSourceId={localSourceId} onSessionChanged={onSessionChanged}
        onOpenChat={(sourceId, agentId, sourceName) => setChat({ sourceId, agentId, sourceName })} />
    </div>}
  </Modal>;
}
