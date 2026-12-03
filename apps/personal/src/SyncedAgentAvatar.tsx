import { useEffect, useState } from "react";
import { api } from "./api";
import { Avatar, syncedAgentPortrait, type SyncedAgentAppearance } from "./ContactAvatar";

export function SyncedAgentAvatar({ name, appearance, actorCode, agentId, sourceId, groupId, size }: {
  name: string;
  appearance?: SyncedAgentAppearance;
  actorCode: string;
  agentId: string;
  sourceId?: string;
  groupId?: string;
  size?: string;
}) {
  const revision = appearance?.photo;
  const identity = revision && JSON.stringify([actorCode, sourceId, groupId, agentId, revision]);
  const [loaded, setLoaded] = useState<{ identity: string; url: string }>();
  useEffect(() => {
    if (!identity || (!sourceId && !groupId)) return;
    const cancellation = new AbortController();
    const scope = sourceId ? { sourceId } : { groupId };
    const action = sourceId ? "mobile-source-portrait" : "group-agent-portrait";
    void api<{ portraitPng?: string }>("/friends", { action, actorCode, agentId, ...scope }, "POST", cancellation.signal)
      .then(({ portraitPng }) => {
        if (cancellation.signal.aborted || !portraitPng || portraitPng.length > 42_668 ||
            !/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(portraitPng)) return;
        setLoaded({ identity, url: "data:image/png;base64," + portraitPng });
      }).catch(() => {});
    return () => cancellation.abort();
  }, [actorCode, agentId, groupId, identity, sourceId]);

  const contact = syncedAgentPortrait(name, appearance);
  return <Avatar contact={{ ...contact, avatarDataUrl: identity === loaded?.identity ? loaded?.url : undefined }} size={size} />;
}
