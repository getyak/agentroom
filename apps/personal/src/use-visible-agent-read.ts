import { useEffect, useRef, type RefObject } from "react";

type Target = { id: string; key: string; sequence: number };

/** Only a rendered incoming reply in the active viewport can advance a read position. */
export function useVisibleAgentRead(target: Target | undefined, timeline: RefObject<HTMLDivElement | null>,
  observe: (key: string, sequence: number) => Promise<boolean>, renderVersion = 0, accountRevision?: number) {
  const pending = useRef(new Set<string>());
  const confirmed = useRef<string | undefined>(undefined);
  const id = target?.id;
  const key = target?.key;
  const sequence = target?.sequence;
  useEffect(() => {
    const node = timeline.current;
    if (!node || !id || !key || sequence === undefined) return;
    const request = JSON.stringify([key, sequence]);
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (confirmed.current === request || pending.current.has(request) || document.hidden || !document.hasFocus() || !node.isConnected) return;
        const dialog = [...document.querySelectorAll("dialog[open]")].at(-1);
        if (dialog && !dialog.contains(node)) return;
        const reply = node.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        if (!reply) return;
        const viewport = node.getBoundingClientRect(), bounds = reply.getBoundingClientRect();
        const left = Math.max(bounds.left, viewport.left), right = Math.min(bounds.right, viewport.right);
        const top = Math.max(bounds.top, viewport.top), bottom = Math.min(bounds.bottom, viewport.bottom);
        if (left >= right || top >= bottom || !reply.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) return;
        pending.current.add(request);
        void observe(key, sequence).then(result => {
          if (result) confirmed.current = request;
        }).finally(() => pending.current.delete(request));
      });
    };
    check();
    const resize = new ResizeObserver(check);
    resize.observe(node);
    node.addEventListener("scroll", check, { passive: true });
    window.addEventListener("focus", check);
    window.addEventListener("resize", check);
    document.addEventListener("close", check, true);
    document.addEventListener("visibilitychange", check);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      node.removeEventListener("scroll", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("resize", check);
      document.removeEventListener("close", check, true);
      document.removeEventListener("visibilitychange", check);
    };
  }, [id, key, sequence, timeline, observe, renderVersion, accountRevision]);
}
