import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AgentShareCard } from "./AgentShareCard";
import { Friends } from "./Friends";
import { FriendsAccountProvider } from "./FriendsAccount";
import { readFriendShareHash } from "./friend-share-links";
import { ReceivedAgentResumePage } from "./ReceivedAgentResumePage";
import { readReceivedAgentResumeHash } from "./received-agent-resume";

function FriendsPage() {
  const [{ hash, navigation }, setLocation] = useState(() => ({ hash: location.hash, navigation: 0 }));
  useEffect(() => {
    const update = () => setLocation(current => ({ hash: location.hash, navigation: current.navigation + 1 }));
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  const received = readReceivedAgentResumeHash(hash);
  if (received) return <ReceivedAgentResumePage key={navigation} conversationId={received} />;
  const target = readFriendShareHash(hash);
  if (target?.kind === "card") return <AgentShareCard key={navigation} target={target} />;
  const fields = new URLSearchParams(hash.slice(1));
  if (!target && ["invite", "contact", "group", "agent", "card", "handoff", "received"].some(field => fields.has(field))) return <div className="friends-panel">
    <h1>邀请链接</h1>
    <p role="alert" className="friends-error" data-testid="friends-share-invalid">分享链接不完整，请向分享者索取完整链接。</p>
    <a className="friends-button" href="/friends">返回 AgentRoom 好友</a>
  </div>;
  return <><h1>AgentRoom 好友</h1>{!target && <p><a href="/app" data-testid="friends-open-workspace">打开 AgentRoom 工作区</a></p>}
    <FriendsAccountProvider watchBrowserAuth><Friends key={target ? hash : ""} browser shareTarget={target || undefined} /></FriendsAccountProvider></>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><FriendsPage /></StrictMode>);
