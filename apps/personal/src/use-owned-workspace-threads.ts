import { useEffect, useState } from "react";
import { friendError } from "./friend-api";
import { useFriendsAccount } from "./FriendsAccount";
import { readOwnedThreadPage, type OwnedThreadCursor, type OwnedThreadIndexEntry, type OwnedThreadPage } from "./web-agent-api";

type Loaded = { snapshot: string; threads: OwnedThreadIndexEntry[]; next?: OwnedThreadCursor; error?: string };

export function useOwnedWorkspaceThreads(actorCode: string, initial?: OwnedThreadPage) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [pages, setPages] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const { refresh } = useFriendsAccount();
  const snapshot = initial?.snapshot;
  const current = loaded?.snapshot === snapshot ? loaded : undefined;
  const { updatedAt, sourceId, threadId } = initial?.nextCursor ?? {};

  useEffect(() => {
    if (!snapshot || updatedAt === undefined || !sourceId || !threadId || pages < 2) return;
    const first = { updatedAt, sourceId, threadId };
    const controller = new AbortController();
    const read = async () => {
      const threads: OwnedThreadIndexEntry[] = [];
      let next: OwnedThreadCursor | undefined = first;
      for (let pageNumber = 1; pageNumber < pages && next; pageNumber++) {
        const page = await readOwnedThreadPage(actorCode, next, controller.signal);
        if (page.snapshot !== snapshot) {
          if (!controller.signal.aborted) await refresh({ fresh: true });
          return;
        }
        threads.push(...page.threads);
        next = page.nextCursor;
      }
      if (!controller.signal.aborted) setLoaded({ snapshot, threads, next });
    };
    void read().catch(error => {
      if (!controller.signal.aborted) setLoaded({ snapshot, threads: [], next: first, error: friendError(error) });
    });
    return () => controller.abort();
  }, [actorCode, attempt, pages, snapshot, updatedAt, sourceId, threadId, refresh]);

  const next = current ? current.next : initial?.nextCursor;
  return {
    threads: [...(initial?.threads ?? []), ...(current?.threads ?? [])],
    hasMore: Boolean(next),
    error: current?.error,
    loadMore: () => current?.error ? setAttempt(currentAttempt => currentAttempt + 1) : setPages(count => count + 1),
  };
}
