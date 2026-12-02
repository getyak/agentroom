import { useEffect, useRef, type RefObject } from "react";
import { friendAction } from "./friend-api";

type Conversation = { code: string } | { groupId: string };

export function useFriendReadPosition(
  actorCode: string | undefined, target: Conversation, messageId: string | undefined,
  timeline: RefObject<HTMLDivElement | null>, renderVersion: number,
) {
  const code = "code" in target ? target.code : undefined;
  const groupId = "groupId" in target ? target.groupId : undefined;
  const acknowledged = useRef<string | undefined>(undefined);
  const pending = useRef(new Set<string>());

  useEffect(() => {
    const node = timeline.current;
    if (!node || !actorCode || !messageId) return;
    const key = JSON.stringify([actorCode, code, groupId, messageId]);
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (document.hidden || !document.hasFocus() || !node.isConnected ||
            pending.current.has(key) || acknowledged.current === key) return;
        const dialog = Array.from(document.querySelectorAll("dialog[open]")).at(-1);
        if (dialog && !dialog.contains(node)) return;
        const body = node.querySelector<HTMLElement>(`[data-friend-message-id="${CSS.escape(messageId)}"] [data-friend-message-body]`);
        if (!body) return;
        const bounds = Array.from(body.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0).at(-1);
        if (!bounds) return;
        const viewport = node.getBoundingClientRect();
        const x = (bounds.left + bounds.right) / 2;
        const y = bounds.bottom - Math.min(bounds.height / 2, 4);
        if (y < viewport.top || y >= viewport.bottom || !body.contains(document.elementFromPoint(x, y))) return;
        pending.current.add(key);
        void friendAction("read-position", { actorCode, messageId, ...(code ? { code } : { groupId }) })
          .then(() => { acknowledged.current = key; })
          .catch(() => { /* A later render, focus or scroll can retry without hiding the unread state. */ })
          .finally(() => pending.current.delete(key));
      });
    };
    check();
    const resize = new ResizeObserver(check);
    resize.observe(node);
    node.addEventListener("scroll", check, { passive: true });
    window.addEventListener("scroll", check, { passive: true, capture: true });
    window.addEventListener("focus", check);
    window.addEventListener("resize", check);
    document.addEventListener("focusin", check);
    document.addEventListener("close", check, true);
    document.addEventListener("visibilitychange", check);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      node.removeEventListener("scroll", check);
      window.removeEventListener("scroll", check, true);
      window.removeEventListener("focus", check);
      window.removeEventListener("resize", check);
      document.removeEventListener("focusin", check);
      document.removeEventListener("close", check, true);
      document.removeEventListener("visibilitychange", check);
    };
  }, [actorCode, code, groupId, messageId, renderVersion, timeline]);
}
