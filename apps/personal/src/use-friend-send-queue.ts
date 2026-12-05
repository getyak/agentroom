import { useCallback, useSyncExternalStore } from "react";
import { readChatQueue, saveChatQueue, type ChatSend } from "./chat-outbox";

const queues = new Map<string, { current: ChatSend[]; listeners: Set<() => void> }>();

export function useFriendSendQueue(scope: string) {
  let current = queues.get(scope);
  if (!current) {
    current = { current: readChatQueue(scope), listeners: new Set() };
    queues.set(scope, current);
  }
  const queue = current;
  const subscribe = useCallback((listener: () => void) => {
    queue.listeners.add(listener);
    return () => { queue.listeners.delete(listener); };
  }, [queue]);
  const queued = useSyncExternalStore(subscribe, () => queue.current);
  const update = useCallback((next: ChatSend[]) => {
    if (!saveChatQueue(scope, next)) return false;
    queue.current = next;
    for (const listener of queue.listeners) listener();
    return true;
  }, [queue, scope]);
  const enqueue = (send: ChatSend) => update([...queue.current, send]);
  const remove = useCallback((id: string) => update(queue.current.filter(send => send.clientId !== id)), [queue, update]);
  const markAttempted = (send: ChatSend) =>
    send.attempted || update(queue.current.map(item => item === send ? { ...item, attempted: true } : item));
  const markMediaExpired = (clientId: string) =>
    update(queue.current.map(item => item.clientId === clientId ? { ...item, mediaExpired: true } : item));
  return { queued, current: queue, enqueue, remove, markAttempted, markMediaExpired };
}
