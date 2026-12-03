import { useEffect, useState } from "react";
import { api } from "./api";
import { Avatar, syncedAgentPortrait, type SyncedAgentAppearance } from "./ContactAvatar";

const pendingPhotos = new Map<string, Promise<string | undefined>>();

function readPhoto(identity: string, actorCode: string, agentId: string, sourceId?: string, groupId?: string) {
  const pending = pendingPhotos.get(identity);
  if (pending) return pending;
  const scope = sourceId ? { sourceId } : { groupId };
  const action = sourceId ? "mobile-source-portrait" : "group-agent-portrait";
  const request = api<{ portraitPng?: string }>("/friends", { action, actorCode, agentId, ...scope })
    .then(({ portraitPng }) => portraitPng && portraitPng.length <= 42_668 &&
      /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(portraitPng) ? "data:image/png;base64," + portraitPng : undefined)
    .catch(() => undefined).finally(() => pendingPhotos.delete(identity));
  pendingPhotos.set(identity, request);
  return request;
}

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
    const requestIdentity = identity;
    if (!requestIdentity || (!sourceId && !groupId)) return;
    let current = true;
    let delay = 3_000;
    let retry: ReturnType<typeof setTimeout> | undefined;
    function load(requestIdentity: string) {
      void readPhoto(requestIdentity, actorCode, agentId, sourceId, groupId).then(url => {
        if (!current) return;
        if (url) {
          setLoaded({ identity: requestIdentity, url });
          return;
        }
        retry = setTimeout(() => load(requestIdentity), delay);
        delay = Math.min(delay * 2, 60_000);
      });
    }
    load(requestIdentity);
    return () => {
      current = false;
      clearTimeout(retry);
    };
  }, [actorCode, agentId, groupId, identity, sourceId]);

  const contact = syncedAgentPortrait(name, appearance);
  return <Avatar contact={{ ...contact, avatarDataUrl: identity === loaded?.identity ? loaded?.url : undefined }} size={size} />;
}
