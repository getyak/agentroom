import { useEffect, useState } from "react";
import { friendError } from "./friend-api";
import { receivedAgents, type ReceivedAgentCursor, type ReceivedAgentInvitation, type ReceivedAgentPage } from "./received-agent-api";

type Conversation = ReceivedAgentInvitation & { conversationId: string; url: string };
type Index = { actor: string; revision: number; chats: ReceivedAgentInvitation[]; next?: ReceivedAgentCursor; error?: string };

export function useReceivedConversations(actorCode: string | undefined, initial?: ReceivedAgentPage) {
  const [index, setIndex] = useState<Index>();
  const [window, setWindow] = useState({ actor: "", pages: 1 });
  const limit = window.actor === actorCode ? window.pages : 1;
  const revision = initial?.revision;
  const cursor = initial?.nextCursor;
  const current = index?.actor === actorCode && index?.revision === revision ? index : undefined;
  useEffect(() => {
    if (!actorCode || revision === undefined || !cursor || limit < 2) return;
    const controller = new AbortController();
    const load = async () => {
      const chats: ReceivedAgentInvitation[] = [];
      let next: ReceivedAgentCursor | undefined = cursor;
      for (let offset = 1; offset < limit && next; offset++) {
        const page = await receivedAgents(actorCode, next, controller.signal, "conversations");
        if (page.revision !== revision) return;
        chats.push(...page.invitations);
        next = page.nextCursor;
      }
      if (!controller.signal.aborted) setIndex({ actor: actorCode, revision, chats, next });
    };
    const timer = globalThis.setTimeout(() => void load().catch(error => {
      if (!controller.signal.aborted) setIndex({ actor: actorCode, revision, chats: [], next: cursor, error: friendError(error) });
    }), 250);
    return () => { globalThis.clearTimeout(timer); controller.abort(); };
  }, [actorCode, cursor, limit, revision]);
  const next = current ? current.next : cursor;
  const loadMore = () => {
    if (actorCode && next) setWindow({ actor: actorCode, pages: limit + 1 });
  };
  const chats = actorCode ? [...(initial?.invitations ?? []), ...(current?.chats ?? [])] : [];
  const byId = new Map<string, Conversation>();
  for (const row of chats) {
    if (row.conversationId && row.url) byId.set(row.conversationId, { ...row, conversationId: row.conversationId, url: row.url });
  }
  return { chats: [...byId.values()], hasMore: Boolean(actorCode && next), loadMore, error: current?.error };
}
