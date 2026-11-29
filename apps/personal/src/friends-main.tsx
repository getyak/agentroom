import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Friends } from "./Friends";
import { readFriendShareHash } from "./friend-share-links";

function FriendsPage() {
  const [hash, setHash] = useState(() => location.hash);
  useEffect(() => {
    const update = () => setHash(location.hash);
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  const target = readFriendShareHash(hash);
  const fields = new URLSearchParams(hash.slice(1));
  if (!target && ["invite", "group", "agent"].some(field => fields.has(field))) return <div className="friends-panel">
    <p role="alert" className="friends-error" data-testid="friends-share-invalid">分享链接不完整，请向分享者索取完整链接。</p>
    <a className="friends-button" href="/friends">返回 AgentRoom 好友</a>
  </div>;
  return <Friends key={target ? hash : ""} browser shareTarget={target || undefined} />;
}

createRoot(document.getElementById("root")!).render(<StrictMode><FriendsPage /></StrictMode>);
