import { useCallback, useRef, useState } from "react";
import { RequestError } from "./api";
import { friendAction, friendError } from "./friend-api";
import { useFriendsAccount } from "./FriendsAccount";

export type ConversationRead = { key: string; version: number; manualUnread: boolean; sequence?: number };
export type ConversationReadHead = { key: string; messageId?: string; sequence?: number };
type Operation = "mark-read" | "mark-unread" | "open" | "observe";

export function useConversationReading(actorCode: string | undefined) {
  const { state, getSnapshot, refresh, browserAuthEpoch } = useFriendsAccount();
  const enabled = Boolean(actorCode && state?.profile?.code === actorCode &&
    state.auth?.signedIn && Array.isArray(state.conversationReads));
  const [pending, setPending] = useState<Set<string>>(new Set());
  const inFlight = useRef(new Set<string>());
  const [failure, setFailure] = useState<{ actor: string; epoch: number; message: string }>();
  const records = new Map((enabled ? state?.conversationReads : undefined)?.map(read => [read.key, read]));
  const heads = new Map((enabled ? state?.conversationReadHeads : undefined)?.map(head => [head.key, head]));
  const workspaceIds = new Set(state?.conversationPreferenceSources);
  const available = (key?: string): key is string => Boolean(enabled && key &&
    (!key.startsWith("workspace/") || workspaceIds.has(key.split("/")[1]!)));
  const read = (key?: string) => key ? records.get(key) : undefined;
  const unreadCount = (key?: string, sequence?: number, baseline = 0, fallback?: number) =>
    available(key) && sequence !== undefined
      ? Math.max(0, sequence - Math.max(baseline, records.get(key)?.sequence ?? 0))
      : fallback;

  const update = useCallback(async (key: string, operation: Operation, options: { version?: number; messageId?: string; sequence?: number }) => {
    const active = () => {
      const snapshot = getSnapshot();
      return Boolean(actorCode && snapshot.browserAuthEpoch === browserAuthEpoch &&
        snapshot.state?.profile?.code === actorCode && snapshot.state.auth?.signedIn &&
        snapshot.state.conversationReads);
    };
    if (!active()) return false;
    const manual = operation === "mark-read" || operation === "mark-unread";
    const request = JSON.stringify([actorCode, browserAuthEpoch, key, manual ? "manual" : operation, manual ? null : options.sequence ?? options.version]);
    if (inFlight.current.has(request)) return false;
    inFlight.current.add(request);
    if (manual) {
      setPending(current => new Set(current).add(key));
      setFailure(undefined);
    }
    try {
      const payload = { actorCode, key, operation, ...options };
      for (let attempt = 0; ; attempt++) {
        if (!active()) return false;
        try {
          await friendAction("conversation-read", payload);
          break;
        } catch (error) {
          const awaitingIndex = operation === "observe" && key.startsWith("workspace/") &&
            error instanceof RequestError && error.code === "friend_state_changed";
          if (!awaitingIndex || attempt === 2) throw error;
          // The source may have rendered a reply before publishing it in the account index.
          await new Promise<void>(resolve => window.setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
      if (active()) {
        const revalidate = refresh({ fresh: true });
        if (operation !== "open") await revalidate;
      }
      return active();
    } catch (error) {
      if (active() && manual) await refresh({ fresh: true });
      if (active() && manual && actorCode) setFailure({ actor: actorCode, epoch: browserAuthEpoch,
        message: error instanceof RequestError && error.code === "friend_state_changed"
          ? "这段会话已在其他设备上更新。查看最新状态后再试。"
          : friendError(error) });
      return false;
    } finally {
      inFlight.current.delete(request);
      if (manual) setPending(current => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }, [actorCode, browserAuthEpoch, getSnapshot, refresh]);

  const mark = (key: string, unread: boolean, sequence?: number) => {
    const head = heads.get(key);
    return update(key, unread ? "mark-unread" : "mark-read", {
      version: records.get(key)?.version ?? 0,
      ...(!unread && { messageId: head?.messageId, sequence: sequence ?? head?.sequence }),
    });
  };
  const openVersion = (key: string, version: number) => update(key, "open", { version });
  const prepareOpen = (key?: string) => {
    const current = read(key);
    return current?.manualUnread ? () => openVersion(current.key, current.version) : undefined;
  };
  const open = (key?: string) => prepareOpen(key)?.();
  const observe = useCallback((key: string, sequence: number) => update(key, "observe", { sequence }), [update]);
  const error = failure?.actor === actorCode && failure?.epoch === browserAuthEpoch ? failure?.message : undefined;
  return { enabled, available, read, revision: state?.revision, unreadCount, pending, mark, open, prepareOpen, openVersion, observe, error };
}

export type ConversationReading = ReturnType<typeof useConversationReading>;
