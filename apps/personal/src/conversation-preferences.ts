import { useRef, useState } from "react";
import { RequestError } from "./api";
import { friendAction, friendError } from "./friend-api";
import { useFriendsAccount } from "./FriendsAccount";

export type ConversationPreference = { key: string; version: number; pinned: boolean; archived: boolean };
export type ConversationPreferenceField = "pinned" | "archived";

export function useConversationPreferences(actorCode: string | undefined) {
  const { state, getSnapshot, refresh } = useFriendsAccount();
  const [pending, setPending] = useState<Set<string>>(new Set());
  const pendingKeys = useRef(new Set<string>());
  const [failure, setFailure] = useState<{ actor: string; message: string }>();
  const values = state?.profile?.code === actorCode && state?.auth?.signedIn ? state.conversationPreferences : undefined;
  const preferences = values && new Map(values.map(value => [value.key, value]));

  const update = async (key: string, field: ConversationPreferenceField, value: boolean) => {
    if (!actorCode || !preferences || pendingKeys.current.has(key)) return false;
    const active = () => getSnapshot().state?.profile?.code === actorCode;
    if (!active()) return false;
    pendingKeys.current.add(key);
    setPending(new Set(pendingKeys.current));
    setFailure(undefined);
    try {
      await friendAction("conversation-preferences-set", {
        actorCode, key, field, value, version: preferences.get(key)?.version ?? 0,
      });
      if (active()) await refresh({ fresh: true });
      return active();
    } catch (error) {
      if (active()) {
        await refresh({ fresh: true });
        if (active()) setFailure({ actor: actorCode, message: error instanceof RequestError && error.code === "friend_state_changed"
          ? "这段会话已在其他设备上更新。查看最新状态后再试。" : friendError(error) });
      }
      return false;
    } finally {
      pendingKeys.current.delete(key);
      setPending(new Set(pendingKeys.current));
    }
  };

  const workspaceIds = new Set(state?.conversationPreferenceSources);
  const available = (key?: string): key is string => Boolean(preferences && key &&
    (!key.startsWith("workspace/") || workspaceIds.has(key.split("/")[1]!)));
  return { actorCode, preferences, available, pending, update, error: failure?.actor === actorCode ? failure?.message : undefined };
}

export type ConversationOrganization = ReturnType<typeof useConversationPreferences>;
